// 面板脚本。所有 DOM 访问都走下面这三个包装函数——
// 浏览器偶尔会拿旧的 html 配新的 js（或反过来），直接 getElementById().textContent 会整页崩掉。
// 这里宁可少显示一块，也不能弹一个红色报错给用户。

function $(id) { return document.getElementById(id); }

function setText(id, text) {
  const el = $(id);
  if (el) el.textContent = text;
  return !!el;
}

function setWidth(id, w) {
  const el = $(id);
  if (el) el.style.width = w;
  return !!el;
}

function on(id, evt, fn) {
  const el = $(id);
  if (el) el.addEventListener(evt, fn);
  return !!el;
}

function send(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (r) => resolve(r || {}));
  });
}

function toast(text) {
  const el = $('toast');
  if (!el) return;
  el.textContent = text;
  setTimeout(() => { el.textContent = ''; }, 1600);
}

function fmt(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  const m = Math.floor(s / 60);
  return m + ':' + String(s % 60).padStart(2, '0');
}

function pct(used, limit) {
  if (limit === null || limit === undefined || limit <= 0) return 0;
  return Math.min(100, Math.round((used / limit) * 100));
}

// 结构对不上时给一句人话，而不是让脚本抛异常
(function checkDom() {
  const need = ['epsText', 'epsBar', 'timeText', 'timeBar', 'stars', 'waiting', 'night', 'tagBox'];
  const missing = need.filter((id) => !$(id));
  if (!missing.length) return true;
  document.body.innerHTML =
    '<div style="padding:16px;font-size:12px;line-height:1.9;color:#4a4a4a;">' +
      '<b style="font-size:13px;">面板还是旧版本</b><br>' +
      '浏览器在用缓存里的旧页面。请到 <code>chrome://extensions</code> 点一下刷新按钮，' +
      '关掉这个面板再重新打开一次。' +
    '</div>';
  return false;
})();

function two(n) {
  return String(n).padStart(2, '0');
}

// ---- 实时数据 ------------------------------------------------------------
// 后台只在每 3 秒的 TICK 里落一次盘，光读状态会像卡住的秒表。
// 面板开着的时候每秒直接问页面要一次现场数据：那边连还没上报的零头都算好了。
let lastStatus = null;
let lastLive = null;
let liveTabId = null;
let liveFails = 0;
let liveTimer = null;

function effectiveStatus() {
  if (!lastStatus) return null;
  const st = { ...lastStatus };
  if (lastLive && lastLive.ok) {
    // 只往上取，不往下拉：另一标签页也在看时，后台的总数不能倒退
    const liveSec = Math.round(Number(lastLive.watchedSeconds) || 0);
    if (liveSec > st.secondsWatched) st.secondsWatched = liveSec;
    const liveEps = Number(lastLive.episodesWatched) || 0;
    if (liveEps > st.episodesWatched) st.episodesWatched = liveEps;
  }
  return st;
}

