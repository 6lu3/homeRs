'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { createAiVideoModule } = require('../lib/ai-video');
const { makeTempDir, openDb, makeFakeFfmpeg, videoResponse } = require('./helpers/ai-video');
const { crc32 } = require('../lib/ai-video/ffmpeg');
const fs = require('node:fs');

function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const tb = Buffer.from(type, 'ascii');
  const cb = Buffer.alloc(4); cb.writeUInt32BE(crc32(Buffer.concat([tb, data])), 0);
  return Buffer.concat([len, tb, data, cb]);
}
function makePng() {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IEND', Buffer.alloc(0))]);
}
async function waitTask(ctx, id) {
  for (let i = 0; i < 100; i++) {
    const r = await req(ctx.base, 'GET', `/api/ai-video/tasks/${id}`);
    if (['succeeded', 'failed'].includes(r.body.task.status)) return r;
    await sleep(25);
    if (i % 4 === 3) ctx.advance(1000);
    await ctx.mod.worker.tick();
  }
  return req(ctx.base, 'GET', `/api/ai-video/tasks/${id}`);
}
async function uploadRaw(base, buf, { cookie = 'inv_session=ok', contentType = 'image/png', csrf = 'ai-video' } = {}) {
  const headers = { cookie, 'content-type': contentType };
  if (csrf) headers['x-requested-with'] = csrf;
  const res = await fetch(base + '/api/ai-video/uploads', { method: 'POST', headers, body: buf });
  return { status: res.status, body: await res.json() };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function setup({ env = {}, mockOptions = {}, dataDir, db } = {}) {
  const dir = dataDir || makeTempDir();
  const modCfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'ai-video-models.json'), 'utf8'));
  if (!modCfg.models.some(m => m.id === 'i2v_720')) {
    modCfg.models.push({ id: 'i2v_720', family: 'i2v', label: '图生视频测试', durations: [5, 10], resolutions: ['720p', '1080p'], supportsImage: true, requiresImage: true, enabled: true });
  }
  const modelsFile = path.join(dir, 'models-test.json');
  fs.writeFileSync(modelsFile, JSON.stringify(modCfg));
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
      AI_VIDEO_BACKEND: 'mock', AI_VIDEO_POLL_INTERVAL_MS: '100', AI_VIDEO_POLL_TIMEOUT_MS: '60000', AI_VIDEO_MODELS_FILE: modelsFile,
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
    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { cookie: '', body: { model: 'kling-v3', prompt: 'x' } });
    assert.equal(r.status, 401);

    // 缺少安全校验头
    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { headers: { 'x-requested-with': '' }, body: { model: 'kling-v3', prompt: 'x' } });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'csrf_failed');
    // 跨站 Origin
    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { headers: { origin: 'http://evil.example' }, body: { model: 'kling-v3', prompt: 'x' } });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'csrf_origin');
  } finally { ctx.server.close(); }
});

