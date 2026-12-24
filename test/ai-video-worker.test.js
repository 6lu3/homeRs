'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { resolveConfig } = require('../lib/ai-video/config');
const { createStore } = require('../lib/ai-video/store');
const { loadModelConfig } = require('../lib/ai-video/models');
const { createMockBackend } = require('../lib/ai-video/mock-backend');
const { createBackendRegistry } = require('../lib/ai-video/backend');
const { createLocalStorage } = require('../lib/ai-video/storage');
const { createWorker } = require('../lib/ai-video/worker');
const { UpstreamError } = require('../lib/ai-video/status');
const { makeTempDir, openDb, makeFakeFfmpeg, videoResponse } = require('./helpers/ai-video');

function setup({ mockOptions = {}, env = {}, pollTimeoutMs = 60000, submitMaxAttempts = 2 } = {}) {
  const dir = makeTempDir();
  const db = openDb(dir);
  const store = createStore(db);
  const models = loadModelConfig(path.join(__dirname, '..', 'config', 'ai-video-models.json'));
  const profiles = [...models.models.values()];
  const config = resolveConfig({
    AI_VIDEO_BACKEND: 'mock', AI_VIDEO_POLL_INTERVAL_MS: '100', AI_VIDEO_POLL_TIMEOUT_MS: String(pollTimeoutMs),
    AI_VIDEO_WORKER_INTERVAL_MS: '1000', AI_VIDEO_SUBMIT_MAX_ATTEMPTS: String(submitMaxAttempts),
    AI_VIDEO_STORAGE_DIR: path.join(dir, 'videos'), AI_VIDEO_WATERMARK_FONT: '', ...env,
  }, { dataDir: dir, sessionSecret: 'test-secret' });
  const backend = createMockBackend({ pollsBeforeDone: 1, ...mockOptions });
  const registry = createBackendRegistry({ backends: { mock: backend, sanling: backend }, familyBackend: { generic: 'mock', kling: 'mock', sora: 'mock', veo: 'mock' } });
  const storage = createLocalStorage({ dir: config.storageDir });
  const ffmpeg = makeFakeFfmpeg(dir);
  const clock = { t: Date.parse('2026-12-24T00:00:00.000Z') };
  const logs = [];
  const now = () => new Date(clock.t);
  const advance = ms => { clock.t += ms; };
  const worker = createWorker({
    store, backendRegistry: registry, storage, config, profiles,
    fetchImpl: async () => videoResponse(), resolveHost: async () => ['93.184.216.34'],
    spawnImpl: ffmpeg.spawnImpl, now, log: m => logs.push(String(m)), sleep: async () => {},
  });
  const user = store.ensureUser('owner', { dailyLimit: 10, maxConcurrent: 2 });
  const addTask = (overrides = {}) => store.createTask({
    userId: user.id, model: 'kling-v3', family: 'kling', prompt: '一只橘猫在海边奔跑',
    promptHash: 'abcdef0123456789', promptLength: 9, duration: 5, resolution: '720p', now: now(), ...overrides,
  });
  return { dir, db, store, config, backend, registry, storage, ffmpeg, clock, now, advance, worker, logs, user, addTask };
}

test('完整链路：创建 → mock 成功 → 下载 → FFmpeg 合成 → 上传 → 可下载', async () => {
  const ctx = setup({ mockOptions: { submitCost: 0.2, pollCost: 0.8, videoUrl: 'https://cdn.example.com/videos/mock.mp4' } });
  const task = ctx.addTask();
  let n = await ctx.worker.tick();
  assert.equal(n, 1);
  let row = ctx.store.getTask(task.id);
  assert.equal(row.status, 'submitted');
  assert.ok(row.upstream_task_id);
  assert.equal(row.cost_total, 0.2);

  ctx.advance(1000);
  await ctx.worker.tick();
  row = ctx.store.getTask(task.id);
  assert.equal(row.status, 'succeeded');
  assert.equal(row.progress, 100);
  assert.equal(row.stored_key, task.id);
  assert.equal(row.cost_total, 1);
  const file = ctx.storage.pathFor(row.stored_key);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'FAKE_MP4_WITH_WATERMARK_AND_METADATA');

  // 默认不添加画面水印，只写隐式元数据
  const args = ctx.ffmpeg.readArgs();
  assert.equal(args.includes('-vf'), false);
  assert.equal(args.some(a => String(a).includes('drawtext')), false);
  assert.ok(args.filter((a, i) => args[i - 1] === '-metadata').some(m => m.includes('ai_generated=true')));

  // 成本账本：提交与轮询成功各一条
  const ledger = ctx.store.listLedger(task.id);
  assert.deepEqual(ledger.map(l => [l.stage, l.amount, l.parse_status]), [['submit', 0.2, 'parsed'], ['poll', 0.8, 'parsed']]);

  // 日志不含 prompt 原文
  assert.equal(ctx.logs.join('\n').includes('一只橘猫'), false);
});

test('只有显式开启 AI_VIDEO_WATERMARK_ENABLED 时才叠加画面水印', async () => {
  const ctx = setup({ env: { AI_VIDEO_WATERMARK_ENABLED: '1', AI_VIDEO_WATERMARK_TEXT: '测试水印' } });
  const task = ctx.addTask();
  await ctx.worker.tick();
  ctx.advance(1000);
  await ctx.worker.tick();
  assert.equal(ctx.store.getTask(task.id).status, 'succeeded');
  const args = ctx.ffmpeg.readArgs();
  const vf = args[args.indexOf('-vf') + 1];
  assert.ok(vf.includes("drawtext=text='测试水印'"));
});