function paint() {
  const st = effectiveStatus();
  if (!st) return;

  const epsUnlimited = st.episodeLimit === null;
  setText('epsText', epsUnlimited
    ? '不限（已看 ' + st.episodesWatched + ' 集）'
    : st.episodesWatched + ' / ' + st.episodeLimit + ' 集');
  setWidth('epsBar', epsUnlimited ? '0%' : pct(st.episodesWatched, st.episodeLimit) + '%');

  const timeUnlimited = st.secondLimit === null;
  setText('timeText', timeUnlimited
    ? '不限（已看 ' + fmt(st.secondsWatched) + '）'
    : fmt(st.secondsWatched) + ' / ' + fmt(st.secondLimit));
  setWidth('timeBar', timeUnlimited ? '0%' : pct(st.secondsWatched, st.secondLimit) + '%');

  setText('stars', '星星 ' + st.stars + ' 颗 · 自己关掉 ' + st.selfClosed + ' 次');

  if (st.nightBlockEnabled === false) {
    setText('night', '夜间拦截 已关闭');
  } else {
    // 老版本后台可能没这两个字段，兜个默认值，别显示成 undefined:00
    const hs = typeof st.nightStartHour === 'number' ? st.nightStartHour : 23;
    const he = typeof st.nightEndHour === 'number' ? st.nightEndHour : 6;
    const span = two(hs) + ':00–' + two(he) + ':00';
    setText('night', '夜间拦截 ' + span + (st.nightBlocked ? ' · 现在生效中' : ''));
  }

  // 紧急暂停倒计时（页面那边算的剩余秒数）
  const emergNote = $('emergNote');
  const emergText = $('emergNoteText');
  const emergLeft = lastLive && lastLive.ok ? Math.max(0, Math.round(Number(lastLive.emergencyLeft) || 0)) : 0;
  if (emergNote) emergNote.hidden = emergLeft <= 0;
  if (emergText && emergLeft > 0) emergText.textContent = '紧急暂停将在 ' + emergLeft + ' 秒后生效';

  // 配额到点但还在等这一集播完：这句话能解释“为什么时间到了还没停”
  const waiting = $('waiting');
  if (waiting) {
    waiting.hidden = !(lastLive && lastLive.ok && lastLive.waitingForEnd === true);
  }

  const tag = $('tagBox');
  if (tag) tag.hidden = !st.pendingReaction;
}

async function refresh() {
  const st = await send({ type: 'GET_STATUS' });
  if (!st || st.error) {
    setText('epsText', '读取失败');
    setText('timeText', (st && st.error) || '后台没有响应');
    return;
  }

  // 计数被清零/重置时，上一份现场数据已经过期，丢掉，否则旧数字会被 max() 顶上去。
  // 阈值留 5 秒：现场值本来就比落盘值多出最多 3 秒还没上报的零头，不能用它判断“倒退”。
  if (lastLive) {
    const liveSec = Math.round(Number(lastLive.watchedSeconds) || 0);
    const liveEps = Number(lastLive.episodesWatched) || 0;
    if (st.secondsWatched + 5 < liveSec || st.episodesWatched < liveEps) lastLive = null;
  }

  lastStatus = st;
  paint();
}

function stopLive() {
  if (liveTimer) {
    clearInterval(liveTimer);
    liveTimer = null;
  }
}

async function pollLive() {
  if (liveTabId === null) return;
  try {
    const r = await chrome.tabs.sendMessage(liveTabId, { type: 'LIVE' });
    if (!r || !r.ok) {
      liveFails += 1;
      if (liveFails >= 3) stopLive();
      return;
    }
    liveFails = 0;
    lastLive = r;
    paint();
  } catch (_) {
    // 页面没注入 content script（不支持 / 没刷新）时就是这里，试三次就停
    liveFails += 1;
    if (liveFails >= 3) stopLive();
  }
}

async function startLive() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs && tabs[0];
    if (!tab || typeof tab.id !== 'number') return;
    liveTabId = tab.id;
    await pollLive();
    stopLive();
    liveTimer = setInterval(pollLive, 1000);
  } catch (_) {
    // 拿不到标签页就只靠 storage 变化刷新
  }
}

// 后台写状态（每 3 秒一次 TICK、打标、放宽额度）时跟着重读一次，
// 这样星星、夜间状态这些不常变的数字也不用重开面板
if (chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (!changes.state && !changes.gate) return;
    refresh();
  });
}

window.addEventListener('pagehide', stopLive);

document.querySelectorAll('.tag-btns button').forEach((btn) => {
  btn.addEventListener('click', async () => {
    await send({ type: 'TAG_REACTION', value: btn.dataset.v });
    toast('记下了');
    refresh();
  });
});

on('extend', 'click', async () => {
  const before = await send({ type: 'GET_STATUS' });
  await send({ type: 'EXTEND' });
  toast(before && before.nightBlocked
    ? '加了 1 集 和 5 分钟（今晚也放行）'
    : '加了 1 集 和 5 分钟');
  refresh();
});

on('reset', 'click', async () => {
  await send({ type: 'RESET_TODAY' });
  lastLive = null;
  toast('今天的计数清零了');
  refresh();
});

