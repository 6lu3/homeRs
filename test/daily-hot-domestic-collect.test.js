'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDailyHotStore } = require('../lib/daily-hot-store');
const { createDomesticCollector } = require('../lib/daily-hot-domestic-collect');
const { PLATFORMS } = require('../lib/daily-hot-domestic');
const script = require('../scripts/daily-hot-domestic-collect');

const now = () => new Date('2026-12-24T02:00:00.000Z');
const payloadFor = url => {
  if (url.endsWith('/v2/weibo')) return { code: 200, data: [{ title: '微博1', hot_value: 10000, link: 'https://s.weibo.com/1' }] };
  if (url.endsWith('/v2/zhihu')) return { code: 200, data: [{ title: '知乎1', hot_value_desc: '10 万热度', link: 'https://www.zhihu.com/1' }] };
  if (url.endsWith('/v2/douyin')) return { code: 200, data: [{ title: '抖音1', hot_value: 20000, link: 'https://www.douyin.com/1' }] };
  if (url.endsWith('/v2/toutiao')) return { code: 200, data: [{ title: '头条1', hot_value: 30000, link: 'https://www.toutiao.com/1' }] };
  if (url.endsWith('/v2/rednote')) return { code: 200, data: [{ title: '小红书1', score: '1w', link: 'https://www.xiaohongshu.com/1' }] };
  if (url.endsWith('/v2/baidu/hot')) return { code: 200, data: [{ title: '百度1', score_desc: '2w', url: 'https://www.baidu.com/1' }] };
  return { code: 404, data: [] };
};
const jsonRes = body => ({ ok: true, status: 200, json: async () => body });
function tmpStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-dh-dom-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return createDailyHotStore(dir);
}

test('collect 串行请求六个平台并写入快照', async t => {
  const store = tmpStore(t);
  const calls = [], sleeps = [];
  const fetchImpl = async (url, opts) => {
    assert.equal(opts.signal instanceof AbortSignal, true);
    assert.match(opts.headers.Accept, /application\/json/);
    calls.push(url);
    return jsonRes(payloadFor(url));
  };
  const collector = createDomesticCollector({
    store, fetchImpl, baseUrl: 'https://60s.viki.moe/', timeoutMs: 15000, delayMs: 5000,
    sleep: async ms => { sleeps.push(ms); }, now,
  });
  const r = await collector.collect();
  assert.deepEqual(r, { board: 'domestic', ok: true, status: 'ok', count: 6, failures: [] });
  assert.deepEqual(calls, PLATFORMS.map(p => 'https://60s.viki.moe' + p.path));
  assert.deepEqual(sleeps, [5000, 5000, 5000, 5000, 5000]);
  const snap = store.read('domestic');
  assert.equal(snap.status, 'ok');
  assert.deepEqual(snap.items.map(i => i.title), ['微博1', '知乎1', '抖音1', '头条1', '小红书1', '百度1']);
  assert.equal(snap.updatedAt, now().toISOString());
});

test('单个平台失败不影响其他平台', async t => {
  const store = tmpStore(t);
  const fetchImpl = async url => {
    if (url.endsWith('/v2/zhihu')) throw new Error('网络错误');
    return jsonRes(payloadFor(url));
  };
  const collector = createDomesticCollector({ store, fetchImpl, sleep: async () => {}, now });
  const r = await collector.collect();
  assert.equal(r.ok, true);
  assert.equal(r.status, 'partial');
  assert.deepEqual(r.failures, [{ id: 'zhihu', error: '网络错误' }]);
  const snap = store.read('domestic');
  assert.deepEqual(snap.unavailableSources, ['zhihu']);
  assert.equal(snap.items.length, 5);
});

test('全部平台失败保留上一期', async t => {
  const store = tmpStore(t);
  const good = createDomesticCollector({
    store, fetchImpl: async url => jsonRes(payloadFor(url)), sleep: async () => {}, now,
  });
  assert.equal((await good.collect()).ok, true);
  const before = store.read('domestic');
  const later = () => new Date('2026-12-24T03:00:00.000Z');
  const bad = createDomesticCollector({ store, fetchImpl: async () => { throw new Error('超时'); }, sleep: async () => {}, now: later });
  const r = await bad.collect();
  assert.equal(r.ok, false);
  assert.match(r.error, /所有来源均不可用/);
  const snap = store.read('domestic');
  assert.deepEqual(snap.items, before.items);
  assert.equal(snap.updatedAt, before.updatedAt);
  assert.deepEqual(snap.failure, { at: later().toISOString() });
});

test('首次全部失败写入失败快照', async t => {
  const store = tmpStore(t);
  const collector = createDomesticCollector({ store, fetchImpl: async () => { throw new Error('超时'); }, sleep: async () => {}, now });
  const r = await collector.collect();
  assert.equal(r.ok, false);
  const snap = store.read('domestic');
  assert.equal(snap.status, 'failed');
  assert.deepEqual(snap.items, []);
  assert.deepEqual(snap.failure, { at: now().toISOString() });
});

