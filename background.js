// 动画片守卫 —— 状态中枢
// 唯一的状态持有者：content script 通过消息读写，避免多标签页并发写坏数据。
// 配额是双约束：集数和时长哪个先到就收尾。任一项设成 0 表示该维度不限。
// 另有一条硬规则：夜间时段（默认 23:00–06:00）一律不许播，配额还有也不许。

/* global importScripts */
// service worker 是 classic 脚本，用 importScripts 拿共用规则；
// Node 测试里没有 importScripts，退回 require。
let RULES = null;
try {
  if (typeof importScripts === 'function') {
    importScripts('shared/rules.js');
    RULES = self.__cgRules;
  }
} catch (_) {
  RULES = null;
}
if (!RULES && typeof require === 'function') RULES = require('./shared/rules.js');

// 规则文件出问题（缓存、打包漏了）时不能让整个中枢抛异常：
// 夜间判定退回“不拦”，时刻值退回本地夹取——宁可少一条规则，也不能让扩展失联。
function clampHourSafe(v, fallback) {
  if (RULES && typeof RULES.clampHour === 'function') return RULES.clampHour(v, fallback);
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(23, Math.max(0, n));
}

function inNightWindowSafe(date, settings) {
  if (!RULES || typeof RULES.inNightWindow !== 'function') return false;
  return RULES.inNightWindow(date, settings);
}

const DEFAULTS = {
  settings: {
    maxEpisodes: 2,      // 每天最多几集，0 = 不限
    maxMinutes: 10,      // 每天最多几分钟，0 = 不限
    minEpisodeSec: 10,   // 短于这个时长的不算一集（滤掉广告、短视频）
    voiceEnabled: true,  // 语音播报
    childName: '小朋友',  // 语音里怎么称呼孩子，填「舟舟小朋友」这样完整的
    unlockMode: 'pin',   // 'pin' 数字密码 | 'question' 答题
    unlockPin: '',       // 空表示没设，长按直接放行（避免把人锁死）
    unlockQuestion: '',
    unlockAnswer: '',
    endSceneMinutes: 5,  // 收尾画面（含语音）循环多久，然后才真正熄屏
    waitEpisodeEnd: false, // 默认时间一到立刻暂停；开起来才等这一集播完
    nightBlockEnabled: true,  // 夜间时段一律不播，配额还有也不播
    nightStartHour: 23,  // 夜间从几点开始
    nightEndHour: 6,     // 夜间到几点结束（可跨午夜）
  },
  state: {
    date: '',
    episodesWatched: 0,
    secondsWatched: 0,
    bonusEpisodes: 0,    // 家长当天临时加的集数
    bonusSeconds: 0,     // 家长当天临时加的时间
    stars: 0,
    selfClosed: 0,
    pendingReaction: null,
    nightBypass: '',     // 等于今天的日期表示家长今晚已经放行过
    emergencyDate: '',   // 等于今天的日期表示家长按过紧急暂停，刷新也要保持停住
  },
};

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function clampInt(v, fallback, min, max) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// 设置只有一个入口，所有数值都在这里收口。
// 页面上的 input 能被手改成任何值，别指望 options.js 一定先跑过校验。
function normalizeSettings(raw) {
  const s = { ...DEFAULTS.settings, ...(raw || {}) };
  return {
    ...s,
    maxEpisodes: clampInt(s.maxEpisodes, 2, 0, 20),
    maxMinutes: clampInt(s.maxMinutes, 10, 0, 180),
    minEpisodeSec: clampInt(s.minEpisodeSec, 10, 10, 3600),
    endSceneMinutes: clampInt(s.endSceneMinutes, 5, 1, 30),
    waitEpisodeEnd: s.waitEpisodeEnd === true,
    nightBlockEnabled: s.nightBlockEnabled !== false,
    nightStartHour: clampHourSafe(s.nightStartHour, 23),
    nightEndHour: clampHourSafe(s.nightEndHour, 6),
    voiceEnabled: s.voiceEnabled !== false,
    childName: typeof s.childName === 'string' && s.childName.trim() ? s.childName.trim().slice(0, 12) : '小朋友',
    unlockMode: s.unlockMode === 'question' ? 'question' : 'pin',
    unlockPin: String(s.unlockPin || ''),
    unlockQuestion: String(s.unlockQuestion || ''),
    unlockAnswer: String(s.unlockAnswer || ''),
  };
}

