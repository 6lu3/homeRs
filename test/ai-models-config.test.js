'use strict';
// AI 创作模型配置管理（设置页模型管理）：node --test test/ai-models-config.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createAiConfig, AiConfigError } = require('../lib/ai-config');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-ai-models-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

const videoModel = (id, extra = {}) => ({
  id, kind: 'video', family: 'generic', label: id, enabled: true,
  durations: [5, 10], resolutions: ['720p', '1080p'], defaultDuration: 5, defaultResolution: '720p',
  allowCustomDuration: false, minDuration: 2, maxDuration: 30,
  supportsImage: true, requiresImage: false, imageField: 'image', imageFormat: 'data_url', imageAsArray: false,
  maxPromptLength: 2000, ...extra,
});
const imageModel = (id, extra = {}) => ({
  id, kind: 'image', family: 'generic', label: id, enabled: true,
  sizes: ['1024x1024', '1536x1024'], defaultSize: '1024x1024',
  supportsImage: false, requiresImage: false, imageField: 'image', imageEditMode: 'json',
  imageFormat: 'data_url', imageAsArray: false, maxPromptLength: 2000, ...extra,
});

test('模型配置：默认读取仓库配置，并给出新建模型的默认值', t => {
  const aiConfig = createAiConfig({ dataDir: tmpDir(t) });
  const view = aiConfig.modelsConfig({});
  assert.equal(view.source, 'default');
  assert.equal(view.canReset, false);
  assert.equal(view.models.some(m => m.id === 'kling-v3' && m.kind === 'video' && m.enabled), true);
  assert.equal(view.models.some(m => m.id === 'gpt-image-2' && m.kind === 'image' && m.sizes.includes('1024x1024')), true);
  const kling = view.models.find(m => m.id === 'kling-v3');
  assert.equal(kling.imageFormat, 'base64');
  assert.equal(kling.imageAsArray, false);
  assert.equal(Array.isArray(kling.durations), true);
  assert.equal(view.defaults.video.durations.length > 0, true);
  assert.equal(view.defaults.image.sizes.length > 0, true);
  assert.equal('id' in view.defaults.video, false);
  assert.equal(JSON.stringify(view).includes('sk-'), false);
});

test('模型配置：保存写入 data/ai-video-models.json，立即成为 AI 视频的模型文件且重启后仍在', t => {
  const dir = tmpDir(t);
  const aiConfig = createAiConfig({ dataDir: dir });
  const view = aiConfig.saveModelsConfig({
    models: [
      videoModel('my-video', { label: '我的视频', durations: [4, 8], defaultDuration: 4, imageFormat: 'base64' }),
      imageModel('my-image', { label: '我的图片', enabled: false, sizes: ['512x512'], defaultSize: '512x512', imageEditMode: 'multipart' }),
    ],
  }, {});
  assert.equal(view.source, 'custom');
  assert.equal(view.canReset, true);
  assert.deepEqual(view.models.map(m => m.id), ['my-video', 'my-image']);
  assert.equal(view.models[0].label, '我的视频');
  assert.deepEqual(view.models[0].durations, [4, 8]);
  assert.equal(view.models[0].defaultDuration, 4);
  assert.equal(view.models[0].imageFormat, 'base64');
  assert.equal(view.models[1].enabled, false);
  assert.equal(view.models[1].imageEditMode, 'multipart');
  const file = path.join(dir, 'ai-video-models.json');
  assert.equal(fs.existsSync(file), true);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.models.length, 2);
  assert.equal(saved.defaults && typeof saved.defaults === 'object', true);

  // 之后 AI 视频通过环境变量拿到覆盖文件路径
  const env = aiConfig.videoEnv({ AI_VIDEO_BASE_URL: 'https://relay.example.com', AI_VIDEO_API_KEY: 'k' });
  assert.equal(env.AI_VIDEO_MODELS_FILE, file);
  // 显式设置的环境变量不会被覆盖
  assert.equal(aiConfig.videoEnv({ AI_VIDEO_MODELS_FILE: '/tmp/custom.json' }).AI_VIDEO_MODELS_FILE, '/tmp/custom.json');

  // 新实例（模拟重启）仍读取保存后的配置
  const again = createAiConfig({ dataDir: dir });
  const reloaded = again.modelsConfig({});
  assert.equal(reloaded.source, 'custom');
  assert.deepEqual(reloaded.models.map(m => m.id), ['my-video', 'my-image']);
});

