// 用假播放器驱动 content/adapter.js，专门盯两件事：
//   1. 自动连播时集数有没有漏计（站点会先换源、或根本不发 ended）
//   2. 时间配额在“一集中间”到点时，会不会把剧情切断
//
// 这不是浏览器测试，但把站点真实的几种事件顺序都摆出来了：
//   ended 时 duration 已经变 NaN、只 timeupdate 不发 ended、
//   同一个 video 元素换集却不发 loadstart。
//
// 每个场景重新加载一次 adapter.js（清掉上一轮的状态和定时器），否则
// limitHit、watchedSeconds 会串场，测试结果没有意义。
//
// 运行：node test/adapter-episodes.test.js

const path = require('path');

// ---- 假 DOM --------------------------------------------------------------
const videos = [];
let moCallback = null;

class FakeVideo {
  constructor(duration) {
    this.duration = duration;
    this.currentTime = 0;
    this.paused = true;
    this.muted = false;
    this.ended = false;
    this.listeners = {};
  }
  addEventListener(type, fn) {
    (this.listeners[type] || (this.listeners[type] = [])).push(fn);
  }
  removeEventListener() {}
  dispatch(type) {
    (this.listeners[type] || []).slice().forEach((fn) => fn({ type, target: this }));
  }
  pause() { this.paused = true; }
  play() { this.paused = false; }
}

global.window = globalThis;
window.addEventListener = (type, fn) => {
  const l = window.__wListeners || (window.__wListeners = {});
  l[type] = (l[type] || []).concat(fn);
};
window.dispatchEvent = (e) => {
  const list = (window.__wListeners && window.__wListeners[e.type]) || [];
  list.slice().forEach((fn) => fn(e));
};
global.CustomEvent = class CustomEvent {
  constructor(type, opts) {
    this.type = type;
    this.detail = opts && opts.detail;
  }
};

global.document = {
  querySelectorAll: (sel) => (sel === 'video' ? videos.slice() : []),
  documentElement: {},
  fullscreenElement: null,
};

global.MutationObserver = class MutationObserver {
  constructor(cb) { moCallback = cb; }
  observe() {}
  disconnect() {}
};

global.location = { href: 'https://www.bilibili.com/video/BV1xx' };

// ---- 假后台 --------------------------------------------------------------
// 只实现 EPISODE_DONE / TICK / GET_STATUS 的语义，和 background.js 保持一致
let cfg = { episodes: 5, seconds: null };
const front = { episodes: 0, seconds: 0 };
let doneCount = 0;
let endedEmits = 0;
let blockedReasons = [];
let contentListener = null;

function status() {
  const epsOver = cfg.episodes !== null && front.episodes >= cfg.episodes;
  const secOver = cfg.seconds !== null && front.seconds >= cfg.seconds;
  const over = epsOver || secOver;
  const emerg = cfg.blocked === true;
  return {
    episodeLimit: cfg.episodes,
    secondLimit: cfg.seconds,
    episodesWatched: front.episodes,
    secondsWatched: front.seconds,
    over,
    blocked: over || emerg,
    blockReason: emerg ? 'emergency' : (over ? 'quota' : null),
    minEpisodeSec: 10,
    voiceEnabled: false,
    childName: '小朋友',
    endSceneMinutes: 5,
    waitEpisodeEnd: cfg.waitEpisodeEnd === true,
    nightBlockEnabled: false,
    nightStartHour: 23,
    nightEndHour: 6,
    nightBypass: false,
  };
}

global.chrome = {
  runtime: {
    sendMessage: (msg, cb) => {
      if (msg.type === 'GET_STATUS') return cb(status());
      if (msg.type === 'TICK') {
        front.seconds += msg.seconds;
        return cb(status());
      }
      if (msg.type === 'EPISODE_DONE') {
        // count=false 表示被配额切断，不计集数
        if (msg.count !== false) {
          doneCount++;
          if (cfg.episodes === null || front.episodes < cfg.episodes) front.episodes += 1;
        }
        return cb(status());
      }
      cb({ ok: true });
    },
    onMessage: { addListener: (fn) => { contentListener = fn; } },
  },
  storage: {
    local: { get: async () => ({}) },
    onChanged: { addListener: () => {} },
  },
};

// ---- 每个场景重载 adapter -------------------------------------------------
const adapterPath = require.resolve(path.resolve(__dirname, '..', 'content', 'adapter.js'));
const realSetInterval = global.setInterval;
let timers = [];

global.setInterval = (fn, ms) => {
  const h = realSetInterval(fn, ms);
  timers.push(h);
  return h;
};

function loadAdapter() {
  timers.forEach((h) => clearInterval(h));
  timers = [];
  window.__wListeners = {};
  videos.length = 0;
  window.__cgAdapterLoaded = false;
  delete require.cache[adapterPath];
  require(adapterPath);
  // 收尾事件：确认“只记了一集”不是“每集都弹了收尾层”
  window.addEventListener('cg:episode-ended', () => { endedEmits++; });
    window.addEventListener('cg:blocked', (e) => { blockedReasons.push(e.detail && e.detail.blockReason); });
}

