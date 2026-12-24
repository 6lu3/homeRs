'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const view = require('../public/daily-hot-view');
const { labelFor, sourceOptions, filterItems, formatBeijing, statusText, render } = view;

const items = [
  { rank: 1, title: '话题一', why: '原因一', sources: ['reddit', 'hackernews'], url: 'https://example.com/a' },
  { rank: 2, title: '话题二', why: '原因二', sources: ['x'], url: 'https://example.com/b' },
];

const okView = (overrides = {}) => ({
  state: 'ok', updatedAt: '2026-12-11T00:00:00.000Z', failure: false,
  items, unavailableSources: [], skippedSources: [], sourceStatus: {},
  ...overrides,
});

test('formatBeijing 转换为北京时间并处理跨年', () => {
  assert.equal(formatBeijing('2026-12-11T00:00:00.000Z'), '12月11日 08:00');
  assert.equal(formatBeijing('2026-12-31T16:00:00.000Z'), '1月1日 00:00');
  assert.equal(formatBeijing('nope'), '');
  assert.equal(formatBeijing(null), '');
});

test('labelFor 与 sourceOptions 保序去重', () => {
  assert.equal(labelFor('reddit'), 'Reddit');
  assert.equal(labelFor('hackernews'), 'Hacker News');
  assert.equal(labelFor('grounding'), '网页');
  assert.equal(labelFor('mastodon'), 'mastodon');
  assert.deepEqual(sourceOptions(items), [
    { id: 'reddit', label: 'Reddit' },
    { id: 'hackernews', label: 'Hacker News' },
    { id: 'x', label: 'X' },
  ]);
  assert.deepEqual(sourceOptions([]), []);
});

test('filterItems 按来源筛选且跨来源条目都可见', () => {
  assert.deepEqual(filterItems(items, 'reddit').map(i => i.title), ['话题一']);
  assert.deepEqual(filterItems(items, 'hackernews').map(i => i.title), ['话题一']);
  assert.deepEqual(filterItems(items, 'x').map(i => i.title), ['话题二']);
  assert.equal(filterItems(items, '').length, 2);
  assert.equal(filterItems(items, null).length, 2);
});

test('statusText 覆盖各状态组合', () => {
  assert.equal(statusText({ state: 'waiting' }), '等待首次更新');
  assert.equal(statusText({ state: 'unavailable' }), '暂时无法获取热点');
  assert.equal(statusText(okView()), '更新于 12月11日 08:00 · 北京时间');
  assert.equal(statusText(okView({ state: 'partial' })), '更新于 12月11日 08:00 · 北京时间 · 部分来源暂不可用');
  assert.equal(statusText(okView({ state: 'empty' })), '更新于 12月11日 08:00 · 北京时间 · 本期暂无符合条件的热点');
  assert.equal(statusText(okView({ state: 'empty', unavailableSources: ['digg'] })),
    '更新于 12月11日 08:00 · 北京时间 · 本期暂无符合条件的热点 · 部分来源暂不可用');
  assert.equal(statusText(okView({ unavailableSources: ['digg'] })), '更新于 12月11日 08:00 · 北京时间 · 部分来源暂不可用');
  assert.equal(statusText(okView({ failure: true })), '更新于 12月11日 08:00 · 北京时间 · 本次更新失败');
  assert.equal(statusText(okView({ state: 'partial', failure: true, skippedSources: ['x', 'digg'] })),
    '更新于 12月11日 08:00 · 北京时间 · 部分来源暂不可用 · 本次更新失败 · 未接入：X、Digg');
});

test('render 输出状态、来源筛选和列表', () => {
  const html = render({ view: okView(), selectedSource: '' });
  assert.match(html, /class="dh-status"/);
  assert.match(html, /class="dh-filter"/);
  assert.match(html, /class="dh-list"/);
  assert.equal(html.includes('话题一'), true);
  assert.equal(html.includes('话题二'), true);
  assert.equal(html.includes('href="https://example.com/a"'), true);
  assert.equal(html.includes('target="_blank"'), true);
  assert.equal(html.includes('rel="noopener noreferrer"'), true);
  assert.equal(html.includes('查看原文'), true);
  assert.equal(html.includes('data-source="" aria-pressed="true">全部'), true);
  assert.equal(html.includes('data-source="reddit" aria-pressed="false">Reddit'), true);
  assert.equal(html.includes('aria-label="来源筛选"'), true);
});

test('render 按选中来源过滤并在无效来源时回到全部', () => {
  const reddit = render({ view: okView(), selectedSource: 'reddit' });
  assert.equal(reddit.includes('话题一'), true);
  assert.equal(reddit.includes('话题二'), false);
  assert.equal(reddit.includes('data-source="reddit" aria-pressed="true"'), true);
  assert.equal(reddit.includes('data-source="" aria-pressed="false">全部'), true);

  const fallback = render({ view: okView(), selectedSource: 'mastodon' });
  assert.equal(fallback.includes('话题一'), true);
  assert.equal(fallback.includes('话题二'), true);
  assert.equal(fallback.includes('data-source="" aria-pressed="true">全部'), true);
});

test('render 展示不可用、失败、空榜与未接入状态', () => {
  const unavailable = render({ view: { ...okView(), state: 'unavailable', updatedAt: null, failure: true, items: [] } });
  assert.equal(unavailable.includes('暂时无法获取热点'), true);
  assert.equal(unavailable.includes('dh-list'), false);

  const stale = render({ view: okView({ failure: true }) });
  assert.equal(stale.includes('本次更新失败'), true);
  assert.equal(stale.includes('话题一'), true);

  const empty = render({ view: okView({ state: 'empty', items: [] }) });
  assert.equal(empty.includes('本期暂无符合条件的热点'), true);
  assert.equal(empty.includes('dh-filter'), false);
  assert.equal(empty.includes('dh-list'), false);

  const skipped = render({ view: okView({ skippedSources: ['x'] }) });
  assert.equal(skipped.includes('未接入：X'), true);
});

test('render 转义动态文字且只接受 https 链接', () => {
  const evil = okView({
    items: [
      { rank: 1, title: '<img src=x onerror=1>', why: '<script>alert(1)</script>', sources: ['reddit'], url: 'javascript:alert(1)' },
    ],
  });
  const html = render({ view: evil, selectedSource: '' });
  assert.equal(html.includes('<img src=x'), false);
  assert.equal(html.includes('&lt;img src=x onerror=1&gt;'), true);
  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), true);
  assert.equal(html.includes('javascript:'), false);
  assert.equal(html.includes('查看原文'), false);
});
