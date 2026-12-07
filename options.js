function send(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (r) => resolve(r || {}));
  });
}

const REACTION = { self: '自己关的', fine: '没事', cried: '哭了' };

function fmtTime(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getMonth() + 1) + '/' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function fmtSec(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  const m = Math.floor(s / 60);
  return m + ':' + String(s % 60).padStart(2, '0');
}

function describe(item) {
  switch (item.type) {
    case 'episode':
      return '看完一集（今天 ' + item.episodes + ' 集 / ' + fmtSec(item.seconds) + '）';
    case 'cut':
      return '被配额切断（今天 ' + item.episodes + ' 集 / ' + fmtSec(item.seconds) + '）';
    case 'emergency-stop':
      return '紧急暂停（强制停下）';
    case 'emergency-clear':
      return '撤销紧急暂停';
    case 'self-close':
      return '孩子自己关掉了，星星 ' + item.stars;
    case 'extend':
      return '家长放宽了配额（+1 集 / +5 分钟）';
    case 'reaction':
      return '打标：' + (REACTION[item.value] || item.value);
    case 'reset-today':
      return '重置了今天的计数';
    default:
      return item.type;
  }
}

async function renderLog() {
  const r = await send({ type: 'GET_LOG' });
  const box = document.getElementById('log');
  if (!r.log || !r.log.length) {
    box.textContent = '还没有记录。';
    return;
  }
  box.innerHTML = '';
  r.log.forEach((item) => {
    const row = document.createElement('div');
    const t = document.createElement('span');
    t.className = 't';
    t.textContent = fmtTime(item.ts);
    const d = document.createElement('span');
    d.textContent = describe(item);
    row.appendChild(t);
    row.appendChild(d);
    box.appendChild(row);
  });
}

function syncUnlockRows() {
  const mode = (document.getElementById('unlockMode') || {}).value || 'pin';
  const pinRow = document.getElementById('pinRow');
  const qRow = document.getElementById('questionRow');
  if (pinRow) pinRow.hidden = mode !== 'pin';
  if (qRow) qRow.hidden = mode !== 'question';
}

// 夜间开关关掉时，把起止时刻置灰：值还留着，下次打开还是原来那一段
function syncNightRows() {
  const on = document.getElementById('nightOn');
  const enabled = !on || on.checked;
  ['nightStart', 'nightEnd'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.disabled = !enabled;
  });
}

async function load() {
  const st = await send({ type: 'GET_STATUS' });
  if (st.error) return;
  // 用生效值而不是 storage 原值，否则没保存过时会显示成写死的默认数
  const a = document.getElementById('maxEpisodes');
  const b = document.getElementById('maxMinutes');
  const c = document.getElementById('minsec');
  const d = document.getElementById('voice');
  const nm = document.getElementById('childName');
  const es = document.getElementById('endScene');
  const we = document.getElementById('waitEnd');
  const nightOn = document.getElementById('nightOn');
  const ns = document.getElementById('nightStart');
  const ne = document.getElementById('nightEnd');
  if (a) a.value = st.maxEpisodes;
  if (b) b.value = st.maxMinutes;
  if (c) c.value = st.minEpisodeSec || 10;
  if (d) d.checked = st.voiceEnabled !== false;
  if (nm) nm.value = st.childName || '小朋友';
  if (es) es.value = st.endSceneMinutes || 5;
  if (we) we.checked = st.waitEpisodeEnd === true;
  if (nightOn) nightOn.checked = st.nightBlockEnabled !== false;
  if (ns) ns.value = typeof st.nightStartHour === 'number' ? st.nightStartHour : 23;
  if (ne) ne.value = typeof st.nightEndHour === 'number' ? st.nightEndHour : 6;

  // 解锁凭据直接读 storage，不让它在消息里来回传
  const raw = await chrome.storage.local.get('settings');
  const s = raw.settings || {};
  const m = document.getElementById('unlockMode');
  const pin = document.getElementById('unlockPin');
  const qq = document.getElementById('unlockQuestion');
  const aa = document.getElementById('unlockAnswer');
  if (m) m.value = s.unlockMode || 'pin';
  if (pin) pin.value = s.unlockPin || '';
  if (qq) qq.value = s.unlockQuestion || '';
  if (aa) aa.value = s.unlockAnswer || '';
  syncUnlockRows();
  syncNightRows();
}

