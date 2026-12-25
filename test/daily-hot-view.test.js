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

test('SOURCE_LABELS 包含国内平台中文名', () => {
  assert.equal(labelFor('weibo'), '微博');
  assert.equal(labelFor('zhihu'), '知乎');
  assert.equal(labelFor('douyin'), '抖音');
  assert.equal(labelFor('toutiao'), '今日头条');
  assert.equal(labelFor('rednote'), '小红书');
  assert.equal(labelFor('baidu'), '百度');
});

test('render 筛选后最多展示 10 条、按平台展示前 10 条并显示热度', () => {
  assert.equal(render({ view: okView(), selectedSource: '' }).includes('dh-hot'), false);

  const merged = [];
  for (let i = 1; i <= 12; i++) {
    for (const p of ['weibo', 'zhihu']) {
      merged.push({ rank: i, title: `${p}${i}`, why: '', sources: [p], url: `https://example.com/${p}/${i}`, hot: `热度 ${i} 万` });
    }
  }
  const html = render({ view: okView({ items: merged }), selectedSource: '' });
  assert.equal(html.includes('zhihu5'), true);
  assert.equal(html.includes('weibo6'), false);
  assert.equal((html.match(/class="dh-rank"/g) || []).length, 10);
  assert.match(html, /<span class="dh-hot">热度 1 万<\/span>/);

  const weiboOnly = render({ view: okView({ items: merged }), selectedSource: 'weibo' });
  assert.equal(weiboOnly.includes('weibo10'), true);
  assert.equal(weiboOnly.includes('weibo11'), false);
  assert.equal(weiboOnly.includes('zhihu1'), false);
  assert.equal((weiboOnly.match(/class="dh-rank"/g) || []).length, 10);
  assert.match(weiboOnly, /data-source="weibo" aria-pressed="true"/);

  const evil = render({
    view: okView({ items: [{ rank: 1, title: '题', why: '', sources: ['weibo'], url: 'https://example.com/a', hot: '<img src=x onerror=1>' }] }),
    selectedSource: '',
  });
  assert.equal(evil.includes('<img'), false);
  assert.equal(evil.includes('&lt;img src=x onerror=1&gt;'), true);
});

test('三张榜标签栏按三列布局', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'daily-hot.css'), 'utf8');
  const tabs = html.match(/class="dh-tab"/g) || [];
  const cols = css.match(/\.dh-tabs\s*\{[^}]*grid-template-columns:\s*repeat\((\d+),/);
  assert.equal(tabs.length, 3);
  assert.ok(cols, 'dh-tabs 需要定义列数');
  assert.equal(Number(cols[1]), tabs.length);
});

test('render readable 模式为国内热点提供站内阅读入口', () => {
  const readable = render({ view: okView(), selectedSource: '', readable: true });
  assert.match(readable, /class="dh-title" href="https:\/\/example\.com\/a" target="_blank" rel="noopener noreferrer" data-read-url="https:\/\/example\.com\/a"/);
  assert.match(readable, /<button type="button" class="dh-read" data-read-url="https:\/\/example\.com\/a" data-read-title="话题一">站内阅读<\/button>/);
  assert.equal(readable.includes('查看原文'), true);

  const plain = render({ view: okView() });
  assert.equal(plain.includes('data-read-url'), false);
  assert.equal(plain.includes('站内阅读'), false);

  const noUrl = render({
    view: okView({ items: [{ rank: 1, title: '无链接', why: '', sources: ['weibo'], url: '' }] }),
    readable: true,
  });
  assert.equal(noUrl.includes('data-read-url'), false);
  assert.equal(noUrl.includes('站内阅读'), false);
});

test('站内阅读弹窗：三张榜都启用阅读入口，综合/AI 正文可翻译', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const html = read('public/index.html');
  for (const id of ['dh-reader', 'dh-reader-title', 'dh-reader-source', 'dh-reader-body', 'dh-reader-origin', 'dh-reader-close']) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  const app = read('public/app.js');
  assert.match(app, /readable:\s*true/);
  assert.match(app, /\/api\/daily-hot\/read\?board=/);
  assert.match(app, /\/api\/daily-hot\/read\/translate/);
  assert.match(app, /data-read-url/);
  assert.match(app, /function openDhReader/);
  assert.match(app, /function translateDhReader/);
  assert.match(app, /data-reader-translate-toggle/);
  assert.match(app, /data-reader-translate-retry/);
  assert.match(app, /dh-reader-close/);
  const css = read('public/daily-hot.css');
  assert.match(css, /\.dh-reader-dialog/);
  assert.match(css, /\.dh-reader-translate/);
  assert.match(css, /\.dh-read\b/);
  const server = read('server.js');
  assert.match(server, /\/api\\\/daily-hot\\\/read\$/);
  assert.match(server, /\/api\\\/daily-hot\\\/read\\\/translate\$/);
  assert.match(server, /dailyHotStore\.read\(board\)/);
  assert.match(server, /dailyHotReader\.read\(item, \{ board \}\)/);
  assert.match(server, /dailyHotTranslator\.translateReader\(article\)/);
  assert.match(server, /board !== 'general' && board !== 'ai'/);
});