async function loadStore() {
  const raw = await chrome.storage.local.get(null);
  const store = {
    settings: normalizeSettings(raw.settings),
    state: { ...DEFAULTS.state, ...(raw.state || {}) },
    log: Array.isArray(raw.log) ? raw.log : [],
  };

  const t = today();
  if (store.state.date !== t) {
    store.state.date = t;
    store.state.episodesWatched = 0;
    store.state.secondsWatched = 0;
    store.state.bonusEpisodes = 0;
    store.state.bonusSeconds = 0;
    store.state.pendingReaction = null;
    store.state.nightBypass = '';
    store.state.emergencyDate = '';
  }
  return store;
}

async function saveStore(store) {
  const st = statusOf(store);
  await chrome.storage.local.set({
    settings: store.settings,
    state: store.state,
    log: store.log.slice(-800),
    // gate 是给 content script 的快速闸门：页面刷新时直接读它，
    // 不用等 service worker 醒过来，刷新就绕不过去了。
    // night 单独留一份，content script 光看 blocked 分不清是额度用完还是深夜
    gate: { date: store.state.date, blocked: st.blocked, night: st.nightBlocked, ts: Date.now() },
  });
}

function limitsOf(store) {
  const s = store.settings;
  const st = store.state;
  return {
    episodes: s.maxEpisodes > 0 ? s.maxEpisodes + st.bonusEpisodes : null,
    seconds: s.maxMinutes > 0 ? s.maxMinutes * 60 + st.bonusSeconds : null,
  };
}

function nightStateOf(store) {
  const s = store.settings;
  const bypassed = !!store.state.nightBypass && store.state.nightBypass === today();
  return {
    enabled: s.nightBlockEnabled !== false,
    start: s.nightStartHour,
    end: s.nightEndHour,
    bypassed,
    // 到点后无论配额还剩多少都拦；家长今天长按解锁过就不再拦
    active: !bypassed && inNightWindowSafe(new Date(), {
      nightBlockEnabled: s.nightBlockEnabled,
      nightStartHour: s.nightStartHour,
      nightEndHour: s.nightEndHour,
    }),
  };
}

function statusOf(store) {
  const lim = limitsOf(store);
  const st = store.state;
  const night = nightStateOf(store);

  const episodesOver = lim.episodes !== null && st.episodesWatched >= lim.episodes;
  const secondsOver = lim.seconds !== null && st.secondsWatched >= lim.seconds;
  const over = episodesOver || secondsOver;
  // 紧急暂停是家长手动按的，落在当天：刷新页面也保持停住，直到家长解锁
  const emergencyBlocked = !!st.emergencyDate && st.emergencyDate === today();
  const blocked = over || night.active || emergencyBlocked;
  const blockReason = night.active ? 'night' : (emergencyBlocked ? 'emergency' : (over ? 'quota' : null));

  return {
    maxEpisodes: store.settings.maxEpisodes,
    maxMinutes: store.settings.maxMinutes,
    episodeLimit: lim.episodes,
    secondLimit: lim.seconds,
    episodesWatched: st.episodesWatched,
    secondsWatched: st.secondsWatched,
    remainingEpisodes: lim.episodes === null ? null : Math.max(0, lim.episodes - st.episodesWatched),
    remainingSeconds: lim.seconds === null ? null : Math.max(0, lim.seconds - st.secondsWatched),
    // over 只说配额，blocked 才是最终能不能播——收尾层要按这个分文案
    over,
    blocked,
    blockReason,
    emergencyBlocked,
    nightBlockEnabled: night.enabled,
    nightStartHour: night.start,
    nightEndHour: night.end,
    nightBlocked: night.active,
    nightBypass: night.bypassed,
    endSceneMinutes: store.settings.endSceneMinutes,
    waitEpisodeEnd: store.settings.waitEpisodeEnd,
    stars: st.stars,
    selfClosed: st.selfClosed,
    voiceEnabled: store.settings.voiceEnabled,
    childName: store.settings.childName,
    minEpisodeSec: store.settings.minEpisodeSec,
    pendingReaction: st.pendingReaction,
  };
}

