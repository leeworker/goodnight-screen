// 用 mock 的 chrome API 直接驱动 background.js，验证双配额状态机的真实行为
const path = require('path');

// 夜间拦截跟“现在几点”绑在一起，测试不把时钟钉住就只能在晚上跑。
// 这里换掉全局 Date，只影响 background.js 内部的 new Date()。
const RealDate = Date;
let NOW = new RealDate('2026-12-07T22:00:00');
class FakeDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(NOW.getTime());
    else super(...args);
  }
  static now() { return NOW.getTime(); }
}
globalThis.Date = FakeDate;

function at(iso) {
  NOW = new RealDate(iso);
}

let store = {};
let listener = null;

globalThis.chrome = {
  storage: {
    local: {
      get: async (keys) => {
        if (keys === null || keys === undefined) return JSON.parse(JSON.stringify(store));
        if (typeof keys === 'string') return keys in store ? { [keys]: store[keys] } : {};
        const out = {};
        for (const k of keys) if (k in store) out[k] = store[k];
        return out;
      },
      set: async (obj) => { Object.assign(store, JSON.parse(JSON.stringify(obj))); },
    },
  },
  runtime: {
    onMessage: { addListener: (fn) => { listener = fn; } },
  },
};

require(path.resolve(__dirname, '..', 'background.js'));

function call(msg) {
  return new Promise((resolve) => listener(msg, {}, resolve));
}

let pass = 0;
let fail = 0;

function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass++; console.log('  ok   ' + label); }
  else { fail++; console.log('  FAIL ' + label + '  期望 ' + JSON.stringify(expected) + ' 实际 ' + JSON.stringify(actual)); }
}

async function setup(settings) {
  await call({ type: 'RESET_TODAY' });
  await call({ type: 'UPDATE_SETTINGS', settings });
}

