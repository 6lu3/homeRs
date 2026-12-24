'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadModelConfig, mergeModels, findProfile, validateTaskParams } = require('../lib/ai-video/models');
const { normalizeStatus, classifyError } = require('../lib/ai-video/status');
const { redactText, promptFingerprint } = require('../lib/ai-video/log');
const { extractTaskId, extractVideoUrl, extractCost, extractStatusRaw } = require('../lib/ai-video/backend');

const config = loadModelConfig(path.join(__dirname, '..', 'config', 'ai-video-models.json'));

test('按模型 profile 校验参数，非法参数返回明确错误', () => {
  const models = mergeModels({ config, probeIds: null });
  const kling = findProfile(models, 'kling-v1-6');
  assert.ok(kling);
  assert.deepEqual(validateTaskParams(kling, { prompt: ' 一只猫 ', duration: 5, resolution: '720p' }), { prompt: '一只猫', duration: 5, resolution: '720p' });
  assert.deepEqual(validateTaskParams(kling, { prompt: '默认参数' }), { prompt: '默认参数', duration: 5, resolution: '720p' });
  assert.throws(() => validateTaskParams(kling, { prompt: '', duration: 5, resolution: '720p' }), /prompt 不能为空/);
  assert.throws(() => validateTaskParams(kling, { prompt: 'x'.repeat(3000), duration: 5, resolution: '720p' }), /不能超过 2500/);
  assert.throws(() => validateTaskParams(kling, { prompt: 'x', duration: 7, resolution: '720p' }), /时长只支持 5、10 秒/);
  assert.throws(() => validateTaskParams(kling, { prompt: 'x', duration: 5, resolution: '4k' }), /分辨率只支持 720p、1080p/);
  assert.throws(() => validateTaskParams(kling, { prompt: 'x', duration: 5.5, resolution: '720p' }), /时长只支持/);
  assert.throws(() => validateTaskParams(null, { prompt: 'x' }), /不支持的模型/);
  // 不同模型参数不一致：sora 支持 4/8/12，kling 不支持 12
  const sora = findProfile(models, 'sora-2');
  assert.equal(validateTaskParams(sora, { prompt: 'x', duration: 12, resolution: '720p' }).duration, 12);
  assert.throws(() => validateTaskParams(kling, { prompt: 'x', duration: 12, resolution: '720p' }), /时长只支持/);
});

test('只暴露配置且探测到的视频模型，不混入中转站其他模型', () => {
  // 中转站返回了很多模型：只保留配置里启用的视频模型，未知模型（如 gpt-4o）不进入列表
  const models = mergeModels({ config, probeIds: ['gpt-4o', 'kling-v1-6', 'sora-2', 'new-model-x', 'claude-sonnet'] });
  assert.deepEqual(models.map(m => m.id), ['kling-v1-6', 'sora-2']);
  assert.equal(findProfile(models, 'new-model-x'), null);
  assert.equal(findProfile(models, 'gpt-4o'), null);

  // 配置里启用的模型如果中转站没有返回，也隐藏
  const subset = mergeModels({ config, probeIds: ['kling-v1-6'] });
  assert.deepEqual(subset.map(m => m.id), ['kling-v1-6']);

  // enabled:false 的模型始终不出现
  const cfg2 = { defaults: config.defaults, models: new Map(config.models) };
  cfg2.models.set('sora-2', { ...cfg2.models.get('sora-2'), enabled: false });
  const m2 = mergeModels({ config: cfg2, probeIds: ['sora-2', 'kling-v1'] });
  assert.deepEqual(m2.map(m => m.id), ['kling-v1']);

  // 探测失败时回退配置里启用的模型
  const m3 = mergeModels({ config, probeIds: null });
  assert.ok(m3.length >= 9 && findProfile(m3, 'kling-v3'));
});

