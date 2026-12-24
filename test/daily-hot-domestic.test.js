'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { PLATFORMS, parsePlatform, toDomesticSnapshot } = require('../lib/daily-hot-domestic');

const now = new Date('2026-12-24T02:00:00.000Z');

test('PLATFORMS 顺序、路径和标签', () => {
  assert.deepEqual(PLATFORMS.map(p => p.id), ['weibo', 'zhihu', 'douyin', 'toutiao', 'rednote', 'baidu']);
  assert.deepEqual(PLATFORMS.map(p => p.label), ['微博', '知乎', '抖音', '今日头条', '小红书', '百度']);
  assert.deepEqual(PLATFORMS.map(p => p.path), ['/v2/weibo', '/v2/zhihu', '/v2/douyin', '/v2/toutiao', '/v2/rednote', '/v2/baidu/hot']);
});

test('parsePlatform 映射字段、热度文案并过滤无效条目', () => {
  const weiboData = Array.from({ length: 12 }, (_, i) => ({
    title: '微博' + (i + 1),
    hot_value: i === 0 ? 1128895 : 9500,
    link: 'https://s.weibo.com/weibo?q=' + i,
  }));
  weiboData.push(
    { title: '', link: 'https://example.com/empty' },
    { title: '无链接' },
    { title: 'http', link: 'http://example.com/a' },
    { title: 'js', link: 'javascript:alert(1)' },
  );
  const weibo = parsePlatform('weibo', { code: 200, data: weiboData });
  assert.equal(weibo.length, 10);
  assert.deepEqual(weibo[0], {
    rank: 1, title: '微博1', why: '', sources: ['weibo'],
    url: 'https://s.weibo.com/weibo?q=0', hot: '热度 112.9 万',
  });
  assert.equal(weibo[1].hot, '热度 9500');
  assert.equal(weibo[9].title, '微博10');
  assert.equal(weibo.some(i => i.title === '' || i.title === '无链接' || i.title === 'http' || i.title === 'js'), false);

  const skipped = parsePlatform('weibo', { code: 200, data: [
    { title: '', link: 'https://example.com/empty' },
    { title: '第一条有效', link: 'https://example.com/ok' },
  ] });
  assert.equal(skipped[0].rank, 1);
  assert.equal(skipped[0].title, '第一条有效');

  const zhihu = parsePlatform('zhihu', { code: 200, data: [{ title: '知乎题', detail: '摘要', hot_value_desc: '1882 万热度', link: 'https://www.zhihu.com/question/1' }] });
  assert.equal(zhihu[0].hot, '1882 万热度');
  assert.equal(zhihu[0].sources[0], 'zhihu');

  const rednote = parsePlatform('rednote', { code: 200, data: [{ title: '小红书题', score: '947.5w', link: 'https://www.xiaohongshu.com/search_result?keyword=x' }] });
  assert.equal(rednote[0].hot, '热度 947.5w');

  const baidu = parsePlatform('baidu', { code: 200, data: [{ title: '百度题', score_desc: '780.85w', url: 'https://www.baidu.com/s?wd=x' }] });
  assert.equal(baidu[0].hot, '热度 780.85w');
  assert.equal(baidu[0].url, 'https://www.baidu.com/s?wd=x');

  const weird = parsePlatform('douyin', { code: 200, data: [
    { title: '零', hot_value: 0, link: 'https://www.douyin.com/search/1' },
    { title: '负', hot_value: -3, link: 'https://www.douyin.com/search/2' },
    { title: '亿', hot_value: 123456789, link: 'https://www.douyin.com/search/3' },
    { title: '整万', hot_value: 10000, link: 'https://www.douyin.com/search/4' },
    { title: '文字', hot_value: 'abc', link: 'https://www.douyin.com/search/5' },
  ] });
  assert.equal(weird[0].hot, undefined);
  assert.equal(weird[1].hot, undefined);
  assert.equal(weird[2].hot, '热度 1.2 亿');
  assert.equal(weird[3].hot, '热度 1 万');
  assert.equal(weird[4].hot, undefined);
});