test('模型列表、非法参数明确报错', async () => {
  const ctx = await setup();
  try {
    let r = await req(ctx.base, 'GET', '/api/ai-video/models');
    assert.equal(r.status, 200);
    const kling = r.body.models.find(m => m.id === 'kling-v3');
    assert.ok(kling);
    assert.deepEqual(kling.durations, [3, 5, 8, 10, 12, 15]);
    assert.deepEqual(kling.resolutions, ['720p', '1080p']);
    assert.equal(kling.allowCustomDuration, true);
    const imageModel = r.body.models.find(m => m.id === 'gpt-image-2');
    assert.ok(imageModel);
    assert.equal(imageModel.kind, 'image');
    assert.deepEqual(imageModel.sizes, ['1024x1024', '1536x1024', '1024x1536']);
    const i2vModel = r.body.models.find(m => m.id === 'i2v_720');
    assert.equal(i2vModel.supportsImage, true);
    assert.equal(i2vModel.requiresImage, true);

    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v3', prompt: '', duration: 5, resolution: '720p' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'invalid_params');
    assert.match(r.body.error, /prompt 不能为空/);

    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v3', prompt: 'x', duration: 31, resolution: '720p' } });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /时长支持/);

    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v3', prompt: 'x', duration: 7, resolution: '720p' } });
    assert.equal(r.status, 201);

    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v3', prompt: 'x', duration: 5, resolution: '4k' } });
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
    let r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v3', prompt: '海边日落', duration: 5, resolution: '720p' } });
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
    let r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v3', prompt: '第一条' } });
    assert.equal(r.status, 201);
    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v3', prompt: '第二条' } });
    assert.equal(r.status, 429);
    assert.equal(r.body.code, 'quota_exceeded');
  } finally { ctx.server.close(); }

  const dir2 = makeTempDir();
  const db2 = openDb(dir2);
  const ctx2 = await setup({ env: { AI_VIDEO_DAILY_LIMIT: '10', AI_VIDEO_MAX_CONCURRENT_TASKS: '1' }, dataDir: dir2, db: db2 });
  try {
    let r = await req(ctx2.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v3', prompt: '第一条' } });
    assert.equal(r.status, 201);
    r = await req(ctx2.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v3', prompt: '第二条' } });
    assert.equal(r.status, 429);
    assert.equal(r.body.code, 'concurrency_exceeded');
  } finally { ctx2.server.close(); }
});

test('SSE 推送初始任务状态', async () => {
  const ctx = await setup({ env: { AI_VIDEO_DAILY_LIMIT: '10' } });
  try {
    const r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v3', prompt: 'SSE 测试' } });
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

test('图片生成：同步返回 → 无画面水印、保留 PNG 隐式标识 → 图片下载', async () => {
  const ctx = await setup();
  try {
    let r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'gpt-image-2', prompt: '一只赛博猫', size: '1536x1024' } });
    assert.equal(r.status, 201);
    const id = r.body.task.id;
    assert.equal(r.body.task.kind, 'image');
    assert.equal(r.body.task.resolution, '1536x1024');
    r = await waitTask(ctx, id);
    assert.equal(r.status, 200);
    const task = r.body.task;
    assert.equal(task.status, 'succeeded');
    assert.equal(task.kind, 'image');
    assert.equal(task.ext, 'png');
    assert.ok(task.previewUrl);

    const args = ctx.ffmpeg.readArgs();
    assert.equal(args.some(a => a.includes('drawtext')), false);
    assert.ok(args.includes('png'));

    let dl = await fetch(ctx.base + task.previewUrl, { headers: { cookie: 'inv_session=ok' } });
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get('content-type'), 'image/png');
    assert.match(dl.headers.get('content-disposition'), /inline; filename="ai-image-/);
    const bytes = Buffer.from(await dl.arrayBuffer());
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.ok(bytes.includes(Buffer.from('AI-Generated')));
    assert.equal(bytes.includes(Buffer.from('AI-Watermark')), false);
    assert.ok(bytes.includes(Buffer.from('AI 生成', 'utf8')));

    dl = await fetch(ctx.base + task.downloadUrl, { headers: { cookie: 'inv_session=ok' } });
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get('content-disposition'), /^attachment; filename="ai-image-/);

    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'gpt-image-2', prompt: 'x', size: '999x999' } });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /图片尺寸只支持/);
  } finally { ctx.server.close(); }
});

