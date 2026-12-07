// 验证 service worker 那条加载路径：background.js 顶部用 importScripts('shared/rules.js')。
// 这是 MV3 里唯一容易在本地测试里漏掉的分支——Node 直接 require 时走的是另一条路，
// 所以这里手动把 importScripts 装出来，确保它的返回值真的挂到了 self.__cgRules 上。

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
  runtime: { onMessage: { addListener: (fn) => { listener = fn; } } },
};

globalThis.self = globalThis;
globalThis.importScripts = (rel) => {
  globalThis.__cgRules = require(path.resolve(__dirname, '..', rel));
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

(async () => {
  console.log('\nS. service worker 里 importScripts 能拿到规则');
  check('self.__cgRules 已挂载', typeof globalThis.__cgRules, 'object');
  check('规则里有夜间判定', typeof (globalThis.__cgRules || {}).inNightWindow, 'function');

  const st = await call({ type: 'GET_STATUS' });
  check('状态里有夜间字段', typeof st.nightBlocked, 'boolean');
  check('状态里有收尾时长', st.endSceneMinutes, 5);
  check('默认夜间 23 点', st.nightStartHour, 23);

  const r = await call({ type: 'UPDATE_SETTINGS', settings: { nightStartHour: 30 } });
  check('设置走的是同一份夹取逻辑', r.settings.nightStartHour, 23);

  console.log('\n---------------------------');
  console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  process.exit(fail ? 1 : 0);
})();