test('parsePlatform 校验接口响应和平台名', () => {
  assert.throws(() => parsePlatform('unknown', { code: 200, data: [] }), /未知平台/);
  assert.throws(() => parsePlatform('weibo', { code: 500, data: [] }), /返回异常/);
  assert.throws(() => parsePlatform('weibo', { code: 200, data: null }), /返回异常/);
  assert.throws(() => parsePlatform('weibo', null), /返回异常/);
});

test('toDomesticSnapshot 交错合并并计算状态', () => {
  const mk = (p, n) => Array.from({ length: n }, (_, i) => ({
    rank: i + 1, title: p + (i + 1), why: '', sources: [p], url: `https://example.com/${p}/${i + 1}`,
  }));
  const results = {
    weibo: { ok: true, items: mk('weibo', 2) },
    zhihu: { ok: true, items: mk('zhihu', 2) },
    douyin: { ok: true, items: mk('douyin', 1) },
    toutiao: { ok: true, items: mk('toutiao', 1) },
    rednote: { ok: true, items: [] },
    baidu: { ok: true, items: [] },
  };
  const snap = toDomesticSnapshot(results, { now });
  assert.equal(snap.schemaVersion, 1);
  assert.equal(snap.board, 'domestic');
  assert.equal(snap.status, 'ok');
  assert.deepEqual(snap.items.map(i => i.title), ['weibo1', 'zhihu1', 'douyin1', 'toutiao1', 'weibo2', 'zhihu2']);
  assert.deepEqual(snap.items.map(i => i.rank), [1, 1, 1, 1, 2, 2]);
  assert.deepEqual(snap.unavailableSources, []);
  assert.deepEqual(snap.sourceStatus, { weibo: 'ok', zhihu: 'ok', douyin: 'ok', toutiao: 'ok', rednote: 'ok', baidu: 'ok' });
  assert.deepEqual(snap.skippedSources, []);
  assert.deepEqual(snap.warnings, []);
  assert.equal(snap.failure, null);
  assert.equal(snap.updatedAt, now.toISOString());

  const partial = toDomesticSnapshot({ ...results, baidu: { ok: false }, rednote: { ok: false } }, { now });
  assert.equal(partial.status, 'partial');
  assert.deepEqual(partial.unavailableSources, ['rednote', 'baidu']);
  assert.equal(partial.sourceStatus.baidu, 'error');

  const empty = toDomesticSnapshot({
    weibo: { ok: true, items: [] }, zhihu: { ok: true, items: [] }, douyin: { ok: true, items: [] },
    toutiao: { ok: true, items: [] }, rednote: { ok: true, items: [] }, baidu: { ok: false },
  }, { now });
  assert.equal(empty.status, 'empty');
  assert.deepEqual(empty.unavailableSources, ['baidu']);

  const healthyEmpty = toDomesticSnapshot({
    weibo: { ok: true, items: [] }, zhihu: { ok: true, items: [] }, douyin: { ok: true, items: [] },
    toutiao: { ok: true, items: [] }, rednote: { ok: true, items: [] }, baidu: { ok: true, items: [] },
  }, { now });
  assert.equal(healthyEmpty.status, 'empty');
});

test('toDomesticSnapshot 全部来源失败时抛错', () => {
  const all = Object.fromEntries(PLATFORMS.map(p => [p.id, { ok: false }]));
  assert.throws(() => toDomesticSnapshot(all, { now }), /所有来源均不可用/);
  assert.throws(() => toDomesticSnapshot({}, { now }), /所有来源均不可用/);
  assert.throws(() => toDomesticSnapshot(null, { now }), /格式不正确/);
  assert.throws(() => toDomesticSnapshot([], { now }), /格式不正确/);
});
