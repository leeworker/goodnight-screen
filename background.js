// 动画片守卫 —— 状态中枢
// 唯一的状态持有者：content script 通过消息读写，避免多标签页并发写坏数据。
// 配额是双约束：集数和时长哪个先到就收尾。任一项设成 0 表示该维度不限。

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
  },
};

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

async function loadStore() {
  const raw = await chrome.storage.local.get(null);
  const store = {
    settings: { ...DEFAULTS.settings, ...(raw.settings || {}) },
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
    gate: { date: store.state.date, blocked: st.over, ts: Date.now() },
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

function statusOf(store) {
  const lim = limitsOf(store);
  const st = store.state;

  const episodesOver = lim.episodes !== null && st.episodesWatched >= lim.episodes;
  const secondsOver = lim.seconds !== null && st.secondsWatched >= lim.seconds;

  return {
    maxEpisodes: store.settings.maxEpisodes,
    maxMinutes: store.settings.maxMinutes,
    episodeLimit: lim.episodes,
    secondLimit: lim.seconds,
    episodesWatched: st.episodesWatched,
    secondsWatched: st.secondsWatched,
    remainingEpisodes: lim.episodes === null ? null : Math.max(0, lim.episodes - st.episodesWatched),
    remainingSeconds: lim.seconds === null ? null : Math.max(0, lim.seconds - st.secondsWatched),
    over: episodesOver || secondsOver,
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
    case 'EPISODE_DONE': {
      const lim = limitsOf(store);
      // 集数已经超了就不再累加，避免重复触发时数字虚高
      if (lim.episodes === null || store.state.episodesWatched < lim.episodes) {
        store.state.episodesWatched += 1;
      }
      const after = statusOf(store);
      if (after.over) {
        store.state.pendingReaction = {
          ts: Date.now(),
          episodes: store.state.episodesWatched,
          seconds: store.state.secondsWatched,
        };
      }
      store.log.push({
        ts: Date.now(),
        type: 'episode',
        episodes: store.state.episodesWatched,
        seconds: store.state.secondsWatched,
        over: after.over,
      });
      await saveStore(store);
      return after;
    }

    // 孩子自己按下了关闭键
    case 'CLAIM_STAR': {
      store.state.stars += 1;
      store.state.selfClosed += 1;
      store.log.push({ ts: Date.now(), type: 'self-close', stars: store.state.stars });
      await saveStore(store);
      return { stars: store.state.stars };
    }

    // 家长临时解锁：同时加 1 集和 5 分钟，无论卡在哪个维度都能解开
    case 'EXTEND': {
      store.state.bonusEpisodes += 1;
      store.state.bonusSeconds += 300;
      store.log.push({
        ts: Date.now(),
        type: 'extend',
        bonusEpisodes: store.state.bonusEpisodes,
        bonusSeconds: store.state.bonusSeconds,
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
      store.settings = { ...store.settings, ...msg.settings };
      await saveStore(store);
      return { ok: true, settings: store.settings };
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

    case 'RESET_TODAY': {
      store.state.episodesWatched = 0;
      store.state.secondsWatched = 0;
      store.state.bonusEpisodes = 0;
      store.state.bonusSeconds = 0;
      store.state.pendingReaction = null;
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