test('状态归一化覆盖 Kling 和 Sora 字面量，未知状态不判失败', () => {
  assert.equal(normalizeStatus('submitted').state, 'queued');
  assert.equal(normalizeStatus('processing').state, 'processing');
  assert.equal(normalizeStatus('succeed').state, 'succeeded');
  assert.equal(normalizeStatus('failed').state, 'failed');
  assert.equal(normalizeStatus('queued').state, 'queued');
  assert.equal(normalizeStatus('in_progress').state, 'processing');
  assert.equal(normalizeStatus('completed').state, 'succeeded');
  assert.equal(normalizeStatus('in-progress').state, 'processing');
  const mod = normalizeStatus('content_moderation');
  assert.equal(mod.state, 'failed');
  assert.equal(mod.errorCode, 'content_moderation');
  assert.equal(normalizeStatus('blocked').errorCode, 'content_moderation');
  const unknown = normalizeStatus('some_new_state');
  assert.equal(unknown.state, 'unknown');
  assert.notEqual(unknown.state, 'failed');
  assert.equal(unknown.errorCode, '');
});

test('错误分类：可重试与不可重试', () => {
  assert.equal(classifyError({ status: 400 }).retryable, false);
  assert.equal(classifyError({ status: 422 }).retryable, false);
  assert.equal(classifyError({ status: 401 }).retryable, false);
  assert.equal(classifyError({ status: 404 }).retryable, false);
  assert.equal(classifyError({ status: 429 }).retryable, true);
  assert.equal(classifyError({ status: 503 }).retryable, true);
  assert.equal(classifyError(Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' }), { phase: 'poll' }).retryable, true);
  const mod = classifyError({ message: 'content_moderation blocked', status: 400 });
  assert.equal(mod.retryable, false);
  assert.equal(mod.code, 'content_moderation');
  const t = classifyError(Object.assign(new Error('timeout'), { name: 'TimeoutError' }), { phase: 'submit' });
  assert.equal(t.retryable, false);
  assert.equal(t.code, 'submit_timeout');
  const pollTimeout = classifyError(Object.assign(new Error('timeout'), { name: 'TimeoutError' }), { phase: 'poll' });
  assert.equal(pollTimeout.retryable, true);
  assert.equal(classifyError({ code: 'ssrf_blocked', message: '下载地址指向内网' }, { phase: 'download' }).retryable, false);
});

test('上游响应解析与成本字段兼容', () => {
  assert.equal(extractTaskId({ data: { task_id: 'k1' } }), 'k1');
  assert.equal(extractTaskId({ id: 's1' }), 's1');
  assert.equal(extractStatusRaw({ data: { task_status: 'processing' } }), 'processing');
  assert.equal(extractVideoUrl({ data: { video_url: 'https://a/b.mp4' } }), 'https://a/b.mp4');
  assert.equal(extractVideoUrl({ data: { output: { video_url: 'https://a/c.mp4' } } }), 'https://a/c.mp4');
  assert.equal(extractVideoUrl({ data: { videos: [{ url: 'https://a/d.mp4' }] } }), 'https://a/d.mp4');
  assert.equal(extractCost({ data: { cost: 1.5 } }).amount, 1.5);
  assert.equal(extractCost({ data: { usage: { credits: '2' } } }).amount, 2);
  const bad = extractCost({ data: { cost: 'abc' } });
  assert.equal(bad.amount, 0);
  assert.equal(bad.parseStatus, 'parse_failed');
  const miss = extractCost({ data: {} });
  assert.equal(miss.parseStatus, 'missing');
  assert.equal(miss.amount, 0);
});

test('日志脱敏与 prompt 指纹', () => {
  const s = redactText('Authorization: Bearer sk-abcdef1234567890');
  assert.equal(s.includes('sk-abcdef'), false);
  assert.equal(s.includes('Bearer'), false);
  const fp = promptFingerprint('秘密提示词');
  assert.equal(fp.promptLength, 5);
  assert.equal(fp.promptHash.length, 16);
  assert.equal(JSON.stringify(fp).includes('秘密'), false);
});