const modeEl = document.getElementById('unlockMode');
if (modeEl) modeEl.addEventListener('change', syncUnlockRows);

const nightOnEl = document.getElementById('nightOn');
if (nightOnEl) nightOnEl.addEventListener('change', syncNightRows);

document.getElementById('save').addEventListener('click', async () => {
  const num = (id, fallback) => {
    const el = document.getElementById(id);
    return el ? Number(el.value) : fallback;
  };
  const val = (id) => {
    const el = document.getElementById(id);
    return el ? el.value.trim() : '';
  };

  const maxEpisodes = Math.max(0, Math.min(20, Math.round(num('maxEpisodes', 2) || 0)));
  const maxMinutes = Math.max(0, Math.min(180, Math.round(num('maxMinutes', 10) || 0)));
  const minEpisodeSec = Math.max(10, Math.min(3600, num('minsec', 10) || 10));
  const endSceneMinutes = Math.max(1, Math.min(30, Math.round(num('endScene', 5) || 5)));
  const voiceEl = document.getElementById('voice');
  const voiceEnabled = voiceEl ? voiceEl.checked : true;

  const waitEl = document.getElementById('waitEnd');
  const waitEpisodeEnd = waitEl ? waitEl.checked : false;

  const nightEl = document.getElementById('nightOn');
  const nightBlockEnabled = nightEl ? nightEl.checked : true;
  const nightStartHour = Math.max(0, Math.min(23, Math.round(num('nightStart', 23) || 0)));
  const nightEndHour = Math.max(0, Math.min(23, Math.round(num('nightEnd', 6) || 0)));

  const childName = val('childName') || '小朋友';

  const unlockMode = val('unlockMode') || 'pin';
  const unlockPin = val('unlockPin');
  const unlockQuestion = val('unlockQuestion');
  const unlockAnswer = val('unlockAnswer');

  const el = document.getElementById('toast');

  if (maxEpisodes === 0 && maxMinutes === 0) {
    el.style.color = '#e57373';
    el.textContent = '两个都设 0 等于完全不管，至少留一个';
    setTimeout(() => { el.textContent = ''; el.style.color = ''; }, 2600);
    return;
  }

  if (nightBlockEnabled && nightStartHour === nightEndHour) {
    el.style.color = '#e57373';
    el.textContent = '夜间的开始和结束不能是同一点（相同等于不拦）';
    setTimeout(() => { el.textContent = ''; el.style.color = ''; }, 2600);
    return;
  }

  if (unlockMode === 'pin' && unlockPin && !/^\d{4,8}$/.test(unlockPin)) {
    el.style.color = '#e57373';
    el.textContent = '密码请用 4-8 位数字';
    setTimeout(() => { el.textContent = ''; el.style.color = ''; }, 2600);
    return;
  }

  if (unlockMode === 'question' && unlockQuestion && !unlockAnswer) {
    el.style.color = '#e57373';
    el.textContent = '设了问题就得填答案';
    setTimeout(() => { el.textContent = ''; el.style.color = ''; }, 2600);
    return;
  }

  await send({
    type: 'UPDATE_SETTINGS',
    settings: {
      maxEpisodes, maxMinutes, minEpisodeSec, voiceEnabled, childName,
      endSceneMinutes, waitEpisodeEnd, nightBlockEnabled, nightStartHour, nightEndHour,
      unlockMode, unlockPin, unlockQuestion, unlockAnswer,
    },
  });

  el.style.color = '';
  el.textContent = unlockPin || unlockAnswer ? '已保存，下次解锁需要验证' : '已保存（未设验证，长按直接解锁）';
  setTimeout(() => { el.textContent = ''; }, 2600);
});

load();
renderLog();
