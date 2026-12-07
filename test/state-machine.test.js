// 用 mock 的 chrome API 直接驱动 background.js，验证双配额状态机的真实行为
const path = require('path');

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

  console.log('\n---------------------------');
  console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  process.exit(fail ? 1 : 0);
})();
