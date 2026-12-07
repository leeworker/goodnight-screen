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
  let waitEpisodeEnd = false; // 默认时间一到立刻暂停；设置里可以改成等这集播完

  // 紧急暂停：家长在面板上按一下，给 30 秒 / 1 分钟缓冲，然后强制压制。
  // 它绕开所有配额判断，因为这条通道存在的意义就是"常规停止失效时还能停"。
  let emergencyTimer = null;
  let emergencyWatch = null;
  let emergencyUntil = 0;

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
    if ('waitEpisodeEnd' in st) waitEpisodeEnd = st.waitEpisodeEnd === true;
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
  // 那样 document.querySelectorAll 直接查不到。
  // 只有"原生列表里没有一个真在播 / 有片长的"才翻 shadow root——
  // 但翻到的结果要和原生合并，否则页面里有个广告预览 video 就会把主播放器挡在外面。
  function allVideos() {
    let out = [];
    try {
      out = Array.from(document.querySelectorAll('video'));
    } catch (_) {
      out = [];
    }

    const active = out.some((v) => !v.paused || (isFinite(v.duration) && v.duration > 0));
    if (active) return out;

    const seen = new Set(out);
    try {
      const walk = (root) => {
        let nodes;
        try { nodes = root.querySelectorAll('*'); } catch (_) { return; }
        for (const el of nodes) {
          if (!el.shadowRoot) continue;
          try {
            el.shadowRoot.querySelectorAll('video').forEach((v) => {
              if (seen.has(v)) return;
              seen.add(v);
              out.push(v);
            });
          } catch (_) {}
          walk(el.shadowRoot);
        }
      };
      walk(document);
    } catch (_) {}
    return out;
  }

  // ---- 压制播放 ----------------------------------------------------------
  // 收尾层 / 拦截层在显示期间必须持续压制，否则站点的自动连播会绕过我们。
  // 这是"停住"的最后一道闸：每一次压制独立 try，任何单个元素出问题都不能让整轮停摆。
  let holdMuted = false;

  function holdPass() {
    let vids = [];
    try {
      vids = allVideos();
    } catch (_) {
      return;
    }
    for (const v of vids) {
      if (!v.paused) {
        try { v.pause(); } catch (_) {}
      }
      if (holdMuted && !v.muted) {
        try {
          v.muted = true;
          v.__cgMutedByUs = true;
        } catch (_) {}
      }
    }
  }

  function startHold() {
    if (holdTimer) return;
    holdPass();   // 先立刻按一次，不等 400ms
    holdTimer = setInterval(holdPass, 400);
  }

  function stopHold() {
    if (holdTimer) {
      clearInterval(holdTimer);
      holdTimer = null;
    }
  }

  function muteAll() {
    holdMuted = true;
    holdPass();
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
    if (pendingSeconds <= 0) return lastStatus;
    const s = pendingSeconds;
    pendingSeconds = 0;
    const st = await send({ type: 'TICK', seconds: s });
    absorbStatus(st);
    return st || lastStatus;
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
      forceEnd(video, { count: false });
      return;
    }

    const d = episodeDuration(video);
    const left = d > 0 ? d - (video.currentTime || 0) : 0;
    // 默认到点就停，立刻按暂停；只有家长主动开了“等这集播完”才允许等，
    // 而且最多等 15 分钟（否则两小时的电影能把配额拖成摆设）。
    const grace = waitEpisodeEnd === true ? END_GRACE_MAX_SEC : 0;
    if (left > 0 && left <= grace) {
      console.log('[动画片守卫] 时间到了，等这一集播完再收尾');
      return;
    }
    forceEnd(video, { count: false });
  }

  // 配额切断了这一集，不算“看完一集”：集数只认片尾。
  // 家长解锁后孩子把这集看完，届时才会正常计数。
  async function forceEnd(video, options) {
    const count = !!(options && options.count);
    cancelEmergency(true);
    blocked = true;
    try { video.pause(); } catch (_) {}
    muteAll();
    startHold();
    await flushPending();
    // 自然播到片尾才算一集；切断的只记一条 cut，但打标照样留给家长
    if (count) video.__cgCounted = true;
    emit('cg:episode-ended', await send({ type: 'EPISODE_DONE', count }));
  }

  function checkEmergencyDeadline() {
    if (!emergencyUntil || Date.now() < emergencyUntil) return false;
    console.log('[动画片守卫] 紧急暂停到点（定时器被节流，timeupdate 补刀）');
    hardStop();
    return true;
  }

  // ---- 紧急暂停 ----------------------------------------------------------
  // 与配额无关：家长按下后给一段缓冲，时间一到就把所有 video 按停 + 静音 + 持续压制。
  // 之所以要自己按住，是因为站点的自动连播可能在 pause() 之后又把播放拉起来。
  function emergencyLeft() {
    if (!emergencyUntil) return 0;
    return Math.max(0, Math.ceil((emergencyUntil - Date.now()) / 1000));
  }

  function cancelEmergency(silent) {
    if (emergencyTimer) {
      clearTimeout(emergencyTimer);
      emergencyTimer = null;
    }
    if (emergencyWatch) {
      clearInterval(emergencyWatch);
      emergencyWatch = null;
    }
    emergencyUntil = 0;
    if (!silent) emit('cg:emergency-cancel');
  }

  function armEmergency(seconds) {
    const sec = Math.min(600, Math.max(1, Math.round(Number(seconds) || 30)));
    cancelEmergency(true);
    emergencyUntil = Date.now() + sec * 1000;
    emit('cg:emergency', { seconds: sec, until: emergencyUntil });
    emergencyTimer = setTimeout(() => {
      emergencyTimer = null;
      hardStop();
    }, sec * 1000);
    // 第二道：定时器万一被节流或清掉，还有每秒一次的兜底核对
    emergencyWatch = setInterval(() => {
      if (emergencyUntil && Date.now() >= emergencyUntil) hardStop();
    }, 1000);
    console.log('[动画片守卫] 紧急暂停已安排，' + sec + ' 秒后生效');
    return sec;
  }

  function unmuteAll() {
    holdMuted = false;
    let vids = [];
    try { vids = allVideos(); } catch (_) { return; }
    for (const v of vids) {
      if (!v.__cgMutedByUs) continue;
      v.__cgMutedByUs = false;
      try { v.muted = false; } catch (_) {}
    }
  }

  function hardStop() {
    if (emergencyTimer) {
      clearTimeout(emergencyTimer);
      emergencyTimer = null;
    }
    if (emergencyWatch) {
      clearInterval(emergencyWatch);
      emergencyWatch = null;
    }
    emergencyUntil = 0;
    blocked = true;
    limitHit = true;

    // 静音是第二道保险：即使站点绕过暂停，也不会有声音漏出来
    muteAll();
    startHold();
    flushPending();
    // 落盘：页面刷新后仍然停住，直到家长解锁
    send({ type: 'EMERGENCY_STOP' }).then(absorbStatus);
    emit('cg:blocked', { ...(lastStatus || {}), blockReason: 'emergency', blocked: true });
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

    // 配额已经到点（正在等片尾）时先按停，别把"停"押在后台消息回来之后
    finishEpisode(video, { cut: limitHit === true });
  }

  // 记一集。cut=true 表示这一次不是自然播完（配额切断了），要先把画面按停。
  async function finishEpisode(video, options) {
    // 拦截期间新起的播放器可能也会播到片尾，这时只按停，不再计数
    if (blocked) {
      try { video.pause(); } catch (_) {}
      return;
    }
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
      blocked = true;
      cancelEmergency(true);
      // 收尾时把画面按停、静音，别让声音从后面漏出来
      try { video.pause(); } catch (_) {}
      muteAll();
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

  // 站点比 400ms 的压制更快时（有的播放器 pause 之后立刻 play），只靠轮询会被钻空子。
  // 拦截期间把元素自己的 play() 封住：调用它等于什么都不做，松手后自动恢复原函数。
  function guardPlay(video) {
    if (video.__cgPlayGuarded || typeof video.play !== 'function') return;
    video.__cgPlayGuarded = true;
    const orig = video.play.bind(video);
    try {
      video.play = function () {
        // 只在真正拦截（已按停 + 静音）时封住 play()。
        // 不能连"这一集播完、配额还有"那种短暂压制一起封，否则会把站点的自动下一集挡掉。
        if (blocked || holdMuted) {
          try { video.pause(); } catch (_) {}
          return Promise.resolve();
        }
        return orig();
      };
    } catch (_) {}
  }

  function bind(video) {
    if (bound.has(video)) return;
    bound.add(video);
    guardPlay(video);

    // 切集 / 换源时重置这一集的计数状态
    video.addEventListener('loadstart', () => resetEpisode(video));
    video.addEventListener('emptied', () => resetEpisode(video));

    video.addEventListener('timeupdate', () => {
      // 拦截期间只要有时间推进，立刻按回去。就算 setInterval 被后台节流、
      // 或者站点绕过 play() 直接换源起播，这一刀也能在 250ms 内落下。
      if (blocked) {
        try { video.pause(); } catch (_) {}
        if (holdMuted) {
          try { video.muted = true; video.__cgMutedByUs = true; } catch (_) {}
        }
        return;
      }
      // 后台标签页会把 setTimeout 节流，到点这件事再用 timeupdate 兜一刀
      if (checkEmergencyDeadline()) return;
      noteEpisodeBoundary(video);
      trackPlayback(video);
      if (!blocked) nearEnd(video);
      onTime(video);
    });
    video.addEventListener('ended', () => finishEpisode(video, { cut: true }));
  }

  // 拦截期间也要继续绑定新出现的 video：站点换播放器后，新的元素同样要能被
  // 立刻按停（timeupdate 兜底 + play() 封锁），不能等 400ms 的定时器。
  function scanVideos() {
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

  // 统一的拦截动作：按停 + 静音 + 持续压制 + 挂监听，最后把界面交给收尾层
  function blockPage(st) {
    blocked = true;
    limitHit = true;
    muteAll();
    startHold();
    startObserving();
    emit('cg:blocked', st);
  }

  async function forceNightBlock() {
    if (blocked || limitHit) return;
    cancelEmergency(true);
    blocked = true;
    limitHit = true;
    stopNightWatch();

    muteAll();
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
        muteAll();
        startHold();
        emit('cg:blocked', { voiceEnabled: true, blockReason: gate.night ? 'night' : 'quota' });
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
      // 拦截状态也要继续观察：页面换播放器时，新元素同样要挂上 timeupdate 兜底，
      // 不能只靠 400ms 的定时器（后台标签页会把定时器节流）。
      blockPage({
        ...st,
        blockReason: nightBlocked ? 'night' : (st.blockReason || ((gate && gate.night) ? 'night' : 'quota')),
      });
      return;
    }

    startObserving();
    startNightWatch();
  }

  // 家长延长 / 重置 / 撤销紧急暂停之后解除拦截
  window.addEventListener('cg:unblock', async () => {
    cancelEmergency(true);
    unmuteAll();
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
    unmuteAll();
    startObserving();
    startNightWatch();
  });

  // 收尾层关掉之后松手，并把我们按下的静音还回去
  window.addEventListener('cg:release', () => {
    stopHold();
    unmuteAll();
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
          unmuteAll();
          startObserving();
          emit('cg:quota-restored', st);
        } else if (!blocked && st.blocked) {
          // 另一个标签页触发的拦截（比如紧急暂停 / 配额用尽）：这里也要停
          blockPage(st);
        }
      });
    });
  }

  // ---- 自检 / 实时快照：工具栏面板用 --------------------------------------
  // DIAG 是"检查当前页面"用的完整现场；LIVE 是面板开着时每秒取一次的轻量数据。
  // LIVE 里的秒数带上还没上报给后台的零头，面板才像秒表而不是每 3 秒跳一下。
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return;

    // 紧急暂停：面板按钮直接打到页面，不走后台闹钟，少一层可能失效的环节
    if (msg.type === 'EMERGENCY') {
      const sec = armEmergency(msg.seconds);
      sendResponse({ ok: true, seconds: sec, until: emergencyUntil });
      return true;
    }

    if (msg.type === 'EMERGENCY_CANCEL') {
      cancelEmergency(false);
      sendResponse({ ok: true });
      return true;
    }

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
        // 配额已经到点、但还在等这一集播完：面板要能说清“在等”，不然像坏了
        waitingForEnd: limitHit && !blocked,
        emergencyLeft: emergencyLeft(),
        emergencyUntil,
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
