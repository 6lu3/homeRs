'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { TokenSanlingBackend, createBackendRegistry } = require('../lib/ai-video/backend');
const { loadModelConfig, findProfile, normalizeProfile } = require('../lib/ai-video/models');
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
      return jsonRes({ data: [{ id: 'kling-v3' }, { id: 'wan3.0-video' }] });
    }
    return jsonRes({ error: 'not found' }, 404);
  };
  const backend = new TokenSanlingBackend({ baseUrl: 'https://token.sanlingsk.com', apiKey: KEY, fetchImpl, timeoutMs: 5000 });
  const profile = findProfile([...models.models.values()], 'kling-v3');

  const submitted = await backend.submit({ prompt: '一只猫', duration: 5, resolution: '720p' }, { profile });
  assert.equal(submitted.upstreamTaskId, 'k-1');
  assert.equal(submitted.statusRaw, 'submitted');
  assert.equal(submitted.cost.amount, 0.5);
  assert.equal(calls[0].url, 'https://token.sanlingsk.com/v1/video/generations');
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.headers.Authorization, `Bearer ${KEY}`);
  const sent = JSON.parse(calls[0].opts.body);
  assert.equal(sent.model, 'kling-v3');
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
  assert.deepEqual(ids, ['kling-v3', 'wan3.0-video']);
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
  await assert.rejects(() => backend2.submit({ prompt: 'x', duration: 5, resolution: '720p' }, { profile: findProfile([...models.models.values()], 'kling-v3') }), /bad params/);
  const fetchImpl3 = async () => jsonRes({ data: { status: 'submitted' } });
  const backend3 = new TokenSanlingBackend({ baseUrl: 'https://token.sanlingsk.com', apiKey: KEY, fetchImpl: fetchImpl3 });
  await assert.rejects(() => backend3.submit({ prompt: 'x', duration: 5, resolution: '720p' }, { profile: findProfile([...models.models.values()], 'kling-v3') }), /任务 ID/);
  const fetchImpl4 = async () => { const e = new Error('connect failed'); e.code = 'ECONNREFUSED'; throw e; };
  const backend4 = new TokenSanlingBackend({ baseUrl: 'https://token.sanlingsk.com', apiKey: KEY, fetchImpl: fetchImpl4 });
  await assert.rejects(() => backend4.poll('k-1'), err => err.code === 'ECONNREFUSED');
  // 未配置 key 时不发请求
  const backend5 = new TokenSanlingBackend({ baseUrl: 'https://token.sanlingsk.com', apiKey: '' });
  await assert.rejects(() => backend5.listModels(), /未配置/);
});

test('图片参考图：JSON 附加 image 字段或 multipart 图片编辑接口', async () => {
  const seedream = normalizeProfile({ id: 'seedream-test', kind: 'image', supportsImage: true, imageEditMode: 'json', sizes: ['1024x1024'], defaultSize: '1024x1024' }, models.defaults);
  const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
  // 1) JSON /v1/images/generations 带 image 字段
  const jsonCalls = [];
  const b1 = new TokenSanlingBackend({
    baseUrl: 'https://token.sanlingsk.com', apiKey: KEY,
    fetchImpl: async (url, opts) => {
      jsonCalls.push({ url, opts });
      return jsonRes({ data: [{ url: 'https://cdn.example.com/out.png' }] });
    },
  });
  const r1 = await b1.submit({ prompt: '改成夜景', resolution: '1024x1024', imageDataUrl: dataUrl }, { profile: seedream });
  assert.equal(r1.imageUrl, 'https://cdn.example.com/out.png');
  assert.equal(r1.statusRaw, 'succeeded');
  assert.equal(jsonCalls[0].url, 'https://token.sanlingsk.com/v1/images/generations');
  const sent = JSON.parse(jsonCalls[0].opts.body);
  assert.equal(sent.image, dataUrl);
  assert.equal(sent.size, '1024x1024');

  // 2) gpt-image 默认走 multipart /v1/images/edits
  const gpt = findProfile([...models.models.values()], 'gpt-image-2');
  let formCall = null;
  const b2 = new TokenSanlingBackend({
    baseUrl: 'https://token.sanlingsk.com', apiKey: KEY,
    fetchImpl: async (url, opts) => {
      formCall = { url, opts };
      return jsonRes({ data: [{ b64_json: 'QUJD' }] });
    },
  });
  const r2 = await b2.submit({ prompt: '加一点雨', resolution: '1024x1024', imageDataUrl: dataUrl }, { profile: gpt });
  assert.equal(r2.imageB64, 'QUJD');
  assert.equal(formCall.url, 'https://token.sanlingsk.com/v1/images/edits');
  assert.ok(formCall.opts.body instanceof FormData);
  assert.equal(formCall.opts.body.get('model'), 'gpt-image-2');
  assert.equal(formCall.opts.body.get('prompt'), '加一点雨');
  assert.equal(formCall.opts.body.get('size'), '1024x1024');
  assert.equal(formCall.opts.body.get('n'), '1');
  const imgFile = formCall.opts.body.get('image');
  assert.ok(imgFile && typeof imgFile === 'object');
  assert.equal(imgFile.type, 'image/png');

  // 3) JSON 接口返回参数/路径类 4xx 时自动回退到 multipart
  const fallbackCalls = [];
  const logs = [];
  const b3 = new TokenSanlingBackend({
    baseUrl: 'https://token.sanlingsk.com', apiKey: KEY, log: m => logs.push(String(m)),
    fetchImpl: async (url, opts) => {
      fallbackCalls.push({ url, opts });
      if (url.endsWith('/v1/images/generations')) return jsonRes({ error: { message: 'unknown field: image' } }, 400);
      return jsonRes({ data: [{ url: 'https://cdn.example.com/fallback.png' }] });
    },
  });
  const r3 = await b3.submit({ prompt: 'x', resolution: '1024x1024', imageDataUrl: dataUrl }, { profile: seedream });
  assert.equal(r3.imageUrl, 'https://cdn.example.com/fallback.png');
  assert.equal(fallbackCalls.length, 2);
  assert.equal(fallbackCalls[0].url, 'https://token.sanlingsk.com/v1/images/generations');
  assert.equal(fallbackCalls[1].url, 'https://token.sanlingsk.com/v1/images/edits');
  assert.ok(logs.some(l => l.includes('图片参考图') && !l.includes(KEY)));

  // 4) 内容审核类 400 不回退，避免重复提交
  let modCalls = 0;
  const b4 = new TokenSanlingBackend({
    baseUrl: 'https://token.sanlingsk.com', apiKey: KEY,
    fetchImpl: async () => { modCalls++; return jsonRes({ error: { message: 'content_moderation rejected' } }, 400); },
  });
  await assert.rejects(() => b4.submit({ prompt: 'x', resolution: '1024x1024', imageDataUrl: dataUrl }, { profile: gpt }), /content_moderation/);
  assert.equal(modCalls, 1);
});

