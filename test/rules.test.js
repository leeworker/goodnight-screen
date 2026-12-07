// 共用规则测试：夜间时段判定 + 按时段的语音文案
// 纯函数，不碰 chrome API，所以直接 require 就能跑。

const path = require('path');
const R = require(path.resolve(__dirname, '..', 'shared', 'rules.js'));

let pass = 0;
let fail = 0;

function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass++; console.log('  ok   ' + label); }
  else { fail++; console.log('  FAIL ' + label + '  期望 ' + JSON.stringify(expected) + ' 实际 ' + JSON.stringify(actual)); }
}

function ok(label, cond) {
  check(label, !!cond, true);
}

function at(hour, minute) {
  return new Date(2026, 11, 7, hour, minute || 0, 0);
}

function periodAt(hour) {
  return R.periodOf(at(hour)).key;
}

console.log('\nA. 一天分七段，边界不重不漏');
check('05:00 清晨', periodAt(5), 'morning');
check('08:59 还是清晨', periodAt(8), 'morning');
check('09:00 上午', periodAt(9), 'forenoon');
check('11:59 还是上午', periodAt(11), 'forenoon');
check('12:00 中午', periodAt(12), 'noon');
check('13:59 还是中午', periodAt(13), 'noon');
check('14:00 下午', periodAt(14), 'afternoon');
check('17:59 还是下午', periodAt(17), 'afternoon');
check('18:00 傍晚', periodAt(18), 'evening');
check('20:59 还是傍晚', periodAt(20), 'evening');
check('21:00 睡前', periodAt(21), 'bedtime');
check('22:59 还是睡前', periodAt(22), 'bedtime');
check('23:00 深夜', periodAt(23), 'lateNight');
check('04:59 还是深夜', periodAt(4), 'lateNight');

console.log('\nB. 夜间时段（默认 23:00–06:00）');
ok('22:59 还能看', !R.inNightWindow(at(22, 59), {}));
ok('23:00 开始拦', R.inNightWindow(at(23, 0), {}));
ok('00:30 跨午夜仍然拦', R.inNightWindow(at(0, 30), {}));
ok('05:59 还在拦', R.inNightWindow(at(5, 59), {}));
ok('06:00 放行', !R.inNightWindow(at(6, 0), {}));
ok('12:00 不拦', !R.inNightWindow(at(12), {}));
ok('开关关掉就不拦', !R.inNightWindow(at(23, 30), { nightBlockEnabled: false }));
ok('起止相同等于没开', !R.inNightWindow(at(23, 30), { nightStartHour: 23, nightEndHour: 23 }));

console.log('\nC. 自定义夜间时段');
const custom = { nightBlockEnabled: true, nightStartHour: 22, nightEndHour: 7 };
ok('21:59 还没到', !R.inNightWindow(at(21, 59), custom));
ok('22:00 开始', R.inNightWindow(at(22, 0), custom));
ok('06:59 还没结束', R.inNightWindow(at(6, 59), custom));
ok('07:00 结束', !R.inNightWindow(at(7, 0), custom));

console.log('\nD. 小数/越界的时刻值会被夹回 0–23');
check('24 → 23', R.clampHour(24, 6), 23);
check('-1 → 0', R.clampHour(-1, 6), 0);
check('非数字用兜底', R.clampHour('abc', 6), 6);
check('"23" 能转成数字', R.clampHour('23', 6), 23);

console.log('\nE. 收尾语音：先讲原因，再给一条出路');
const close = R.closeLines(at(19), { name: '舟舟小朋友' });
ok('带上称呼', close.first.indexOf('舟舟小朋友') === 0);
ok('说出关闭原因', close.first.indexOf('工作人员发现你看的时间已经太长了，现在开始关闭观看。') > 0);
ok('傍晚给出洗澡这条路', close.first.indexOf('洗完就可以继续观看') > 0);
ok('告诉他要按星星', close.first.indexOf('按一下这颗笑着的星星') > 0);
ok('短句也有出路', close.rest.indexOf('洗完就可以继续观看') > 0);
check('时段标记', close.period, 'evening');
check('屏幕短提示', close.hint, '刷牙洗澡后可以继续看');
ok('空称呼退回小朋友', R.closeLines(at(19), { name: '   ' }).first.indexOf('小朋友') === 0);

console.log('\nF. 不同时间说法不同');
check('早上', R.closeLines(at(7), {}).reason, '早上的时间要用来准备出门');
check('中午', R.closeLines(at(12), {}).reason, '中午要留时间睡午觉');
check('下午', R.closeLines(at(15), {}).reason, '下午还有别的事情要做');
check('睡前', R.closeLines(at(22), {}).reason, '该洗漱准备睡觉了');
ok('深夜', R.closeLines(at(2), {}).reason.indexOf('太晚了') >= 0);
ok('早上是洗脸不是洗澡', R.closeLines(at(7), {}).first.indexOf('刷牙洗脸') > 0);
ok('晚上是洗澡', R.closeLines(at(21), {}).first.indexOf('洗个澡') > 0);

console.log('\nG. 所有文案都不说“时间到了”');
// 这句话是在提醒孩子“结束权在别人手里”，整套设计就是为了避开它
const ALL = [];
for (const p of R.PERIODS) {
  // 用每段起点构造时间，保证覆盖到每一段
  const d = at(p.from);
  ALL.push(R.closeLines(d, {}).first);
  ALL.push(R.closeLines(d, {}).rest);
  ALL.push(R.nightLines(d, {}).first);
  ALL.push(R.nightLines(d, {}).rest);
  ALL.push(R.quotaLines(d, {}).first);
  ALL.push(R.quotaLines(d, {}).rest);
  ALL.push(R.emergencyLines(d, {}).first);
  ALL.push(R.emergencyLines(d, {}).rest);
  ALL.push(R.goodbyeLine(d, {}));
}
const bad = ALL.filter((t) => t.indexOf('时间到') >= 0 || t.indexOf('还剩') >= 0);
check('没有“时间到 / 还剩 X 分钟”', bad.length, 0);

console.log('\nH. 夜间拦截：动画片收起来了，不是“时间到了”');
const night = R.nightLines(at(23, 30), { name: '舟舟小朋友' });
ok('说明收起来了', night.first.indexOf('把动画片都收起来了') > 0);
ok('说明今天不能再看了', night.first.indexOf('今天不能再看了') > 0);
ok('给出路：明天早上', night.first.indexOf('明天早上再看') > 0);

console.log('\nI. 额度用尽：今天没余地，不给“还能看”的承诺');
const quota = R.quotaLines(at(19), {});
ok('说清已经看完', quota.first.indexOf('已经看完了') > 0);
ok('指向明天', quota.first.indexOf('明天') > 0);
ok('不承诺洗完还能看', quota.first.indexOf('洗完就可以继续观看') < 0);

console.log('\nJ. 紧急暂停：只说“已经暂停”，不报时');
const em = R.emergencyLines(at(20), { name: '舟舟小朋友' });
ok('带上称呼', em.first.indexOf('舟舟小朋友') === 0);
ok('说明已经暂停', em.first.indexOf('已经暂停了') > 0);
ok('不说时间到', em.first.indexOf('时间到') < 0);

console.log('\nK. 告别语跟着时段走');
ok('睡前说晚安', R.goodbyeLine(at(22), {}).indexOf('晚安') > 0);
ok('午间说午安', R.goodbyeLine(at(13), {}).indexOf('午安') > 0);
ok('白天说明天见', R.goodbyeLine(at(10), {}).indexOf('明天见') > 0);

console.log('\n---------------------------');
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
