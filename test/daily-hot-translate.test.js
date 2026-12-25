'use strict';
// 每日热点翻译测试：node test/daily-hot-translate.test.js
// 全部离线：假的 fetch、临时目录、假的模型配置。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createDailyHotTranslator, TranslateError, buildPrompt, parseTranslationReply, hasChinese,
} = require('../lib/daily-hot-translate');

const KEY = 'sk-secret-translate';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dh-translate-'));
const cfg = (over = {}) => ({
  enabled: true, url: 'https://ai.example/v1/chat/completions', key: KEY, model: 'test-model',
  format: 'openai', extra: {}, timeoutSec: 30, ...over,
});
const openaiReply = obj => new Response(JSON.stringify({
  choices: [{ message: { content: typeof obj === 'string' ? obj : JSON.stringify(obj) } }],
}), { status: 200, headers: { 'content-type': 'application/json' } });

test('hasChinese 判断文本是否包含中文', () => {
  assert.equal(hasChinese('OpenAI releases a new model'), false);
  assert.equal(hasChinese('OpenAI 发布新模型'), true);
  assert.equal(hasChinese(''), false);
  assert.equal(hasChinese(null), false);
  assert.equal(hasChinese(undefined), false);
});

test('buildPrompt 带上每条标题、原因与序号', () => {
  const prompt = buildPrompt([
    { title: 'OpenAI ships new model', why: 'Developers are testing it.' },
    { title: 'Europe debates AI rules', why: 'Lawmakers voted.' },
  ]);
  assert.match(prompt, /"id":1/);
  assert.match(prompt, /"id":2/);
  assert.match(prompt, /OpenAI ships new model/);
  assert.match(prompt, /Europe debates AI rules/);
  assert.match(prompt, /只返回 JSON/);
});

test('parseTranslationReply 容错解析并清洗模型返回', () => {
  const longTitle = '长'.repeat(260);
  const longWhy = '因'.repeat(450);
  const map = parseTranslationReply('```json\n' + JSON.stringify({
    items: [
      { id: 1, title: ' 标题一 ', why: ' 原因一 ' },
      { id: 2, title: longTitle, why: longWhy },
      { id: 9, title: '不存在的序号', why: '忽略' },
      { id: 1, title: '重复序号', why: '忽略' },
    ],
  }) + '\n```', 2);
  assert.equal(map.size, 2);
  assert.deepEqual(map.get(1), { title: '标题一', why: '原因一' });
  assert.equal([...map.get(2).title].length, 200);
  assert.equal([...map.get(2).why].length, 400);
  assert.equal(parseTranslationReply('这不是 JSON', 2).size, 0);
  assert.equal(parseTranslationReply('{"items":"x"}', 2).size, 0);
  assert.equal(parseTranslationReply('{"items":[{"id":1,"title":""}]}', 2).size, 0);
  assert.equal(parseTranslationReply('', 2).size, 0);
});

test('翻译调用已配置的模型、缓存结果并跳过中文条目', async () => {
  const dir = tmp();
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return openaiReply({
      items: [
        { id: 1, title: 'OpenAI 发布新模型', why: '开发者正在测试。' },
        { id: 2, title: '欧洲讨论 AI 规则', why: '' },
      ],
    });
  };
  const items = [
    { title: 'OpenAI launches a new model', why: 'Developers are testing it.', url: 'https://example.com/1' },
    { title: 'Europe debates AI rules', why: 'Lawmakers voted on the bill.', url: 'https://example.com/2' },
    { title: '微博热搜中文话题', why: '已经是中文', url: 'https://example.com/3' },
  ];
  const tr = createDailyHotTranslator({ getConfig: () => cfg(), dataDir: dir, fetchImpl, log: () => {} });
  const out = await tr.translate(items);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, cfg().url);
  assert.equal(calls[0].init.headers.authorization, 'Bearer ' + KEY);
  assert.equal(calls[0].init.body.includes(KEY), false);
  const sent = JSON.parse(calls[0].init.body);
  assert.match(sent.messages[0].content, /OpenAI launches a new model/);
  assert.equal(sent.messages[0].content.includes('微博热搜中文话题'), false);
  assert.deepEqual(out['https://example.com/1'], { title: 'OpenAI 发布新模型', why: '开发者正在测试。' });
  // 模型漏译 why 时保留原英文原因，不用空字符串覆盖
  assert.deepEqual(out['https://example.com/2'], { title: '欧洲讨论 AI 规则', why: 'Lawmakers voted on the bill.' });
  assert.equal('https://example.com/3' in out, false);

  // 再翻一次直接走缓存
  const again = await tr.translate(items);
  assert.equal(calls.length, 1);
  assert.deepEqual(again, out);

  // 新实例从缓存文件读取，不再请求模型
  let reloadCalls = 0;
  const tr2 = createDailyHotTranslator({
    getConfig: () => cfg(), dataDir: dir, log: () => {},
    fetchImpl: async () => { reloadCalls++; throw new Error('不应请求模型'); },
  });
  assert.deepEqual(await tr2.translate(items), out);
  assert.equal(reloadCalls, 0);
});

