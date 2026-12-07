// 站点适配层：找到真正在播的视频，累计实际观看时长和集数，
// 在集数或时长任一配额用尽时把控制权交出去。
// 刻意不做站点特判——B站和 YouTube 的播放器都是标准 HTML5 video，
// 靠 currentTime / ended 判断比抓 DOM 选择器稳得多，站点改版也不会崩。

(function () {
  if (window.__cgAdapterLoaded) return;
  window.__cgAdapterLoaded = true;

  console.log('[动画片守卫] content script 已注入', location.href);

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
  let observing = false;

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
    if ('episodeLimit' in st) episodeLimit = st.episodeLimit;
    if ('secondLimit' in st) secondLimit = st.secondLimit;
    if (typeof st.episodesWatched === 'number') episodesWatched = st.episodesWatched;
    if (typeof st.secondsWatched === 'number') watchedSeconds = st.secondsWatched;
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

  function quotaOver() {
    const epsOver = episodeLimit !== null && episodesWatched >= episodeLimit;
    const secOver = secondLimit !== null && watchedSeconds >= secondLimit;
    return epsOver || secOver;
  }

  function checkLimit(video) {
    if (limitHit) return;
    if (!quotaOver()) return;
    limitHit = true;

    const d = video.duration;
    const left = isFinite(d) ? d - video.currentTime : 0;
    // 离片尾不到 1 分钟就让它自然播完，别在剧情中间切断。
    // 这是整套东西唯一不能妥协的地方——突然断在中间，比多给 40 秒糟糕得多。
    if (left > 0 && left <= 60) {
      console.log('[动画片守卫] 配额到了，等这一集播完再收尾');
      return;
    }
    forceEnd(video);
  }

  async function forceEnd(video) {
    try { video.pause(); } catch (_) {}
    startHold();
    await flushPending();
    emit('cg:episode-ended', await send({ type: 'EPISODE_DONE' }));
  }

  // ---- 集结束判定 --------------------------------------------------------
  // 配额快用完时，在片尾前放一个小沙漏。只预告，不报时、不弹窗。
  function onTime(video) {
    if (video.__cgArmed) return;
    const d = video.duration;
    if (!isFinite(d) || d < minEpisodeSec) return;

    const epsLeft = episodeLimit === null ? Infinity : episodeLimit - episodesWatched;
    const secLeft = secondLimit === null ? Infinity : secondLimit - watchedSeconds;
    if (epsLeft > 1 || secLeft > 90) return;

    // 预告窗口按比例算：10 秒的片子提前 3 秒，20 分钟的番剧提前 20 秒。
    const lead = Math.min(20, Math.max(3, d * 0.12));
    const left = d - video.currentTime;
    if (left < lead && left > 0.5) {
      video.__cgArmed = true;
      emit('cg:final-stretch', { secondsLeft: left });
    }
  }

  async function handleEnded(video) {
    const d = video.duration;
    // 广告、预告、几秒钟的短视频一律不算一集
    if (!isFinite(d) || d < minEpisodeSec) return;
    if (video.__cgCounted) return;
    video.__cgCounted = true;

    try { video.pause(); } catch (_) {}
    startHold();
    await flushPending();

    const r = await send({ type: 'EPISODE_DONE' });
    if (!r || r.error) {
      // 通信失败不能把视频永久按死，那样页面就废了
      stopHold();
      return;
    }
    absorbStatus(r);

    if (r.over || limitHit) {
      limitHit = true;
      emit('cg:episode-ended', r);
    } else {
      // 配额还有，松手让它自然接下一集
      stopHold();
      emit('cg:episode-passed', r);
    }
  }

  function bind(video) {
    if (bound.has(video)) return;
    bound.add(video);

    // 切集 / 换源时重置计数标记
    const reset = () => {
      video.__cgCounted = false;
      video.__cgArmed = false;
      video.__cgLast = 0;
    };
    video.addEventListener('loadstart', reset);
    video.addEventListener('emptied', reset);

    video.addEventListener('timeupdate', () => {
      trackPlayback(video);
      onTime(video);
    });
    video.addEventListener('ended', () => handleEnded(video));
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
      return g.blocked === true;
    } catch (_) {
      return null;
    }
  }

  async function boot() {
    const gateBlocked = await readGate();

    const st = await send({ type: 'GET_STATUS' });
    if (!st || st.error) {
      console.warn('[动画片守卫] 拿不到状态，改用本地闸门', st, gateBlocked);
      if (gateBlocked) {
        blocked = true;
        emit('cg:blocked', { voiceEnabled: true });
        startHold();
      }
      return;
    }
    console.log('[动画片守卫] 启动', st);

    minEpisodeSec = st.minEpisodeSec || 10;
    absorbStatus(st);
    limitHit = !!st.over || gateBlocked === true;

    // 今天的配额已经用完：直接拦住，别让他点开就能看
    if (limitHit) {
      blocked = true;
      emit('cg:blocked', st);
      startHold();
      return;
    }

    startObserving();
  }

  // 家长延长 / 重置之后解除拦截
  window.addEventListener('cg:unblock', async () => {
    blocked = false;
    limitHit = false;
    stopHold();
    absorbStatus(await send({ type: 'GET_STATUS' }));
    startObserving();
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
        if (blocked && !st.over) {
          blocked = false;
          limitHit = false;
          stopHold();
          startObserving();
          emit('cg:quota-restored', st);
        }
      });
    });
  }

  // ---- 自检：工具栏面板点"检查当前页面"时回报现场 --------------------------
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== 'DIAG') return;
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
