// 站点适配层：找到真正在播的视频，累计实际观看时长和集数，
// 在集数或时长任一配额用尽时把控制权交出去。
// 刻意不做站点特判——B站和 YouTube 的播放器都是标准 HTML5 video，
// 靠 currentTime / ended 判断比抓 DOM 选择器稳得多，站点改版也不会崩。

(function () {
  if (window.__cgAdapterLoaded) return;
  window.__cgAdapterLoaded = true;

  console.log('[动画片守卫] content script 已注入', location.href);

  // 夜间时段的判定放在 shared/rules.js，和 service worker 同一份逻辑
  const RULES = window.__cgRules || null;

  const bound = new WeakSet();
  let minEpisodeSec = 10;
  let episodeLimit = 2;     // null = 不限集数
  let secondLimit = 600;    // null = 不限时长
  let episodesWatched = 0;
  let watchedSeconds = 0;
  let pendingSeconds = 0;
  let blocked = false;
  let limitHit = false;
  let holdTimer = null;
  let nightTimer = null;
  let observing = false;
  let lastStatus = null;
  let waitEpisodeEnd = true;  // 时间到了先让这一集播完，不在剧情中间切

  // 判定“这集播完了”的两个参数。
  // 有些播放器到片尾直接换源：ended 事件要么来得太晚（duration 已经被清成 NaN），
  // 要么根本不来。所以除了 ended，还要认「贴到片尾」这个位置。
  const END_MARGIN_SEC = 1.0;
  const END_GRACE_MAX_SEC = 15 * 60;

  // 夜间规则本地缓存。到点这件事必须在页面里自己算得出来：
  // 后台标签页的定时器会被节流，等他去问 service worker 已经晚了。
  const night = { enabled: true, start: 23, end: 6, bypass: false };

  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (r) => resolve(r || {}));
      } catch (_) {
        resolve({});
      }
    });
  }

  function emit(name, detail) {
    window.dispatchEvent(new CustomEvent(name, { detail }));
  }

  function absorbStatus(st) {
    if (!st || st.error) return;
    lastStatus = st;
    if ('episodeLimit' in st) episodeLimit = st.episodeLimit;
    if ('secondLimit' in st) secondLimit = st.secondLimit;
    if (typeof st.episodesWatched === 'number') episodesWatched = st.episodesWatched;
    if (typeof st.secondsWatched === 'number') watchedSeconds = st.secondsWatched;
    if ('nightBlockEnabled' in st) night.enabled = st.nightBlockEnabled !== false;
    if (typeof st.nightStartHour === 'number') night.start = st.nightStartHour;
    if (typeof st.nightEndHour === 'number') night.end = st.nightEndHour;
    if ('nightBypass' in st) night.bypass = !!st.nightBypass;
    if ('waitEpisodeEnd' in st) waitEpisodeEnd = st.waitEpisodeEnd !== false;
  }

  // 现在是不是夜间禁播时段。家长今晚长按解锁过就按放行算。
  function nightNow() {
    if (!RULES) return false;
    if (night.bypass) return false;
    return RULES.inNightWindow(new Date(), {
      nightBlockEnabled: night.enabled,
      nightStartHour: night.start,
      nightEndHour: night.end,
    });
  }

  // B站新版播放器是 bwp-video 自定义元素，video 有可能藏在 shadow root 里，
  // 那样 document.querySelectorAll 直接查不到。原生查得到就不翻，避免拖慢页面。
  function allVideos() {
    const native = Array.from(document.querySelectorAll('video'));
    if (native.length) return native;

    const out = [];
    const walk = (root) => {
      let nodes;
      try { nodes = root.querySelectorAll('*'); } catch (_) { return; }
      for (const el of nodes) {
        if (!el.shadowRoot) continue;
        el.shadowRoot.querySelectorAll('video').forEach((v) => out.push(v));
        walk(el.shadowRoot);
      }
    };
    walk(document);
    return out;
  }

  // ---- 压制播放 ----------------------------------------------------------
  // 收尾层 / 拦截层在显示期间必须持续压制，否则站点的自动连播会绕过我们。
  function startHold() {
    if (holdTimer) return;
    holdTimer = setInterval(() => {
      // 压制期间把所有 video 都按死。站点切集时会换元素，
      // 只盯着一个引用会漏掉新起来的那个，声音就从缝里漏出来了。
      for (const v of allVideos()) {
        if (!v.paused) {
          try { v.pause(); } catch (_) {}
        }
      }
    }, 400);
  }

  function stopHold() {
    if (holdTimer) {
      clearInterval(holdTimer);
      holdTimer = null;
    }
  }

  function pickMainVideo() {
    const vids = allVideos();
    let best = null;
    let bestDur = 0;
    for (const v of vids) {
      const d = v.duration;
      if (!isFinite(d) || d <= 0) continue;
      if (d > bestDur) {
        bestDur = d;
        best = v;
      }
    }
    return best || vids[0] || null;
  }

  // ---- 计时 --------------------------------------------------------------
  // 用 currentTime 的增量算，而不是 setInterval 数秒。
  // 后台标签页的定时器会被浏览器节流到每分钟一次，那样计时会严重偏少。
  function trackPlayback(video) {
    const now = video.currentTime || 0;
    const last = video.__cgLast || 0;
    const delta = now - last;
    video.__cgLast = now;

    if (video.paused || video.ended) return;
    // 拖动进度条会跳变，重播会变负，都不是真实观看
    if (!(delta > 0) || delta > 2.5) return;

    watchedSeconds += delta;
    pendingSeconds += delta;

    if (pendingSeconds >= 3) {
      const s = pendingSeconds;
      pendingSeconds = 0;
      send({ type: 'TICK', seconds: s }).then(absorbStatus);
    }

    checkLimit(video);
  }

  async function flushPending() {
    if (pendingSeconds <= 0) return;
    const s = pendingSeconds;
    pendingSeconds = 0;
    absorbStatus(await send({ type: 'TICK', seconds: s }));
  }

  // ---- 集边界 ------------------------------------------------------------
  // 一集的状态挂在 video 元素上。元素被复用（站点只换 src，甚至只把时间倒回开头）时，
  // 光靠 loadstart / emptied 会漏，所以这里再补两条：时间倒回开头、时长变了。
  function resetEpisode(video) {
    video.__cgCounted = false;
    video.__cgArmed = false;
    video.__cgDur = 0;
    video.__cgLast = 0;
    video.__cgRetryAfter = 0;
  }

  // 时长优先用当前值；站点在这一刻已经把 src 清掉时退回上一次记下的值。
  // 这是修「播了好几集只算一集」的关键：ended 时 video.duration 经常已经是 NaN。
  function episodeDuration(video) {
    const live = video.duration;
    if (isFinite(live) && live > 0) return live;
    const cached = Number(video.__cgDur);
    return Number.isFinite(cached) ? cached : 0;
  }

  function noteEpisodeBoundary(video) {
    const now = video.currentTime || 0;
    const last = Number(video.__cgLast) || 0;

    // 时间从片尾跳回开头：同一个元素换集，站点没发 loadstart
    if (last > minEpisodeSec && now <= 3 && now < last - 3) {
      console.log('[动画片守卫] 检测到同一元素换集（时间回到开头）');
      resetEpisode(video);
      return;
    }

    const d = video.duration;
    if (!isFinite(d) || d <= 0) return;

    // 开头附近时长变了：换了片源，同样按新的一集算
    if (video.__cgDur && Math.abs(d - video.__cgDur) > 1 && now <= 3) {
      console.log('[动画片守卫] 检测到换源（时长变化）');
      resetEpisode(video);
    }
    video.__cgDur = d;
  }

  function quotaOver() {
    const epsOver = episodeLimit !== null && episodesWatched >= episodeLimit;
    const secOver = secondLimit !== null && watchedSeconds >= secondLimit;
    return epsOver || secOver;
  }

  function checkLimit(video) {
    if (limitHit) return;
    if (!quotaOver()) return;
    limitHit = true;

    const epsOver = episodeLimit !== null && episodesWatched >= episodeLimit;
    // 集数用完：立刻收，不能让他再开始下一集
    if (epsOver) {
      forceEnd(video);
      return;
    }

    const d = episodeDuration(video);
    const left = d > 0 ? d - (video.currentTime || 0) : 0;
    // 时间到了但这一集还没播完：让它播完，别在剧情中间切断。
    // 只有剩下的部分长到离谱（比如两小时的电影）才当场收，否则时间配额会变成摆设。
    const grace = waitEpisodeEnd !== false ? END_GRACE_MAX_SEC : 60;
    if (left > 0 && left <= grace) {
      console.log('[动画片守卫] 时间到了，等这一集播完再收尾');
      return;
    }
    forceEnd(video);
  }

  async function forceEnd(video) {
    // 这一集已经算给后台了，标记住，免得家长解锁后孩子把它看完又被数一次
    video.__cgCounted = true;
    try { video.pause(); } catch (_) {}
    startHold();
    await flushPending();
    emit('cg:episode-ended', await send({ type: 'EPISODE_DONE' }));
  }

  // ---- 集结束判定 --------------------------------------------------------
  // 配额快用完时，在片尾前放一个小沙漏。只预告，不报时、不弹窗。
  function onTime(video) {
    if (video.__cgArmed) return;
    const d = episodeDuration(video);
    if (!(d >= minEpisodeSec)) return;

    const epsLeft = episodeLimit === null ? Infinity : episodeLimit - episodesWatched;
    const secLeft = secondLimit === null ? Infinity : secondLimit - watchedSeconds;
    if (epsLeft > 1 || secLeft > 90) return;

    // 预告窗口按比例算：10 秒的片子提前 3 秒，20 分钟的番剧提前 20 秒。
    const lead = Math.min(20, Math.max(3, d * 0.12));
    const left = d - (video.currentTime || 0);
    if (left < lead && left > 0.5) {
      video.__cgArmed = true;
      emit('cg:final-stretch', { secondsLeft: left });
    }
  }

  // 贴到片尾就算这一集结束。不暂停——一旦在 ended 之前 pause，站点自己的
  // 「自动下一集」就不会触发了，孩子会卡在一个播完的画面上。
  function nearEnd(video) {
    if (video.__cgCounted) return;
    if (video.__cgRetryAfter && Date.now() < video.__cgRetryAfter) return;
    const d = episodeDuration(video);
    if (!(d >= minEpisodeSec)) return;

    const cur = video.currentTime || 0;
    if (cur < 5) return;
    // 暂停着的时候只认真正的片尾，避免拖到 99% 停一下就白送一集
    if (video.paused && d - cur > 0.25) return;
    if (cur < d - END_MARGIN_SEC) return;

    finishEpisode(video, { cut: false });
  }

  // 记一集。cut=true 表示这一次不是自然播完（配额切断了），要先把画面按停。
  async function finishEpisode(video, options) {
    const cut = !!(options && options.cut);
    if (video.__cgCounted) return;

    const d = episodeDuration(video);
    // 广告、预告、几秒钟的短视频一律不算一集
    if (!(d >= minEpisodeSec)) return;
    video.__cgCounted = true;

    let holding = false;
    if (cut) {
      try { video.pause(); } catch (_) {}
      startHold();
      holding = true;
    }
    await flushPending();

    const r = await send({ type: 'EPISODE_DONE' });
    if (!r || r.error) {
      // 通信失败不能把这集吞掉，也不能把页面永久按死。5 秒后再试。
      video.__cgCounted = false;
      video.__cgRetryAfter = Date.now() + 5000;
      if (holding) stopHold();
      return;
    }
    absorbStatus(r);

    if (r.blocked || limitHit) {
      limitHit = true;
      // 收尾时把画面按停，别让声音从后面漏出来
      try { video.pause(); } catch (_) {}
      if (!holding) {
        startHold();
        holding = true;
      }
      // 深夜到点这一集刚好播完：文案走"动画片收起来了"，不走"配额用完"
      if (r.blockReason === 'night') emit('cg:blocked', r);
      else emit('cg:episode-ended', r);
    } else {
      // 配额还有，松手让它自然接下一集
      stopHold();
      emit('cg:episode-passed', r);
    }
  }

  function bind(video) {
    if (bound.has(video)) return;
    bound.add(video);

    // 切集 / 换源时重置这一集的计数状态
    video.addEventListener('loadstart', () => resetEpisode(video));
    video.addEventListener('emptied', () => resetEpisode(video));

    video.addEventListener('timeupdate', () => {
      noteEpisodeBoundary(video);
      trackPlayback(video);
      if (!blocked) nearEnd(video);
      onTime(video);
    });
    video.addEventListener('ended', () => finishEpisode(video, { cut: true }));
  }

  function scanVideos() {
    if (blocked) return;
    allVideos().forEach(bind);
  }

  function startObserving() {
    scanVideos();
    if (observing) return;
    observing = true;
    const mo = new MutationObserver(() => scanVideos());
    mo.observe(document.documentElement, { childList: true, subtree: true });
    // MutationObserver 抓不到 SPA 内部换源，定时兜底
    setInterval(scanVideos, 2000);
  }

  // ---- 启动 --------------------------------------------------------------
  function todayStr() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  // 直接从 storage 读闸门，不经过 service worker。
  // 刷新页面的瞬间后台可能还没醒，等消息回来之前视频已经能播了——
  // 这个窗口期就是刷新能绕过拦截的原因，所以闸门必须本地可读。
  async function readGate() {
    try {
      const g = (await chrome.storage.local.get('gate')).gate;
      if (!g || g.date !== todayStr()) return null;
      return { blocked: g.blocked === true, night: g.night === true };
    } catch (_) {
      return null;
    }
  }

  // ---- 夜间到点 ----------------------------------------------------------
  // 看着看着到 23:00 的情况必须处理。20 秒一次的本地检查，不打扰后台。
  function startNightWatch() {
    if (nightTimer) return;
    nightTimer = setInterval(() => {
      if (blocked || limitHit) return;
      if (!nightNow()) return;
      forceNightBlock();
    }, 20000);
  }

  function stopNightWatch() {
    if (nightTimer) {
      clearInterval(nightTimer);
      nightTimer = null;
    }
  }

  async function forceNightBlock() {
    if (blocked || limitHit) return;
    blocked = true;
    limitHit = true;
    stopNightWatch();

    for (const v of allVideos()) {
      try { v.pause(); } catch (_) {}
    }
    startHold();
    await flushPending();
    emit('cg:blocked', { ...(lastStatus || {}), blockReason: 'night' });
  }

  async function boot() {
    const gate = await readGate();

    const st = await send({ type: 'GET_STATUS' });
    if (!st || st.error) {
      console.warn('[动画片守卫] 拿不到状态，改用本地闸门', st, gate);
      if (gate && gate.blocked) {
        blocked = true;
        emit('cg:blocked', { voiceEnabled: true, blockReason: gate.night ? 'night' : 'quota' });
        startHold();
      }
      return;
    }
    console.log('[动画片守卫] 启动', st);

    minEpisodeSec = st.minEpisodeSec || 10;
    absorbStatus(st);

    // 刷新时后台可能还没算出夜间状态，本地再算一遍；两个来源取或
    const nightBlocked = nightNow();
    limitHit = !!st.blocked || !!(gate && gate.blocked) || nightBlocked;

    // 额度用完 / 深夜：直接拦住，别让他点开就能看
    if (limitHit) {
      blocked = true;
      emit('cg:blocked', {
        ...st,
        blockReason: nightBlocked ? 'night' : (st.blockReason || ((gate && gate.night) ? 'night' : 'quota')),
      });
      startHold();
      return;
    }

    startObserving();
    startNightWatch();
  }

  // 家长延长 / 重置之后解除拦截
  window.addEventListener('cg:unblock', async () => {
    blocked = false;
    limitHit = false;
    stopHold();
    absorbStatus(await send({ type: 'GET_STATUS' }));
    startObserving();
    startNightWatch();
  });

  // 夜间时段过去，收尾层自己退场，这里跟着恢复监听
  window.addEventListener('cg:night-over', async () => {
    const st = await send({ type: 'GET_STATUS' });
    if (st && !st.error) absorbStatus(st);
    // 天亮了但额度也早就用完了：换成"今天看完了"的拦截页，别放他看
    if (st && !st.error && st.blocked) {
      blocked = true;
      limitHit = true;
      startHold();
      emit('cg:blocked', st);
      return;
    }
    blocked = false;
    limitHit = false;
    stopHold();
    startObserving();
    startNightWatch();
  });

  // 收尾层关掉之后松手
  window.addEventListener('cg:release', () => {
    stopHold();
  });

  // 家长在别处（工具栏面板 / 设置页）改了配额，这里要跟着醒过来
  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      // gate 每次 TICK 都会重写，只在 blocked 真正翻转时才处理，避免消息风暴
      const gateFlipped = !!(changes.gate &&
        changes.gate.oldValue && changes.gate.newValue &&
        changes.gate.oldValue.blocked !== changes.gate.newValue.blocked);
      if (!changes.state && !gateFlipped) return;

      send({ type: 'GET_STATUS' }).then((st) => {
        if (!st || st.error) return;
        absorbStatus(st);
        if (blocked && !st.blocked) {
          blocked = false;
          limitHit = false;
          stopHold();
          startObserving();
          emit('cg:quota-restored', st);
        }
      });
    });
  }

  // ---- 自检 / 实时快照：工具栏面板用 --------------------------------------
  // DIAG 是"检查当前页面"用的完整现场；LIVE 是面板开着时每秒取一次的轻量数据。
  // LIVE 里的秒数带上还没上报给后台的零头，面板才像秒表而不是每 3 秒跳一下。
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return;

    if (msg.type === 'LIVE') {
      const vids = allVideos();
      sendResponse({
        ok: true,
        href: location.href,
        playing: vids.some((v) => !v.paused && !v.ended),
        found: vids.length,
        episodesWatched,
        episodeLimit,
        watchedSeconds: Math.round(watchedSeconds + pendingSeconds),
        secondLimit,
        blocked,
        limitHit,
      });
      return true;
    }

    if (msg.type !== 'DIAG') return;
    const vids = allVideos();
    sendResponse({
      href: location.href,
      found: vids.length,
      episodesWatched,
      episodeLimit,
      watchedSeconds: Math.round(watchedSeconds),
      secondLimit,
      blocked,
      limitHit,
      minEpisodeSec,
      nightBlocked: nightNow(),
      night: { enabled: night.enabled, start: night.start, end: night.end, bypass: night.bypass },
      videos: vids.map((v) => ({
        duration: Math.round((v.duration || 0) * 10) / 10,
        currentTime: Math.round((v.currentTime || 0) * 10) / 10,
        paused: !!v.paused,
        counted: !!v.__cgCounted,
        hidden: !document.documentElement.contains(v),
      })),
    });
    return true;
  });

  boot();
})();
