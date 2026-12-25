'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  createDailyHotReader, ReaderError, extractArticle, parse360News, parseBaiduHotDesc,
} = require('../lib/daily-hot-reader');

const resolveHost = async () => ['93.184.216.34'];
const html = (body, status = 200, type = 'text/html; charset=utf-8') => new Response(body, { status, headers: { 'content-type': type } });

const searchHtml = (results) => '<html><body><ul class="result">' + results.map((r, i) => (
  `<li class="res-list ${i % 2 ? 'pure-txt' : 'full-txtnews'}" data-url="${r.url}">` +
  `<a href="${r.url}" title="${r.title}"><h3 class="g-title"><div>${r.title}</div></h3>` +
  `<p class="summary g-ellipsis3">${r.summary}</p><p class="info"><cite class="sitename">${r.site}</cite></p></a></li>`
)).join('') + '</ul></body></html>';

const articleHtml = (title, paragraphs) => '<!doctype html><html><head><meta property="og:title" content="' + title + '">' +
  '<meta property="og:site_name" content="示例网"><script>var hidden = "<p>不应出现</p>";</script></head><body><nav>导航</nav>' +
  paragraphs.map(p => '<p>' + p + '</p>').join('') + '</body></html>';

test('extractArticle 提取标题、站点和正文，去掉脚本、导航、重复与声明', () => {
  const raw = '<!doctype html><html><head><meta property="og:title" content="测试 &amp; 标题">' +
    '<meta property="og:site_name" content="示例网"><script>var x = "<p>脚本里的段落不应该出现</p>";</script>' +
    '<style>.x{color:red}</style></head><body><nav>首页 导航</nav><h1>页面 H1</h1>' +
    '<p>第一段正文内容，长度足够用于测试提取逻辑。</p>' +
    '<p>免责声明：本文仅代表作者观点，不构成任何建议。</p>' +
    '<p>第二段&nbsp;正文 &#x4E2D; 内容。</p>' +
    '<p>第一段正文内容，长度足够用于测试提取逻辑。</p>' +
    '<p>短</p></body></html>';
  const out = extractArticle(raw, { baseUrl: 'https://example.com/a.html' });
  assert.equal(out.title, '测试 & 标题');
  assert.equal(out.site, '示例网');
  assert.deepEqual(out.paragraphs, [
    '第一段正文内容，长度足够用于测试提取逻辑。',
    '第二段 正文 中 内容。',
  ]);
  assert.equal(out.paragraphs.join('').includes('脚本'), false);
  assert.equal(out.paragraphs.join('').includes('导航'), false);
});

test('parse360News 解析直链、标题、摘要和来源', () => {
  const raw = searchHtml([
    { url: 'https://news.example/a.html', title: '第一条 &amp; 新闻', summary: '摘要一', site: '示例网' },
    { url: 'https://www.so.com/link?m=x', title: '360 内链', summary: '应被忽略', site: '360' },
    { url: 'https://news.example/b.html', title: '第二条新闻', summary: '摘要二', site: '第二个站' },
  ]);
  const rows = parse360News(raw);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { title: '第一条 & 新闻', url: 'https://news.example/a.html', summary: '摘要一', site: '示例网' });
  assert.equal(rows[1].url, 'https://news.example/b.html');
  assert.deepEqual(parse360News('<html></html>'), []);
});

test('parseBaiduHotDesc 按标题匹配百度热搜摘要', () => {
  const data = { data: { cards: [{ content: [
    { word: '其他话题', desc: '无关摘要' },
    { word: '字节跳动上海拿地', desc: '这是百度热搜的摘要内容。' },
  ] }] } };
  const raw = '<!--s-data:' + JSON.stringify(data) + '--><html></html>';
  assert.equal(parseBaiduHotDesc(raw, '字节跳动上海拿地，规划面积超10万㎡'), '这是百度热搜的摘要内容。');
  assert.equal(parseBaiduHotDesc(raw, '不存在的话题'), null);
  assert.equal(parseBaiduHotDesc('<html></html>', '任意'), null);
});

