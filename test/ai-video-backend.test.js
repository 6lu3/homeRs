'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { TokenSanlingBackend, createBackendRegistry } = require('../lib/ai-video/backend');
const { loadModelConfig, findProfile } = require('../lib/ai-video/models');
const path = require('node:path');

const KEY = 'sk-test-secret-key-1234567890';
const models = loadModelConfig(path.join(__dirname, '..', 'config', 'ai-video-models.json'));

function jsonRes(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

test('中转站适配层：提交、轮询、模型列表与鉴权头', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    if (url.endsWith('/v1/video/generations') && opts.method === 'POST') {
      return jsonRes({ code: 200, data: { task_id: 'k-1', status: 'submitted', cost: 0.5 } });
    }
    if (url.endsWith('/v1/video/generations/k-1')) {
      return jsonRes({ data: { task_id: 'k-1', status: 'succeed', video_url: 'https://cdn.example.com/v.mp4', cost: 0.7 } });
    }
    if (url.endsWith('/v1/models')) {
      return jsonRes({ data: [{ id: 'kling-v1-6' }, { id: 'sora-2' }] });
    }
    return jsonRes({ error: 'not found' }, 404);
  };
  const backend = new TokenSanlingBackend({ baseUrl: 'https://token.sanlingsk.com', apiKey: KEY, fetchImpl, timeoutMs: 5000 });
  const profile = findProfile([...models.models.values()], 'kling-v1-6');

  const submitted = await backend.submit({ prompt: '一只猫', duration: 5, resolution: '720p' }, { profile });
  assert.equal(submitted.upstreamTaskId, 'k-1');
  assert.equal(submitted.statusRaw, 'submitted');
  assert.equal(submitted.cost.amount, 0.5);
  assert.equal(calls[0].url, 'https://token.sanlingsk.com/v1/video/generations');
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.headers.Authorization, `Bearer ${KEY}`);
  const sent = JSON.parse(calls[0].opts.body);
  assert.equal(sent.model, 'kling-v1-6');
  assert.equal(sent.prompt, '一只猫');
  assert.equal(sent.duration, 5);
  assert.equal(sent.resolution, '720p');

  const polled = await backend.poll('k-1');
  assert.equal(calls[1].url, 'https://token.sanlingsk.com/v1/video/generations/k-1');
  assert.equal(calls[1].opts.method, 'GET');
  assert.equal(polled.statusRaw, 'succeed');
  assert.equal(polled.videoUrl, 'https://cdn.example.com/v.mp4');
  assert.equal(polled.cost.amount, 0.7);

  const ids = await backend.listModels();
  assert.deepEqual(ids, ['kling-v1-6', 'sora-2']);
  assert.equal(calls[2].url, 'https://token.sanlingsk.com/v1/models');
});

test('中转站错误不泄露 key，并保留状态码', async () => {
  const fetchImpl = async () => jsonRes({ error: { message: 'rate limited' } }, 429);
  const backend = new TokenSanlingBackend({ baseUrl: 'https://token.sanlingsk.com', apiKey: KEY, fetchImpl });
  await assert.rejects(
    () => backend.poll('k-1'),
    err => err.status === 429 && /rate limited/.test(err.message) && !err.message.includes(KEY),
  );
  const fetchImpl2 = async () => jsonRes({ code: 400, message: 'bad params' });
  const backend2 = new TokenSanlingBackend({ baseUrl: 'https://token.sanlingsk.com', apiKey: KEY, fetchImpl: fetchImpl2 });
  await assert.rejects(() => backend2.submit({ prompt: 'x', duration: 5, resolution: '720p' }, { profile: findProfile([...models.models.values()], 'kling-v1-6') }), /bad params/);
  const fetchImpl3 = async () => jsonRes({ data: { status: 'submitted' } });
  const backend3 = new TokenSanlingBackend({ baseUrl: 'https://token.sanlingsk.com', apiKey: KEY, fetchImpl: fetchImpl3 });
  await assert.rejects(() => backend3.submit({ prompt: 'x', duration: 5, resolution: '720p' }, { profile: findProfile([...models.models.values()], 'kling-v1-6') }), /任务 ID/);
  const fetchImpl4 = async () => { const e = new Error('connect failed'); e.code = 'ECONNREFUSED'; throw e; };
  const backend4 = new TokenSanlingBackend({ baseUrl: 'https://token.sanlingsk.com', apiKey: KEY, fetchImpl: fetchImpl4 });
  await assert.rejects(() => backend4.poll('k-1'), err => err.code === 'ECONNREFUSED');
  // 未配置 key 时不发请求
  const backend5 = new TokenSanlingBackend({ baseUrl: 'https://token.sanlingsk.com', apiKey: '' });
  await assert.rejects(() => backend5.listModels(), /未配置/);
});

test('按模型家族路由到注册表，未注册模型回退通用后端', () => {
  const a = { name: 'a' }, b = { name: 'b' };
  const reg = createBackendRegistry({ backends: { sanling: a, official: b }, familyBackend: { generic: 'sanling', kling: 'official' } });
  assert.equal(reg.forModel('kling-v1-6'), b);
  assert.equal(reg.forModel('sora-2'), a);
  assert.equal(reg.forModel('veo3.1'), a);
  assert.equal(reg.forModel('whatever'), a);
});