(async () => {
  console.log('\nA. 默认：2 集 / 10 分钟');
  await setup({ maxEpisodes: 2, maxMinutes: 10 });
  let st = await call({ type: 'GET_STATUS' });
  check('集数上限 2', st.episodeLimit, 2);
  check('时长上限 600 秒', st.secondLimit, 600);
  check('未超限', st.over, false);

  console.log('\nB. 集数先到：1 集 / 10 分钟');
  await setup({ maxEpisodes: 1, maxMinutes: 10 });
  let r = await call({ type: 'EPISODE_DONE' });
  check('播完 1 集就收尾', r.over, true);
  check('剩余集数 0', r.remainingEpisodes, 0);
  check('剩余时长还有 600', r.remainingSeconds, 600);

  console.log('\nC. 时长先到：5 集 / 1 分钟');
  await setup({ maxEpisodes: 5, maxMinutes: 1 });
  r = await call({ type: 'TICK', seconds: 40 });
  check('40 秒还没到', r.over, false);
  r = await call({ type: 'TICK', seconds: 20 });
  check('60 秒到点', r.over, true);
  check('剩余时长 0', r.remainingSeconds, 0);
  check('集数还剩 5', r.remainingEpisodes, 5);

  console.log('\nD. 只限时长（集数设 0）');
  await setup({ maxEpisodes: 0, maxMinutes: 10 });
  st = await call({ type: 'GET_STATUS' });
  check('集数不限', st.episodeLimit, null);
  check('剩余集数为 null', st.remainingEpisodes, null);
  for (let i = 0; i < 8; i++) r = await call({ type: 'EPISODE_DONE' });
  check('看 8 集也不收尾', r.over, false);
  check('集数照常累计', r.episodesWatched, 8);

  console.log('\nE. 只限集数（时长设 0）');
  await setup({ maxEpisodes: 2, maxMinutes: 0 });
  st = await call({ type: 'GET_STATUS' });
  check('时长不限', st.secondLimit, null);
  r = await call({ type: 'TICK', seconds: 50 });
  check('随便看多久都不因时长收尾', r.over, false);
  r = await call({ type: 'EPISODE_DONE' });
  check('第 1 集放行', r.over, false);
  r = await call({ type: 'EPISODE_DONE' });
  check('第 2 集收尾', r.over, true);

  console.log('\nF. 超限后重复触发不虚高');
  r = await call({ type: 'EPISODE_DONE' });
  check('集数停在 2', r.episodesWatched, 2);
  r = await call({ type: 'EPISODE_DONE' });
  check('仍然停在 2', r.episodesWatched, 2);

  console.log('\nG. 家长放宽后解除');
  await setup({ maxEpisodes: 2, maxMinutes: 10 });
  await call({ type: 'EPISODE_DONE' });
  await call({ type: 'EPISODE_DONE' });
  r = await call({ type: 'EXTEND' });
  check('解除超限', r.over, false);
  check('集数上限 +1', r.episodeLimit, 3);
  check('时长上限 +300 秒', r.secondLimit, 900);

  console.log('\nH. 打标');
  await setup({ maxEpisodes: 1, maxMinutes: 10 });
  await call({ type: 'EPISODE_DONE' });
  st = await call({ type: 'GET_STATUS' });
  check('收尾后有待打标', !!st.pendingReaction, true);
  r = await call({ type: 'TAG_REACTION', value: 'cried' });
  check('打标成功', r.ok, true);
  st = await call({ type: 'GET_STATUS' });
  check('打标后清空', st.pendingReaction, null);

  console.log('\nI. 日切：计数归零，星星和设置保留');
  store.state.date = '2000-01-01';
  st = await call({ type: 'GET_STATUS' });
  check('集数归零', st.episodesWatched, 0);
  check('时长归零', st.secondsWatched, 0);
  check('未超限', st.over, false);
  check('设置保留', st.maxEpisodes, 1);

  console.log('\nJ. 日志有记录');
  const log = await call({ type: 'GET_LOG' });
  check('日志非空', log.log.length > 0, true);

  console.log('\nK. 刷新用的本地闸门');
  await setup({ maxEpisodes: 1, maxMinutes: 10 });
  await call({ type: 'EPISODE_DONE' });
  check('闸门记为已拦截', store.gate && store.gate.blocked, true);
  check('闸门带日期', typeof (store.gate || {}).date === 'string', true);
  await call({ type: 'RESET_TODAY' });
  check('重置后闸门打开', store.gate.blocked, false);
  await call({ type: 'EPISODE_DONE' });
  await call({ type: 'EXTEND' });
  check('放宽后闸门打开', store.gate.blocked, false);

  console.log('\nL. 夜间拦截默认开（23:00–06:00）');
  at('2026-12-07T22:59:00');
  await setup({ maxEpisodes: 2, maxMinutes: 10 });
  st = await call({ type: 'GET_STATUS' });
  check('22:59 不拦', st.nightBlocked, false);
  check('blockReason 为空', st.blockReason, null);
  check('blocked 为 false', st.blocked, false);
  check('收尾默认 5 分钟', st.endSceneMinutes, 5);

  at('2026-12-07T23:00:00');
  st = await call({ type: 'GET_STATUS' });
  check('23:00 开始拦', st.nightBlocked, true);
  check('原因是 night', st.blockReason, 'night');
  check('blocked 为 true', st.blocked, true);
  check('配额其实还没用完', st.over, false);

  console.log('\nM. 家长深夜长按解锁：今晚放行');
  r = await call({ type: 'EXTEND' });
  check('夜间放行', r.nightBlocked, false);
  check('不再拦截', r.blocked, false);
  check('放行标记落库', r.nightBypass, true);
  st = await call({ type: 'GET_STATUS' });
  check('重新读状态仍放行', st.nightBlocked, false);
  await call({ type: 'RESET_TODAY' });
  st = await call({ type: 'GET_STATUS' });
  check('重置今天不撤销当晚放行', st.nightBlocked, false);
  check('放行标记仍在', st.nightBypass, true);

  console.log('\nN. 到了早上自动解除，计数日切');
  at('2026-12-08T05:59:00');
  st = await call({ type: 'GET_STATUS' });
  check('05:59 还在拦', st.nightBlocked, true);
  at('2026-12-08T06:00:00');
  st = await call({ type: 'GET_STATUS' });
  check('06:00 放行', st.nightBlocked, false);
  check('跨天后计数归零', st.episodesWatched, 0);
  check('放行标记随日切清掉', st.nightBypass, false);

  console.log('\nO. 关掉夜间拦截 / 自定义时段');
  at('2026-12-08T23:30:00');
  await call({ type: 'UPDATE_SETTINGS', settings: { nightBlockEnabled: false } });
  st = await call({ type: 'GET_STATUS' });
  check('开关关掉就不拦', st.nightBlocked, false);

  await call({ type: 'UPDATE_SETTINGS', settings: { nightBlockEnabled: true, nightStartHour: 22, nightEndHour: 7 } });
  st = await call({ type: 'GET_STATUS' });
  check('22 点开始拦', st.nightBlocked, true);
  at('2026-12-08T21:59:00');
  st = await call({ type: 'GET_STATUS' });
  check('21:59 还没到', st.nightBlocked, false);

  console.log('\nP. 时刻值乱填会被夹住');
  at('2026-12-08T23:30:00');
  await call({ type: 'UPDATE_SETTINGS', settings: { nightStartHour: 99, nightEndHour: -3 } });
  st = await call({ type: 'GET_STATUS' });
  check('开始夹到 23', st.nightStartHour, 23);
  check('结束夹到 0', st.nightEndHour, 0);
  check('23 到 0 仍是跨午夜窗口', st.nightBlocked, true);

  console.log('\nQ. 闸门带夜间标记');
  at('2026-12-08T23:10:00');
  await call({ type: 'UPDATE_SETTINGS', settings: { nightStartHour: 23, nightEndHour: 6 } });
  await call({ type: 'TICK', seconds: 5 });
  check('闸门夜间为真', store.gate.night, true);
  at('2026-12-09T10:00:00');
  await call({ type: 'TICK', seconds: 5 });
  check('白天闸门夜间为假', store.gate.night, false);
  check('白天闸门放行', store.gate.blocked, false);

  console.log('\nR. 收尾时长与“等这集播完”开关');
  await call({ type: 'UPDATE_SETTINGS', settings: { endSceneMinutes: 99 } });
  st = await call({ type: 'GET_STATUS' });
  check('最多 30 分钟', st.endSceneMinutes, 30);
  await call({ type: 'UPDATE_SETTINGS', settings: { endSceneMinutes: 0 } });
  st = await call({ type: 'GET_STATUS' });
  check('至少 1 分钟', st.endSceneMinutes, 1);
  check('默认到点立刻暂停', st.waitEpisodeEnd, false);
  await call({ type: 'UPDATE_SETTINGS', settings: { waitEpisodeEnd: true } });
  st = await call({ type: 'GET_STATUS' });
  check('可以改成等这集播完', st.waitEpisodeEnd, true);

  console.log('\nS. 被配额切断不算一集，但照样留打标');
  await setup({ maxEpisodes: 5, maxMinutes: 10 });
  r = await call({ type: 'EPISODE_DONE', count: false });
  check('集数没加', r.episodesWatched, 0);
  check('没超限', r.over, false);

  await setup({ maxEpisodes: 5, maxMinutes: 1 });
  await call({ type: 'TICK', seconds: 50 });
  await call({ type: 'TICK', seconds: 20 });
  r = await call({ type: 'EPISODE_DONE', count: false });
  check('时间到了照样留打标', !!r.pendingReaction, true);
  check('切断不占集数', r.episodesWatched, 0);

  const logCut = await call({ type: 'GET_LOG' });
  check('日志里有切断记录', logCut.log.some((x) => x.type === 'cut'), true);

  console.log('\nT. 紧急暂停落盘：刷新也拦，家长解锁才放开');
  await setup({ maxEpisodes: 5, maxMinutes: 10 });
  r = await call({ type: 'EMERGENCY_STOP' });
  check('进入紧急拦截', r.blocked, true);
  check('原因是 emergency', r.blockReason, 'emergency');
  st = await call({ type: 'GET_STATUS' });
  check('重新读状态仍然拦住（刷新同理）', st.blocked, true);
  check('闸门也拦住', store.gate.blocked, true);

  r = await call({ type: 'EMERGENCY_CLEAR' });
  check('撤销后放行', r.blocked, false);
  check('闸门打开', store.gate.blocked, false);

  await call({ type: 'EMERGENCY_STOP' });
  r = await call({ type: 'EXTEND' });
  check('家长加时也撤销急停', r.blocked, false);

  await call({ type: 'EMERGENCY_STOP' });
  r = await call({ type: 'RESET_TODAY' });
  check('重置今天撤销急停', r.blocked, false);
  check('原因是 null', r.blockReason, null);

  console.log('\n---------------------------');
  console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  process.exit(fail ? 1 : 0);
})();