test('参考图片上传与图生视频：校验格式/归属，提交时携带 data URL', async () => {
  const ctx = await setup();
  try {
    // 非法图片内容被拒绝
    let up = await uploadRaw(ctx.base, Buffer.from('not an image at all'), { contentType: 'image/png' });
    assert.equal(up.status, 400);
    assert.equal(up.body.code, 'invalid_image');
    // 不支持的 Content-Type
    up = await uploadRaw(ctx.base, makePng(), { contentType: 'text/plain' });
    assert.equal(up.status, 415);
    // 缺少 CSRF 头
    up = await uploadRaw(ctx.base, makePng(), { csrf: '' });
    assert.equal(up.status, 403);

    up = await uploadRaw(ctx.base, makePng());
    assert.equal(up.status, 201);
    const imageId = up.body.upload.id;
    assert.equal(up.body.upload.mime, 'image/png');
    assert.equal(up.body.upload.ext, 'png');

    // 图生视频模型必须带参考图片
    let r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'i2v_720', prompt: '镜头推进', duration: 5, resolution: '720p' } });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /需要先上传/);

    // 其他用户不能使用这张图片
    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { cookie: 'inv_session=ok2', body: { model: 'i2v_720', prompt: '镜头推进', image_id: imageId } });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'invalid_image');

    // 普通文生视频模型也可附带可选参考图片
    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v3', prompt: '镜头推进', duration: 5, resolution: '720p', image_id: imageId } });
    assert.equal(r.status, 201);
    assert.equal(r.body.task.hasImage, true);

    // 正常图生视频任务
    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'i2v_720', prompt: '镜头推进', duration: 5, resolution: '720p', image_id: imageId } });
    assert.equal(r.status, 201);
    const id = r.body.task.id;
    assert.equal(r.body.task.hasImage, true);
    r = await waitTask(ctx, id);
    assert.equal(r.body.task.status, 'succeeded');

    // 提交给上游的请求里带了参考图片 data URL
    let seen = null;
    for (const t of ctx.mod.backends.mock.state.tasks.values()) {
      if (t.request && typeof t.request.imageDataUrl === 'string') seen = t.request;
    }
    assert.ok(seen);
    assert.equal(seen.imageDataUrl.startsWith('data:image/png;base64,'), true);
    assert.equal(seen.imageDataUrl, `data:image/png;base64,${makePng().toString('base64')}`);
  } finally { ctx.server.close(); }
});

test('图片生成支持参考图（垫图）并传给上游', async () => {
  const ctx = await setup();
  try {
    let up = await uploadRaw(ctx.base, makePng());
    assert.equal(up.status, 201);
    const imageId = up.body.upload.id;

    // 图生视频模型仍要求必填图片
    let r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'i2v_720', prompt: '镜头推进' } });
    assert.equal(r.status, 400);

    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'gpt-image-2', prompt: '把背景改成夜景', size: '1024x1024', image_id: imageId } });
    assert.equal(r.status, 201);
    assert.equal(r.body.task.kind, 'image');
    assert.equal(r.body.task.hasImage, true);
    const id = r.body.task.id;
    const done = await waitTask(ctx, id);
    assert.equal(done.body.task.status, 'succeeded');
    assert.equal(done.body.task.kind, 'image');

    let seen = null;
    for (const t of ctx.mod.backends.mock.state.tasks.values()) {
      if (t.request && typeof t.request.imageDataUrl === 'string') seen = t.request;
    }
    assert.ok(seen);
    assert.equal(seen.imageDataUrl, `data:image/png;base64,${makePng().toString('base64')}`);

    // 其他用户仍不能借用这张图片
    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { cookie: 'inv_session=ok2', body: { model: 'gpt-image-2', prompt: 'x', image_id: imageId } });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'invalid_image');
  } finally { ctx.server.close(); }
});