// ---- 小工具 --------------------------------------------------------------
function tick(n) {
  let p = Promise.resolve();
  for (let i = 0; i < (n || 8); i++) p = p.then(() => new Promise((r) => setTimeout(r, 0)));
  return p;
}

function addVideo(duration) {
  const v = new FakeVideo(duration);
  videos.length = 0;
  videos.push(v);
  if (moCallback) moCallback();
  return v;
}

// 模拟连续播放，step 秒一次 timeupdate
function play(video, from, to, step) {
  video.paused = false;
  const s = step || 1;
  for (let t = from; t <= to + 1e-9; t += s) {
    video.currentTime = Math.min(t, video.duration);
    video.dispatch('timeupdate');
  }
}

async function start(conf, duration) {
  front.episodes = 0;
  front.seconds = 0;
  doneCount = 0;
  endedEmits = 0;
  blockedReasons = [];
  cfg = {
    episodes: conf.episodes === undefined ? 5 : conf.episodes,
    seconds: conf.seconds === undefined ? null : conf.seconds,
    waitEpisodeEnd: conf.waitEpisodeEnd === true,
    blocked: conf.blocked === true,
  };
  loadAdapter();
  await tick();
  return addVideo(duration);
}

let pass = 0;
let fail = 0;

function check(label, actual, expected) {
  const ok = actual === expected;
  if (ok) { pass++; console.log('  ok   ' + label); }
  else { fail++; console.log('  FAIL ' + label + '  期望 ' + expected + ' 实际 ' + actual); }
}

