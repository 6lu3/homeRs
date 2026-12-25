'use strict';
// 统一 AI 设置接口：node --test test/ai-settings-api.test.js
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CHAT_|REPORT_|RECEIPT_|ASR_|AI_VIDEO_)/.test(key)));

async function start(t, extraEnv = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'home-ai-settings-'));
  const probe = http.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const child = spawn(process.execPath, ['--no-warnings', 'server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...baseEnv, INVENTORY_DATA: data, INVENTORY_PASSWORD: 'test-ai', PORT: String(port), ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  t.after(async () => {
    const exit = child.exitCode === null ? once(child, 'exit') : Promise.resolve();
    child.kill();
    await exit;
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  let output = '';
  child.stdout.on('data', c => { output += c; });
  child.stderr.on('data', c => { output += c; });
  const base = 'http://127.0.0.1:' + port;
  for (let tries = 0; ; tries++) {
    try { if ((await fetch(base + '/api/me')).ok) break; } catch {}
    if (child.exitCode !== null || tries === 100) throw new Error('服务器未启动\n' + output);
    await new Promise(r => setTimeout(r, 50));
  }
  const login = async () => {
    const res = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"password":"test-ai"}' });
    assert.equal(res.status, 200);
    return res.headers.get('set-cookie').split(';')[0];
  };
  return { base, data, login };
}

const reqJson = async (base, method, p, cookie, body) => {
  const headers = { cookie };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const ct = res.headers.get('content-type') || '';
  return { status: res.status, body: ct.includes('json') ? await res.json() : await res.text() };
};

test('AI 设置接口：登录保护、校验、保存后各服务立即生效且不回传密钥', async t => {
  const { base, data, login } = await start(t);
  assert.equal((await fetch(base + '/api/ai-config')).status, 401);
  const cookie = await login();

  let r = await reqJson(base, 'GET', '/api/ai-config', cookie);
  assert.equal(r.status, 200);
  assert.equal(r.body.configured, false);
  assert.deepEqual(r.body.relays, []);
  for (const name of ['chat', 'video', 'receipt', 'asr', 'report']) assert.equal(r.body.services[name].mode, 'env', name);
  assert.equal(r.body.services.translate.mode, 'inherit');

  // 没有任何文字模型时，热点翻译显示不可用及原因
  r = await reqJson(base, 'GET', '/api/daily-hot/translate/status', cookie);
  assert.equal(r.status, 200);
  assert.equal(r.body.enabled, false);
  assert.match(r.body.problem, /文字模型/);

  r = await reqJson(base, 'PUT', '/api/ai-config', cookie, { relays: [{ id: 'bad', name: '坏', baseUrl: 'ftp://x.example.com' }], services: {} });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /中转站地址/);

  // 初始状态：小票/语音未配置，AI 创作未就绪
  assert.equal((await reqJson(base, 'GET', '/api/receipt/status', cookie)).body.enabled, false);
  assert.equal((await reqJson(base, 'GET', '/api/ai-video/health', '')).body.ready, false);

  const payload = {
    relays: [{ id: 'main', name: '主站', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-ui-secret' }],
    services: {
      receipt: { mode: 'relay', relayId: 'main', model: 'vision', format: 'openai' },
      asr: { mode: 'relay', relayId: 'main', model: 'ear', format: 'responses', timeoutSec: 20, maxSeconds: 45 },
      report: { mode: 'inherit' },
      chat: { mode: 'relay', relayId: 'main', model: 'gpt-4o' },
      video: { mode: 'relay', relayId: 'main', dailyLimit: 6 },
    },
  };
  r = await reqJson(base, 'PUT', '/api/ai-config', cookie, payload);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.configured, true);
  assert.equal(r.body.relays[0].hasKey, true);
  assert.equal(JSON.stringify(r.body).includes('sk-ui-secret'), false);
  assert.equal(fs.readFileSync(path.join(data, 'ai-config.json'), 'utf8').includes('sk-ui-secret'), true);

  // 各服务立即生效（不需要重启）
  assert.equal((await reqJson(base, 'GET', '/api/receipt/status', cookie)).body.enabled, true);
  const asrStatus = (await reqJson(base, 'GET', '/api/asr/status', cookie)).body;
  assert.equal(asrStatus.enabled, true);
  assert.equal(asrStatus.maxSeconds, 45);
  assert.equal((await reqJson(base, 'GET', '/api/report/status', cookie)).body.enabled, true);
  const chatStatus = (await reqJson(base, 'GET', '/api/chat/status', cookie)).body;
  assert.equal(chatStatus.enabled, true);
  assert.equal(chatStatus.defaultModel, 'default');
  assert.equal(JSON.stringify(chatStatus).includes('sk-ui-secret'), false);
  assert.equal((await reqJson(base, 'GET', '/api/ai-video/health', '')).body.ready, true);
  assert.equal((await reqJson(base, 'GET', '/api/ai-video/health', '')).body.enabled, true);
  // 热点翻译默认沿用 AI 问答的模型
  let translateStatus = (await reqJson(base, 'GET', '/api/daily-hot/translate/status', cookie)).body;
  assert.equal(translateStatus.enabled, true);
  assert.match(translateStatus.source, /AI 问答/);

  // 热点翻译可单独指定中转站和模型，也可指定沿用但覆盖模型
  payload.services.translate = { mode: 'relay', relayId: 'main', model: 'gpt-4o-mini', format: 'openai' };
  r = await reqJson(base, 'PUT', '/api/ai-config', cookie, payload);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  translateStatus = (await reqJson(base, 'GET', '/api/daily-hot/translate/status', cookie)).body;
  assert.equal(translateStatus.enabled, true);
  assert.match(translateStatus.source, /单独配置/);

  payload.services.translate = { mode: 'relay', relayId: 'main', model: '' };
  r = await reqJson(base, 'PUT', '/api/ai-config', cookie, payload);
  assert.equal(r.status, 200);
  translateStatus = (await reqJson(base, 'GET', '/api/daily-hot/translate/status', cookie)).body;
  assert.equal(translateStatus.enabled, false);
  assert.match(translateStatus.problem, /模型/);

  payload.services.translate = { mode: 'off' };
  r = await reqJson(base, 'PUT', '/api/ai-config', cookie, payload);
  assert.equal(r.status, 200);
  translateStatus = (await reqJson(base, 'GET', '/api/daily-hot/translate/status', cookie)).body;
  assert.equal(translateStatus.enabled, false);
  assert.match(translateStatus.problem, /关闭/);
  payload.services.translate = { mode: 'inherit' };

  // 关闭服务后立即失效
  payload.services.receipt = { mode: 'off' };
  payload.services.report = { mode: 'env' };
  payload.services.video = { mode: 'off' };
  payload.services.chat = { mode: 'off' };
  payload.services.asr = { mode: 'off' };
  r = await reqJson(base, 'PUT', '/api/ai-config', cookie, payload);
  assert.equal(r.status, 200);
  assert.equal((await reqJson(base, 'GET', '/api/receipt/status', cookie)).body.enabled, false);
  assert.equal((await reqJson(base, 'GET', '/api/asr/status', cookie)).body.enabled, false);
  assert.equal((await reqJson(base, 'GET', '/api/report/status', cookie)).body.enabled, false);
  assert.equal((await reqJson(base, 'GET', '/api/chat/status', cookie)).body.enabled, false);
  translateStatus = (await reqJson(base, 'GET', '/api/daily-hot/translate/status', cookie)).body;
  assert.equal(translateStatus.enabled, false);
  assert.match(translateStatus.problem, /文字模型/);
  assert.equal((await reqJson(base, 'GET', '/api/ai-video/health', '')).body.enabled, false);
  assert.equal((await reqJson(base, 'GET', '/api/ai-video/health', '')).body.ready, false);
});

