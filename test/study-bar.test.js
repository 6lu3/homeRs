// 进度条组件测试：node test/study-bar.test.js
const { render } = require('../public/study-bar');

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log('ok   ' + name); }
  catch (e) { fail++; console.log('FAIL ' + name + ' -> ' + e.message); }
}
const has = (s, sub) => { if (!s.includes(sub)) throw new Error(`应包含 ${sub}，实际 ${s}`); };
const lacks = (s, sub) => { if (s.includes(sub)) throw new Error(`不应包含 ${sub}，实际 ${s}`); };

check('结构、宽度、标记、aria（超前）', () => {
  const h = render({ episode: 12, total: 30, expected: 9 });
  for (const t of ['role="progressbar"', 'aria-valuemin="0"', 'aria-valuemax="30"', 'aria-valuenow="12"', 'width:40%', 'left:30%',
    'aria-valuetext="第 12 集，共 30 集，进度 40%，按计划应到第 9 集，超前 3 集"']) has(h, t);
  lacks(h, 'done');
});

check('落后与刚好的文案', () => {
  has(render({ episode: 6, total: 30, expected: 9 }), '按计划应到第 9 集，落后 3 集"');
  has(render({ episode: 9, total: 30, expected: 9 }), '按计划应到第 9 集，刚好"');
});

check('expected 缺省或 null 时没有标记', () => {
  for (const h of [render({ episode: 3, total: 30 }), render({ episode: 3, total: 30, expected: null })]) {
    lacks(h, 'sbar-marker'); lacks(h, '按计划');
  }
});

check('夹取与完成态', () => {
  const h = render({ episode: 40, total: 30 });
  has(h, 'width:100%'); has(h, 'aria-valuenow="30"'); has(h, 'done');
  has(render({ episode: -5, total: 30 }), 'width:0%');
  has(render({ episode: 1, total: 30, expected: 99 }), 'left:100%');
  has(render({ episode: 1, total: 30, expected: -3 }), 'left:0%');
  has(render({ episode: 30, total: 30 }), 'done');
});

check('一位小数', () => has(render({ episode: 1, total: 3 }), 'width:33.3%'));

check('非数字按 0；total 无效返回空串', () => {
  has(render({ episode: 'abc', total: 30 }), 'aria-valuenow="0"');
  for (const t of [0, -1, 1.5, 'x', undefined]) if (render({ episode: 1, total: t }) !== '') throw new Error('total=' + t + ' 应返回空串');
});

check('传入字符串不会进入输出', () => {
  const h = render({ episode: '<img src=x onerror=alert(1)>', total: 30, expected: '<script>' });
  lacks(h, '<img'); lacks(h, 'onerror'); lacks(h, '<script');
});

check('进度条有名称，可关联所属学习项标题', () => {
  has(render({ episode: 12, total: 30 }), 'aria-label="学习集数进度"');
  const h = render({ episode: 12, total: 30, labelledBy: 'sd-ep-name-7' });
  has(h, 'aria-labelledby="sd-ep-name-7"');
  lacks(h, 'aria-label=');
  has(render({ episode: 12, total: 30, labelledBy: 'sm-ep-name-7' }), 'aria-labelledby="sm-ep-name-7"');
});

check('无效标题标识不能注入属性，并保留默认名称', () => {
  for (const labelledBy of ['x" onmouseover="alert(1)', '<img>', '', 7, null]) {
    const h = render({ episode: 12, total: 30, labelledBy });
    has(h, 'aria-label="学习集数进度"');
    lacks(h, 'aria-labelledby='); lacks(h, 'onmouseover'); lacks(h, '<img');
  }
});

console.log(`\n${pass} 通过，${fail} 失败`);
if (fail) process.exit(1);