test('额度配置变更对已有用户生效，失败任务不占每日额度', async () => {
  const ctx = await setup();
  try {
    const r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v3', prompt: '额度测试' } });
    assert.equal(r.status, 201);
    const id = r.body.task.id;

    const u1 = ctx.mod.store.ensureUser('owner', { dailyLimit: 5, maxConcurrent: 2 });
    assert.equal(u1.daily_limit, 5);
    // 配置从 5 调到 50 后，已有用户同步更新
    const u2 = ctx.mod.store.ensureUser('owner', { dailyLimit: 50, maxConcurrent: 3 });
    assert.equal(u2.daily_limit, 50);
    assert.equal(u2.max_concurrent, 3);

    const since = new Date(ctx.clock.t - 24 * 3600 * 1000).toISOString();
    assert.equal(ctx.mod.store.countTasksSince(u2.id, since), 1);
    ctx.db.prepare("UPDATE aiv_tasks SET status = 'failed' WHERE id = ?").run(id);
    assert.equal(ctx.mod.store.countTasksSince(u2.id, since), 0);
    ctx.db.prepare("UPDATE aiv_tasks SET status = 'succeeded' WHERE id = ?").run(id);
    assert.equal(ctx.mod.store.countTasksSince(u2.id, since), 1);
  } finally { ctx.server.close(); }
});

test('作品库清理：按视频/图片/失败筛选，删除成品文件，进行中任务不可删', async () => {
  const ctx = await setup({ env: { AI_VIDEO_DAILY_LIMIT: '50', AI_VIDEO_MAX_CONCURRENT_TASKS: '10' } });
  const csrf = { 'x-requested-with': 'ai-video' };
  try {
    // 正常完成一个视频和一个图片任务，得到真实落盘文件
    let r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v3', prompt: '视频作品', duration: 5, resolution: '720p' } });
    assert.equal(r.status, 201);
    const vDone = await waitTask(ctx, r.body.task.id);
    assert.equal(vDone.body.task.status, 'succeeded');
    const vId = vDone.body.task.id;
    const vRow = ctx.mod.store.getTask(vId);
    const vFile = ctx.mod.storage.pathFor(vRow.stored_key, vRow.stored_ext || 'mp4');
    assert.equal(fs.existsSync(vFile), true);

    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'gpt-image-2', prompt: '图片作品', size: '1024x1024' } });
    assert.equal(r.status, 201);
    const iDone = await waitTask(ctx, r.body.task.id);
    assert.equal(iDone.body.task.status, 'succeeded');
    const iId = iDone.body.task.id;
    const iRow = ctx.mod.store.getTask(iId);
    const iFile = ctx.mod.storage.pathFor(iRow.stored_key, iRow.stored_ext || 'png');
    assert.equal(fs.existsSync(iFile), true);

    // 直接插入失败任务与进行中任务
    const owner = ctx.mod.store.ensureUser('owner', { dailyLimit: 50, maxConcurrent: 10 });
    const base = { userId: owner.id, prompt: 'x', promptHash: 'h', promptLength: 1, duration: 5, resolution: '720p', now: ctx.clock.t };
    const fv = ctx.mod.store.createTask({ ...base, model: 'kling-v3', kind: 'video' });
    ctx.mod.store.updateTask(fv.id, { status: 'failed', error_code: 'unknown_error', error_message: '失败' });
    const fi = ctx.mod.store.createTask({ ...base, model: 'gpt-image-2', kind: 'image', resolution: '1024x1024' });
    ctx.mod.store.updateTask(fi.id, { status: 'failed', error_code: 'unknown_error', error_message: '失败' });
    const active = ctx.mod.store.createTask({ ...base, model: 'kling-v3', kind: 'video' });

    // 非法过滤条件
    r = await req(ctx.base, 'DELETE', '/api/ai-video/tasks?status=processing', { headers: csrf });
    assert.equal(r.status, 400);
    r = await req(ctx.base, 'DELETE', '/api/ai-video/tasks?kind=audio', { headers: csrf });
    assert.equal(r.status, 400);
    // 缺少 CSRF 头被拒
    r = await req(ctx.base, 'DELETE', '/api/ai-video/tasks?status=failed');
    assert.equal(r.status, 403);

    // 清空视频库里的失败任务：只删 fv，不影响失败图片和进行中任务
    r = await req(ctx.base, 'DELETE', '/api/ai-video/tasks?kind=video&status=failed', { headers: csrf });
    assert.equal(r.status, 200);
    assert.equal(r.body.deleted, 1);
    assert.equal(ctx.mod.store.getTask(fv.id), null);
    assert.ok(ctx.mod.store.getTask(fi.id));

    // 其他用户不能删除任务
    r = await req(ctx.base, 'DELETE', `/api/ai-video/tasks/${iId}`, { cookie: 'inv_session=ok2', headers: csrf });
    assert.equal(r.status, 404);

    // 进行中任务不可删除
    r = await req(ctx.base, 'DELETE', `/api/ai-video/tasks/${active.id}`, { headers: csrf });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'task_active');

    // 清空当前视频库（全部已结束）：删除成功视频与失败视频，保留进行中任务与图片
    r = await req(ctx.base, 'DELETE', '/api/ai-video/tasks?kind=video', { headers: csrf });
    assert.equal(r.status, 200);
    assert.equal(r.body.deleted, 1);
    assert.equal(ctx.mod.store.getTask(vId), null);
    assert.equal(fs.existsSync(vFile), false);
    assert.ok(ctx.mod.store.getTask(active.id));

    // 单条删除图片任务并清理文件
    r = await req(ctx.base, 'DELETE', `/api/ai-video/tasks/${iId}`, { headers: csrf });
    assert.equal(r.status, 200);
    assert.equal(r.body.deleted, 1);
    assert.equal(fs.existsSync(iFile), false);
    assert.equal(ctx.mod.store.getTask(iId), null);

    // 清理全部失败（图片失败任务）
    r = await req(ctx.base, 'DELETE', '/api/ai-video/tasks?status=failed', { headers: csrf });
    assert.equal(r.status, 200);
    assert.equal(r.body.deleted, 1);
    assert.equal(ctx.mod.store.getTask(fi.id), null);
  } finally { ctx.server.close(); }
});


