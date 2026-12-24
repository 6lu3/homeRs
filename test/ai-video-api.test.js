'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { createAiVideoModule } = require('../lib/ai-video');
const { makeTempDir, openDb, makeFakeFfmpeg, videoResponse } = require('./helpers/ai-video');

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function setup({ env = {}, mockOptions = {}, dataDir, db } = {}) {
  const dir = dataDir || makeTempDir();
  const database = db || openDb(dir);
  const ffmpeg = makeFakeFfmpeg(dir);
  const clock = { t: Date.parse('2026-12-24T00:00:00.000Z') };
  const now = () => new Date(clock.t);
  const logs = [];
  const mod = createAiVideoModule({
    db: database, dataDir: dir, sessionSecret: 'test-secret', log: m => logs.push(String(m)),
    isAuthed: req => /inv_session=(ok|ok2)/.test(req.headers.cookie || ''),
    getUserId: req => /inv_session=ok2/.test(req.headers.cookie || '') ? 'other' : 'owner',
    env: {
      AI_VIDEO_BACKEND: 'mock', AI_VIDEO_POLL_INTERVAL_MS: '100', AI_VIDEO_POLL_TIMEOUT_MS: '60000',
      AI_VIDEO_WORKER_INTERVAL_MS: '600000', AI_VIDEO_WATERMARK_FONT: '', ...env,
    },
    deps: {
      fetchImpl: async () => videoResponse(), resolveHost: async () => ['93.184.216.34'],
      spawnImpl: ffmpeg.spawnImpl, now, mockOptions: { submitCost: 0.1, pollCost: 0.9, ...mockOptions },
    },
  });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/ai-video/')) return mod.handle(req, res, url);
    res.writeHead(404); res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { dir, db: database, mod, server, base, clock, advance: ms => { clock.t += ms; }, logs, ffmpeg };
}

async function req(base, method, p, { body, cookie = 'inv_session=ok', headers = {} } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  if (body !== undefined) {
    h['content-type'] = 'application/json';
    if (!('x-requested-with' in h)) h['x-requested-with'] = 'ai-video';
  }
  const res = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json() : null;
  return { res, status: res.status, body: data, text: ct.includes('json') ? '' : await res.text() };
}

test('健康检查公开、未登录 401、CSRF 防护', async () => {
  const ctx = await setup({ env: { AI_VIDEO_API_KEY: 'sk-super-secret-key-123456' } });
  try {
    let r = await req(ctx.base, 'GET', '/api/ai-video/health', { cookie: '' });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.backend, 'mock');
    assert.equal(JSON.stringify(r.body).includes('sk-super-secret'), false);

    r = await req(ctx.base, 'GET', '/api/ai-video/models', { cookie: '' });
    assert.equal(r.status, 401);
    r = await req(ctx.base, 'GET', '/api/ai-video/tasks', { cookie: '' });
    assert.equal(r.status, 401);
    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { cookie: '', body: { model: 'kling-v1-6', prompt: 'x' } });
    assert.equal(r.status, 401);

    // 缺少安全校验头
    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { headers: { 'x-requested-with': '' }, body: { model: 'kling-v1-6', prompt: 'x' } });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'csrf_failed');
    // 跨站 Origin
    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { headers: { origin: 'http://evil.example' }, body: { model: 'kling-v1-6', prompt: 'x' } });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'csrf_origin');
  } finally { ctx.server.close(); }
});

test('模型列表、非法参数明确报错', async () => {
  const ctx = await setup();
  try {
    let r = await req(ctx.base, 'GET', '/api/ai-video/models');
    assert.equal(r.status, 200);
    const kling = r.body.models.find(m => m.id === 'kling-v1-6');
    assert.ok(kling);
    assert.deepEqual(kling.durations, [5, 10]);
    assert.deepEqual(kling.resolutions, ['720p', '1080p']);

    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v1-6', prompt: '', duration: 5, resolution: '720p' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'invalid_params');
    assert.match(r.body.error, /prompt 不能为空/);

    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v1-6', prompt: 'x', duration: 7, resolution: '720p' } });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /时长只支持/);

    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v1-6', prompt: 'x', duration: 5, resolution: '4k' } });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /分辨率只支持/);

    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'no-such-model', prompt: 'x', duration: 5, resolution: '720p' } });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /不支持的模型/);
  } finally { ctx.server.close(); }
});

