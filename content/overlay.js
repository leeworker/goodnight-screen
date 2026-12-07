// 收尾层：整个产品的核心。
// 原则：不吓人、不弹警告、不说"还剩几分钟"。画面像电影院散场一样暗下来，
// 由小动物宣布"今天看完了"，然后让孩子自己按下那颗笑着的星星——执行权交给他，选择权不交。
// 收尾画面要循环够久（默认 5 分钟）：说完就黑，孩子还没反应过来，等于白说。

(function () {
  if (window.__cgOverlayLoaded) return;
  window.__cgOverlayLoaded = true;

  const RULES = window.__cgRules || null;

  const DEFAULT_SCENE_MIN = 5;    // 收尾画面默认循环 5 分钟，设置页可改 1–30
  const AFTER_CLAIM_MS = 3200;    // 按完星星后停留多久再进入告别
  const REPEAT_EVERY_MS = 60000;  // 之后每隔多久再念一遍短句

  let root = null;
  let status = null;
  let autoTimer = null;
  let nightWakeTimer = null;
  let claimed = false;
  let parentPressTimer = null;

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

  function speak(text) {
    try {
      if (!('speechSynthesis' in window)) return;
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'zh-CN';
      u.rate = 0.92;
      u.pitch = 1.12;
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(u);
    } catch (_) {
      // 语音被浏览器策略挡住时，界面本身仍然完整可用
    }
  }

  // 循环播报：第一遍讲完整句（原因 + 出路 + 要按的星星），之后只念短句。
  // 间隔不写死——第一句长，固定间隔会把它掐断，所以等上一句 onend 再接着念；
  // onend 在某些环境不触发，用字数估个兜底。
  // 念满 fastTimes 遍以后进入长循环，每 repeatEvery 毫秒念一遍，直到 until 到点。
  let speakTimer = null;
  let speakGuard = null;
  let speakRepeat = null;

  function speakOnce(text, done) {
    let finished = false;
    const finishOnce = () => {
      if (finished) return;
      finished = true;
      if (speakGuard) {
        clearTimeout(speakGuard);
        speakGuard = null;
      }
      done();
    };

    try {
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'zh-CN';
      u.rate = 0.92;
      u.pitch = 1.12;
      u.onend = finishOnce;
      u.onerror = finishOnce;
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(u);
      speakGuard = setTimeout(finishOnce, Math.max(4000, text.length * 240));
    } catch (_) {
      finishOnce();
    }
  }

  function speakLoop(lines, opts) {
    stopSpeakLoop();
    const opt = opts || {};
    const fastTimes = opt.fastTimes || 3;
    const repeatEvery = opt.repeatEvery || REPEAT_EVERY_MS;
    const until = opt.until || 0;
    let count = 0;

    const expired = () => until > 0 && Date.now() > until;

    const next = () => {
      if (expired()) {
        stopSpeakLoop();
        return;
      }
      const text = count === 0 ? lines.first : lines.rest;
      count += 1;

      speakOnce(text, () => {
        if (expired()) {
          stopSpeakLoop();
          return;
        }
        if (count < fastTimes) {
          speakTimer = setTimeout(next, count === 1 ? 1500 : 2000);
        } else {
          speakRepeat = setTimeout(next, repeatEvery);
        }
      });
    };

    next();
  }

  function stopSpeakLoop() {
    if (speakTimer) {
      clearTimeout(speakTimer);
      speakTimer = null;
    }
    if (speakGuard) {
      clearTimeout(speakGuard);
      speakGuard = null;
    }
    if (speakRepeat) {
      clearTimeout(speakRepeat);
      speakRepeat = null;
    }
    try { window.speechSynthesis.cancel(); } catch (_) {}
  }

  // 称呼留空就退回「小朋友」，不要在语音里念出空字符串
  function callName(st) {
    const n = st && typeof st.childName === 'string' ? st.childName.trim() : '';
    return n || '小朋友';
  }

  // ---- 文案 --------------------------------------------------------------
  // 时间不同，说法不同：早上是"要准备出门"，傍晚是"吃完饭去洗澡"。
  // 时间段的划分和句子都放在 shared/rules.js，和后台同一份。
  function sceneMs(st) {
    const m = Number(st && st.endSceneMinutes);
    const min = Number.isFinite(m) && m > 0
      ? Math.min(30, Math.max(1, Math.round(m)))
      : DEFAULT_SCENE_MIN;
    return min * 60000;
  }

  function blockReasonOf(st) {
    if (!st) return 'quota';
    if (st.blockReason === 'night' || st.nightBlocked === true) return 'night';
    if (st.blockReason === 'emergency') return 'emergency';
    return 'quota';
  }

  function closeVoice(st) {
    const name = callName(st);
    if (RULES) return RULES.closeLines(new Date(), { name });
    // rules 没加载（旧缓存）时的兜底：宁可话糙，也不能没有声音
    return {
      hint: '刷牙洗澡后可以继续看',
      first: name + '，工作人员发现你看的时间已经太长了，现在开始关闭观看。刷牙洗澡后可以继续看。按一下这颗笑着的星星，自己关掉吧。',
      rest: name + '，刷牙洗澡后可以继续看。按一下星星，自己关掉吧。',
    };
  }

  function nightVoice(st) {
    const name = callName(st);
    if (RULES) return RULES.nightLines(new Date(), { name });
    return {
      hint: '去刷牙洗脸，早点睡觉吧',
      first: name + '，现在已经很晚了，工作人员把动画片都收起来了，今天不能再看了。去刷牙洗脸上床，明天早上再看。',
      rest: name + '，今天不能再看动画片了，去刷牙洗脸上床吧。',
    };
  }

  function quotaVoice(st) {
    const name = callName(st);
    if (RULES) return RULES.quotaLines(new Date(), { name });
    return {
      hint: '明天再看吧',
      first: name + '，今天的动画片已经看完了，不能再看了。今天先歇一歇，明天再看。',
      rest: name + '，今天的已经看完了，明天再看吧。',
    };
  }

  function goodbyeText(st) {
    if (RULES) return RULES.goodbyeLine(new Date(), { name: callName(st) });
    return callName(st) + '，拜拜，明天见。';
  }

  function emergencyVoice(st) {
    const name = callName(st);
    if (RULES) return RULES.emergencyLines(new Date(), { name });
    return {
      hint: '先让眼睛休息一下',
      first: name + '，已经暂停了，先让眼睛休息一下。',
      rest: name + '，已经暂停了，先休息一会儿吧。',
    };
  }

  // ---- 紧急暂停倒计时条 ---------------------------------------------------
  // 单独一个元素，不进 #cg-root：那个根节点是全屏的，挂上去会挡住播放器点击。
  let emergBar = null;
  let emergTick = null;

  function ensureEmergBar() {
    if (emergBar && document.contains(emergBar)) return emergBar;
    emergBar = document.createElement('div');
    emergBar.id = 'cg-emerg';
    emergBar.hidden = true;
    emergBar.innerHTML = '<span class="cg-emerg-dot"></span><span class="cg-emerg-text"></span>';
    (document.body || document.documentElement).appendChild(emergBar);
    return emergBar;
  }

  function showEmergencyBar(detail) {
    const seconds = Math.max(0, Math.round(Number(detail && detail.seconds) || 0));
    if (!seconds) return;
    const el = ensureEmergBar();
    const text = el.querySelector('.cg-emerg-text');
    if (!text) return;
    const until = Number(detail.until) || (Date.now() + seconds * 1000);
    el.hidden = false;

    const tick = () => {
      const left = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      text.textContent = left > 0 ? left + ' 秒后自动暂停' : '正在暂停…';
      if (left <= 0) stopEmergencyTick();
    };
    stopEmergencyTick();
    tick();
    emergTick = setInterval(tick, 500);
  }

  function stopEmergencyTick() {
    if (emergTick) {
      clearInterval(emergTick);
      emergTick = null;
    }
  }

  function hideEmergencyBar() {
    stopEmergencyTick();
    if (emergBar) emergBar.hidden = true;
  }

  // 夜间拦截不是永久的：到了早上这段拦截自己退场，不用家长来点。
  // 每 30 秒就地读一次 storage，不叫醒 service worker——这一夜可能要站很久。
  function startNightWake() {
    stopNightWake();
    nightWakeTimer = setInterval(async () => {
      const now = status;
      if (!now) return;

      let cfg = now;
      try {
        const raw = await chrome.storage.local.get(['settings', 'state']);
        if (raw && raw.settings) cfg = { ...now, ...raw.settings };
        if (raw && raw.state) {
          cfg.nightBypass = !!raw.state.nightBypass && raw.state.nightBypass === raw.state.date;
        }
      } catch (_) {
        // 读不到就按手里的旧状态算，宁可多站一会儿
      }

      // 家长已经放行 / 夜里被关掉了开关：收尾层自己退场
      if (cfg.nightBypass || cfg.nightBlockEnabled === false) {
        leaveNight();
        return;
      }
      if (RULES ? RULES.inNightWindow(new Date(), cfg) : false) return;
      leaveNight();
    }, 30000);
  }

  function leaveNight() {
    stopNightWake();
    stopSpeakLoop();
    emit('cg:night-over');
    hide();
  }

  function stopNightWake() {
    if (nightWakeTimer) {
      clearInterval(nightWakeTimer);
      nightWakeTimer = null;
    }
  }

  // ---- 三个角色 ----------------------------------------------------------
  // 一只熊站中间，兔子在左，小鸟在右。全部手绘 SVG，不用 emoji 当主视觉，
  // 因为 emoji 在不同系统上长得完全不一样，孩子看到的脸会变。
  const SCENE =
    '<svg viewBox="0 0 260 150" width="248" height="143" aria-hidden="true">' +
      '<ellipse cx="130" cy="143" rx="104" ry="6" fill="#000000" opacity="0.18"/>' +
      // 兔子
      '<ellipse cx="35" cy="58" rx="4.5" ry="14" fill="#fbf9f5" stroke="#e8e2d8" stroke-width="0.8"/>' +
      '<ellipse cx="49" cy="58" rx="4.5" ry="14" fill="#fbf9f5" stroke="#e8e2d8" stroke-width="0.8"/>' +
      '<ellipse cx="35" cy="58" rx="2" ry="9" fill="#f6d5d5"/>' +
      '<ellipse cx="49" cy="58" rx="2" ry="9" fill="#f6d5d5"/>' +
      '<ellipse cx="42" cy="112" rx="17" ry="16" fill="#fbf9f5" stroke="#e8e2d8" stroke-width="0.8"/>' +
      '<circle cx="42" cy="84" r="15" fill="#fbf9f5" stroke="#e8e2d8" stroke-width="0.8"/>' +
      '<circle cx="36.5" cy="82" r="2.6" fill="#4a3421"/>' +
      '<circle cx="47.5" cy="82" r="2.6" fill="#4a3421"/>' +
      '<circle cx="42" cy="88" r="2.2" fill="#f08a8a"/>' +
      '<circle cx="30" cy="89" r="4" fill="#f6b0b0" opacity="0.55"/>' +
      // 熊
      '<circle cx="104" cy="38" r="13" fill="#d9a86c"/>' +
      '<circle cx="156" cy="38" r="13" fill="#d9a86c"/>' +
      '<circle cx="104" cy="38" r="6.5" fill="#f2cfa6"/>' +
      '<circle cx="156" cy="38" r="6.5" fill="#f2cfa6"/>' +
      '<ellipse cx="112" cy="134" rx="13" ry="8" fill="#c99a5f"/>' +
      '<ellipse cx="148" cy="134" rx="13" ry="8" fill="#c99a5f"/>' +
      '<ellipse cx="130" cy="106" rx="36" ry="30" fill="#d9a86c"/>' +
      '<path d="M96 100 Q84 88 80 78" stroke="#d9a86c" stroke-width="9" fill="none" stroke-linecap="round"/>' +
      '<path d="M164 100 Q176 88 180 78" stroke="#d9a86c" stroke-width="9" fill="none" stroke-linecap="round"/>' +
      '<circle cx="130" cy="66" r="34" fill="#e8b877"/>' +
      '<circle cx="117" cy="62" r="5.5" fill="#4a3421"/>' +
      '<circle cx="143" cy="62" r="5.5" fill="#4a3421"/>' +
      '<circle cx="118.8" cy="60" r="1.9" fill="#ffffff"/>' +
      '<circle cx="144.8" cy="60" r="1.9" fill="#ffffff"/>' +
      '<ellipse cx="130" cy="76" rx="7" ry="5" fill="#4a3421"/>' +
      '<path d="M122 83 Q130 90 138 83" stroke="#4a3421" stroke-width="2.5" fill="none" stroke-linecap="round"/>' +
      '<circle cx="104" cy="76" r="6" fill="#f2a3a3" opacity="0.5"/>' +
      '<circle cx="156" cy="76" r="6" fill="#f2a3a3" opacity="0.5"/>' +
      // 小鸟
      '<path d="M206 106 L196 98 L198 110 Z" fill="#74b873"/>' +
      '<ellipse cx="218" cy="104" rx="14" ry="11" fill="#8bc98a"/>' +
      '<ellipse cx="213" cy="102" rx="7" ry="9" fill="#74b873"/>' +
      '<circle cx="227" cy="88" r="10" fill="#a8d9a6"/>' +
      '<circle cx="230.5" cy="86" r="2.4" fill="#2f4a2f"/>' +
      '<path d="M236 87 L243 89 L236 91 Z" fill="#ffb74d"/>' +
      '<line x1="216" y1="114" x2="216" y2="120" stroke="#ffb74d" stroke-width="2" stroke-linecap="round"/>' +
      '<line x1="221" y1="114" x2="221" y2="120" stroke="#ffb74d" stroke-width="2" stroke-linecap="round"/>' +
    '</svg>';

  // 一颗会笑的星星，就是那个按钮
  const STAR =
    '<svg viewBox="0 0 120 120" width="86" height="86" aria-hidden="true">' +
      '<path d="M60 14 L70.8 45.1 L103.7 45.8 L77.5 65.7 L87 97.2 L60 78.4 L33 97.2 L42.5 65.7 L16.3 45.8 L49.2 45.1 Z" ' +
        'fill="#ffd54f" stroke="#f9a825" stroke-width="2.5" stroke-linejoin="round"/>' +
      '<circle cx="50" cy="52" r="4" fill="#5d4037"/>' +
      '<circle cx="70" cy="52" r="4" fill="#5d4037"/>' +
      '<path d="M52 63 Q60 71 68 63" stroke="#5d4037" stroke-width="3" fill="none" stroke-linecap="round"/>' +
      '<circle cx="41" cy="62" r="5" fill="#ffab91" opacity="0.75"/>' +
      '<circle cx="79" cy="62" r="5" fill="#ffab91" opacity="0.75"/>' +
    '</svg>';

  // 告别时的小熊：一只眼睛弯成笑，一只手在挥
  const WAVE_BEAR =
    '<svg viewBox="0 0 120 130" width="132" height="143" aria-hidden="true">' +
      '<circle cx="38" cy="34" r="11" fill="#d9a86c"/>' +
      '<circle cx="82" cy="34" r="11" fill="#d9a86c"/>' +
      '<circle cx="38" cy="34" r="5.5" fill="#f2cfa6"/>' +
      '<circle cx="82" cy="34" r="5.5" fill="#f2cfa6"/>' +
      '<ellipse cx="60" cy="112" rx="26" ry="18" fill="#d9a86c"/>' +
      '<circle cx="60" cy="58" r="30" fill="#e8b877"/>' +
      '<path d="M46 54 Q50 49 54 54" stroke="#4a3421" stroke-width="2.8" fill="none" stroke-linecap="round"/>' +
      '<path d="M66 54 Q70 49 74 54" stroke="#4a3421" stroke-width="2.8" fill="none" stroke-linecap="round"/>' +
      '<ellipse cx="60" cy="68" rx="6" ry="4.5" fill="#4a3421"/>' +
      '<path d="M53 75 Q60 81 67 75" stroke="#4a3421" stroke-width="2.5" fill="none" stroke-linecap="round"/>' +
      '<circle cx="38" cy="68" r="5" fill="#f2a3a3" opacity="0.55"/>' +
      '<circle cx="82" cy="68" r="5" fill="#f2a3a3" opacity="0.55"/>' +
      '<g class="cg-wave-arm">' +
        '<path d="M86 92 Q98 82 102 66" stroke="#d9a86c" stroke-width="10" fill="none" stroke-linecap="round"/>' +
        '<circle cx="102" cy="64" r="7" fill="#e8b877"/>' +
      '</g>' +
    '</svg>';

  function build() {
    const el = document.createElement('div');
    el.id = 'cg-root';
    el.innerHTML =
      '<div class="cg-backdrop"></div>' +
      '<div class="cg-card">' +
        '<div class="cg-char">' + SCENE + '</div>' +
        '<div class="cg-title"></div>' +
        '<div class="cg-sub"></div>' +
        '<button class="cg-btn" type="button" aria-label="我自己关">' +
          '<span class="cg-btn-star">' + STAR + '</span>' +
        '</button>' +
        '<div class="cg-hint"></div>' +
      '</div>' +
      '<div class="cg-parent-zone"></div>' +
      '<div class="cg-sand" hidden>\u23F3</div>' +
      '<div class="cg-lock" hidden>' +
        '<div class="cg-lock-box">' +
          '<div class="cg-lock-title">家长验证</div>' +
          '<div class="cg-lock-q"></div>' +
          '<input class="cg-lock-input" type="password" autocomplete="off" spellcheck="false">' +
          '<div class="cg-lock-err"></div>' +
          '<div class="cg-lock-actions">' +
            '<button class="cg-lock-cancel" type="button">取消</button>' +
            '<button class="cg-lock-ok" type="button">确定</button>' +
          '</div>' +
        '</div>' +
      '</div>';
    return el;
  }

  function mount() {
    if (!root) return;
    let host = document.fullscreenElement || document.body;
    // 全屏元素如果是 video 本身，它不能有子节点，只能先退出全屏
    if (host && host.tagName === 'VIDEO') {
      try { document.exitFullscreen(); } catch (_) {}
      host = document.body;
    }
    if (root.parentNode !== host) host.appendChild(root);
  }

  function ensureRoot() {
    // 告别之后卡片内容被替换掉了，复用会拿到一个没有按钮的空壳，必须重建
    const stale = root && document.contains(root) && !root.querySelector('.cg-btn');
    if (!root || !document.contains(root) || stale) {
      if (root && root.parentNode) root.parentNode.removeChild(root);
      root = build();
      bindRootEvents();
    }
    mount();
    return root;
  }

  function q(sel) {
    return root ? root.querySelector(sel) : null;
  }

  function bindRootEvents() {
    const btn = q('.cg-btn');
    if (btn) btn.addEventListener('click', onSelfClose);

    const zone = q('.cg-parent-zone');
    if (zone) {
      const cancel = () => {
        if (parentPressTimer) {
          clearTimeout(parentPressTimer);
          parentPressTimer = null;
        }
      };
      zone.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        cancel();
        parentPressTimer = setTimeout(onParentLongPress, 3000);
      });
      zone.addEventListener('pointerup', cancel);
      zone.addEventListener('pointerleave', cancel);
      zone.addEventListener('pointercancel', cancel);
    }
  }

  // ---- 展示 --------------------------------------------------------------
  function showEnd(st) {
    // 深夜 / 紧急暂停不该出现"按星星换奖励"的收尾
    if (blockReasonOf(st) !== 'quota') {
      showBlocked(st);
      return;
    }
    hideEmergencyBar();
    status = st;
    claimed = false;
    stopNightWake();
    ensureRoot();

    const lines = closeVoice(st);
    const ms = sceneMs(st);

    q('.cg-title').textContent = '今天的动画片看完啦';
    q('.cg-sub').textContent = '工作人员发现你看的时间已经太长了';
    q('.cg-hint').textContent = '按一下星星自己关掉 · ' + lines.hint;
    q('.cg-btn').hidden = false;
    q('.cg-sand').hidden = true;

    requestAnimationFrame(() => root.classList.add('cg-in'));

    // 第一遍完整，后两遍短句，之后每分钟一遍，一直陪到画面结束
    if (st.voiceEnabled !== false) {
      speakLoop(lines, { fastTimes: 3, repeatEvery: REPEAT_EVERY_MS, until: Date.now() + ms });
    }

    if (autoTimer) clearTimeout(autoTimer);
    autoTimer = setTimeout(() => {
      if (!claimed) finish();
    }, ms);
  }

  function showBlocked(st) {
    status = st;
    claimed = true; // 拦截态不给星星
    stopNightWake();
    hideEmergencyBar();
    if (autoTimer) {
      clearTimeout(autoTimer);
      autoTimer = null;
    }
    ensureRoot();

    const reason = blockReasonOf(st);
    const night = reason === 'night';
    const emergency = reason === 'emergency';
    const lines = night ? nightVoice(st) : (emergency ? emergencyVoice(st) : quotaVoice(st));

    if (night) {
      q('.cg-title').textContent = '动画片睡觉了';
      q('.cg-sub').textContent = '现在已经很晚了，今天不能再看了';
      q('.cg-hint').textContent = '去刷牙洗脸，上床睡觉吧 · 明天早上再看';
    } else if (emergency) {
      q('.cg-title').textContent = '已经暂停啦';
      q('.cg-sub').textContent = '先让眼睛休息一下';
      q('.cg-hint').textContent = '想接着看，长按右下方找家长';
    } else {
      q('.cg-title').textContent = '今天的动画片已经看完了';
      q('.cg-sub').textContent = '看的时间已经够长啦';
      q('.cg-hint').textContent = '明天再看吧 · 今天先歇一歇';
    }
    q('.cg-btn').hidden = true;
    q('.cg-sand').hidden = true;

    requestAnimationFrame(() => root.classList.add('cg-in'));

    // 拦截层会一直罩着页面，语音只念一阵就停，别整晚唠叨
    if (st.voiceEnabled !== false) {
      speakLoop(lines, { fastTimes: 2, repeatEvery: 90000, until: Date.now() + sceneMs(st) });
    }

    if (night) startNightWake();
  }

  // 配额快用完时的片尾预告：只放一个小沙漏，不打断、不弹窗、不报时
  function showSand() {
    if (!root || claimed) return;
    const s = q('.cg-sand');
    if (s) s.hidden = false;
  }

  // ---- 结束 --------------------------------------------------------------
  async function onSelfClose() {
    if (claimed) return;
    claimed = true;
    stopSpeakLoop();
    if (autoTimer) {
      clearTimeout(autoTimer);
      autoTimer = null;
    }

    const card = q('.cg-card');
    if (card) card.classList.add('cg-happy');

    const btn = q('.cg-btn');
    if (btn) btn.hidden = true;

    q('.cg-title').textContent = '你自己关掉了';
    q('.cg-sub').textContent = '真棒';
    q('.cg-hint').textContent = '';

    burstStars();

    const r = await send({ type: 'CLAIM_STAR' });
    const sub = q('.cg-sub');
    if (r && typeof r.stars === 'number' && sub) {
      sub.textContent = '已经有 ' + r.stars + ' 颗星星了';
    }

    if (status && status.voiceEnabled !== false) {
      speak(callName(status) + '，你自己关掉了，真棒。');
    }

    setTimeout(() => blackout('拜拜'), AFTER_CLAIM_MS);
  }

  function finish() {
    if (claimed) return;
    claimed = true;
    stopSpeakLoop();
    stopNightWake();
    if (autoTimer) {
      clearTimeout(autoTimer);
      autoTimer = null;
    }
    const btn = q('.cg-btn');
    if (btn) btn.hidden = true;
    blackout('拜拜');
  }

  // 告别：小熊挥着手，说拜拜，然后画面彻底暗下去
  function blackout(msg) {
    stopSpeakLoop();
    const card = q('.cg-card');
    if (card) {
      card.classList.remove('cg-happy');
      card.innerHTML =
        '<div class="cg-bye-scene">' + WAVE_BEAR + '</div>' +
        '<div class="cg-bye">' + msg + '</div>';
    }
    if (root) root.classList.add('cg-black');

    speak(goodbyeText(status));

    // 挥手挥够 4 秒再淡出，留一点余味，不要瞬间变黑
    setTimeout(() => {
      if (root) root.classList.add('cg-faded');
    }, 4000);
  }

  function burstStars() {
    const card = q('.cg-card');
    if (!card) return;
    const glyphs = ['\u2B50', '\uD83D\uDC9B', '\u2B50', '\uD83D\uDC3E'];
    for (let i = 0; i < 10; i++) {
      const s = document.createElement('span');
      s.className = 'cg-fly';
      s.textContent = glyphs[i % glyphs.length];
      const ang = (Math.PI * 2 * i) / 10 - Math.PI / 2;
      const dist = 95 + Math.random() * 80;
      s.style.setProperty('--dx', Math.cos(ang) * dist + 'px');
      s.style.setProperty('--dy', Math.sin(ang) * dist + 'px');
      s.style.animationDelay = i * 32 + 'ms';
      card.appendChild(s);
      setTimeout(() => s.remove(), 1600);
    }
  }

  // ---- 家长入口 ----------------------------------------------------------
  // 长按 3 秒只是"敲门"，真正的门锁在下面这道验证上。
  // 没设密码/答案时直接放行，避免把家长自己锁在外面。
  async function onParentLongPress() {
    parentPressTimer = null;
    openLock();
  }

  async function getUnlockSettings() {
    try {
      const raw = await chrome.storage.local.get('settings');
      const s = raw.settings || {};
      return {
        mode: s.unlockMode || 'pin',
        pin: String(s.unlockPin || ''),
        question: String(s.unlockQuestion || ''),
        answer: String(s.unlockAnswer || ''),
      };
    } catch (_) {
      return { mode: 'pin', pin: '', question: '', answer: '' };
    }
  }

  async function doUnlock() {
    stopSpeakLoop();
    const reason = blockReasonOf(status);
    // 紧急暂停会落盘，解锁要先把它撤掉；额度真的用完了才顺带加时间。
    // 其他情况（额度用完 / 深夜）都得 EXTEND，否则解锁后会被立刻重新拦回去。
    if (reason === 'emergency') {
      await send({ type: 'EMERGENCY_CLEAR' });
      if (status && status.over) await send({ type: 'EXTEND' });
    } else {
      await send({ type: 'EXTEND' });
    }

    // 深夜被放行时不要只说"再看一会儿"，家长的话要跟场景对上
    if (reason === 'night') speak('好的，今晚再看一会儿，看完要去睡觉。');
    else speak('好的，继续看吧。');

    emit('cg:unblock');
    hide();
  }

  async function openLock() {
    const s = await getUnlockSettings();
    const lock = q('.cg-lock');
    if (!lock) return;

    // 没设凭据就别拦，否则家长自己也进不去
    if (s.mode === 'question' ? !s.answer : !s.pin) {
      doUnlock();
      return;
    }

    if (autoTimer) {
      clearTimeout(autoTimer);
      autoTimer = null;
    }

    const qEl = q('.cg-lock-q');
    const input = q('.cg-lock-input');
    const err = q('.cg-lock-err');
    const okBtn = q('.cg-lock-ok');
    const cancelBtn = q('.cg-lock-cancel');
    if (!qEl || !input || !err || !okBtn || !cancelBtn) return;

    lock.hidden = false;
    err.textContent = '';
    input.value = '';

    if (s.mode === 'question') {
      qEl.textContent = s.question || '请回答问题';
      input.type = 'text';
    } else {
      qEl.textContent = '请输入家长密码';
      input.type = 'password';
    }
    setTimeout(() => { try { input.focus(); } catch (_) {} }, 60);

    const check = async () => {
      const v = input.value.trim();
      const pass = s.mode === 'question'
        ? v === s.answer.trim()
        : v === s.pin;

      send({ type: 'LOG_UNLOCK', ok: pass, mode: s.mode });

      if (pass) {
        lock.hidden = true;
        doUnlock();
      } else {
        err.textContent = '不对，再试一次';
        input.value = '';
        try { input.focus(); } catch (_) {}
      }
    };

    okBtn.onclick = check;
    cancelBtn.onclick = () => { lock.hidden = true; };
    input.onkeydown = (e) => { if (e.key === 'Enter') check(); };
  }

  function hide() {
    // 家长中途解锁也会走这里：定时器、语音、夜间轮询必须一起收掉，
    // 否则 5 分钟后那个 autoTimer 还会在空气里说一句"拜拜"
    stopNightWake();
    stopSpeakLoop();
    hideEmergencyBar();
    if (autoTimer) {
      clearTimeout(autoTimer);
      autoTimer = null;
    }
    claimed = true;

    if (!root) return;
    root.classList.remove('cg-in');
    root.classList.remove('cg-black');
    root.classList.remove('cg-faded');
    const node = root;
    root = null;
    setTimeout(() => {
      if (node && node.parentNode) node.parentNode.removeChild(node);
    }, 700);
    emit('cg:release');
  }

  // ---- 事件接线 ----------------------------------------------------------
  window.addEventListener('cg:episode-ended', (e) => showEnd(e.detail || {}));
  window.addEventListener('cg:blocked', (e) => showBlocked(e.detail || {}));
  window.addEventListener('cg:final-stretch', () => showSand());
  // 家长从工具栏面板里改了配额，页面这边要自动放行，不然他得手动刷新
  window.addEventListener('cg:quota-restored', () => hide());
  // 紧急暂停：先给一段倒计时，到点由适配层硬停
  window.addEventListener('cg:emergency', (e) => showEmergencyBar(e.detail || {}));
  window.addEventListener('cg:emergency-cancel', () => hideEmergencyBar());

  document.addEventListener('fullscreenchange', mount);
  // 全屏状态可能是异步建立的，兜一下
  setInterval(() => { if (root) mount(); }, 1500);
})();
