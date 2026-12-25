'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  buildHnSearchUrls, fetchHackerNewsFallback,
} = require('../lib/daily-hot-hn');

test('buildHnSearchUrls 按榜单生成接口地址', () => {
  const now = new Date('2026-12-25T00:00:00.000Z');
  const general = buildHnSearchUrls({ board: 'general', now });
  assert.equal(general.length, 1);
  assert.match(general[0], /^https:\/\/hn\.algolia\.com\/api\/v1\/search\?/);
  assert.match(general[0], /tags=front_page/);

  const ai = buildHnSearchUrls({ board: 'ai', lookbackDays: 2, now });
  assert.equal(ai.length >= 1, true);
  const since = Math.floor(now.getTime() / 1000) - 2 * 86400;
  for (const url of ai) {
    assert.match(url, /tags=story/);
    assert.match(url, /query=/);
    assert.equal(url.includes(`created_at_i%3E${since}`), true);
    assert.equal(url.includes('points%3E20'), true);
  }
  assert.match(ai[0], /query=AI/);
  assert.deepEqual(buildHnSearchUrls({ board: 'unknown', now }), []);
});

test('fetchHackerNewsFallback 排序、去重、跳过非 https 链接并生成 HN 链接', async () => {
  const now = new Date('2026-12-25T00:00:00.000Z');
  const requested = [];
  const fakeFetch = async (url) => {
    requested.push(url);
    return {
      ok: true,
      async json() {
        return {
          hits: [
            { objectID: '1', title: 'Story A', url: 'https://example.com/a', points: 300, num_comments: 50 },
            { objectID: '2', title: 'Story B', url: 'http://example.com/b', points: 200, num_comments: 20 },
            { objectID: '3', title: 'Low score', url: 'https://example.com/low', points: 10, num_comments: 100 },
            { objectID: '4', title: 'Existing', url: 'https://example.com/existing', points: 500, num_comments: 10 },
            { objectID: '5', title: 'Story A', url: 'https://other.com/a', points: 150, num_comments: 5 },
          ],
        };
      },
    };
  };
  const results = await fetchHackerNewsFallback({
    board: 'general',
    existing: [{ title: 'Existing', url: 'https://example.com/existing/' }],
    limit: 10, now, fetchImpl: fakeFetch,
  });
  assert.equal(requested.length, 1);
  assert.equal(results.length, 2);
  assert.equal(results[0].topic, 'Story A');
  assert.deepEqual(results[0].sources, ['hackernews']);
  assert.deepEqual(results[0].evidence_urls, ['https://example.com/a']);
  assert.match(results[0].why_spiking, /300 points/);
  assert.equal(results[1].topic, 'Story B');
  assert.deepEqual(results[1].evidence_urls, ['https://news.ycombinator.com/item?id=2']);

  const limited = await fetchHackerNewsFallback({
    board: 'general',
    existing: [{ title: 'Existing', url: 'https://example.com/existing/' }],
    limit: 1, now, fetchImpl: fakeFetch,
  });
  assert.equal(limited.length, 1);
  assert.equal(limited[0].topic, 'Story A');
});

test('fetchHackerNewsFallback 为 AI 榜过滤非 AI 标题', async () => {
  const now = new Date('2026-12-25T00:00:00.000Z');
  const fakeFetch = async (url) => {
    const hits = url.includes('query=AI')
      ? [
        { objectID: '1', title: 'New AI model released', url: 'https://example.com/ai1', points: 100, num_comments: 10 },
        { objectID: '2', title: 'Cooking recipe', url: 'https://example.com/food', points: 500, num_comments: 20 },
        { objectID: '3', title: 'LLM benchmark results', url: 'https://example.com/ai2', points: 80, num_comments: 5 },
      ]
      : [];
    return { ok: true, async json() { return { hits }; } };
  };
  const results = await fetchHackerNewsFallback({
    board: 'ai', limit: 10, now, fetchImpl: fakeFetch,
  });
  assert.deepEqual(results.map(r => r.topic), ['New AI model released', 'LLM benchmark results']);
});

test('fetchHackerNewsFallback 单个请求失败时继续使用其他结果', async () => {
  const now = new Date('2026-12-25T00:00:00.000Z');
  let calls = 0;
  const fakeFetch = async () => {
    calls += 1;
    if (calls === 1) throw new Error('network down');
    return {
      ok: true,
      async json() {
        return { hits: [{ objectID: '9', title: 'OpenAI update', url: 'https://example.com/o', points: 60 }] };
      },
    };
  };
  const results = await fetchHackerNewsFallback({
    board: 'ai', limit: 10, now, fetchImpl: fakeFetch,
  });
  assert.equal(results.length, 1);
  assert.equal(results[0].topic, 'OpenAI update');
});

test('fetchHackerNewsFallback 全部失败或非 2xx 时返回空数组', async () => {
  const now = new Date('2026-12-25T00:00:00.000Z');
  const empty = await fetchHackerNewsFallback({
    board: 'general', now, fetchImpl: async () => { throw new Error('offline'); },
  });
  assert.deepEqual(empty, []);
  const nonOk = await fetchHackerNewsFallback({
    board: 'general', now, fetchImpl: async () => ({ ok: false, status: 503 }),
  });
  assert.deepEqual(nonOk, []);
  const bad = await fetchHackerNewsFallback({
    board: 'general', now, fetchImpl: async () => ({ ok: true, async json() { return {}; } }),
  });
  assert.deepEqual(bad, []);
});