test('创建任务 → mock 成功 → 签名下载完整链路', async () => {
  const ctx = await setup();
  try {
    let r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v1-6', prompt: '海边日落', duration: 5, resolution: '720p' } });
    assert.equal(r.status, 201);
    const id = r.body.task.id;
    assert.equal(r.body.task.status, 'queued');
    await sleep(30);
    ctx.advance(1000);
    await ctx.mod.worker.tick();

    r = await req(ctx.base, 'GET', `/api/ai-video/tasks/${id}`);
    assert.equal(r.status, 200);
    const task = r.body.task;
    assert.equal(task.status, 'succeeded');
    assert.ok(task.previewUrl && task.downloadUrl);
    assert.equal(task.previewUrl.includes('sig='), true);

    // 列表包含该任务
    r = await req(ctx.base, 'GET', '/api/ai-video/tasks?limit=10');
    assert.equal(r.status, 200);
    assert.ok(r.body.tasks.some(t => t.id === id));

    // 签名下载：需要登录 + 签名
    let dl = await fetch(ctx.base + task.previewUrl, { headers: { cookie: 'inv_session=ok' } });
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get('content-type'), 'video/mp4');
    assert.equal(Buffer.from(await dl.arrayBuffer()).toString('utf8'), 'FAKE_MP4_WITH_WATERMARK_AND_METADATA');

    dl = await fetch(ctx.base + task.downloadUrl, { headers: { cookie: 'inv_session=ok' } });
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get('content-disposition'), /^attachment;/);

    dl = await fetch(ctx.base + task.previewUrl);
    assert.equal(dl.status, 401);

    dl = await fetch(ctx.base + task.previewUrl.replace(/sig=[^&]+/, 'sig=tampered'), { headers: { cookie: 'inv_session=ok' } });
    assert.equal(dl.status, 403);

    // 另一个用户不能下载或查看
    r = await req(ctx.base, 'GET', `/api/ai-video/tasks/${id}`, { cookie: 'inv_session=ok2' });
    assert.equal(r.status, 404);
    dl = await fetch(ctx.base + task.previewUrl, { headers: { cookie: 'inv_session=ok2' } });
    assert.equal(dl.status, 404);

    // 成本账本记录
    const ledger = ctx.mod.store.listLedger(id);
    assert.deepEqual(ledger.map(l => l.stage), ['submit', 'poll']);
    // 日志不含 key 和 prompt 原文
    const allLogs = ctx.logs.join('\n');
    assert.equal(allLogs.includes('sk-'), false);
    assert.equal(allLogs.includes('海边日落'), false);
  } finally { ctx.server.close(); }
});

test('超额返回 429 限流：每日额度与并发限制', async () => {
  const dir = makeTempDir();
  const db = openDb(dir);
  const ctx = await setup({ env: { AI_VIDEO_DAILY_LIMIT: '1', AI_VIDEO_MAX_CONCURRENT_TASKS: '5' }, dataDir: dir, db });
  try {
    let r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v1-6', prompt: '第一条' } });
    assert.equal(r.status, 201);
    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v1-6', prompt: '第二条' } });
    assert.equal(r.status, 429);
    assert.equal(r.body.code, 'quota_exceeded');
  } finally { ctx.server.close(); }

  const dir2 = makeTempDir();
  const db2 = openDb(dir2);
  const ctx2 = await setup({ env: { AI_VIDEO_DAILY_LIMIT: '10', AI_VIDEO_MAX_CONCURRENT_TASKS: '1' }, dataDir: dir2, db: db2 });
  try {
    let r = await req(ctx2.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v1-6', prompt: '第一条' } });
    assert.equal(r.status, 201);
    r = await req(ctx2.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v1-6', prompt: '第二条' } });
    assert.equal(r.status, 429);
    assert.equal(r.body.code, 'concurrency_exceeded');
  } finally { ctx2.server.close(); }
});

test('SSE 推送初始任务状态', async () => {
  const ctx = await setup({ env: { AI_VIDEO_DAILY_LIMIT: '10' } });
  try {
    const r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v1-6', prompt: 'SSE 测试' } });
    const id = r.body.task.id;
    await sleep(30);
    const ctrl = new AbortController();
    const res = await fetch(`${ctx.base}/api/ai-video/tasks/${id}/events`, { headers: { cookie: 'inv_session=ok' }, signal: ctrl.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    const reader = res.body.getReader();
    const { value } = await reader.read();
    const text = Buffer.from(value).toString('utf8');
    assert.match(text, /event: task/);
    assert.ok(text.includes(id));
    ctrl.abort();
  } finally { ctx.server.close(); }
});