test('抓取流程：搜索 → 跳过失败结果 → 提取正文，并缓存结果', async () => {
  const calls = [];
  const reader = createDailyHotReader({
    resolveHost,
    fetchImpl: async url => {
      calls.push(url);
      if (url.startsWith('https://news.so.com/ns?q=')) {
        return html(searchHtml([
          { url: 'https://bad.example/a.html', title: '打不开的文章', summary: '摘要一', site: '失败站' },
          { url: 'https://good.example/a.html', title: '能打开的文章', summary: '摘要二', site: '示例网' },
        ]));
      }
      if (url === 'https://bad.example/a.html') return html('forbidden', 403);
      if (url === 'https://good.example/a.html') {
        return html(articleHtml('完整标题', [
          '第一段完整正文，这里提供足够多的文字以便通过正文长度检查与展示测试。',
          '第二段完整正文，同样包含足够的内容来确认正文提取成功并且顺序正确。',
        ]));
      }
      throw new Error('unexpected ' + url);
    },
  });
  const item = { title: '测试热点', url: 'https://s.weibo.com/weibo?q=test' };
  const result = await reader.read(item);
  assert.equal(result.mode, 'article');
  assert.equal(result.title, '完整标题');
  assert.equal(result.site, '示例网');
  assert.equal(result.url, 'https://good.example/a.html');
  assert.equal(result.originalUrl, item.url);
  assert.equal(result.paragraphs.length, 2);
  assert.match(result.fetchedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(calls.filter(u => u.startsWith('https://news.so.com/ns?q=')).length, 1);
  assert.ok(calls.includes('https://bad.example/a.html'));
  assert.ok(calls.includes('https://good.example/a.html'));

  await reader.read(item);
  assert.equal(calls.filter(u => u.startsWith('https://news.so.com/ns?q=')).length, 1);
});

test('抓取流程：文章都打不开时退回相关新闻摘要', async () => {
  const reader = createDailyHotReader({
    resolveHost,
    fetchImpl: async url => {
      if (url.startsWith('https://news.so.com/ns?q=')) {
        return html(searchHtml([
          { url: 'https://one.example/a.html', title: '报道一', summary: '摘要一', site: '站点一' },
          { url: 'https://two.example/b.html', title: '报道二', summary: '摘要二', site: '站点二' },
        ]));
      }
      return html('blocked', 403);
    },
  });
  const result = await reader.read({ title: '热点', url: 'https://www.zhihu.com/question/1' });
  assert.equal(result.mode, 'search');
  assert.equal(result.title, '热点');
  assert.deepEqual(result.results.map(r => r.summary), ['摘要一', '摘要二']);
  assert.deepEqual(result.paragraphs, []);
});

test('抓取流程：搜索无结果时退回百度热搜摘要', async () => {
  const data = { data: { cards: [{ content: [{ word: '热点标题', desc: '百度热搜摘要内容，足够展示。' }] }] } };
  const reader = createDailyHotReader({
    resolveHost,
    fetchImpl: async url => {
      if (url.startsWith('https://news.so.com/ns?q=')) return html('<html></html>');
      if (url.startsWith('https://top.baidu.com/')) return html('<!--s-data:' + JSON.stringify(data) + '-->');
      throw new Error('unexpected ' + url);
    },
  });
  const result = await reader.read({ title: '热点标题', url: 'https://www.baidu.com/s?wd=x' });
  assert.equal(result.mode, 'summary');
  assert.deepEqual(result.paragraphs, ['百度热搜摘要内容，足够展示。']);
  assert.equal(result.site, '百度热搜');
});

test('抓取流程：拒绝内网链接、非网页内容和无内容结果', async () => {
  const calls = [];
  const reader = createDailyHotReader({
    resolveHost,
    fetchImpl: async url => {
      calls.push(url);
      if (url.startsWith('https://news.so.com/ns?q=')) {
        return html(searchHtml([
          { url: 'http://127.0.0.1/secret', title: '内网地址', summary: '', site: '内网' },
          { url: 'https://files.example/a.pdf', title: 'PDF 文件', summary: '', site: '文件站' },
        ]));
      }
      if (url === 'https://files.example/a.pdf') return html('%PDF-1.4', 200, 'application/pdf');
      throw new Error('unexpected ' + url);
    },
  });
  await assert.rejects(reader.read({ title: '热点', url: 'https://example.com/hot' }),
    error => error instanceof ReaderError && error.message.includes('无法读取'));
  assert.equal(calls.some(url => url.startsWith('http://127.0.0.1')), false);
  await assert.rejects(createDailyHotReader({ resolveHost }).read({ title: 'x', url: 'javascript:alert(1)' }),
    error => error instanceof ReaderError && error.status === 400);
});

test('综合/AI 站内阅读：直接抓取证据链接正文，并缓存结果', async () => {
  const calls = [];
  const reader = createDailyHotReader({
    resolveHost,
    fetchImpl: async url => {
      calls.push(url);
      if (url === 'https://news.example/story') {
        return html(articleHtml('AI story headline', [
          'The first paragraph of the English article has enough text to be extracted.',
          'The second paragraph continues with more details about the topic.',
        ]));
      }
      throw new Error('unexpected ' + url);
    },
  });
  const item = { title: 'AI story headline', why: 'People are talking about it.', url: 'https://news.example/story' };
  const result = await reader.read(item, { board: 'general' });
  assert.equal(result.mode, 'article');
  assert.equal(result.title, 'AI story headline');
  assert.equal(result.site, '示例网');
  assert.equal(result.url, 'https://news.example/story');
  assert.equal(result.originalUrl, 'https://news.example/story');
  assert.equal(result.paragraphs.length, 2);
  assert.match(result.paragraphs[0], /first paragraph/);
  assert.equal(calls.some(u => u.includes('news.so.com')), false);

  await reader.read(item, { board: 'general' });
  assert.equal(calls.length, 1);
});

test('综合/AI 站内阅读：直接抓取失败时退回搜索相关报道', async () => {
  const calls = [];
  const reader = createDailyHotReader({
    resolveHost,
    fetchImpl: async url => {
      calls.push(url);
      if (url === 'https://news.example/blocked') return html('forbidden', 403);
      if (url.startsWith('https://news.so.com/ns?q=')) {
        return html(searchHtml([
          { url: 'https://good.example/report.html', title: '相关报道', summary: '摘要', site: '报道站' },
        ]));
      }
      if (url === 'https://good.example/report.html') {
        return html(articleHtml('相关报道标题', [
          '这是搜索到的相关报道正文第一段，内容足够长以便通过正文长度检查与展示测试。',
          '这是相关报道正文第二段，同样提供足够的内容完成提取并确认顺序正确。',
        ]));
      }
      throw new Error('unexpected ' + url);
    },
  });
  const result = await reader.read({ title: 'Topic', why: 'Reason.', url: 'https://news.example/blocked' }, { board: 'ai' });
  assert.equal(result.mode, 'article');
  assert.equal(result.url, 'https://good.example/report.html');
  assert.equal(result.originalUrl, 'https://news.example/blocked');
  assert.equal(result.paragraphs.length, 2);
  assert.ok(calls.some(u => u.startsWith('https://news.so.com/ns?q=')));
});

test('综合/AI 站内阅读：抓不到正文时用上榜原因兜底', async () => {
  const reader = createDailyHotReader({
    resolveHost,
    fetchImpl: async url => {
      if (url === 'https://news.example/blocked') return html('forbidden', 403);
      if (url.startsWith('https://news.so.com/ns?q=')) return html('<html></html>');
      throw new Error('unexpected ' + url);
    },
  });
  const result = await reader.read({
    title: 'Topic', why: 'This is why the topic is spiking.', url: 'https://news.example/blocked',
  }, { board: 'general' });
  assert.equal(result.mode, 'summary');
  assert.equal(result.title, 'Topic');
  assert.deepEqual(result.paragraphs, ['This is why the topic is spiking.']);
  assert.equal(result.site, '热点摘要');
});

test('综合/AI 站内阅读：拒绝不安全的证据链接', async () => {
  const calls = [];
  const reader = createDailyHotReader({
    resolveHost: async () => ['10.0.0.8'],
    fetchImpl: async url => { calls.push(url); throw new Error('不应请求'); },
  });
  await assert.rejects(
    reader.read({ title: 'Topic', why: 'Reason.', url: 'https://internal.example/post' }, { board: 'general' }),
    error => error instanceof ReaderError && error.status === 400,
  );
  assert.equal(calls.length, 0);
});
