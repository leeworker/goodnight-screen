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
  const need = ['epsText', 'epsBar', 'timeText', 'timeBar', 'stars', 'tagBox'];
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

async function render() {
  const st = await send({ type: 'GET_STATUS' });

  if (st.error) {
    setText('epsText', '读取失败');
    setText('timeText', st.error);
    return;
  }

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

  const tag = $('tagBox');
  if (tag) tag.hidden = !st.pendingReaction;
}

document.querySelectorAll('.tag-btns button').forEach((btn) => {
  btn.addEventListener('click', async () => {
    await send({ type: 'TAG_REACTION', value: btn.dataset.v });
    toast('记下了');
    render();
  });
});

on('extend', 'click', async () => {
  await send({ type: 'EXTEND' });
  toast('加了 1 集 和 5 分钟');
  render();
});

on('reset', 'click', async () => {
  await send({ type: 'RESET_TODAY' });
  toast('今天的计数清零了');
  render();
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

  if (r.found && r.videos[0] && r.videos[0].duration > 0 && r.videos[0].duration < r.minEpisodeSec) {
    lines.push('');
    lines.push('注意：这个视频比「最短算一集」还短，播完不会计数。');
  }

  box.textContent = lines.join('\n');
});

render();
