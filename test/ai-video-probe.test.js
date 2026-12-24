'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const probe = require('../scripts/ai-video-model-probe.js');
const src0 = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'scripts', 'ai-video-model-probe.js'), 'utf8');

test('探测脚本：解析环境变量文件（不经过 shell，保留空格与引号处理）', () => {
  const env = probe.parseEnvFile([
    '# comment',
    '',
    'export AI_VIDEO_BACKEND=sanling',
    'AI_VIDEO_API_KEY = "sk-test-key"',
    "AI_VIDEO_BASE_URL='https://example.com'",
    'AI_VIDEO_WATERMARK_TEXT=AI 生成',
    'NO_EQUALS_LINE',
  ].join('\r\n'));
  assert.equal(env.AI_VIDEO_BACKEND, 'sanling');
  assert.equal(env.AI_VIDEO_API_KEY, 'sk-test-key');
  assert.equal(env.AI_VIDEO_BASE_URL, 'https://example.com');
  assert.equal(env.AI_VIDEO_WATERMARK_TEXT, 'AI 生成');
  assert.equal(Object.keys(env).length, 4);
});

test('探测脚本：选择最小参数与参考图', () => {
  assert.equal(probe.lowestResolution(['1080p', '480p', '720p']), '480p');
  assert.equal(probe.lowestResolution(['720p']), '720p');
  assert.equal(probe.lowestResolution([]), '');

  const img = probe.pickProbeParams({
    id: 'gpt-image-2', kind: 'image', supportsImage: true,
    sizes: ['1024x1024', '1536x1024'], defaultSize: '1024x1024',
  });
  assert.deepEqual(img, { model: 'gpt-image-2', prompt: probe.PROBE_PROMPTS.image, size: '1024x1024' });
  assert.equal(probe.pickProbeParams({ id: 'g', kind: 'image', sizes: ['1024x1024', '1536x1024'], defaultSize: '1024x1024' }, { size: '1536x1024' }).size, '1536x1024');
  assert.equal(probe.pickProbeParams({ id: 'g', kind: 'image', sizes: ['1024x1024'], defaultSize: '1024x1024' }, { size: '999x999' }).size, '1024x1024');

  const vid = probe.pickProbeParams({
    id: 'wan3_480', kind: 'video', family: 'wan', requiresImage: false, supportsImage: true,
    durations: [8, 3, 5], defaultDuration: 5, resolutions: ['720p', '480p'], defaultResolution: '720p',
  });
  assert.deepEqual(vid, { model: 'wan3_480', prompt: probe.PROBE_PROMPTS.video, duration: 3, resolution: '480p' });

  const i2v = probe.pickProbeParams({
    id: 'i2v_720', kind: 'video', requiresImage: true, supportsImage: true,
    durations: [5], defaultDuration: 5, resolutions: ['720p'], defaultResolution: '720p',
  });
  assert.equal(i2v.duration, 5);
  assert.equal(i2v.resolution, '720p');
  assert.match(i2v.imageDataUrl, /^data:image\/png;base64,/);

  // --with-image：给可选参考图的视频模型也带上参考图，用于验证“修改此视频”链路
  const withImg = probe.pickProbeParams({
    id: 'kling-v3', kind: 'video', family: 'kling', requiresImage: false, supportsImage: true,
    durations: [5, 10], defaultDuration: 5, resolutions: ['720p'], defaultResolution: '720p',
  }, { withImage: true });
  assert.match(withImg.imageDataUrl, /^data:image\/png;base64,/);
  const withImgPng = Buffer.from(withImg.imageDataUrl.split(',')[1], 'base64');
  assert.equal(withImgPng.readUInt32BE(16), 512);
  assert.equal(withImgPng.readUInt32BE(20), 512);
  const urlImg = probe.pickProbeParams({
    id: 'viduq2', kind: 'video', family: 'vidu', requiresImage: false, supportsImage: true,
    durations: [4, 5], defaultDuration: 4, resolutions: ['720p'], defaultResolution: '720p',
  }, { imageUrl: 'https://example.com/ref.png' });
  assert.equal(urlImg.imageDataUrl, 'https://example.com/ref.png');
  const noImg = probe.pickProbeParams({
    id: 'kling-v3', kind: 'video', family: 'kling', requiresImage: false, supportsImage: true,
    durations: [5, 10], defaultDuration: 5, resolutions: ['720p'], defaultResolution: '720p',
  }, {});
  assert.equal(noImg.imageDataUrl, undefined);
  assert.ok(src0.includes('--with-image'));
  // 生成的是合法 PNG，宽高写入 IHDR
  const png = Buffer.from(i2v.imageDataUrl.split(',')[1], 'base64');
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(png.readUInt32BE(16), 64);
  assert.equal(png.readUInt32BE(20), 64);
});