test('只把未缓存的条目发给模型', async () => {
  const dir = tmp();
  const prompts = [];
  const fetchImpl = async (url, init) => {
    prompts.push(JSON.parse(init.body).messages[0].content);
    return openaiReply({ items: [{ id: 1, title: '中文标题', why: '中文原因' }] });
  };
  const tr = createDailyHotTranslator({ getConfig: () => cfg(), dataDir: dir, fetchImpl, log: () => {} });
  const a = { title: 'Old item headline', why: 'Old reason.', url: 'https://example.com/a' };
  await tr.translate([a]);
  const b = { title: 'Fresh item headline', why: 'Fresh reason.', url: 'https://example.com/b' };
  const out = await tr.translate([a, b]);
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].includes('Old item headline'), false);
  assert.equal(prompts[1].includes('Fresh item headline'), true);
  assert.deepEqual(out['https://example.com/a'], { title: '中文标题', why: '中文原因' });
  assert.deepEqual(out['https://example.com/b'], { title: '中文标题', why: '中文原因' });
});

test('未配置文字模型时返回 503 且不发请求', async () => {
  let calls = 0;
  const tr = createDailyHotTranslator({
    getConfig: () => ({ enabled: false }), dataDir: tmp(), log: () => {},
    fetchImpl: async () => { calls++; return openaiReply({ items: [] }); },
  });
  await assert.rejects(
    tr.translate([{ title: 'Hello world', why: 'Reason', url: 'https://example.com/1' }]),
    e => e instanceof TranslateError && e.status === 503 && e.message.includes('文字模型'),
  );
  assert.equal(calls, 0);
});

test('上游失败或返回无法解析的内容时报 502 且不写缓存', async () => {
  const dir = tmp();
  let mode = 'http';
  const tr = createDailyHotTranslator({
    getConfig: () => cfg(), dataDir: dir, log: () => {},
    fetchImpl: async () => {
      if (mode === 'http') return new Response('bad', { status: 500 });
      if (mode === 'garbage') return openaiReply('不是 JSON');
      return openaiReply({ items: [] });
    },
  });
  const item = { title: 'Some English headline', why: 'Some reason.', url: 'https://example.com/1' };
  await assert.rejects(tr.translate([item]), e => e instanceof TranslateError && e.status === 502 && e.message.includes('HTTP 500'));
  mode = 'garbage';
  await assert.rejects(tr.translate([item]), e => e instanceof TranslateError && e.status === 502 && e.message === 'AI 返回了无法理解的翻译内容，请重试');
  mode = 'empty';
  await assert.rejects(tr.translate([item]), e => e instanceof TranslateError && e.status === 502);
  assert.equal(fs.existsSync(path.join(dir, 'translations.json')), false);
});

