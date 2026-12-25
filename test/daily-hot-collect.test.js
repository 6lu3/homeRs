'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  BOARDS, buildDiscoverArgs, parseDiscoverOutput, runProcess, createCollector,
} = require('../lib/daily-hot-collect');
const { createDailyHotStore } = require('../lib/daily-hot-store');

function tmpStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-hot-collect-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return createDailyHotStore(dir);
}

function rawWithTwo() {
  return {
    schema_version: '1.1', kind: 'discovery', domain: '', outcome: 'ok', warnings: [],
    source_status: { reddit: { state: 'ok' }, hackernews: { state: 'ok' } },
    results: [
      { topic: '话题一', why_spiking: '原因一', sources: ['reddit'], evidence_urls: ['https://example.com/1'] },
      { topic: '话题二', why_spiking: '原因二', sources: ['hackernews'], evidence_urls: ['https://example.com/2'] },
    ],
  };
}

function rawWithItems(count) {
  return {
    schema_version: '1.1', kind: 'discovery', domain: '', outcome: 'ok', warnings: [],
    source_status: { hackernews: { state: 'ok' } },
    results: Array.from({ length: count }, (_, i) => ({
      topic: `话题${i + 1}`, why_spiking: '原因', sources: ['hackernews'],
      evidence_urls: [`https://example.com/${i + 1}`],
    })),
  };
}

test('BOARDS 默认领域', () => {
  assert.deepEqual(BOARDS, { general: { domain: '' }, ai: { domain: 'AI' } });
});

test('buildDiscoverArgs 拼装上游参数', () => {
  const general = buildDiscoverArgs({ scriptPath: 'x.py', domain: '', lookbackDays: 2, sources: [] });
  assert.equal(general[0], 'x.py');
  const gi = general.indexOf('--discover');
  assert.equal(gi >= 0, true);
  assert.equal(general[gi + 1], '--emit=json');
  assert.equal(general.includes('AI'), false);
  assert.equal(general.includes('--no-browser-cookies'), true);
  assert.equal(general[general.indexOf('--lookback-days') + 1], '2');
  assert.equal(general.includes('--search'), false);

  const ai = buildDiscoverArgs({ scriptPath: 'x.py', domain: 'AI', lookbackDays: 3, sources: ['reddit', 'hackernews'] });
  const aiIdx = ai.indexOf('--discover');
  assert.equal(ai[aiIdx + 1], 'AI');
  assert.equal(ai[ai.indexOf('--lookback-days') + 1], '3');
  assert.equal(ai.includes('--search'), true);
  assert.equal(ai[ai.indexOf('--search') + 1], 'reddit,hackernews');
});

test('parseDiscoverOutput 解析 JSON 并容忍前后杂讯', () => {
  assert.deepEqual(parseDiscoverOutput('{"kind":"discovery"}'), { kind: 'discovery' });
  assert.deepEqual(parseDiscoverOutput('log line\n{"kind":"discovery"}\nfooter'), { kind: 'discovery' });
  assert.throws(() => parseDiscoverOutput('not json'), /上游输出不是有效的 JSON/);
  assert.throws(() => parseDiscoverOutput(''), /上游输出不是有效的 JSON/);
});

test('runProcess 收集 stdout、报错与超时', async () => {
  const ok = await runProcess({ command: process.execPath, args: ['-e', 'process.stdout.write(JSON.stringify({ ok: true }))'] });
  assert.deepEqual(parseDiscoverOutput(ok.stdout), { ok: true });

  await assert.rejects(
    runProcess({ command: process.execPath, args: ['-e', 'process.stderr.write("boom"); process.exit(1)'] }),
    /boom/,
  );

  const started = Date.now();
  await assert.rejects(
    runProcess({ command: process.execPath, args: ['-e', 'setTimeout(() => {}, 5000)'], timeoutMs: 100 }),
    /采集超时/,
  );
  assert.equal(Date.now() - started < 2000, true);

  await assert.rejects(
    runProcess({ command: process.execPath, args: ['-e', 'process.stdout.write("x".repeat(200000))'], maxStdout: 1024 }),
    /上游输出过大/,
  );
});

test('runProcess 支持追加环境变量', async () => {
  const res = await runProcess({
    command: process.execPath,
    args: ['-e', 'process.stdout.write(process.env.DAILY_HOT_TEST_VAR || "")'],
    env: { DAILY_HOT_TEST_VAR: '中文' },
  });
  assert.equal(res.stdout, '中文');
});