test('探测脚本：结果分组', () => {
  const grouped = probe.groupProbeResults([
    { model: 'a', kind: 'image', status: 'usable', ms: 1000 },
    { model: 'b', kind: 'image', status: 'failed', code: 'upstream_error', message: '模型不存在' },
    { model: 'c', kind: 'video', status: 'unlisted' },
    { model: 'd', kind: 'video', status: 'usable', ms: 2000 },
  ]);
  assert.deepEqual(grouped.usable.map(r => r.model), ['a', 'd']);
  assert.deepEqual(grouped.failed.map(r => r.model), ['b']);
  assert.deepEqual(grouped.unlisted.map(r => r.model), ['c']);
});

test('探测脚本：不泄露密钥且必须显式选择范围', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'ai-video-model-probe.js'), 'utf8');
  assert.equal(src.includes('token.sanlingsk.com'), false);
  assert.ok(src.includes('--kind'));
  assert.ok(src.includes('--models'));
  assert.ok(src.includes('--dry-run'));
  assert.ok(src.includes('--with-image'));
  assert.ok(src.includes('--image-url'));
});

test('探测脚本：判定图片与视频任务的可用性', async () => {
  const imageProfile = { id: 'img', kind: 'image', supportsImage: true, sizes: ['1024x1024'], defaultSize: '1024x1024' };
  const videoProfile = { id: 'vid', kind: 'video', supportsImage: true, requiresImage: false, durations: [3, 5], resolutions: ['480p'], defaultResolution: '480p', defaultSequence: 5 };
  const cfg = { pollIntervalMs: 1, imageTimeoutMs: 1000, pollIntervalMs: 1 };

  // 模型已关闭参考图时，显式要求参考图的探测直接判失败且不提交
  const noRefProfile = { id: 'vid', kind: 'video', supportsImage: false, requiresImage: false, durations: [4], resolutions: ['720p'], defaultDuration: 4, defaultResolution: '720p' };
  let noRefSubmitted = false;
  let r = await probe.probeModel({ submit: async () => { noRefSubmitted = true; return { statusRaw: 'queued', upstreamTaskId: 'x' }; } }, noRefProfile, cfg, { withImage: true });
  assert.equal(r.status, 'failed');
  assert.equal(r.code, 'image_not_supported');
  assert.equal(noRefSubmitted, false);

  // 图片同步返回成功
  r = await probe.probeModel({
    submit: async () => ({ statusRaw: 'SUCCESS', imageUrl: 'https://cdn.example.com/a.png' }),
  }, imageProfile, cfg, {});
  assert.equal(r.status, 'usable');

  // 图片同步返回业务失败
  r = await probe.probeModel({
    submit: async () => ({ statusRaw: 'FAILURE', errorCode: 'invalid_model', errorMessage: '模型不存在' }),
  }, imageProfile, cfg, {});
  assert.equal(r.status, 'failed');
  assert.equal(r.code, 'invalid_model');
  assert.match(r.message, /模型不存在/);

  // 视频异步轮询成功
  let polls = 0;
  r = await probe.probeModel({
    submit: async () => ({ upstreamTaskId: 't1', statusRaw: 'queued' }),
    poll: async () => (++polls < 2 ? { statusRaw: 'IN_PROGRESS' } : { statusRaw: 'SUCCESS', videoUrl: 'https://cdn.example.com/v.mp4' }),
  }, videoProfile, cfg, { timeoutMs: 1000 });
  assert.equal(r.status, 'usable');
  assert.equal(polls, 2);

  // 视频上游失败保留原始报错
  r = await probe.probeModel({
    submit: async () => ({ upstreamTaskId: 't2', statusRaw: 'queued' }),
    poll: async () => ({ statusRaw: 'FAILURE', errorMessage: '服务内部错误，请重试。' }),
  }, videoProfile, cfg, { timeoutMs: 1000 });
  assert.equal(r.status, 'failed');
  assert.match(r.message, /服务内部错误/);

  // 提交阶段错误归类
  r = await probe.probeModel({
    submit: async () => { const e = new Error('余额不足'); e.status = 200; e.name = 'UpstreamError'; throw e; },
  }, videoProfile, cfg, {});
  assert.equal(r.status, 'failed');
  assert.equal(r.code, 'insufficient_balance');

  // 超时
  r = await probe.probeModel({
    submit: async () => ({ upstreamTaskId: 't3', statusRaw: 'queued' }),
    poll: async () => ({ statusRaw: 'IN_PROGRESS' }),
  }, videoProfile, cfg, { timeoutMs: 5, intervalMs: 1 });
  assert.equal(r.status, 'failed');
  assert.equal(r.code, 'probe_timeout');
});