test('支持 anthropic 格式的模型接口', async () => {
  let seen;
  const tr = createDailyHotTranslator({
    getConfig: () => cfg({ url: 'https://ai.example/v1/messages', format: 'anthropic' }),
    dataDir: tmp(), log: () => {},
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return new Response(JSON.stringify({
        content: [{ type: 'text', text: JSON.stringify({ items: [{ id: 1, title: '中文标题', why: '中文原因' }] }) }],
      }), { status: 200 });
    },
  });
  const out = await tr.translate([{ title: 'English title', why: 'English reason', url: 'https://example.com/1' }]);
  assert.equal(seen.url, 'https://ai.example/v1/messages');
  assert.equal(seen.init.headers['x-api-key'], KEY);
  assert.equal(seen.init.headers.authorization, undefined);
  assert.equal(JSON.parse(seen.init.body).messages[0].role, 'user');
  assert.deepEqual(out['https://example.com/1'], { title: '中文标题', why: '中文原因' });
});

test('同一批条目并发请求只调用一次模型', async () => {
  let calls = 0;
  const tr = createDailyHotTranslator({
    getConfig: () => cfg(), dataDir: tmp(), log: () => {},
    fetchImpl: async () => {
      calls++;
      await new Promise(resolve => setTimeout(resolve, 20));
      return openaiReply({ items: [{ id: 1, title: '并发标题', why: '并发原因' }] });
    },
  });
  const items = [{ title: 'Concurrent headline', why: 'Concurrent reason.', url: 'https://example.com/1' }];
  const [a, b] = await Promise.all([tr.translate(items), tr.translate(items)]);
  assert.equal(calls, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(a['https://example.com/1'], { title: '并发标题', why: '并发原因' });
});

test('忽略没有合法链接或空标题的条目', async () => {
  let calls = 0;
  const tr = createDailyHotTranslator({
    getConfig: () => cfg(), dataDir: tmp(), log: () => {},
    fetchImpl: async () => { calls++; return openaiReply({ items: [] }); },
  });
  const out = await tr.translate([
    null,
    { title: '', url: 'https://example.com/x' },
    { title: 'English headline', why: 'x', url: '' },
    { title: 'English headline', why: 'x', url: 'javascript:alert(1)' },
  ]);
  assert.deepEqual(out, {});
  assert.equal(calls, 0);
});

test('模型漏返回部分条目时最多补翻一轮，不会无限调用', async () => {
  let calls = 0;
  const tr = createDailyHotTranslator({
    getConfig: () => cfg(), dataDir: tmp(), log: () => {},
    fetchImpl: async (url, init) => {
      calls++;
      const prompt = JSON.parse(init.body).messages[0].content;
      const ids = [...prompt.matchAll(/"id":(\d+)/g)].map(m => Number(m[1]));
      return openaiReply({ items: [{ id: ids[0], title: '只翻第一条', why: '原因' }] });
    },
  });
  const items = [
    { title: 'First English headline', why: 'Reason one.', url: 'https://example.com/1' },
    { title: 'Second English headline', why: 'Reason two.', url: 'https://example.com/2' },
    { title: 'Third English headline', why: 'Reason three.', url: 'https://example.com/3' },
  ];
  const out = await tr.translate(items);
  assert.equal(calls, 2);
  assert.deepEqual(out['https://example.com/1'], { title: '只翻第一条', why: '原因' });
  assert.deepEqual(out['https://example.com/2'], { title: '只翻第一条', why: '原因' });
  assert.equal('https://example.com/3' in out, false);
});

test('每日翻译次数上限：超过后不再调用模型，缓存命中不消耗次数', async () => {
  let calls = 0;
  const tr = createDailyHotTranslator({
    getConfig: () => cfg({ dailyLimit: 1 }), dataDir: tmp(), log: () => {},
    fetchImpl: async () => { calls++; return openaiReply({ items: [{ id: 1, title: '中文标题', why: '中文原因' }] }); },
  });
  await tr.translate([{ title: 'First headline', why: 'Reason.', url: 'https://example.com/1' }]);
  await assert.rejects(
    tr.translate([{ title: 'Second headline', why: 'Reason.', url: 'https://example.com/2' }]),
    e => e instanceof TranslateError && e.status === 429 && e.message.includes('次数'),
  );
  assert.equal(calls, 1);
  const cached = await tr.translate([{ title: 'First headline', why: 'Reason.', url: 'https://example.com/1' }]);
  assert.deepEqual(cached['https://example.com/1'], { title: '中文标题', why: '中文原因' });
  assert.equal(calls, 1);
});

test('热点翻译关闭或未配置好时使用配置给出的原因', async () => {
  for (const problem of ['热点翻译已关闭', '还没有填写模型']) {
    const tr = createDailyHotTranslator({
      getConfig: () => ({ enabled: false, problem }), dataDir: tmp(), log: () => {},
      fetchImpl: async () => { throw new Error('不应请求'); },
    });
    await assert.rejects(
      tr.translate([{ title: 'English headline', why: 'Reason.', url: 'https://example.com/1' }]),
      e => e instanceof TranslateError && e.status === 503 && e.message === problem,
    );
  }
});

test('正文翻译：翻译标题和段落，跳过已是中文的段落，并缓存结果', async () => {
  const dir = tmp();
  const prompts = [];
  const fetchImpl = async (url, init) => {
    const prompt = JSON.parse(init.body).messages[0].content;
    prompts.push(prompt);
    const ids = [...prompt.matchAll(/"id":(\d+)/g)].map(m => Number(m[1]));
    return openaiReply({
      title: prompt.includes('"title":"AI story"') ? 'AI 新闻标题' : '',
      segments: ids.map(id => ({ id, text: `中文译文${id}` })),
    });
  };
  const tr = createDailyHotTranslator({ getConfig: () => cfg(), dataDir: dir, fetchImpl, log: () => {} });
  const data = {
    ok: true, mode: 'article', title: 'AI story', site: 'Example',
    url: 'https://news.example/story', finalUrl: 'https://news.example/story',
    originalUrl: 'https://news.example/story', fetchedAt: '2026-12-25T00:00:00.000Z',
    paragraphs: ['First English paragraph.', '已经是中文的段落。', 'Second English paragraph.'],
  };
  const out = await tr.translateReader(data);
  assert.equal(out.translated, true);
  assert.equal(out.title, 'AI 新闻标题');
  assert.deepEqual(out.paragraphs, ['中文译文1', '已经是中文的段落。', '中文译文2']);
  assert.equal(out.site, 'Example');
  assert.equal(out.url, 'https://news.example/story');
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].includes('已经是中文的段落。'), false);

  const again = await tr.translateReader(data);
  assert.equal(prompts.length, 1);
  assert.deepEqual(again.paragraphs, out.paragraphs);

  let reloadCalls = 0;
  const tr2 = createDailyHotTranslator({
    getConfig: () => cfg(), dataDir: dir, log: () => {},
    fetchImpl: async () => { reloadCalls++; throw new Error('不应请求模型'); },
  });
  const reloaded = await tr2.translateReader(data);
  assert.deepEqual(reloaded.paragraphs, out.paragraphs);
  assert.equal(reloaded.title, out.title);
  assert.equal(reloadCalls, 0);
});