test('collectBoard 成功写入快照', async t => {
  const store = tmpStore(t);
  const at = new Date('2026-12-11T00:00:00.000Z');
  const collector = createCollector({ store, discover: async () => rawWithTwo(), now: () => at });
  const result = await collector.collectBoard('general');
  assert.equal(result.ok, true);
  const snapshot = store.read('general');
  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.items.length, 2);
  assert.equal(snapshot.updatedAt, at.toISOString());
});

test('collectBoard 失败时保留上一期并标记本次失败', async t => {
  const store = tmpStore(t);
  const first = new Date('2026-12-11T00:00:00.000Z');
  const second = new Date('2026-12-12T00:00:00.000Z');
  await createCollector({ store, discover: async () => rawWithTwo(), now: () => first }).collectBoard('general');
  const before = store.read('general');

  const result = await createCollector({
    store, discover: async () => { throw new Error('上游超时'); }, now: () => second,
  }).collectBoard('general');
  assert.equal(result.ok, false);
  assert.equal(result.board, 'general');
  assert.equal(result.error, '上游超时');
  const after = store.read('general');
  assert.deepEqual(after.items, before.items);
  assert.equal(after.updatedAt, before.updatedAt);
  assert.equal(after.status, before.status);
  assert.deepEqual(after.failure, { at: second.toISOString() });
});

test('collectBoard 首次失败写入失败快照', async t => {
  const store = tmpStore(t);
  const at = new Date('2026-12-12T00:00:00.000Z');
  const result = await createCollector({
    store, discover: async () => { throw new Error('网络错误'); }, now: () => at,
  }).collectBoard('ai');
  assert.equal(result.ok, false);
  const snapshot = store.read('ai');
  assert.equal(snapshot.status, 'failed');
  assert.equal(snapshot.updatedAt, null);
  assert.deepEqual(snapshot.items, []);
  assert.deepEqual(snapshot.failure, { at: at.toISOString() });
});

test('collectAll 单榜失败不影响另一榜', async t => {
  const store = tmpStore(t);
  const at = new Date('2026-12-11T00:00:00.000Z');
  const collector = createCollector({
    store,
    now: () => at,
    discover: async ({ board }) => {
      if (board === 'general') throw new Error('综合榜失败');
      return rawWithTwo();
    },
  });
  const results = await collector.collectAll();
  assert.equal(results.length, 2);
  assert.equal(results[0].board, 'general');
  assert.equal(results[0].ok, false);
  assert.equal(results[1].board, 'ai');
  assert.equal(results[1].ok, true);

  const general = store.read('general');
  assert.equal(general.status, 'failed');
  const ai = store.read('ai');
  assert.equal(ai.status, 'ok');
  assert.equal(ai.items.length, 2);
  assert.equal(ai.updatedAt, at.toISOString());
});

test('collectBoard 上游不足 10 条时用 fallback 补足', async t => {
  const store = tmpStore(t);
  const at = new Date('2026-12-11T00:00:00.000Z');
  const calls = [];
  const collector = createCollector({
    store, now: () => at, discover: async () => rawWithTwo(),
    fallback: async ({ board, existing, limit }) => {
      calls.push({ board, existing: existing.length, limit });
      return [{
        topic: '补充话题', why_spiking: 'Hacker News: 100 points, 5 comments',
        sources: ['hackernews'], evidence_urls: ['https://example.com/3'],
      }];
    },
  });
  const result = await collector.collectBoard('general');
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [{ board: 'general', existing: 2, limit: 8 }]);
  const snapshot = store.read('general');
  assert.equal(snapshot.items.length, 3);
  assert.equal(snapshot.items[2].title, '补充话题');
  assert.equal(snapshot.items[2].rank, 3);
  assert.equal(snapshot.sourceStatus.hackernews, 'ok');
});

test('collectBoard fallback 失败时保留上游结果', async t => {
  const store = tmpStore(t);
  const at = new Date('2026-12-11T00:00:00.000Z');
  const collector = createCollector({
    store, now: () => at, discover: async () => rawWithTwo(),
    fallback: async () => { throw new Error('HN 接口超时'); },
  });
  const result = await collector.collectBoard('general');
  assert.equal(result.ok, true);
  const snapshot = store.read('general');
  assert.equal(snapshot.items.length, 2);
  assert.equal(snapshot.status, 'ok');
});

test('collectBoard 上游已满 10 条时不调用 fallback', async t => {
  const store = tmpStore(t);
  const at = new Date('2026-12-11T00:00:00.000Z');
  let called = 0;
  const collector = createCollector({
    store, now: () => at, discover: async () => rawWithItems(10),
    fallback: async () => { called += 1; return []; },
  });
  await collector.collectBoard('general');
  assert.equal(called, 0);
  assert.equal(store.read('general').items.length, 10);
});
