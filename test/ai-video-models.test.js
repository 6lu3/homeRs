'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadModelConfig, mergeModels, findProfile, validateTaskParams, publicProfile } = require('../lib/ai-video/models');
const { normalizeStatus, classifyError } = require('../lib/ai-video/status');
const { redactText, promptFingerprint } = require('../lib/ai-video/log');
const { extractTaskId, extractVideoUrl, extractImageData, extractCost, extractStatusRaw, buildSubmitBody } = require('../lib/ai-video/backend');
const { normalizeProfile } = require('../lib/ai-video/models');

const config = loadModelConfig(path.join(__dirname, '..', 'config', 'ai-video-models.json'));
// 模型配置按真实探测结果精简后，用固定夹具保留 requiresImage / 固定时长 / JSON 垫图等能力测试。
const fixtureI2v = normalizeProfile({ id: 'i2v_720', kind: 'video', supportsImage: true, requiresImage: true, durations: [3, 5, 8, 10, 12, 15], resolutions: ['720p', '1080p'] }, config.defaults);
const fixtureSora = normalizeProfile({ id: 'sora-test', kind: 'video', durations: [4, 8, 12], allowCustomDuration: false, resolutions: ['720p'] }, config.defaults);
const fixtureImgJson = normalizeProfile({ id: 'img-json-test', kind: 'image', supportsImage: true, sizes: ['1024x1024'], defaultSize: '1024x1024' }, config.defaults);

test('按模型 profile 校验参数，非法参数返回明确错误', () => {
  const models = mergeModels({ config, probeIds: null });
  const kling = findProfile(models, 'kling-v3');
  assert.ok(kling);
  assert.deepEqual(validateTaskParams(kling, { prompt: ' 一只猫 ', duration: 5, resolution: '720p' }), { prompt: '一只猫', duration: 5, resolution: '720p' });
  assert.deepEqual(validateTaskParams(kling, { prompt: '默认参数' }), { prompt: '默认参数', duration: 5, resolution: '720p' });
  assert.throws(() => validateTaskParams(kling, { prompt: '', duration: 5, resolution: '720p' }), /prompt 不能为空/);
  assert.throws(() => validateTaskParams(kling, { prompt: 'x'.repeat(3000), duration: 5, resolution: '720p' }), /不能超过 2500/);
  // 支持常见档位与 2~30 秒自定义整数时长
  assert.equal(validateTaskParams(kling, { prompt: 'x', duration: 7, resolution: '720p' }).duration, 7);
  assert.equal(validateTaskParams(kling, { prompt: 'x', duration: 20, resolution: '720p' }).duration, 20);
  assert.throws(() => validateTaskParams(kling, { prompt: 'x', duration: 31, resolution: '720p' }), /时长支持/);
  assert.throws(() => validateTaskParams(kling, { prompt: 'x', duration: 1, resolution: '720p' }), /时长支持/);
  assert.throws(() => validateTaskParams(kling, { prompt: 'x', duration: 5, resolution: '4k' }), /分辨率只支持 720p、1080p/);
  assert.throws(() => validateTaskParams(kling, { prompt: 'x', duration: 5.5, resolution: '720p' }), /时长支持/);
  assert.throws(() => validateTaskParams(null, { prompt: 'x' }), /不支持的模型/);
  // 不同模型参数不一致：sora 只允许固定档位 4/8/12，不允许自定义 7 秒
  const sora = fixtureSora;
  assert.equal(validateTaskParams(sora, { prompt: 'x', duration: 12, resolution: '720p' }).duration, 12);
  assert.throws(() => validateTaskParams(sora, { prompt: 'x', duration: 7, resolution: '720p' }), /时长只支持 4、8、12 秒/);
  // 图生视频模型标记需要参考图片
  const i2v = fixtureI2v;
  assert.equal(i2v.supportsImage, true);
  assert.equal(i2v.requiresImage, true);
  // 普通文生视频模型也支持可选参考图
  assert.equal(kling.supportsImage, true);
  assert.equal(kling.requiresImage, false);
  assert.deepEqual(validateTaskParams(i2v, { prompt: '镜头推进', duration: 5, resolution: '720p' }), { prompt: '镜头推进', duration: 5, resolution: '720p' });
});