test('一键导入环境变量与旧配置：页面只看到中转站与 hasKey', async t => {
  const { base, login } = await start(t, {
    RECEIPT_API_URL: 'https://env.example.com/v1/chat/completions',
    RECEIPT_API_KEY: 'sk-env-secret',
    RECEIPT_MODEL: 'env-vision',
    ASR_API_URL: 'https://env.example.com/v1/responses',
    ASR_API_KEY: 'sk-env-secret',
    ASR_MODEL: 'env-ear',
    AI_VIDEO_BASE_URL: 'https://env.example.com',
    AI_VIDEO_API_KEY: 'sk-env-secret',
    AI_VIDEO_ENABLED: '1',
    AI_VIDEO_DAILY_LIMIT: '4',
  });
  const cookie = await login();
  // 导入前环境变量已经生效
  assert.equal((await reqJson(base, 'GET', '/api/receipt/status', cookie)).body.enabled, true);
  assert.equal((await reqJson(base, 'GET', '/api/ai-video/health', '')).body.ready, true);

  const r = await reqJson(base, 'POST', '/api/ai-config/import-env', cookie, {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(JSON.stringify(r.body).includes('sk-env-secret'), false);
  assert.equal(r.body.relays.length, 1);
  assert.equal(r.body.relays[0].baseUrl, 'https://env.example.com');
  assert.equal(r.body.relays[0].hasKey, true);
  const relayId = r.body.relays[0].id;
  for (const name of ['receipt', 'asr', 'video']) {
    assert.equal(r.body.services[name].mode, 'relay', name);
    assert.equal(r.body.services[name].relayId, relayId, name);
  }
  assert.equal(r.body.services.receipt.model, 'env-vision');
  assert.equal(r.body.services.asr.model, 'env-ear');
  assert.equal(r.body.services.report.mode, 'inherit');
  assert.equal(r.body.services.video.dailyLimit, 4);
  // 导入后仍可用（仍走同一套环境变量里的上游地址，但已由页面配置接管）
  assert.equal((await reqJson(base, 'GET', '/api/receipt/status', cookie)).body.enabled, true);
  assert.equal((await reqJson(base, 'GET', '/api/ai-video/health', '')).body.ready, true);
});

test('模型列表接口：登录保护、用已保存或页面填写的中转站拉取模型，且不回传密钥', async t => {
  const { base, login } = await start(t);
  const seen = [];
  const relay = http.createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization });
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-4o' }, { id: 'whisper-1' }, { id: 'gpt-4o' }] }));
    } else if (req.url === '/unauth/v1/models') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"unauthorized"}');
    } else {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    }
  });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  t.after(() => new Promise(resolve => relay.close(resolve)));
  const relayBase = 'http://127.0.0.1:' + relay.address().port;

  const anon = await fetch(base + '/api/ai-config/models', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(anon.status, 401);
  const cookie = await login();

  // 页面里尚未保存的新中转站：直接带地址和 Key 获取
  let r = await reqJson(base, 'POST', '/api/ai-config/models', cookie, { baseUrl: relayBase + '/v1', apiKey: 'sk-draft-secret' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.models.map(m => m.id), ['gpt-4o', 'whisper-1']);
  assert.equal(JSON.stringify(r.body).includes('sk-draft-secret'), false);
  assert.equal(seen.at(-1).url, '/v1/models');
  assert.equal(seen.at(-1).auth, 'Bearer sk-draft-secret');

  // 保存后只传 relayId，使用服务端保存的密钥
  r = await reqJson(base, 'PUT', '/api/ai-config', cookie, {
    relays: [{ id: 'local', name: '本地中转', baseUrl: relayBase + '/v1', apiKey: 'sk-saved-secret' }],
    services: {},
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await reqJson(base, 'POST', '/api/ai-config/models', cookie, { relayId: 'local' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(seen.at(-1).auth, 'Bearer sk-saved-secret');
  assert.equal(JSON.stringify(r.body).includes('sk-saved-secret'), false);

  // 上游鉴权失败：错误提示可读且不含密钥
  r = await reqJson(base, 'POST', '/api/ai-config/models', cookie, { baseUrl: relayBase + '/unauth/v1', apiKey: 'sk-bad-secret' });
  assert.equal(r.status, 502);
  assert.match(r.body.error, /API Key/);
  assert.equal(JSON.stringify(r.body).includes('sk-bad-secret'), false);

  // 未保存且缺 Key / 非法地址
  r = await reqJson(base, 'POST', '/api/ai-config/models', cookie, { relayId: 'missing' });
  assert.equal(r.status, 400);
  r = await reqJson(base, 'POST', '/api/ai-config/models', cookie, { baseUrl: 'ftp://x' });
  assert.equal(r.status, 400);
});

test('AI 创作模型管理接口：登录保护、校验、保存后模型列表立即生效并可恢复默认', async t => {
  const { base, login } = await start(t);
  assert.equal((await fetch(base + '/api/ai-config/video-models')).status, 401);
  const cookie = await login();
  let r = await reqJson(base, 'GET', '/api/ai-config/video-models', cookie);
  assert.equal(r.status, 200);
  assert.equal(r.body.source, 'default');
  assert.equal(r.body.canReset, false);
  assert.equal(r.body.models.some(m => m.id === 'kling-v3'), true);
  assert.equal(Array.isArray(r.body.defaults.video.durations), true);

  r = await reqJson(base, 'PUT', '/api/ai-config/video-models', cookie, {
    models: [
      { id: 'test-video', kind: 'video', label: '测试视频', enabled: true, durations: [4, 8], resolutions: ['720p'], defaultDuration: 4, defaultResolution: '720p', supportsImage: false, requiresImage: false, maxPromptLength: 1200 },
      { id: 'test-image', kind: 'image', label: '测试图片', enabled: true, sizes: ['512x512'], defaultSize: '512x512', supportsImage: false, requiresImage: false, maxPromptLength: 1000 },
      { id: 'off-video', kind: 'video', label: '停用视频', enabled: false, durations: [5], resolutions: ['720p'], defaultDuration: 5, defaultResolution: '720p' },
    ],
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.source, 'custom');
  assert.equal(r.body.canReset, true);
  assert.deepEqual(r.body.models.map(m => m.id), ['test-video', 'test-image', 'off-video']);

  // AI 创作模型列表立即反映新配置（不需要重启）
  let list = await reqJson(base, 'GET', '/api/ai-video/models', cookie);
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.models.map(m => m.id), ['test-video', 'test-image']);
  assert.equal(list.body.models[0].label, '测试视频');
  assert.deepEqual(list.body.models[0].durations, [4, 8]);

  // 校验失败返回 400 且不改动现有配置
  r = await reqJson(base, 'PUT', '/api/ai-config/video-models', cookie, { models: [{ id: 'bad id' }] });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /模型 ID/);
  list = await reqJson(base, 'GET', '/api/ai-video/models', cookie);
  assert.deepEqual(list.body.models.map(m => m.id), ['test-video', 'test-image']);

  // 恢复默认
  r = await reqJson(base, 'POST', '/api/ai-config/video-models/reset', cookie, {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.source, 'default');
  list = await reqJson(base, 'GET', '/api/ai-video/models', cookie);
  assert.equal(list.body.models.some(m => m.id === 'kling-v3'), true);
});
