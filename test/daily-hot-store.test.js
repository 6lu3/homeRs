'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createDailyHotStore } = require('../lib/daily-hot-store');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-hot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function snap(board, overrides = {}) {
  return {
    schemaVersion: 1, board, status: 'ok', updatedAt: '2026-12-11T00:00:00.000Z',
    items: [{ rank: 1, title: '标题', why: '原因', sources: ['reddit'], url: 'https://example.com/a' }],
    sourceStatus: { reddit: 'ok' }, unavailableSources: [], skippedSources: [], warnings: [], failure: null,
    ...overrides,
  };
}

test('写入后读回一致且没有临时文件残留', t => {
  const dir = path.join(tmpDir(t), 'nested');
  const store = createDailyHotStore(dir);
  const s = snap('general');
  assert.equal(store.write('general', s), s);
  assert.deepEqual(store.read('general'), s);
  assert.deepEqual(fs.readdirSync(dir), ['general.json']);
});

test('再次写入覆盖旧内容', t => {
  const dir = tmpDir(t);
  const store = createDailyHotStore(dir);
  store.write('ai', snap('ai', { status: 'ok', updatedAt: '2026-12-11T00:00:00.000Z' }));
  const newer = snap('ai', { status: 'partial', updatedAt: '2026-12-12T00:00:00.000Z', failure: { at: '2026-12-13T00:00:00.000Z' } });
  store.write('ai', newer);
  assert.deepEqual(store.read('ai'), newer);
  assert.deepEqual(fs.readdirSync(dir), ['ai.json']);
});

test('缺失、损坏、错榜与非法快照返回 null', t => {
  const dir = tmpDir(t);
  const store = createDailyHotStore(dir);
  assert.equal(store.read('general'), null);
  const file = path.join(dir, 'general.json');
  const put = value => fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  put('{not json');
  assert.equal(store.read('general'), null);
  put(snap('ai'));
  assert.equal(store.read('general'), null);
  put(snap('general', { schemaVersion: 2 }));
  assert.equal(store.read('general'), null);
  put(snap('general', { status: 'bogus' }));
  assert.equal(store.read('general'), null);
  put(snap('general', { items: 'nope' }));
  assert.equal(store.read('general'), null);
  put('null');
  assert.equal(store.read('general'), null);
});

test('未知榜单抛出 RangeError', t => {
  const store = createDailyHotStore(tmpDir(t));
  assert.throws(() => store.read('unknown'), RangeError);
  assert.throws(() => store.write('unknown', snap('general')), RangeError);
});