test('正文翻译：支持相关新闻摘要模式，并保留链接与来源', async () => {
  const prompts = [];
  const tr = createDailyHotTranslator({
    getConfig: () => cfg(), dataDir: tmp(), log: () => {},
    fetchImpl: async (url, init) => {
      const prompt = JSON.parse(init.body).messages[0].content;
      prompts.push(prompt);
      const ids = [...prompt.matchAll(/"id":(\d+)/g)].map(m => Number(m[1]));
      return openaiReply({
        title: prompt.includes('"title":"Topic"') ? '话题' : '',
        segments: ids.map(id => ({ id, text: `中文内容${id}` })),
      });
    },
  });
  const data = {
    mode: 'search', title: 'Topic', paragraphs: [], originalUrl: 'https://news.example/topic',
    results: [
      { title: 'Report one', url: 'https://a.example/1', site: 'Site A', summary: 'Summary one.' },
      { title: 'Report two', url: 'https://b.example/2', site: 'Site B', summary: 'Summary two.' },
    ],
  };
  const out = await tr.translateReader(data);
  assert.equal(out.title, '话题');
  assert.equal(out.results.length, 2);
  assert.equal(out.results[0].url, 'https://a.example/1');
  assert.equal(out.results[0].site, 'Site A');
  assert.equal(out.results[0].title, '中文内容1');
  assert.equal(out.results[0].summary, '中文内容2');
  assert.equal(out.results[1].title, '中文内容3');
  assert.equal(out.results[1].summary, '中文内容4');
  assert.equal(prompts.length, 1);
});

