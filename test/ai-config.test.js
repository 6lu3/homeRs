'use strict';
// AI 统一配置（data/ai-config.json）回归测试：node --test test/ai-config.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  createAiConfig, AiConfigError, endpointUrl, relayBaseUrl, SERVICE_NAMES,
} = require('../lib/ai-config');
const chat = require('../lib/chat');
const reportAi = require('../lib/report-ai');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-ai-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

test('endpointUrl / relayBaseUrl：统一中转站地址拼接与还原', () => {
  assert.equal(endpointUrl('https://h.example.com', 'openai'), 'https://h.example.com/v1/chat/completions');
  assert.equal(endpointUrl('https://h.example.com/v1', 'openai'), 'https://h.example.com/v1/chat/completions');
  assert.equal(endpointUrl('https://h.example.com/v1/chat/completions', 'responses'), 'https://h.example.com/v1/responses');
  assert.equal(endpointUrl('https://h.example.com/api/v1', 'anthropic'), 'https://h.example.com/api/v1/messages');
  assert.equal(endpointUrl('https://h.example.com', 'responses'), 'https://h.example.com/v1/responses');
  assert.equal(relayBaseUrl('https://h.example.com/v1/chat/completions'), 'https://h.example.com');
  assert.equal(relayBaseUrl('https://h.example.com/v1/'), 'https://h.example.com');
  assert.equal(relayBaseUrl('https://h.example.com/openai/v1'), 'https://h.example.com/openai');
  assert.equal(relayBaseUrl('https://token.sanlingsk.com'), 'https://token.sanlingsk.com');
  assert.equal(relayBaseUrl('https://h.example.com/v1/responses'), 'https://h.example.com');
});

test('默认状态：没有配置文件时所有服务沿用环境变量，且不泄露密钥字段', t => {
  const aiConfig = createAiConfig({ dataDir: tmpDir(t) });
  const view = aiConfig.publicView();
  assert.equal(view.configured, false);
  assert.deepEqual(view.relays, []);
  for (const name of SERVICE_NAMES) assert.equal(view.services[name].mode, name === 'translate' ? 'inherit' : 'env', name);
  assert.equal(view.services.chat.format, 'openai');
  assert.equal(view.services.asr.format, 'responses');
  assert.equal(view.services.report.format, '');
  assert.equal(view.services.translate.format, '');
  assert.equal(JSON.stringify(view).includes('apiKey'), false);
});

