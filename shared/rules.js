// 共用规则：夜间时段判定 + 按时间段的语音文案
//
// 三处共用这一份，避免三份文案各说各话：
//   service worker  —— importScripts('shared/rules.js')
//   content script  —— manifest 里排在 adapter / overlay 之前注入
//   Node 测试       —— require('./shared/rules.js')
//
// 这里不碰 chrome API，全是纯函数，所以测试不用起浏览器。

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.__cgRules = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEFAULT_NIGHT_START = 23;
  const DEFAULT_NIGHT_END = 6;

  // 一天切成七段。每段给四样东西：
  //   reason  —— 为什么要关（语音里念的原因，不要说“时间到了”，那是在提醒他结束权在别人手里）
  //   resolve —— 现在去做什么
  //   after   —— 做完之后能得到什么，给一条出路比单纯禁止有用
  //   hint    —— 屏幕上那一行短提示
  const PERIODS = [
    {
      key: 'morning',
      from: 5,
      to: 9,
      reason: '早上的时间要用来准备出门',
      resolve: '先去刷牙洗脸、换好衣服',
      after: '收拾好了可以再看一会儿',
      hint: '刷牙洗脸后可以再看一会儿',
    },
    {
      key: 'forenoon',
      from: 9,
      to: 12,
      reason: '看久了对眼睛不好',
      resolve: '去阳台看看远处、喝口水',
      after: '休息好了可以再看一会儿',
      hint: '眼睛歇一歇，一会儿还能看',
    },
    {
      key: 'noon',
      from: 12,
      to: 14,
      reason: '中午要留时间睡午觉',
      resolve: '去刷牙洗脸，躺下睡个午觉',
      after: '睡醒了可以再看一会儿',
      hint: '睡完午觉可以再看一会儿',
    },
    {
      key: 'afternoon',
      from: 14,
      to: 18,
      reason: '下午还有别的事情要做',
      resolve: '先把该做的事情做完',
      after: '做完了可以再看一会儿',
      hint: '该做的事做完可以再看',
    },
    {
      key: 'evening',
      from: 18,
      to: 21,
      reason: '天黑了，该吃晚饭、洗澡了',
      resolve: '吃完饭去刷牙、洗个澡',
      after: '洗完就可以继续观看',
      hint: '刷牙洗澡后可以继续看',
    },
    {
      key: 'bedtime',
      from: 21,
      to: 23,
      reason: '该洗漱准备睡觉了',
      resolve: '去刷牙、洗个澡',
      after: '洗完可以再看一小会儿，然后就要睡觉',
      hint: '刷牙洗澡后还能看一小会儿',
    },
    {
      key: 'lateNight',
      from: 23,
      to: 5,
      reason: '现在太晚了，眼睛和身体都要休息',
      resolve: '去刷牙洗脸上床',
      after: '明天早上再看',
      hint: '去刷牙洗脸，早点睡觉吧',
    },
  ];

  const REASON_LINE = '工作人员发现你看的时间已经太长了，现在开始关闭观看。';

  function clampHour(v, fallback) {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(23, Math.max(0, n));
  }

  function asDate(date) {
    return date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  }

  function hourOf(date) {
    return asDate(date).getHours();
  }

  // 夜间时段：默认 23:00 到次日 6:00。
  // start > end 表示跨午夜；start === end 视为窗口为空（等于没开），避免“全天拦截”这种误配。
  function inNightWindow(date, settings) {
    const s = settings || {};
    if (s.nightBlockEnabled === false) return false;
    const start = clampHour(s.nightStartHour, DEFAULT_NIGHT_START);
    const end = clampHour(s.nightEndHour, DEFAULT_NIGHT_END);
    if (start === end) return false;
    const h = hourOf(date);
    return start < end ? (h >= start && h < end) : (h >= start || h < end);
  }

  function periodOf(date) {
    const h = hourOf(date);
    for (const p of PERIODS) {
      if (p.from < p.to ? (h >= p.from && h < p.to) : (h >= p.from || h < p.to)) return p;
    }
    return PERIODS[PERIODS.length - 1];
  }

  function cleanName(name) {
    const n = typeof name === 'string' ? name.trim() : '';
    return n || '小朋友';
  }

  // 配额用尽时的收尾语音：先讲原因，再给出路，最后才是要按的那颗星星。
  // 第一遍完整，之后只念短句——孩子第一次多半没反应过来。
  function closeLines(date, opts) {
    const name = cleanName(opts && opts.name);
    const p = periodOf(date);
    return {
      period: p.key,
      reason: p.reason,
      resolve: p.resolve,
      after: p.after,
      hint: p.hint,
      first:
        name + '，' + REASON_LINE +
        p.reason + '。' + p.resolve + '，' + p.after + '。' +
        '按一下这颗笑着的星星，自己关掉，就能得到一颗星星。',
      rest: name + '，' + p.resolve + '，' + p.after + '。按一下星星，自己关掉吧。',
    };
  }

  // 夜间拦截：不是“时间到了”，是动画片已经收起来了
  function nightLines(date, opts) {
    const name = cleanName(opts && opts.name);
    const p = periodOf(date);
    return {
      period: p.key,
      hint: p.hint,
      first:
        name + '，现在已经很晚了，工作人员把动画片都收起来了，今天不能再看了。' +
        p.resolve + '，' + p.after + '。',
      rest: name + '，今天不能再看动画片了。' + p.resolve + '，' + p.after + '。',
    };
  }

  // 额度早就用完了，又打开页面。今天已经没有余地了，所以不给"还能再看"的出路
  function quotaLines(date, opts) {
    const name = cleanName(opts && opts.name);
    const p = periodOf(date);
    return {
      period: p.key,
      hint: p.hint,
      first:
        name + '，今天的动画片已经看完了，不能再看了。今天看得已经够多了，' +
        p.resolve + '，明天再看。',
      rest: name + '，今天的已经看完了。' + p.resolve + '，明天再看吧。',
    };
  }

  // 家长按了紧急暂停，到点强制停下。不是配额用完，所以不说“今天的看完了”
  function emergencyLines(date, opts) {
    const name = cleanName(opts && opts.name);
    return {
      period: periodOf(date).key,
      hint: '先让眼睛休息一下',
      first: name + '，已经暂停了，先让眼睛休息一下。',
      rest: name + '，已经暂停了，先休息一会儿吧。',
    };
  }

  function goodbyeLine(date, opts) {
    const name = cleanName(opts && opts.name);
    const p = periodOf(date);
    if (p.key === 'lateNight' || p.key === 'bedtime') return name + '，晚安，做个好梦。';
    if (p.key === 'noon') return name + '，午安，睡个好觉。';
    return name + '，拜拜，明天见。';
  }

  return {
    DEFAULT_NIGHT_START,
    DEFAULT_NIGHT_END,
    PERIODS,
    REASON_LINE,
    clampHour,
    inNightWindow,
    periodOf,
    closeLines,
    nightLines,
    quotaLines,
    emergencyLines,
    goodbyeLine,
  };
});