// ---- 紧急暂停 ------------------------------------------------------------
async function activeTabId() {
  if (liveTabId !== null) return liveTabId;
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs && tabs[0];
    return tab && typeof tab.id === 'number' ? tab.id : null;
  } catch (_) {
    return null;
  }
}

async function armEmergency(seconds) {
  const tabId = await activeTabId();
  if (tabId === null) {
    toast('拿不到当前标签页');
    return;
  }
  try {
    const r = await chrome.tabs.sendMessage(tabId, { type: 'EMERGENCY', seconds });
    if (r && r.ok) {
      if (liveTabId === null) liveTabId = tabId;
      toast(seconds + ' 秒后强制暂停');
      pollLive();
    } else {
      toast('页面没有响应，先按 F5 刷新');
    }
  } catch (_) {
    toast('这个页面没注入守卫，先按 F5 刷新');
  }
}

on('emerg30', 'click', () => armEmergency(30));
on('emerg60', 'click', () => armEmergency(60));

on('emergCancel', 'click', async () => {
  const tabId = await activeTabId();
  if (tabId === null) return;
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'EMERGENCY_CANCEL' });
  } catch (_) {}
  lastLive = null;
  toast('已取消紧急暂停');
  pollLive();
});

on('opts', 'click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

on('diag', 'click', async () => {
  const box = $('diagBox');
  if (!box) return;
  box.hidden = false;
  box.textContent = '检查中…';

  let tab;
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    tab = tabs && tabs[0];
  } catch (e) {
    box.textContent = '拿不到当前标签页：' + e.message;
    return;
  }
  if (!tab) {
    box.textContent = '拿不到当前标签页。';
    return;
  }

  let r;
  try {
    r = await chrome.tabs.sendMessage(tab.id, { type: 'DIAG' });
  } catch (e) {
    box.textContent =
      '这个页面没有响应。\n\n' +
      '说明守卫没注入进去，通常是下面三种情况：\n' +
      '1. 页面不是 B站 / YouTube\n' +
      '2. 装完扩展后页面没刷新过（按 F5）\n' +
      '3. 扩展本身没加载成功（去 chrome://extensions 看有没有红字报错）';
    return;
  }

  if (!r) {
    box.textContent = '页面没有返回数据。';
    return;
  }

  const lines = [];
  lines.push('注入：正常');
  lines.push('地址：' + r.href);
  lines.push('找到视频：' + r.found + ' 个');

  if (!r.found) {
    lines.push('');
    lines.push('一个 video 元素都没找到。可能是：');
    lines.push('· 视频还没开始播（点一下播放再试）');
    lines.push('· 播放器在 iframe 里，当前只注入了顶层');
  } else {
    r.videos.forEach((v, i) => {
      const state = v.paused ? '已暂停' : '播放中';
      const flag = v.counted ? ' 已计过数' : '';
      const shadow = v.hidden ? ' [shadow]' : '';
      lines.push('  #' + (i + 1) + ' 时长 ' + v.duration + 's · 已播 ' + v.currentTime + 's · ' + state + flag + shadow);
    });
  }

  lines.push('');
  lines.push('已看：' + r.episodesWatched + ' 集 / ' + fmt(r.watchedSeconds));
  lines.push('上限：' + (r.episodeLimit === null ? '不限' : r.episodeLimit + ' 集') +
    ' / ' + (r.secondLimit === null ? '不限' : fmt(r.secondLimit)));
  lines.push('当前状态：' + (r.blocked ? '拦截中' : r.limitHit ? '等待收尾' : '正常监听'));
  if (r.night) {
    lines.push('夜间拦截：' + (r.night.enabled ? '开启' : '关闭') +
      '（' + r.night.start + ':00–' + r.night.end + ':00）' +
      (r.night.bypass ? ' · 家长今晚已放行' : r.nightBlocked ? ' · 生效中' : ''));
  }

  if (r.found && r.videos[0] && r.videos[0].duration > 0 && r.videos[0].duration < r.minEpisodeSec) {
    lines.push('');
    lines.push('注意：这个视频比「最短算一集」还短，播完不会计数。');
  }

  box.textContent = lines.join('\n');
});

refresh();
startLive();