test('保存中转站与各服务：密钥只落盘，不回传；页面配置优先于环境变量', t => {
  const dir = tmpDir(t);
  const aiConfig = createAiConfig({ dataDir: dir });
  const view = aiConfig.save({
    relays: [
      { id: 'main', name: '主站', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-secret-main' },
      { id: 'other', name: '备用', baseUrl: 'https://other.example.com', apiKey: 'sk-secret-other' },
    ],
    services: {
      chat: { mode: 'relay', relayId: 'main', model: 'gpt-4o', format: 'openai', timeoutSec: 60, dailyLimit: 30, maxConcurrent: 2 },
      video: { mode: 'relay', relayId: 'main', dailyLimit: 8, maxConcurrentTasks: 3 },
      receipt: { mode: 'relay', relayId: 'main', model: 'gpt-4o-mini', format: 'openai', timeoutSec: 45, dailyLimit: 20, extra: { temperature: 0 } },
      asr: { mode: 'relay', relayId: 'main', model: 'gpt-4o-audio', format: 'responses', timeoutSec: 25, dailyLimit: 80, maxSeconds: 40, extra: { thinking: { type: 'disabled' } } },
      report: { mode: 'relay', relayId: 'other', model: 'report-model', format: 'anthropic', timeoutSec: 100, dailyLimit: 10 },
      translate: { mode: 'relay', relayId: 'main', model: 'glm-4', format: 'openai', timeoutSec: 50, dailyLimit: 12, extra: { temperature: 0.2 } },
    },
  });
  assert.equal(view.configured, true);
  assert.deepEqual(view.relays, [
    { id: 'main', name: '主站', baseUrl: 'https://relay.example.com/v1', hasKey: true },
    { id: 'other', name: '备用', baseUrl: 'https://other.example.com', hasKey: true },
  ]);
  assert.equal(JSON.stringify(view).includes('sk-secret'), false);
  const raw = fs.readFileSync(path.join(dir, 'ai-config.json'), 'utf8');
  assert.equal(raw.includes('sk-secret-main'), true);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'ai-config.json')).mode & 0o777, 0o600);

  // 问答：页面配置覆盖 CHAT_* 环境变量
  const chatIn = aiConfig.serviceInputs('chat', undefined, { CHAT_API_URL: 'https://old.example.com', CHAT_API_KEY: 'old-key', CHAT_MODELS: '[]', CHAT_TIMEOUT_S: '5' });
  assert.equal(chatIn.fileCfg.url, 'https://relay.example.com/v1/chat/completions');
  assert.equal(chatIn.fileCfg.key, 'sk-secret-main');
  assert.equal(chatIn.fileCfg.provider, '主站');
  assert.deepEqual(chatIn.fileCfg.models, [{ id: 'default', model: 'gpt-4o', label: 'gpt-4o' }]);
  assert.equal(chatIn.fileCfg.timeoutSec, 60);
  assert.equal(chatIn.env.CHAT_API_URL, undefined);
  assert.equal(chatIn.env.CHAT_API_KEY, undefined);
  assert.equal(chatIn.env.CHAT_MODELS, undefined);
  const chatCfg = chat.resolveConfig(chatIn.fileCfg, chatIn.env, {});
  assert.equal(chatCfg.problem, '');
  assert.equal(chatCfg.models[0].url, 'https://relay.example.com/v1/chat/completions');
  assert.equal(chatCfg.models[0].key, 'sk-secret-main');

  // 小票：按 format 拼完整路径，带上超时、额度和额外参数
  const rcIn = aiConfig.serviceInputs('receipt', undefined, { RECEIPT_API_URL: 'https://old.example.com/v1/chat/completions', RECEIPT_API_KEY: 'old', RECEIPT_EXTRA: '{"a":1}' });
  assert.equal(rcIn.fileCfg.url, 'https://relay.example.com/v1/chat/completions');
  assert.equal(rcIn.fileCfg.key, 'sk-secret-main');
  assert.equal(rcIn.fileCfg.format, 'openai');
  assert.equal(rcIn.fileCfg.timeoutSec, 45);
  assert.equal(rcIn.fileCfg.dailyLimit, 20);
  assert.deepEqual(rcIn.fileCfg.extra, { temperature: 0 });
  assert.equal(rcIn.env.RECEIPT_API_URL, undefined);
  assert.equal(rcIn.env.RECEIPT_EXTRA, undefined);

  // 语音：固定 responses 路径
  const asrIn = aiConfig.serviceInputs('asr', undefined, { ASR_API_URL: 'https://old.example.com/v1/responses' });
  assert.equal(asrIn.fileCfg.url, 'https://relay.example.com/v1/responses');
  assert.equal(asrIn.fileCfg.maxSeconds, 40);
  assert.deepEqual(asrIn.fileCfg.extra, { thinking: { type: 'disabled' } });

  // 周报：使用自己的中转站
  const rpIn = aiConfig.serviceInputs('report', undefined, { REPORT_API_KEY: 'old', REPORT_MODEL: 'old-model' });
  assert.equal(rpIn.fileCfg.url, 'https://other.example.com/v1/messages');
  assert.equal(rpIn.fileCfg.key, 'sk-secret-other');
  assert.equal(rpIn.fileCfg.format, 'anthropic');
  const rp = reportAi.resolveConfig(rpIn.fileCfg, rpIn.env, {});
  assert.equal(rp.enabled, true);
  assert.equal(rp.inherited, false);

  // 热点翻译：单独指定中转站、模型和额外参数
  const tlIn = aiConfig.serviceInputs('translate', undefined, {});
  assert.equal(tlIn.fileCfg.url, 'https://relay.example.com/v1/chat/completions');
  assert.equal(tlIn.fileCfg.key, 'sk-secret-main');
  assert.equal(tlIn.fileCfg.model, 'glm-4');
  assert.equal(tlIn.fileCfg.format, 'openai');
  assert.equal(tlIn.fileCfg.timeoutSec, 50);
  assert.equal(tlIn.fileCfg.dailyLimit, 12);
  assert.deepEqual(tlIn.fileCfg.extra, { temperature: 0.2 });
  assert.equal(tlIn.fileCfg.inherit, undefined);

  // AI 创作：中转站根地址（去掉 /v1）和密钥覆盖部署环境变量
  const videoEnv = aiConfig.videoEnv({ AI_VIDEO_BASE_URL: 'https://old.example.com', AI_VIDEO_API_KEY: 'old', AI_VIDEO_WATERMARK_TEXT: 'AI 生成' });
  assert.equal(videoEnv.AI_VIDEO_BASE_URL, 'https://relay.example.com');
  assert.equal(videoEnv.AI_VIDEO_API_KEY, 'sk-secret-main');
  assert.equal(videoEnv.AI_VIDEO_ENABLED, '1');
  assert.equal(videoEnv.AI_VIDEO_DAILY_LIMIT, '8');
  assert.equal(videoEnv.AI_VIDEO_MAX_CONCURRENT_TASKS, '3');
  assert.equal(videoEnv.AI_VIDEO_WATERMARK_TEXT, 'AI 生成');
});

