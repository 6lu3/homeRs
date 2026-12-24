'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { BOARD_IDS, toSnapshot, failedSnapshot, boardView } = require('../lib/daily-hot');

const now = new Date('2026-12-11T00:00:00.000Z');

function baseRaw() {
  return {
    schema_version: '1.1', kind: 'discovery', domain: '', outcome: 'ok', warnings: [],
    source_status: {
      reddit: { state: 'ok' }, hackernews: { state: 'ok' },
      digg: { state: 'unreachable' }, x: { state: 'skipped-unconfigured' },
    },
    results: [
      { rank: 1, topic: '话题一', why_spiking: '原因一', sources: ['reddit', 'hackernews'], evidence_urls: ['javascript:alert(1)', 'https://example.com/a'] },
      { rank: 2, topic: '无链接', why_spiking: '原因二', sources: ['reddit'], evidence_urls: ['http://example.com/b'] },
      { rank: 3, topic: '', why_spiking: '空标题', sources: ['reddit'], evidence_urls: ['https://example.com/c'] },
      { rank: 4, topic: '话题四', why_spiking: '原因四', sources: ['Reddit', 'x'], evidence_urls: ['https://example.com/d'] },
    ],
  };
}

test('BOARD_IDS 为三张榜', () => {
  assert.deepEqual(BOARD_IDS, ['domestic', 'general', 'ai']);
});

test('toSnapshot 校验输入', () => {
  assert.throws(() => toSnapshot(null, { board: 'general', now }));
  assert.throws(() => toSnapshot({ ...baseRaw(), kind: 'research' }, { board: 'general', now }));
  assert.throws(() => toSnapshot({ ...baseRaw(), results: null }, { board: 'general', now }));
  assert.throws(() => toSnapshot(baseRaw(), { board: 'unknown', now }));
});

test('toSnapshot 过滤无效条目并限制 10 条', () => {
  const snap = toSnapshot(baseRaw(), { board: 'general', now });
  assert.deepEqual(snap.items, [
    { rank: 1, title: '话题一', why: '原因一', sources: ['reddit', 'hackernews'], url: 'https://example.com/a' },
    { rank: 2, title: '话题四', why: '原因四', sources: ['reddit', 'x'], url: 'https://example.com/d' },
  ]);

  const many = baseRaw();
  many.results = Array.from({ length: 12 }, (_, i) => ({
    rank: i + 1, topic: '话题' + (i + 1), why_spiking: '原因', sources: ['reddit'],
    evidence_urls: ['https://example.com/' + (i + 1)],
  }));
  const limited = toSnapshot(many, { board: 'ai', now });
  assert.equal(limited.items.length, 10);
  assert.equal(limited.items[9].title, '话题10');
  assert.equal(limited.items[9].rank, 10);
});

test('toSnapshot 计算状态', () => {
  const partial = toSnapshot(baseRaw(), { board: 'general', now });
  assert.equal(partial.schemaVersion, 1);
  assert.equal(partial.board, 'general');
  assert.equal(partial.status, 'partial');
  assert.deepEqual(partial.unavailableSources, ['digg']);
  assert.deepEqual(partial.skippedSources, ['x']);
  assert.equal(partial.sourceStatus.reddit, 'ok');
  assert.equal(partial.failure, null);
  assert.equal(partial.updatedAt, now.toISOString());

  const healthy = baseRaw();
  healthy.source_status = { reddit: { state: 'ok' }, hackernews: { state: 'no-results' } };
  assert.equal(toSnapshot(healthy, { board: 'general', now }).status, 'ok');
  assert.deepEqual(toSnapshot(healthy, { board: 'general', now }).unavailableSources, []);

  const nothing = baseRaw();
  nothing.outcome = 'nothing-solid';
  nothing.results = [];
  const empty = toSnapshot(nothing, { board: 'ai', now });
  assert.equal(empty.status, 'empty');
  assert.deepEqual(empty.items, []);

  const noResults = baseRaw();
  noResults.results = [];
  const partialEmpty = toSnapshot(noResults, { board: 'ai', now });
  assert.equal(partialEmpty.status, 'empty');
  assert.deepEqual(partialEmpty.unavailableSources, ['digg']);

  const allDown = baseRaw();
  allDown.results = [];
  allDown.source_status = { reddit: { state: 'unreachable' }, hackernews: { state: 'timeout' }, x: { state: 'skipped-unconfigured' } };
  assert.throws(() => toSnapshot(allDown, { board: 'ai', now }), /来源/);

  assert.throws(() => toSnapshot({ ...baseRaw(), outcome: 'error', results: [] }, { board: 'ai', now }), /状态/);

  const long = baseRaw();
  long.results = [{ topic: '题'.repeat(250), why_spiking: '因'.repeat(500), sources: ['reddit'], evidence_urls: ['https://example.com/x'] }];
  long.warnings = ['w'.repeat(400), 42, null, ...Array.from({ length: 12 }, (_, i) => '警告' + i)];
  const cut = toSnapshot(long, { board: 'general', now });
  assert.equal([...cut.items[0].title].length, 200);
  assert.equal([...cut.items[0].why].length, 400);
  assert.equal(cut.warnings.length, 10);
  assert.equal(cut.warnings.every(w => typeof w === 'string' && [...w].length <= 300), true);
});

test('failedSnapshot 保留上一期', () => {
  const previous = toSnapshot(baseRaw(), { board: 'general', now });
  const later = new Date('2026-12-12T00:00:00.000Z');
  const failed = failedSnapshot(previous, { board: 'general', now: later });
  assert.deepEqual(failed.items, previous.items);
  assert.equal(failed.updatedAt, previous.updatedAt);
  assert.equal(failed.status, previous.status);
  assert.deepEqual(failed.failure, { at: later.toISOString() });
  assert.equal(previous.failure, null);

  const first = failedSnapshot(null, { board: 'ai', now: later });
  assert.equal(first.schemaVersion, 1);
  assert.equal(first.board, 'ai');
  assert.equal(first.status, 'failed');
  assert.equal(first.updatedAt, null);
  assert.deepEqual(first.items, []);
  assert.deepEqual(first.failure, { at: later.toISOString() });
});

test('boardView 映射状态', () => {
  assert.deepEqual(boardView(null), {
    state: 'waiting', updatedAt: null, failure: false, items: [],
    unavailableSources: [], skippedSources: [], sourceStatus: {},
  });

  const unavailable = boardView(failedSnapshot(null, { board: 'general', now }));
  assert.equal(unavailable.state, 'unavailable');
  assert.equal(unavailable.failure, true);
  assert.equal(unavailable.updatedAt, null);

  const snap = toSnapshot(baseRaw(), { board: 'general', now });
  const ok = boardView(snap);
  assert.equal(ok.state, 'partial');
  assert.equal(ok.failure, false);
  assert.equal(ok.updatedAt, now.toISOString());
  assert.deepEqual(ok.items, snap.items);

  const stale = boardView(failedSnapshot(snap, { board: 'general', now: new Date('2026-12-12T00:00:00.000Z') }));
  assert.equal(stale.state, 'partial');
  assert.equal(stale.failure, true);
  assert.deepEqual(stale.items, snap.items);
  assert.equal(stale.updatedAt, now.toISOString());
});