test('图片模型 profile：尺寸校验与公开字段', () => {
  const models = mergeModels({ config, probeIds: null });
  const img = findProfile(models, 'gpt-image-2');
  assert.ok(img);
  assert.equal(img.kind, 'image');
  assert.deepEqual(img.sizes, ['1024x1024', '1536x1024', '1024x1536']);
  assert.deepEqual(validateTaskParams(img, { prompt: '一只赛博猫' }), { prompt: '一只赛博猫', size: '1024x1024', duration: 0, resolution: '1024x1024' });
  assert.deepEqual(validateTaskParams(img, { prompt: '一只赛博猫', size: '1536x1024' }), { prompt: '一只赛博猫', size: '1536x1024', duration: 0, resolution: '1536x1024' });
  assert.throws(() => validateTaskParams(img, { prompt: 'x', size: '999x999' }), /图片尺寸只支持/);
  const pub = publicProfile(img);
  assert.equal(pub.kind, 'image');
  assert.equal(pub.supportsImage, true);
  assert.equal(pub.imageField, 'image');
  assert.equal(pub.imageEditMode, 'multipart');
  assert.deepEqual(pub.sizes, ['1024x1024', '1536x1024', '1024x1536']);
  const seedream = fixtureImgJson;
  assert.equal(seedream.supportsImage, true);
  assert.equal(seedream.imageEditMode, 'json');
  // 显式关闭参考图的模型保持不支持
  assert.equal(normalizeProfile({ id: 'x-img', kind: 'image', supportsImage: false }, { supportsImage: true }).supportsImage, false);
  const i2vPub = publicProfile(fixtureI2v);
  assert.equal(i2vPub.supportsImage, true);
  assert.equal(i2vPub.requiresImage, true);
  const klingPub = publicProfile(findProfile(models, 'kling-v3'));
  assert.equal(klingPub.allowCustomDuration, true);
  assert.equal(klingPub.minDuration, 2);
  assert.equal(klingPub.maxDuration, 30);
});

test('只暴露配置且探测到的视频模型，不混入中转站其他模型', () => {
  // 中转站返回了很多模型：只保留配置里启用的视频模型，未知模型（如 gpt-4o）不进入列表
  const models = mergeModels({ config, probeIds: ['gpt-4o', 'kling-v3', 'wan3.0-video', 'new-model-x', 'claude-sonnet', 'viduq2', 'gpt-image-2'] });
  assert.deepEqual(models.map(m => m.id), ['kling-v3', 'wan3.0-video', 'viduq2', 'gpt-image-2']);
  assert.equal(findProfile(models, 'new-model-x'), null);
  assert.equal(findProfile(models, 'gpt-4o'), null);

  // 配置里启用的模型如果中转站没有返回，也隐藏
  const subset = mergeModels({ config, probeIds: ['kling-v3'] });
  assert.deepEqual(subset.map(m => m.id), ['kling-v3']);

  // enabled:false 的模型始终不出现
  const cfg2 = { defaults: config.defaults, models: new Map(config.models) };
  cfg2.models.set('wan3.0-video', { ...cfg2.models.get('wan3.0-video'), enabled: false });
  const m2 = mergeModels({ config: cfg2, probeIds: ['wan3.0-video', 'kling-v3'] });
  assert.deepEqual(m2.map(m => m.id), ['kling-v3']);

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
  assert.deepEqual(extractImageData({ data: [{ url: 'https://a/img.png' }] }), { url: 'https://a/img.png', b64: '' });
  assert.deepEqual(extractImageData({ data: [{ b64_json: 'QUJD' }] }), { url: '', b64: 'QUJD' });
  assert.deepEqual(extractImageData({ data: [{ b64_json: 'data:image/png;base64,QUJD' }] }), { url: '', b64: 'QUJD' });
  const imgBody = buildSubmitBody(normalizeProfile({ id: 'gpt-image-2', kind: 'image', sizes: ['1024x1024'], defaultSize: '1024x1024' }, {}), { prompt: '猫', resolution: '1024x1024' });
  assert.deepEqual(imgBody, { model: 'gpt-image-2', prompt: '猫', size: '1024x1024', n: 1 });
  const i2vBody = buildSubmitBody(normalizeProfile({ id: 'i2v', supportsImage: true, requiresImage: true }, {}), { prompt: '动起来', duration: 5, resolution: '720p', imageDataUrl: 'data:image/png;base64,QUJD' });
  assert.equal(i2vBody.image, 'data:image/png;base64,QUJD');
  const imgRefBody = buildSubmitBody(normalizeProfile({ id: 'doubao-seedream-4-5-251128', kind: 'image', supportsImage: true, sizes: ['1024x1024'], defaultSize: '1024x1024' }, {}), { prompt: '改成夜景', resolution: '1024x1024', imageDataUrl: 'data:image/png;base64,QUJD' });
  assert.equal(imgRefBody.image, 'data:image/png;base64,QUJD');
  assert.equal(imgRefBody.size, '1024x1024');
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