test('更新中转站：留空 apiKey 保留原密钥，clearKey 才清除', t => {
  const aiConfig = createAiConfig({ dataDir: tmpDir(t) });
  aiConfig.save({ relays: [{ id: 'main', name: '主站', baseUrl: 'https://a.example.com', apiKey: 'sk-keep' }], services: {} });
  aiConfig.save({ relays: [{ id: 'main', name: '主站', baseUrl: 'https://b.example.com', apiKey: '' }], services: {} });
  assert.equal(aiConfig.publicView().relays[0].baseUrl, 'https://b.example.com');
  assert.equal(aiConfig.publicView().relays[0].hasKey, true);
  assert.equal(aiConfig.serviceInputs('receipt', undefined, {}).env.RECEIPT_API_URL, undefined);
  assert.equal(aiConfig.save({ relays: [{ id: 'main', name: '主站', baseUrl: 'https://b.example.com', clearKey: true }], services: { video: { mode: 'relay', relayId: 'main' } } }).relays[0].hasKey, false);
  assert.equal(aiConfig.videoEnv({}).AI_VIDEO_API_KEY, '');
});

test('关闭服务与沿用环境变量', t => {
  const aiConfig = createAiConfig({ dataDir: tmpDir(t) });
  const legacyReceipt = { url: 'https://legacy.example.com/v1/chat/completions', key: 'lk', model: 'lm', timeoutSec: 33 };
  const env = { RECEIPT_API_URL: 'https://env.example.com/v1/chat/completions', RECEIPT_TIMEOUT_S: '12' };
  let input = aiConfig.serviceInputs('receipt', legacyReceipt, env);
  assert.deepEqual(input.fileCfg, legacyReceipt);
  assert.equal(input.env, env);

  aiConfig.save({
    relays: [{ id: 'main', baseUrl: 'https://relay.example.com', apiKey: 'sk-1' }],
    services: { chat: { mode: 'off' }, receipt: { mode: 'off' }, asr: { mode: 'off' }, report: { mode: 'off' }, video: { mode: 'off' } },
  });
  input = aiConfig.serviceInputs('receipt', legacyReceipt, env);
  assert.equal(input.env.RECEIPT_API_URL, undefined);
  assert.equal(input.fileCfg.url, '');
  assert.equal(input.fileCfg.key, '');
  const chatIn = aiConfig.serviceInputs('chat', { url: 'https://x', key: 'k', model: 'm' }, { CHAT_API_URL: 'https://env', CHAT_API_KEY: 'ek' });
  assert.equal(chatIn.fileCfg.disabled, true);
  assert.equal(chatIn.env.CHAT_API_URL, undefined);
  const chatCfg = chat.resolveConfig(chatIn.fileCfg, chatIn.env, {});
  assert.deepEqual(chatCfg.models, []);
  assert.equal(chatCfg.problem, '');
  const rpIn = aiConfig.serviceInputs('report', { url: 'https://x', key: 'k', model: 'm' }, { REPORT_API_KEY: 'rk' });
  assert.deepEqual(rpIn.fileCfg, {});
  assert.equal(rpIn.env.REPORT_API_KEY, undefined);
  const rpCfg = reportAi.resolveConfig(rpIn.fileCfg, rpIn.env, {});
  assert.equal(rpCfg.enabled, false);
  assert.equal(rpCfg.problem, '');
  assert.equal(aiConfig.videoEnv({ AI_VIDEO_ENABLED: '1' }).AI_VIDEO_ENABLED, '0');
});

