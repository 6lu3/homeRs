'use strict';
// 中转站模型列表获取（AI 设置里「获取模型」按钮）：node --test test/ai-config-models.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createAiConfig, AiConfigError, modelsUrl } = require('../lib/ai-config');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-ai-models-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

function setup(t) {
  const aiConfig = createAiConfig({ dataDir: tmpDir(t) });
  aiConfig.save({
    relays: [{ id: 'main', name: '主站', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-secret-main' }],
    services: {},
  });
  return aiConfig;
}

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
});

test('modelsUrl：按中转站地址推导 /models 地址', () => {
  assert.equal(modelsUrl('https://h.example.com'), 'https://h.example.com/v1/models');
  assert.equal(modelsUrl('https://h.example.com/v1'), 'https://h.example.com/v1/models');
  assert.equal(modelsUrl('https://h.example.com/openai/v1/'), 'https://h.example.com/openai/v1/models');
  assert.equal(modelsUrl('https://h.example.com/v1/chat/completions'), 'https://h.example.com/v1/models');
  assert.equal(modelsUrl('not a url'), '');
});

test('listModels：使用已保存中转站的地址和密钥，规范化、去重并排序模型列表', async t => {
  const aiConfig = setup(t);
  let seen;
  const fetchImpl = async (url, opts) => {
    seen = { url, opts };
    return jsonResponse({ object: 'list', data: [
      { id: 'gpt-4o', owned_by: 'openai' },
      { id: 'whisper-1' },
      { id: 'gpt-4o' },
      { id: ' bad\nid' },
      { id: '' },
      { id: 'claude-3' },
      { id: 123 },
      null,
    ] });
  };
  const result = await aiConfig.listModels({ relayId: 'main' }, { fetchImpl });
  assert.equal(seen.url, 'https://relay.example.com/v1/models');
  assert.equal(seen.opts.method, 'GET');
  assert.equal(seen.opts.redirect, 'error');
  assert.equal(seen.opts.headers.authorization, 'Bearer sk-secret-main');
  assert.equal(seen.opts.headers.accept, 'application/json');
  assert.deepEqual(result, {
    models: [
      { id: 'claude-3', label: 'claude-3' },
      { id: 'gpt-4o', label: 'gpt-4o' },
      { id: 'whisper-1', label: 'whisper-1' },
    ],
  });
  assert.equal(JSON.stringify(result).includes('sk-secret'), false);
});

test('listModels：支持尚未保存的新中转站，也兼容 models 数组格式', async t => {
  const aiConfig = setup(t);
  let seen;
  const fetchImpl = async (url, opts) => {
    seen = { url, opts };
    return jsonResponse({ models: [{ id: 'qwen-vl-max', display_name: '通义千问 VL' }, 'qwen-max'] });
  };
  const result = await aiConfig.listModels({ baseUrl: 'https://new.example.com/v1', apiKey: 'sk-new-key' }, { fetchImpl });
  assert.equal(seen.url, 'https://new.example.com/v1/models');
  assert.equal(seen.opts.headers.authorization, 'Bearer sk-new-key');
  assert.deepEqual(result, {
    models: [
      { id: 'qwen-max', label: 'qwen-max' },
      { id: 'qwen-vl-max', label: '通义千问 VL' },
    ],
  });
});

test('listModels：页面里新填写的密钥优先于已保存的密钥，留空则回退到已保存的密钥', async t => {
  const aiConfig = setup(t);
  const keys = [];
  const fetchImpl = async (url, opts) => {
    keys.push(opts.headers.authorization);
    return jsonResponse({ data: [{ id: 'm1' }] });
  };
  await aiConfig.listModels({ relayId: 'main', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-draft' }, { fetchImpl });
  await aiConfig.listModels({ relayId: 'main', baseUrl: 'https://relay.example.com/v1', apiKey: '' }, { fetchImpl });
  assert.deepEqual(keys, ['Bearer sk-draft', 'Bearer sk-secret-main']);
});

test('listModels：缺少地址、密钥或中转站时直接报错，不发起请求', async t => {
  const aiConfig = setup(t);
  let called = false;
  const fetchImpl = async () => { called = true; return jsonResponse({ data: [] }); };
  await assert.rejects(aiConfig.listModels({ relayId: 'missing' }, { fetchImpl }), err => err instanceof AiConfigError && /中转站/.test(err.message));
  await assert.rejects(aiConfig.listModels({ baseUrl: 'https://x.example.com' }, { fetchImpl }), err => err instanceof AiConfigError && /API Key/.test(err.message));
  await assert.rejects(aiConfig.listModels({ baseUrl: 'ftp://x.example.com', apiKey: 'k' }, { fetchImpl }), err => err instanceof AiConfigError && /接口地址/.test(err.message));
  assert.equal(called, false);
});

test('listModels：鉴权失败、接口不存在、格式错误与空列表给出可操作的提示，且不泄露密钥', async t => {
  const aiConfig = setup(t);
  const rejectWith = (response, pattern) => assert.rejects(
    aiConfig.listModels({ relayId: 'main' }, { fetchImpl: async () => response }),
    err => {
      assert.equal(err instanceof AiConfigError, true);
      assert.match(err.message, pattern);
      assert.equal(err.message.includes('sk-secret-main'), false);
      assert.equal(JSON.stringify(err).includes('sk-secret-main'), false);
      return true;
    });
  await rejectWith(jsonResponse({ error: 'bad key' }, 401), /API Key/);
  await rejectWith(jsonResponse({ error: 'forbidden' }, 403), /API Key/);
  await rejectWith(jsonResponse({ error: 'not found' }, 404), /模型列表/);
  await rejectWith(new Response('<html>bad gateway</html>', { status: 502 }), /HTTP 502/);
  await rejectWith(new Response('not json', { status: 200 }), /格式不正确/);
  await rejectWith(jsonResponse({ data: [] }), /没有返回可用模型/);
  await rejectWith(jsonResponse({ data: Array.from({ length: 5001 }, (_, i) => ({ id: 'm' + i })) }), /过长|格式/);
});

test('listModels：超时与网络错误转换为中文提示', async t => {
  const aiConfig = setup(t);
  await assert.rejects(
    aiConfig.listModels({ relayId: 'main' }, { fetchImpl: async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); } }),
    err => err instanceof AiConfigError && /超时/.test(err.message),
  );
  await assert.rejects(
    aiConfig.listModels({ relayId: 'main' }, { fetchImpl: async () => { throw new TypeError('fetch failed'); } }),
    err => err instanceof AiConfigError && /无法连接/.test(err.message),
  );
});