test('中转站业务成功码 success 与 New API 轮询结构解析', async () => {
  const profile = findProfile([...models.models.values()], 'wan3.0-video');
  const resultUrl = 'https://cdn.example.com/out.mp4?Expires=1&Signature=abc';
  const calls = [];
  const backend = new TokenSanlingBackend({
    baseUrl: 'https://token.sanlingsk.com', apiKey: KEY,
    fetchImpl: async (url, opts) => {
      calls.push({ url, opts });
      if (opts.method === 'POST') {
        return jsonRes({ code: 'success', message: '', data: { task_id: 'task_x', status: 'queued' } });
      }
      if (url.endsWith('/task_fail')) {
        return jsonRes({ code: 'success', message: '', data: { task_id: 'task_fail', status: 'FAILURE', fail_reason: '服务内部错误，请重试。', result_url: '服务内部错误，请重试。' } });
      }
      if (url.endsWith('/task_nested')) {
        return jsonRes({ code: 'success', message: '', data: { data: { output: { task_status: 'SUCCEEDED', video_url: 'https://cdn.example.com/nested.mp4' } } } });
      }
      return jsonRes({
        code: 'success', message: '',
        data: {
          id: 232227, task_id: 'task_x', status: 'SUCCESS', fail_reason: '',
          result_url: resultUrl, progress: '100%',
          data: { model: 'wan3.0-video', output: { task_status: 'SUCCEEDED', video_url: 'https://cdn.example.com/inner.mp4' } },
        },
      });
    },
  });
  const submitted = await backend.submit({ prompt: '猫', duration: 5, resolution: '720p' }, { profile });
  assert.equal(submitted.upstreamTaskId, 'task_x');
  assert.equal(submitted.statusRaw, 'queued');

  const polled = await backend.poll('task_x', { profile });
  assert.equal(polled.statusRaw, 'SUCCESS');
  assert.equal(polled.videoUrl, resultUrl);
  assert.equal(polled.errorMessage, '');

  // 失败任务保留上游 fail_reason
  const failed = await backend.poll('task_fail', { profile });
  assert.equal(failed.statusRaw, 'FAILURE');
  assert.match(failed.errorMessage, /服务内部错误/);

  // 顶层缺字段时从 data.data.output 兜底提取
  const nested = await backend.poll('task_nested', { profile });
  assert.equal(nested.statusRaw, 'SUCCEEDED');
  assert.equal(nested.videoUrl, 'https://cdn.example.com/nested.mp4');

  // 非成功字符串码仍视为业务错误
  const bad = new TokenSanlingBackend({
    baseUrl: 'https://token.sanlingsk.com', apiKey: KEY,
    fetchImpl: async () => jsonRes({ code: 'error', message: '任务不存在' }),
  });
  await assert.rejects(() => bad.poll('task_x', { profile }), /任务不存在/);
});

test('按模型家族路由到注册表，未注册模型回退通用后端', () => {
  const a = { name: 'a' }, b = { name: 'b' };
  const reg = createBackendRegistry({ backends: { sanling: a, official: b }, familyBackend: { generic: 'sanling', kling: 'official' } });
  assert.equal(reg.forModel('kling-v1-6'), b);
  assert.equal(reg.forModel('sora-2'), a);
  assert.equal(reg.forModel('veo3.1'), a);
  assert.equal(reg.forModel('whatever'), a);
});