test('render 翻译栏覆盖加载、完成、原文、失败和待翻译状态', () => {
  const loading = render({ view: okView(), translate: { state: 'loading', showOriginal: false, error: '' } });
  assert.match(loading, /class="dh-translate-bar"/);
  assert.equal(loading.includes('正在翻译成中文…'), true);
  assert.equal(loading.includes('data-translate-toggle'), false);

  const done = render({ view: okView(), translate: { state: 'done', showOriginal: false, error: '' } });
  assert.equal(done.includes('已翻译为中文'), true);
  assert.match(done, /data-translate-toggle/);
  assert.match(done, />显示原文</);
  assert.equal(done.includes('翻译新内容'), false);

  const stale = render({ view: okView(), translate: { state: 'done', showOriginal: false, stale: true } });
  assert.equal(stale.includes('已翻译为中文，有新内容'), true);
  assert.match(stale, /data-translate-retry>翻译新内容</);

  const staleOriginal = render({ view: okView(), translate: { state: 'done', showOriginal: true, stale: true } });
  assert.equal(staleOriginal.includes('当前显示英文原文'), true);
  assert.equal(staleOriginal.includes('data-translate-retry'), false);

  const original = render({ view: okView(), translate: { state: 'done', showOriginal: true, error: '' } });
  assert.equal(original.includes('当前显示英文原文'), true);
  assert.match(original, />显示中文</);

  const error = render({ view: okView(), translate: { state: 'error', error: 'AI 服务出错（HTTP 500）' } });
  assert.equal(error.includes('翻译暂不可用：AI 服务出错（HTTP 500）'), true);
  assert.match(error, /data-translate-retry/);

  const idle = render({ view: okView(), translate: { state: 'idle' } });
  assert.match(idle, /data-translate-retry>翻译成中文</);

  const escaped = render({ view: okView(), translate: { state: 'error', error: '<img src=x>' } });
  assert.equal(escaped.includes('<img src=x>'), false);
  assert.equal(escaped.includes('&lt;img src=x&gt;'), true);

  assert.equal(render({ view: okView() }).includes('dh-translate-bar'), false);
});

test('render 给已翻译条目加标记', () => {
  const translated = render({ view: okView({ items: [{ ...items[0], title: '中文标题', why: '中文原因', translated: true }] }) });
  assert.match(translated, /<span class="dh-translated" title="由 AI 翻译">译<\/span>/);
  assert.equal(translated.includes('中文标题'), true);
  assert.equal(render({ view: okView() }).includes('dh-translated'), false);
});

test('热点翻译：只由按钮主动触发，不在打开榜单时自动翻译', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const server = read('server.js');
  assert.match(server, /\/api\\\/daily-hot\\\/translate\$/);
  assert.match(server, /\/api\\\/daily-hot\\\/translate\\\/status\$/);
  assert.match(server, /board !== 'general' && board !== 'ai'/);
  assert.match(server, /dailyHotTranslator\.translate\(items\)/);
  const app = read('public/app.js');
  assert.match(app, /\/api\/daily-hot\/translate/);
  assert.match(app, /DAILY_HOT_TRANSLATABLE = new Set\(\['general', 'ai'\]\)/);
  assert.match(app, /function translateDailyHot\(/);
  assert.match(app, /data-translate-toggle/);
  assert.match(app, /data-translate-retry/);
  assert.match(app, /stale:/);
  assert.equal(/maybeTranslateDailyHot/.test(app), false);
  // 进入榜单和切换榜单时不会自动发起翻译
  const enter = app.slice(app.indexOf('async function enterDailyHot'), app.indexOf('const dhReader'));
  assert.equal(enter.includes('translateDailyHot'), false);
  const tabs = app.slice(
    app.indexOf("$$('#view-daily-hot .dh-tab').forEach(t => t.addEventListener('click'"),
    app.indexOf("$('#daily-hot-board').addEventListener('click'"));
  assert.equal(tabs.includes('translateDailyHot'), false);
  const boardClick = app.slice(
    app.indexOf("$('#daily-hot-board').addEventListener('click'"),
    app.indexOf("$('#dh-reader-close').addEventListener"));
  assert.match(boardClick, /translateDailyHot\(\)/);
  const css = read('public/daily-hot.css');
  assert.match(css, /\.dh-translate-bar/);
  assert.match(css, /\.dh-translate-btn\.start/);
  assert.match(css, /\.dh-translated/);
});

test('render 空榜或不可用时不显示翻译栏', () => {
  const empty = render({ view: okView({ state: 'empty', items: [] }), translate: { state: 'idle' } });
  assert.equal(empty.includes('dh-translate-bar'), false);
  const unavailable = render({ view: { ...okView(), state: 'unavailable', updatedAt: null, failure: true, items: [] }, translate: { state: 'idle' } });
  assert.equal(unavailable.includes('dh-translate-bar'), false);
});