test('轮询阶段网络异常不误杀任务，恢复后继续成功', async () => {
  const ctx = setup({ mockOptions: { script: { poll: [new UpstreamError('fetch failed', { code: 'ECONNRESET' }), { statusRaw: 'succeeded', progress: 100, videoUrl: 'https://cdn.example.com/v.mp4' }] } } });
  const task = ctx.addTask();
  await ctx.worker.tick();
  ctx.advance(1000);
  await ctx.worker.tick();
  let row = ctx.store.getTask(task.id);
  assert.notEqual(row.status, 'failed');
  assert.equal(row.poll_errors, 1);
  assert.equal(row.error_code, 'network_error');

  ctx.advance(5000);
  await ctx.worker.tick();
  row = ctx.store.getTask(task.id);
  assert.equal(row.status, 'succeeded');
  assert.equal(row.stored_key, task.id);
});

test('未知状态不判失败，继续轮询直到成功', async () => {
  const ctx = setup({ mockOptions: { script: { poll: [{ statusRaw: 'brand_new_state', progress: 30 }, { statusRaw: 'completed', progress: 100, videoUrl: 'https://cdn.example.com/v.mp4' }] } } });
  const task = ctx.addTask();
  await ctx.worker.tick();
  ctx.advance(1000);
  await ctx.worker.tick();
  let row = ctx.store.getTask(task.id);
  assert.notEqual(row.status, 'failed');
  assert.equal(row.upstream_status_raw, 'brand_new_state');
  ctx.advance(1000);
  await ctx.worker.tick();
  row = ctx.store.getTask(task.id);
  assert.equal(row.status, 'succeeded');
});

test('内容审核失败不重试', async () => {
  const ctx = setup({ mockOptions: { script: { poll: [{ statusRaw: 'content_moderation', errorCode: 'content_moderation', errorMessage: 'blocked' }] } } });
  const task = ctx.addTask();
  await ctx.worker.tick();
  ctx.advance(1000);
  await ctx.worker.tick();
  const row = ctx.store.getTask(task.id);
  assert.equal(row.status, 'failed');
  assert.equal(row.error_code, 'content_moderation');
  assert.equal(row.retryable, 0);
  const pollsBefore = ctx.backend.state.polls;
  ctx.advance(60000);
  await ctx.worker.tick();
  assert.equal(ctx.backend.state.polls, pollsBefore);
});

test('提交 5xx 可重试并记录 retry；4xx 参数错误不重试', async () => {
  const ctx = setup({ mockOptions: { script: { submit: [new UpstreamError('busy', { status: 503 }), { statusRaw: 'submitted' }] } } });
  const task = ctx.addTask();
  await ctx.worker.tick();
  let row = ctx.store.getTask(task.id);
  assert.equal(row.status, 'queued');
  assert.equal(row.attempt_submit, 1);
  let ledger = ctx.store.listLedger(task.id);
  assert.deepEqual(ledger.map(l => l.stage), ['submit', 'retry']);
  ctx.advance(5000);
  await ctx.worker.tick();
  row = ctx.store.getTask(task.id);
  assert.equal(row.status, 'submitted');
  assert.equal(row.attempt_submit, 2);

  const ctx2 = setup({ mockOptions: { script: { submit: [new UpstreamError('bad params', { status: 400 })] } } });
  const task2 = ctx2.addTask();
  await ctx2.worker.tick();
  const row2 = ctx2.store.getTask(task2.id);
  assert.equal(row2.status, 'failed');
  assert.equal(row2.error_code, 'invalid_params');
  assert.equal(row2.attempt_submit, 1);
  assert.equal(ctx2.backend.state.submits, 1);
});

test('轮询超时与成本解析失败记 0 并保留原始响应', async () => {
  const ctx = setup({
    pollTimeoutMs: 5000,
    mockOptions: { script: { poll: [{ statusRaw: 'processing', progress: 50, cost: { amount: 0, currency: '', raw: 'N/A', parseStatus: 'parse_failed' } }] } },
  });
  const task = ctx.addTask();
  await ctx.worker.tick();
  ctx.advance(1000);
  await ctx.worker.tick();
  let row = ctx.store.getTask(task.id);
  assert.equal(row.status, 'processing');
  const ledger = ctx.store.listLedger(task.id);
  const pollEntry = ledger.find(l => l.stage === 'poll');
  assert.ok(pollEntry);
  assert.equal(pollEntry.amount, 0);
  assert.equal(pollEntry.parse_status, 'parse_failed');
  assert.ok(pollEntry.raw_json.includes('N/A'));
  ctx.advance(6000);
  await ctx.worker.tick();
  row = ctx.store.getTask(task.id);
  assert.equal(row.status, 'failed');
  assert.equal(row.error_code, 'timeout');
});

test('上游视频地址不安全时拒绝下载', async () => {
  const ctx = setup({ mockOptions: { script: { poll: [{ statusRaw: 'succeeded', progress: 100, videoUrl: 'http://127.0.0.1/secret.mp4' }] } } });
  const task = ctx.addTask();
  await ctx.worker.tick();
  ctx.advance(1000);
  await ctx.worker.tick();
  const row = ctx.store.getTask(task.id);
  assert.equal(row.status, 'failed');
  assert.equal(row.error_code, 'unsafe_url');
  assert.equal(row.stored_key, '');
});