test('正文翻译：长文分段调用模型，标题只在第一段请求，整篇只记一次用量', async () => {
  let calls = 0;
  const titleRequests = [];
  const tr = createDailyHotTranslator({
    getConfig: () => cfg({ dailyLimit: 1 }), dataDir: tmp(), log: () => {},
    fetchImpl: async (url, init) => {
      calls++;
      const prompt = JSON.parse(init.body).messages[0].content;
      titleRequests.push(prompt.includes('"title":"Big story"'));
      const ids = [...prompt.matchAll(/"id":(\d+)/g)].map(m => Number(m[1]));
      return openaiReply({
        title: prompt.includes('"title":"Big story"') ? '大新闻' : '',
        segments: ids.map(id => ({ id, text: `第${id}段` })),
      });
    },
  });
  const paragraphs = Array.from({ length: 8 }, (_, i) => `Paragraph ${i + 1} ` + 'word '.repeat(240).trim());
  const out = await tr.translateReader({
    mode: 'article', title: 'Big story', originalUrl: 'https://news.example/big', paragraphs,
  });
  assert.ok(calls >= 2, '长文应拆成多次请求');
  assert.equal(titleRequests[0], true);
  assert.equal(titleRequests.slice(1).every(v => v === false), true);
  assert.equal(out.title, '大新闻');
  assert.equal(out.paragraphs.length, 8);
  out.paragraphs.forEach((p, i) => assert.equal(p, `第${i + 1}段`));

  // 每日上限为 1：虽然内部调用了多次模型，整篇只算一次；另一篇就不能再翻
  await assert.rejects(
    tr.translateReader({ mode: 'article', title: 'Other', originalUrl: 'https://news.example/other', paragraphs: ['Another English paragraph.'] }),
    e => e instanceof TranslateError && e.status === 429 && e.message.includes('次数'),
  );
});

test('正文翻译：模型漏译段落后重试一次，仍不完整则报 502 且不写缓存', async () => {
  const dir = tmp();
  let calls = 0;
  const tr = createDailyHotTranslator({
    getConfig: () => cfg(), dataDir: dir, log: () => {},
    fetchImpl: async () => {
      calls++;
      return openaiReply({ title: '标题', segments: [{ id: 1, text: '只翻第一段' }] });
    },
  });
  await assert.rejects(
    tr.translateReader({
      mode: 'article', title: 'Title', originalUrl: 'https://news.example/x',
      paragraphs: ['First English paragraph.', 'Second English paragraph.'],
    }),
    e => e instanceof TranslateError && e.status === 502 && e.message.includes('不完整'),
  );
  assert.equal(calls, 2);
  assert.equal(fs.existsSync(path.join(dir, 'reader-translations.json')), false);
});

test('正文翻译：内容已经是中文时不调用模型也不消耗每日次数', async () => {
  let calls = 0;
  const tr = createDailyHotTranslator({
    getConfig: () => cfg({ dailyLimit: 1 }), dataDir: tmp(), log: () => {},
    fetchImpl: async () => { calls++; return openaiReply({ title: '', segments: [] }); },
  });
  const data = { mode: 'summary', title: '中文标题', originalUrl: 'https://news.example/cn', paragraphs: ['这已经是中文内容。'] };
  const out = await tr.translateReader(data);
  assert.equal(calls, 0);
  assert.deepEqual(out.paragraphs, ['这已经是中文内容。']);
  assert.equal(out.title, '中文标题');
});