test('视频文件支持 Range 分段、HEAD 与可缓存预览', async () => {
  const ctx = await setup();
  try {
    let r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v3', prompt: '海风', duration: 5, resolution: '720p' } });
    const id = r.body.task.id;
    r = await waitTask(ctx, id);
    assert.equal(r.body.task.status, 'succeeded');
    const url = ctx.base + r.body.task.previewUrl;
    const full = Buffer.from('FAKE_MP4_WITH_WATERMARK_AND_METADATA');
    const size = full.length;

    let res = await fetch(url, { headers: { cookie: 'inv_session=ok', range: 'bytes=0-9' } });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('accept-ranges'), 'bytes');
    assert.equal(res.headers.get('content-range'), `bytes 0-9/${size}`);
    assert.equal(res.headers.get('content-length'), '10');
    assert.match(res.headers.get('cache-control'), /private/);
    assert.equal(/no-store/.test(res.headers.get('cache-control')), false);
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(full.subarray(0, 10)));

    res = await fetch(url, { headers: { cookie: 'inv_session=ok', range: 'bytes=10-' } });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), `bytes 10-${size - 1}/${size}`);
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(full.subarray(10)));

    res = await fetch(url, { headers: { cookie: 'inv_session=ok', range: 'bytes=-5' } });
    assert.equal(res.status, 206);
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(full.subarray(size - 5)));

    res = await fetch(url, { headers: { cookie: 'inv_session=ok', range: `bytes=${size}-` } });
    assert.equal(res.status, 416);
    assert.equal(res.headers.get('content-range'), `bytes */${size}`);

    res = await fetch(url, { method: 'HEAD', headers: { cookie: 'inv_session=ok' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-length'), String(size));
    assert.equal(res.headers.get('accept-ranges'), 'bytes');
    assert.equal((await res.arrayBuffer()).byteLength, 0);

    res = await fetch(url, { headers: { cookie: 'inv_session=ok' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('accept-ranges'), 'bytes');
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(full));

    res = await fetch(ctx.base + r.body.task.downloadUrl, { headers: { cookie: 'inv_session=ok' } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-disposition'), /^attachment;/);
    assert.match(res.headers.get('cache-control'), /no-store/);
  } finally { ctx.server.close(); }
});

test('视频首帧提取为参考图，可反复修改再生成', async () => {
  const ctx = await setup({ env: { AI_VIDEO_DAILY_LIMIT: '20', AI_VIDEO_MAX_CONCURRENT_TASKS: '5' } });
  try {
    let r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v3', prompt: '城市夜景', duration: 5, resolution: '720p' } });
    const id = r.body.task.id;
    r = await waitTask(ctx, id);
    assert.equal(r.body.task.status, 'succeeded');

    // 缺少 CSRF 头
    let res = await fetch(ctx.base + `/api/ai-video/tasks/${id}/frame`, {
      method: 'POST', headers: { cookie: 'inv_session=ok', 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(res.status, 403);

    // 其他用户、不存在的任务、非法时间
    r = await req(ctx.base, 'POST', `/api/ai-video/tasks/${id}/frame`, { body: {}, cookie: 'inv_session=ok2' });
    assert.equal(r.status, 404);
    r = await req(ctx.base, 'POST', '/api/ai-video/tasks/no-such-task/frame', { body: {} });
    assert.equal(r.status, 404);
    r = await req(ctx.base, 'POST', `/api/ai-video/tasks/${id}/frame`, { body: { time: -1 } });
    assert.equal(r.status, 400);

    // 成功提取首帧
    r = await req(ctx.base, 'POST', `/api/ai-video/tasks/${id}/frame`, { body: {} });
    assert.equal(r.status, 201);
    assert.ok(r.body.upload && r.body.upload.id);
    assert.equal(r.body.upload.mime, 'image/jpeg');
    assert.match(r.body.previewUrl, /^data:image\/jpeg;base64,/);
    const uploadId = r.body.upload.id;
    assert.ok(ctx.mod.store.getUpload(uploadId));
    const framePath = path.join(ctx.dir, 'ai-video', 'uploads', `${uploadId}.jpg`);
    assert.equal(fs.existsSync(framePath), true);
    const frameBytes = fs.readFileSync(framePath);
    assert.equal(frameBytes.subarray(0, 3).toString('hex'), 'ffd8ff');
    const args = ctx.ffmpeg.readArgs();
    assert.equal(args[args.indexOf('-frames:v') + 1], '1');
    assert.ok(args.includes('-ss'));
    assert.ok(args[args.length - 1].endsWith('.jpg'));

    // 用提取的首帧作为参考图再次提交
    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'kling-v3', prompt: '城市夜景，改成黄昏', duration: 5, resolution: '720p', image_id: uploadId } });
    assert.equal(r.status, 201);
    assert.equal(r.body.task.hasImage, true);
    const secondId = r.body.task.id;
    r = await waitTask(ctx, secondId);
    assert.equal(r.body.task.status, 'succeeded');

    // 新视频仍可继续提取首帧，形成可反复修改的链条
    r = await req(ctx.base, 'POST', `/api/ai-video/tasks/${secondId}/frame`, { body: {} });
    assert.equal(r.status, 201);
    assert.notEqual(r.body.upload.id, uploadId);
    assert.ok(ctx.mod.store.getUpload(r.body.upload.id));

    // 图片任务不支持提取视频首帧
    r = await req(ctx.base, 'POST', '/api/ai-video/tasks', { body: { model: 'gpt-image-2', prompt: '一张图', size: '1024x1024' } });
    const imgId = r.body.task.id;
    r = await waitTask(ctx, imgId);
    assert.equal(r.body.task.status, 'succeeded');
    r = await req(ctx.base, 'POST', `/api/ai-video/tasks/${imgId}/frame`, { body: {} });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'invalid_task_kind');
  } finally { ctx.server.close(); }
});