(async () => {
  console.log('\n1. 正常站点：ended 时 duration 还在');
  let v = await start({ episodes: 5 }, 420);
  play(v, 0, 419.5, 1);
  v.ended = true;
  v.dispatch('ended');
  await tick();
  check('记 1 集', doneCount, 1);

  console.log('\n2. 站点先换源再抛 ended（duration 已变 NaN）');
  v = await start({ episodes: 5 }, 420);
  play(v, 0, 410, 1);
  // 站点在 ended 里先把元素切走，我们这时才收到事件
  v.duration = NaN;
  v.currentTime = 0;
  v.ended = true;
  v.dispatch('ended');
  await tick();
  check('仍然记 1 集', doneCount, 1);

  console.log('\n3. 站点根本不发 ended，直接换下一集');
  v = await start({ episodes: 5 }, 420);
  play(v, 0, 419.6, 1);
  v.currentTime = 0;
  v.duration = 300;
  v.dispatch('emptied');
  v.dispatch('loadstart');
  await tick();
  check('按片尾记 1 集', doneCount, 1);

  console.log('\n4. 同一个 video 元素换集，却没发 loadstart/emptied');
  v = await start({ episodes: 5 }, 300);
  play(v, 0, 299.6, 1);
  v.ended = true;
  v.dispatch('ended');
  await tick();
  check('第一集计到', doneCount, 1);
  check('第一集没有弹收尾层', endedEmits, 0);

  // 只是把时间倒回开头，元素上没有任何切集事件
  v.ended = false;
  v.currentTime = 0.5;
  v.duration = 310;
  v.dispatch('timeupdate');
  play(v, 0.5, 309.6, 1);
  v.ended = true;
  v.dispatch('ended');
  await tick();
  check('第二集也计到', doneCount, 2);

  console.log('\n5. 时间配额在一集中间到点（默认：立刻暂停）');
  v = await start({ episodes: 5, seconds: 600 }, 1500);
  play(v, 0, 610, 1);
  await tick();
  check('立刻把视频按停', v.paused, true);
  check('同时静音，不漏声音', v.muted, true);
  check('中断的这一集不计数', doneCount, 0);
  check('弹了收尾层', endedEmits, 1);
  let snap0 = null;
  contentListener({ type: 'LIVE' }, {}, (r) => { snap0 = r; });
  check('不再是“等片尾”状态', snap0.waitingForEnd, false);

  console.log('\n5b. 打开开关后才等这一集播完');
  v = await start({ episodes: 5, seconds: 600, waitEpisodeEnd: true }, 1500);
  play(v, 0, 610, 1);
  await tick();
  check('没有把视频按停', v.paused, false);
  check('没记成一集（这集还没播完）', doneCount, 0);
  check('没弹收尾层', endedEmits, 0);

  let waiting = null;
  contentListener({ type: 'LIVE' }, {}, (r) => { waiting = r; });
  check('LIVE 标记在等片尾', waiting.waitingForEnd, true);
  check('还没拦截', waiting.blocked, false);

  v.ended = true;
  v.currentTime = 1500;
  v.dispatch('timeupdate');
  v.dispatch('ended');
  await tick();
  check('片尾收尾，记 1 集', doneCount, 1);
  check('片尾把视频按停', v.paused, true);

  console.log('\n6. 用户自己按集数限制：第 2 集播完就收');
  v = await start({ episodes: 2 }, 300);
  play(v, 0, 299.6, 1);
  v.ended = true;
  v.dispatch('ended');
  await tick();
  check('第 1 集放行', doneCount, 1);
  check('第 1 集没弹收尾层', endedEmits, 0);

  const v2 = addVideo(300);
  play(v2, 0, 299.6, 1);
  v2.ended = true;
  v2.dispatch('ended');
  await tick();
  check('第 2 集收尾', doneCount, 2);
  check('第 2 集弹了收尾层', endedEmits, 1);
  check('第 2 集播完按停', v2.paused, true);

  console.log('\n7. 广告 / 短视频不计数');
  v = await start({ episodes: 5 }, 8);
  play(v, 0, 7.9, 0.5);
  v.ended = true;
  v.dispatch('ended');
  await tick();
  check('8 秒的片子不算一集', doneCount, 0);

  console.log('\n8. 配额到了但剩下的部分太长（两小时的电影）');
  v = await start({ episodes: 5, seconds: 600 }, 7200);
  play(v, 0, 610, 1);
  await tick();
  check('当场收尾，不等两小时', doneCount, 0);
  check('按停', v.paused, true);

  console.log('\n9. 面板的实时快照（LIVE）');
  v = await start({ episodes: 5 }, 420);
  play(v, 0, 5, 1);
  await tick();
  let snap = null;
  contentListener({ type: 'LIVE' }, {}, (r) => { snap = r; });
  check('回报播放中', snap.playing, true);
  check('秒数含还没上报的零头', snap.watchedSeconds >= 4, true);
  v.paused = true;
  let snap2 = null;
  contentListener({ type: 'LIVE' }, {}, (r) => { snap2 = r; });
  check('暂停时 playing = false', snap2.playing, false);

  console.log('\n10. 关掉“等这集播完”：到点立刻切');
  v = await start({ episodes: 5, seconds: 600, waitEpisodeEnd: false }, 1500);
  play(v, 0, 610, 1);
  await tick();
  check('当场收尾', doneCount, 0);
  check('按停', v.paused, true);

  console.log('\n11. 紧急暂停：倒计时到点强制按下');
  v = await start({ episodes: 5, seconds: 99999 }, 1500);
  play(v, 0, 3, 1);
  v.paused = false;
  let armed = null;
  contentListener({ type: 'EMERGENCY', seconds: 1 }, {}, (r) => { armed = r; });
  check('安排成功', armed && armed.ok, true);
  await new Promise((r) => setTimeout(r, 200));
  check('倒计时期间还在播', v.paused, false);
  let live1 = null;
  contentListener({ type: 'LIVE' }, {}, (r) => { live1 = r; });
  check('LIVE 报告剩余秒数', live1.emergencyLeft >= 0 && live1.emergencyLeft <= 1, true);

  await new Promise((r) => setTimeout(r, 1100));
  check('到点按停', v.paused, true);
  check('同时静音', v.muted, true);
  check('走的是紧急拦截文案', blockedReasons[blockedReasons.length - 1], 'emergency');

  // 站点绕过 play()：直接把 paused 改回 false 再推进时间，也要被按回去
  v.paused = false;
  v.currentTime = 6;
  v.dispatch('timeupdate');
  check('时间推进会被立刻按回', v.paused, true);

  // 站点直接调 play()：拦截期间应该无效
  v.play();
  check('拦截期间 play() 无效', v.paused, true);

  // 站点换了一个新的播放器元素，同样要立刻按停
  const vNew = addVideo(300);
  vNew.paused = false;
  vNew.currentTime = 2;
  vNew.dispatch('timeupdate');
  check('新播放器也会被按停', vNew.paused, true);
  videos.push(v);   // 把原来那个放回列表，下面要验证解锁时两者都能解除静音

  // 家长长按解锁之后必须把静音还回去，否则页面会一直没声音
  window.dispatchEvent(new CustomEvent('cg:unblock', { detail: {} }));
  await tick();
  check('解锁后解除静音', v.muted, false);

  console.log('\n12. 紧急暂停可以撤销');
  v = await start({ episodes: 5, seconds: 99999 }, 1500);
  play(v, 0, 3, 1);
  v.paused = false;
  contentListener({ type: 'EMERGENCY', seconds: 1 }, {}, () => {});
  contentListener({ type: 'EMERGENCY_CANCEL' }, {}, () => {});
  await new Promise((r) => setTimeout(r, 1200));
  check('撤销后没有被按停', v.paused, false);
  check('没有被静音', v.muted, false);

  console.log('\n13. 刷新后仍处于紧急拦截');
  v = await start({ episodes: 5, blocked: true }, 300);
  await new Promise((r) => setTimeout(r, 600));
  check('启动即拦截', blockedReasons[0], 'emergency');
  check('新视频被按停', v.paused, true);
  check('新视频被静音', v.muted, true);
  v.ended = true;
  v.dispatch('ended');
  await tick();
  check('拦截期间播完也不计数', doneCount, 0);

  console.log('\n---------------------------');
  console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  process.exit(fail ? 1 : 0);
})();