async function handle(msg) {
  const store = await loadStore();

  switch (msg.type) {
    case 'GET_STATUS':
      return statusOf(store);

    // 播放中每隔几秒上报一次增量
    case 'TICK': {
      const sec = Number(msg.seconds) || 0;
      if (sec > 0 && sec < 60) {
        store.state.secondsWatched += sec;
      }
      await saveStore(store);
      return statusOf(store);
    }

    // 一集播完了。返回的 over 表示配额已经用尽，应该收尾。
    // count=false 表示这集是被配额从中间切断的：不计集数，但照样记一条、照样留打标。
    case 'EPISODE_DONE': {
      const count = msg.count !== false;
      if (count) {
        const lim = limitsOf(store);
        // 集数已经超了就不再累加，避免重复触发时数字虚高
        if (lim.episodes === null || store.state.episodesWatched < lim.episodes) {
          store.state.episodesWatched += 1;
        }
      }
      const after = statusOf(store);
      if (after.over) {
        store.state.pendingReaction = {
          ts: Date.now(),
          episodes: store.state.episodesWatched,
          seconds: store.state.secondsWatched,
        };
        // 顺手带回这份响应里，panel 拿到就能显示打标，不用再问一次
        after.pendingReaction = store.state.pendingReaction;
      }
      store.log.push({
        ts: Date.now(),
        type: count ? 'episode' : 'cut',
        episodes: store.state.episodesWatched,
        seconds: store.state.secondsWatched,
        over: after.over,
      });
      await saveStore(store);
      return after;
    }

    // 孩子自己按下了关闭键
    // 紧急暂停落盘：页面刷新后仍然停住
    case 'EMERGENCY_STOP': {
      store.state.emergencyDate = today();
      store.log.push({ ts: Date.now(), type: 'emergency-stop' });
      await saveStore(store);
      return statusOf(store);
    }

    case 'EMERGENCY_CLEAR': {
      store.state.emergencyDate = '';
      store.log.push({ ts: Date.now(), type: 'emergency-clear' });
      await saveStore(store);
      return statusOf(store);
    }

    // 孩子自己按下了关闭键
    case 'CLAIM_STAR': {
      store.state.stars += 1;
      store.state.selfClosed += 1;
      store.log.push({ ts: Date.now(), type: 'self-close', stars: store.state.stars });
      await saveStore(store);
      return { stars: store.state.stars };
    }

    // 家长临时解锁：同时加 1 集和 5 分钟，无论卡在哪个维度都能解开。
    // 深夜长按解锁的语义是"今晚我允许"，所以顺手把夜间拦截也放行到明天。
    case 'EXTEND': {
      const night = nightStateOf(store);
      store.state.bonusEpisodes += 1;
      store.state.bonusSeconds += 300;
      store.state.emergencyDate = '';   // 家长解锁 = 撤销紧急暂停
      if (night.active) store.state.nightBypass = today();
      store.log.push({
        ts: Date.now(),
        type: 'extend',
        bonusEpisodes: store.state.bonusEpisodes,
        bonusSeconds: store.state.bonusSeconds,
        nightBypass: !!night.active,
      });
      await saveStore(store);
      return statusOf(store);
    }

    // 家长一键打标
    case 'TAG_REACTION': {
      store.log.push({
        ts: Date.now(),
        type: 'reaction',
        value: msg.value, // self | fine | cried
        episodes: store.state.episodesWatched,
        seconds: store.state.secondsWatched,
      });
      store.state.pendingReaction = null;
      await saveStore(store);
      return { ok: true };
    }

    case 'UPDATE_SETTINGS': {
      store.settings = normalizeSettings({ ...store.settings, ...msg.settings });
      await saveStore(store);
      return { ok: true, settings: store.settings, status: statusOf(store) };
    }

    case 'GET_LOG':
      return { log: store.log.slice(-200).reverse() };

    // 记录解锁尝试，成功失败都记，方便回头看有没有被猜
    case 'LOG_UNLOCK': {
      store.log.push({
        ts: Date.now(),
        type: 'unlock',
        ok: !!msg.ok,
        mode: msg.mode || 'pin',
      });
      await saveStore(store);
      return { ok: true };
    }

    // 只清计数。家长今晚长按解锁拿到的放行是另一码事，不跟着一起撤回
    case 'RESET_TODAY': {
      store.state.episodesWatched = 0;
      store.state.secondsWatched = 0;
      store.state.bonusEpisodes = 0;
      store.state.bonusSeconds = 0;
      store.state.pendingReaction = null;
      store.state.emergencyDate = '';
      store.log.push({ ts: Date.now(), type: 'reset-today' });
      await saveStore(store);
      return statusOf(store);
    }

    default:
      return { error: 'unknown message' };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handle(msg)
    .then((r) => sendResponse(r))
    .catch((e) => sendResponse({ error: String(e && e.message ? e.message : e) }));
  return true; // 异步响应
});