test('周报沿用图片识别（小票识别）配置', t => {
  const aiConfig = createAiConfig({ dataDir: tmpDir(t) });
  aiConfig.save({
    relays: [{ id: 'main', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-1' }],
    services: {
      receipt: { mode: 'relay', relayId: 'main', model: 'vision-model', format: 'responses', timeoutSec: 50, dailyLimit: 40 },
      report: { mode: 'inherit', model: '', format: '', timeoutSec: 95, dailyLimit: 15 },
    },
  });
  const rcIn = aiConfig.serviceInputs('receipt', undefined, {});
  const rc = require('../lib/receipt').resolveConfig(rcIn.fileCfg, rcIn.env);
  assert.equal(rc.enabled, true);
  assert.equal(rc.url, 'https://relay.example.com/v1/responses');
  const rpIn = aiConfig.serviceInputs('report', undefined, {});
  assert.equal(rpIn.fileCfg.url, undefined);
  assert.equal(rpIn.fileCfg.key, undefined);
  assert.equal(rpIn.fileCfg.timeoutSec, 95);
  const rp = reportAi.resolveConfig(rpIn.fileCfg, rpIn.env, rc);
  assert.equal(rp.enabled, true);
  assert.equal(rp.inherited, true);
  assert.equal(rp.url, rc.url);
  assert.equal(rp.key, rc.key);
  assert.equal(rp.model, 'vision-model');
  assert.equal(rp.format, 'responses');
  assert.equal(rp.timeoutSec, 95);
  assert.equal(rp.dailyLimit, 15);

  // 周报可单独指定模型，其余仍沿用
  aiConfig.save({
    relays: aiConfig.publicView().relays.map(r => ({ ...r })),
    services: { report: { mode: 'inherit', model: 'text-model' } },
  });
  const rpIn2 = aiConfig.serviceInputs('report', undefined, {});
  const rp2 = reportAi.resolveConfig(rpIn2.fileCfg, rpIn2.env, rc);
  assert.equal(rp2.enabled, true);
  assert.equal(rp2.model, 'text-model');
  assert.equal(rp2.url, rc.url);
});

test('热点翻译：默认沿用、可覆盖模型参数、关闭或单独选择中转站', t => {
  const aiConfig = createAiConfig({ dataDir: tmpDir(t) });
  // 默认沿用文字模型
  let input = aiConfig.serviceInputs('translate', undefined, {});
  assert.equal(input.fileCfg.inherit, true);
  assert.equal(input.fileCfg.url, undefined);

  // 沿用时可覆盖模型、格式、超时、额度和额外参数
  aiConfig.save({
    relays: [],
    services: { translate: { mode: 'inherit', model: 'text-model', format: 'responses', timeoutSec: 40, dailyLimit: 15, extra: { temperature: 0.1 } } },
  });
  input = aiConfig.serviceInputs('translate', undefined, {});
  assert.equal(input.fileCfg.inherit, true);
  assert.equal(input.fileCfg.model, 'text-model');
  assert.equal(input.fileCfg.format, 'responses');
  assert.equal(input.fileCfg.timeoutSec, 40);
  assert.equal(input.fileCfg.dailyLimit, 15);
  assert.deepEqual(input.fileCfg.extra, { temperature: 0.1 });

  // 关闭
  aiConfig.save({ relays: [], services: { translate: { mode: 'off' } } });
  input = aiConfig.serviceInputs('translate', undefined, {});
  assert.equal(input.fileCfg.disabled, true);
  assert.equal(input.fileCfg.inherit, undefined);

  // 单独指定中转站：format 留空按 openai 兼容接口处理
  aiConfig.save({
    relays: [{ id: 'r', baseUrl: 'https://r.example.com/v1', apiKey: 'sk-r' }],
    services: { translate: { mode: 'relay', relayId: 'r', model: 'm', format: '' } },
  });
  input = aiConfig.serviceInputs('translate', undefined, {});
  assert.equal(input.fileCfg.url, 'https://r.example.com/v1/chat/completions');
  assert.equal(input.fileCfg.key, 'sk-r');
  assert.equal(input.fileCfg.model, 'm');
  assert.equal(input.fileCfg.format, 'openai');

  // 不支持沿用环境变量的模式
  assert.throws(() => aiConfig.save({ relays: [], services: { translate: { mode: 'env' } } }), /热点翻译/);
});

test('校验：非法地址、未知中转站、格式、数值与重复名称', t => {
  const aiConfig = createAiConfig({ dataDir: tmpDir(t) });
  const bad = (input, re) => assert.throws(() => aiConfig.save(input), err => err instanceof AiConfigError && re.test(err.message) && err.status === 400);
  bad({ relays: [{ id: 'a', name: 'x', baseUrl: 'ftp://x.example.com' }] }, /中转站地址/);
  bad({ relays: [{ id: 'a', name: 'x', baseUrl: 'https://u:p@x.example.com' }] }, /中转站地址/);
  bad({ relays: [{ id: 'a', name: 'x', baseUrl: 'https://x.example.com/?q=1' }] }, /中转站地址/);
  bad({ relays: [{ id: 'a', name: '同名', baseUrl: 'https://a.example.com' }, { id: 'b', name: '同名', baseUrl: 'https://b.example.com' }] }, /名称不能重复/);
  bad({ relays: [], services: { chat: { mode: 'relay', relayId: 'missing' } } }, /中转站/);
  bad({ relays: [{ id: 'main', baseUrl: 'https://a.example.com', apiKey: 'k' }], services: { asr: { mode: 'relay', relayId: 'main', format: 'openai' } } }, /格式/);
  bad({ relays: [{ id: 'main', baseUrl: 'https://a.example.com', apiKey: 'k' }], services: { chat: { mode: 'relay', relayId: 'main', timeoutSec: 301 } } }, /超时/);
  bad({ relays: [{ id: 'main', baseUrl: 'https://a.example.com', apiKey: 'k' }], services: { chat: { mode: 'relay', relayId: 'main', dailyLimit: -1 } } }, /每日/);
  bad({ relays: [{ id: 'main', baseUrl: 'https://a.example.com', apiKey: 'k' }], services: { receipt: { mode: 'relay', relayId: 'main', extra: [] } } }, /额外参数/);
  bad({ relays: [{ id: 'main', baseUrl: 'https://a.example.com', apiKey: 'k\nX' }] }, /Key/);
  // 保存失败不污染已有配置
  assert.equal(aiConfig.publicView().relays.length, 0);
});

test('从环境变量与旧配置导入：相同中转站合并，密钥不出现在返回结果里', t => {
  const dir = tmpDir(t);
  const aiConfig = createAiConfig({ dataDir: dir });
  const env = {
    RECEIPT_API_URL: 'https://old.example.com/v1/chat/completions',
    RECEIPT_API_KEY: 'sk-shared',
    RECEIPT_MODEL: 'gpt-4o-mini',
    ASR_API_URL: 'https://old.example.com/v1/responses',
    ASR_API_KEY: 'sk-shared',
    ASR_MODEL: 'gpt-4o-audio',
    ASR_MAX_SECONDS: '45',
    CHAT_API_URL: 'https://old.example.com/v1',
    CHAT_API_KEY: 'sk-shared',
    CHAT_MODELS: JSON.stringify([{ id: 'chat', model: 'gpt-4o', label: 'gpt-4o' }]),
    REPORT_API_URL: 'https://other.example.com/v1/chat/completions',
    REPORT_API_KEY: 'sk-other',
    REPORT_MODEL: 'report-model',
    AI_VIDEO_BASE_URL: 'https://old.example.com',
    AI_VIDEO_API_KEY: 'sk-shared',
    AI_VIDEO_DAILY_LIMIT: '7',
    AI_VIDEO_MAX_CONCURRENT_TASKS: '3',
  };
  const view = aiConfig.importFromEnv({ legacy: {}, env, sessionSecret: 'test-secret' });
  assert.equal(view.configured, true);
  assert.equal(JSON.stringify(view).includes('sk-'), false);
  const shared = view.relays.find(r => r.baseUrl === 'https://old.example.com');
  const other = view.relays.find(r => r.baseUrl === 'https://other.example.com');
  assert.ok(shared && other);
  assert.equal(view.relays.length, 2);
  assert.equal(shared.hasKey, true);
  for (const name of ['receipt', 'asr', 'chat', 'video']) {
    assert.equal(view.services[name].mode, 'relay', name);
    assert.equal(view.services[name].relayId, shared.id, name);
  }
  assert.equal(view.services.receipt.model, 'gpt-4o-mini');
  assert.equal(view.services.asr.model, 'gpt-4o-audio');
  assert.equal(view.services.asr.maxSeconds, 45);
  assert.equal(view.services.chat.model, 'gpt-4o');
  assert.equal(view.services.report.mode, 'relay');
  assert.equal(view.services.report.relayId, other.id);
  assert.equal(view.services.translate.mode, 'inherit');
  assert.equal(view.services.video.dailyLimit, 7);
  assert.equal(view.services.video.maxConcurrentTasks, 3);
  assert.equal(aiConfig.videoEnv(env).AI_VIDEO_BASE_URL, 'https://old.example.com');
  assert.equal(aiConfig.videoEnv(env).AI_VIDEO_API_KEY, 'sk-shared');
  assert.equal(aiConfig.videoEnv(env).AI_VIDEO_DAILY_LIMIT, '7');
  const rcIn = aiConfig.serviceInputs('receipt', undefined, env);
  assert.equal(rcIn.fileCfg.url, 'https://old.example.com/v1/chat/completions');
  assert.equal(rcIn.fileCfg.key, 'sk-shared');
  assert.equal(rcIn.env.RECEIPT_API_KEY, undefined);

  // 旧配置里的周报沿用图片识别
  const aiConfig2 = createAiConfig({ dataDir: tmpDir(t) });
  const view2 = aiConfig2.importFromEnv({
    legacy: { receipt: { url: 'https://legacy.example.com/v1/chat/completions', key: 'sk-legacy', model: 'lm', format: 'openai' } },
    env: {}, sessionSecret: 's',
  });
  assert.equal(view2.services.receipt.mode, 'relay');
  assert.equal(view2.services.report.mode, 'inherit');
  const rcIn2 = aiConfig2.serviceInputs('receipt', undefined, {});
  const rc2 = require('../lib/receipt').resolveConfig(rcIn2.fileCfg, rcIn2.env);
  const rpIn2 = aiConfig2.serviceInputs('report', undefined, {});
  const rp2 = reportAi.resolveConfig(rpIn2.fileCfg, rpIn2.env, rc2);
  assert.equal(rp2.enabled, true);
  assert.equal(rp2.model, 'lm');
});

test('导出 / 导入配置包：默认不含密钥，--secrets 才可迁移密钥', t => {
  const dirA = tmpDir(t);
  const a = createAiConfig({ dataDir: dirA });
  a.save({
    relays: [{ id: 'main', name: '主站', baseUrl: 'https://relay.example.com', apiKey: 'sk-bundle-secret' }],
    services: { receipt: { mode: 'relay', relayId: 'main', model: 'vision', format: 'openai' } },
  });
  const plain = a.exportBundle();
  assert.equal(plain.version, 1);
  assert.equal(JSON.stringify(plain).includes('sk-bundle-secret'), false);
  const full = a.exportBundle({ includeSecrets: true });
  assert.equal(full.aiConfig.relays[0].apiKey, 'sk-bundle-secret');

  const b = createAiConfig({ dataDir: tmpDir(t) });
  const view = b.importBundle(full);
  assert.equal(view.relays[0].hasKey, true);
  assert.equal(b.serviceInputs('receipt', undefined, {}).fileCfg.key, 'sk-bundle-secret');
  assert.equal(view.services.receipt.model, 'vision');

  assert.throws(() => b.importBundle(null), AiConfigError);
  assert.throws(() => b.importBundle({ version: 99, aiConfig: { relays: [] } }), AiConfigError);
});

test('损坏的配置文件不会静默覆盖', t => {
  const dir = tmpDir(t);
  fs.writeFileSync(path.join(dir, 'ai-config.json'), '{bad json');
  const aiConfig = createAiConfig({ dataDir: dir });
  const view = aiConfig.publicView();
  assert.equal(view.error.includes('ai-config.json'), true);
  assert.throws(() => aiConfig.save({ relays: [], services: {} }), err => err instanceof AiConfigError && /ai-config\.json/.test(err.message));
});

test('import-env 不覆盖页面已配置的服务，占位 Key 不导入', t => {
  const aiConfig = createAiConfig({ dataDir: tmpDir(t) });
  const env = {
    RECEIPT_API_URL: 'https://env.example.com/v1/chat/completions', RECEIPT_API_KEY: 'sk-env', RECEIPT_MODEL: 'env-m',
    ASR_API_URL: 'https://env.example.com/v1/responses', ASR_API_KEY: 'sk-env', ASR_MODEL: 'ear',
  };
  aiConfig.save({
    relays: [{ id: 'main', name: '页面中转站', baseUrl: 'https://page.example.com', apiKey: 'sk-page' }],
    services: { receipt: { mode: 'relay', relayId: 'main', model: 'page-model', format: 'openai' } },
  });
  const view = aiConfig.importFromEnv({ legacy: {}, env, sessionSecret: 's' });
  assert.equal(view.services.receipt.relayId, 'main');
  assert.equal(view.services.receipt.model, 'page-model');
  assert.equal(view.services.asr.mode, 'relay');
  assert.ok(view.relays.some(r => r.baseUrl === 'https://env.example.com'));

  const c2 = createAiConfig({ dataDir: tmpDir(t) });
  const v2 = c2.importFromEnv({
    legacy: {}, sessionSecret: 's',
    env: { RECEIPT_API_URL: 'https://x.example.com/v1/chat/completions', RECEIPT_API_KEY: 'replace-with-your-relay-api-key', RECEIPT_MODEL: 'm' },
  });
  assert.equal(v2.relays.length, 0);
  assert.equal(v2.services.receipt.mode, 'env');
});