test('模型配置：校验模型 ID、类型、参数和重复项', t => {
  const aiConfig = createAiConfig({ dataDir: tmpDir(t) });
  const save = models => aiConfig.saveModelsConfig({ models }, {});
  const rejects = (models, pattern) => assert.rejects(
    (async () => save(models))(),
    err => {
      assert.equal(err instanceof AiConfigError, true);
      assert.match(err.message, pattern);
      return true;
    },
  );
  // 注意：saveModelsConfig 是同步函数，直接用 assert.throws 验证
  const throws = (models, pattern) => assert.throws(() => save(models), err => {
    assert.equal(err instanceof AiConfigError, true);
    assert.match(err.message, pattern);
    return true;
  });
  throws([videoModel('')], /模型 ID/);
  throws([videoModel('bad id')], /模型 ID/);
  throws([videoModel('dup'), videoModel('dup')], /重复/);
  throws([videoModel('x', { kind: 'audio' })], /类型/);
  throws([videoModel('x', { durations: [] })], /时长/);
  throws([videoModel('x', { durations: [5, 'abc'] })], /时长/);
  throws([videoModel('x', { durations: [0] })], /时长/);
  throws([videoModel('x', { defaultDuration: 7 })], /默认时长/);
  throws([videoModel('x', { resolutions: [] })], /分辨率/);
  throws([videoModel('x', { defaultResolution: '4k' })], /默认分辨率/);
  throws([videoModel('x', { minDuration: 20, maxDuration: 10 })], /最短时长/);
  throws([videoModel('x', { maxPromptLength: 0 })], /提示词/);
  throws([videoModel('x', { supportsImage: 'yes' })], /参考图/);
  throws([imageModel('x', { sizes: ['huge'] })], /尺寸/);
  throws([imageModel('x', { defaultSize: '2048x2048' })], /默认尺寸/);
  throws([imageModel('x', { imageEditMode: 'raw' })], /编辑模式/);
  throws([videoModel('x', { imageFormat: 'url' })], /参考图格式/);
  throws([videoModel('x', { imageField: 'bad field' })], /参考图字段/);
  throws([videoModel('x', { label: 'bad\nlabel' })], /名称/);
  assert.throws(() => aiConfig.saveModelsConfig({ models: 'no' }, {}), err => err instanceof AiConfigError && /格式/.test(err.message));
  // 校验失败不产生覆盖文件
  assert.equal(fs.existsSync(path.join(aiConfig.file, '..', 'ai-video-models.json')), false);
  assert.equal(aiConfig.modelsConfig({}).source, 'default');
});

test('模型配置：恢复默认会删除覆盖文件', t => {
  const dir = tmpDir(t);
  const aiConfig = createAiConfig({ dataDir: dir });
  aiConfig.saveModelsConfig({ models: [videoModel('only-one')] }, {});
  assert.equal(fs.existsSync(path.join(dir, 'ai-video-models.json')), true);
  const view = aiConfig.resetModelsConfig({});
  assert.equal(view.source, 'default');
  assert.equal(view.canReset, false);
  assert.equal(fs.existsSync(path.join(dir, 'ai-video-models.json')), false);
  assert.equal(view.models.some(m => m.id === 'kling-v3'), true);
});

test('模型配置：环境变量 AI_VIDEO_MODELS_FILE 指定文件时读取并保存到该文件，不允许网页恢复默认', t => {
  const dir = tmpDir(t);
  const custom = path.join(dir, 'custom-models.json');
  fs.writeFileSync(custom, JSON.stringify({ defaults: {}, models: [videoModel('env-model')] }));
  const env = { AI_VIDEO_MODELS_FILE: custom };
  const aiConfig = createAiConfig({ dataDir: dir });
  const view = aiConfig.modelsConfig(env);
  assert.equal(view.source, 'env');
  assert.equal(view.canReset, false);
  assert.deepEqual(view.models.map(m => m.id), ['env-model']);
  aiConfig.saveModelsConfig({ models: [videoModel('env-model', { label: '改了' })] }, env);
  const saved = JSON.parse(fs.readFileSync(custom, 'utf8'));
  assert.equal(saved.models[0].label, '改了');
  assert.equal(fs.existsSync(path.join(dir, 'ai-video-models.json')), false);
  assert.throws(() => aiConfig.resetModelsConfig(env), err => err instanceof AiConfigError && /环境变量/.test(err.message));
});