test('非 2xx、非 JSON 和 code 非 200 记为平台失败', async t => {
  const store = tmpStore(t);
  const fetchImpl = async url => {
    if (url.endsWith('/v2/weibo')) return { ok: false, status: 429, json: async () => ({}) };
    if (url.endsWith('/v2/zhihu')) return { ok: true, status: 200, json: async () => { throw new SyntaxError('bad json'); } };
    if (url.endsWith('/v2/douyin')) return jsonRes({ code: 500, data: [] });
    return jsonRes(payloadFor(url));
  };
  const collector = createDomesticCollector({ store, fetchImpl, sleep: async () => {}, now });
  const r = await collector.collect();
  assert.equal(r.ok, true);
  assert.equal(r.status, 'partial');
  const snap = store.read('domestic');
  assert.deepEqual(snap.unavailableSources, ['weibo', 'zhihu', 'douyin']);
  assert.equal(snap.items.length, 3);
});

test('resolveOptions 解析环境变量并回退默认值', () => {
  const def = script.resolveOptions({});
  assert.equal(def.baseUrl, 'https://60s.viki.moe');
  assert.equal(def.timeoutMs, 15000);
  assert.equal(def.delayMs, 5000);
  const custom = script.resolveOptions({
    INVENTORY_DATA: '/x/data', DAILY_HOT_60S_BASE: 'https://example.com', DAILY_HOT_60S_TIMEOUT_MS: '2000', DAILY_HOT_60S_DELAY_MS: '0',
  });
  assert.equal(custom.dataDir, '/x/data');
  assert.equal(custom.baseUrl, 'https://example.com');
  assert.equal(custom.timeoutMs, 2000);
  assert.equal(custom.delayMs, 0);
  const bad = script.resolveOptions({ DAILY_HOT_60S_TIMEOUT_MS: 'abc', DAILY_HOT_60S_DELAY_MS: '-1' });
  assert.equal(bad.timeoutMs, 15000);
  assert.equal(bad.delayMs, 5000);
});

test('run 写入快照并打印成功/失败日志', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-dh-dom-run-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const logs = [];
  const ok = await script.run({
    env: { INVENTORY_DATA: dataDir, DAILY_HOT_60S_DELAY_MS: '0' },
    fetchImpl: async url => jsonRes(payloadFor(url)), sleep: async () => {}, log: s => logs.push(s), now,
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(logs, ['[daily-hot] domestic 成功（ok，6 条）']);
  const failLogs = [];
  const fail = await script.run({
    env: { INVENTORY_DATA: dataDir, DAILY_HOT_60S_DELAY_MS: '0' },
    fetchImpl: async () => { throw new Error('超时'); }, sleep: async () => {}, log: s => failLogs.push(s), now,
  });
  assert.equal(fail.ok, false);
  assert.equal(failLogs.length, 7);
  assert.equal(failLogs[0], '[daily-hot] domestic weibo 不可用：超时');
  assert.match(failLogs[6], /^\[daily-hot\] domestic 失败：/);

  const partialLogs = [];
  await script.run({
    env: { INVENTORY_DATA: dataDir, DAILY_HOT_60S_DELAY_MS: '0' },
    fetchImpl: async url => {
      if (url.endsWith('/v2/zhihu')) throw new Error('HTTP 429');
      return jsonRes(payloadFor(url));
    },
    sleep: async () => {}, log: s => partialLogs.push(s), now,
  });
  assert.deepEqual(partialLogs, [
    '[daily-hot] domestic zhihu 不可用：HTTP 429',
    '[daily-hot] domestic 成功（partial，5 条）',
  ]);
});

test('响应过大或非 2xx 时取消响应体并记平台失败', async t => {
  const store = tmpStore(t);
  let cancelledNonOk = false;
  const encoder = new TextEncoder();
  const fetchImpl = async url => {
    if (url.endsWith('/v2/weibo')) {
      return {
        ok: true, status: 200,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(JSON.stringify(payloadFor(url))));
            controller.close();
          },
        }),
      };
    }
    if (url.endsWith('/v2/zhihu')) {
      return { ok: false, status: 429, body: { cancel() { cancelledNonOk = true; return Promise.resolve(); } } };
    }
    return jsonRes(payloadFor(url));
  };
  const collector = createDomesticCollector({ store, fetchImpl, sleep: async () => {}, now, maxBytes: 20 });
  const r = await collector.collect();
  assert.equal(r.ok, true);
  assert.equal(r.status, 'partial');
  assert.deepEqual(r.failures.map(f => f.id), ['weibo', 'zhihu']);
  assert.match(r.failures[0].error, /过大/);
  assert.equal(cancelledNonOk, true);
});
