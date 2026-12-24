'use strict';
// AI 视频生成模块入口：路由、鉴权/CSRF、额度、SSE 进度、签名下载。
// 集成方式：在现有 server.js 的 HTTP 处理器最前面把 /api/ai-video/* 交给 handle()；
// 其余路由、静态资源、登录体系完全不变。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { resolveConfig, backendReady } = require('./config');
const { createStore } = require('./store');
const { loadModelConfig, mergeModels, findProfile, validateTaskParams, publicProfile } = require('./models');
const { TokenSanlingBackend, createBackendRegistry } = require('./backend');
const { createMockBackend } = require('./mock-backend');
const { createLocalStorage, createSigner } = require('./storage');
const { createWorker } = require('./worker');
const { AiVideoError } = require('./status');
const { promptFingerprint, safeLog } = require('./log');
const { extractVideoFrame } = require('./ffmpeg');

const BODY_LIMIT = 64 * 1024;
const MODEL_CACHE_MS = 5 * 60 * 1000;
const TERMINAL = new Set(['succeeded', 'failed']);

function readJsonBody(req, limit = BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new AiVideoError('请求体过大', { status: 413, code: 'payload_too_large', category: 'client' })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new AiVideoError('JSON 格式错误', { status: 400, code: 'invalid_json', category: 'client' })); }
    });
    req.on('error', reject);
  });
}

function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new AiVideoError('图片文件过大', { status: 413, code: 'payload_too_large', category: 'client' })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// 仅凭文件头识别真实图片类型，不信任客户端 Content-Type / 扩展名。
function detectImageType(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return { mime: 'image/png', ext: 'png' };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
}

const EXT_CONTENT_TYPES = { mp4: 'video/mp4', png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };

// 解析单段 HTTP Range；返回 null 表示无 Range，{ invalid: true } 表示应响应 416。
function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === '' && m[2] === '')) return { invalid: true };
  let start; let end;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    if (!Number.isSafeInteger(start) || start < 0) return { invalid: true };
    if (m[2] === '') {
      end = size - 1;
    } else {
      end = Number(m[2]);
      if (!Number.isSafeInteger(end) || end < start) return { invalid: true };
      if (end > size - 1) end = size - 1;
    }
  }
  if (start >= size) return { invalid: true };
  return { start, end };
}

function sendJson(res, status, obj) {
  const buf = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

function createAiVideoModule({
  db, dataDir, isAuthed, getUserId, sessionSecret, env = process.env, getEnv, overrides = {},
  deps = {}, log = console.log,
} = {}) {
  if (!db) throw new Error('AI 视频模块需要数据库连接');
  const envNow = () => (typeof getEnv === 'function' ? getEnv() : env);
  const config = resolveConfig(envNow(), { dataDir, sessionSecret, ...overrides });
  const store = createStore(db);
  let modelConfig = loadModelConfig(config.modelsFile);
  for (const p of modelConfig.models.values()) store.upsertProfile(p);

  const now = deps.now || (() => new Date());
  const fetchImpl = deps.fetchImpl || globalThis.fetch;

  const sanlingBackend = new TokenSanlingBackend({
    baseUrl: config.baseUrl, apiKey: config.apiKey, fetchImpl,
    timeoutMs: config.timeoutMs, imageTimeoutMs: config.imageTimeoutMs, log,
  });
  const mockBackend = createMockBackend(deps.mockOptions || {});
  const backends = { sanling: sanlingBackend, mock: mockBackend };
  const familyBackend = { generic: config.backend, kling: config.backend, sora: config.backend, veo: config.backend };
  const registry = createBackendRegistry({ backends, familyBackend });

  const storage = deps.storage || createLocalStorage({ dir: config.storageDir });
  const signer = createSigner({ secret: config.signSecret, ttlSec: config.urlTtlSec });
  const configProfiles = [...modelConfig.models.values()]; // worker 持有该数组引用，重载时原地更新

  const sseClients = new Map(); // taskId -> Set<{ res, userId, heartbeat }>

  function viewTask(task) {
    const out = {
      id: task.id,
      model: task.model,
      kind: task.kind || 'video',
      family: task.family || '',
      hasImage: !!task.image_id,
      imageId: task.image_id || '',
      prompt: task.prompt,
      duration: task.duration,
      resolution: task.resolution,
      status: task.status,
      progress: task.progress == null ? null : Number(task.progress),
      createdAt: task.created_at,
      updatedAt: task.updated_at,
      startedAt: task.started_at || null,
      finishedAt: task.finished_at || null,
      retryable: !!task.retryable,
      error: task.error_code ? { code: task.error_code, message: task.error_message || '处理失败', retryable: !!task.retryable } : null,
      costTotal: Number(task.cost_total || 0),
    };
    if (task.status === 'succeeded' && task.stored_key) {
      const { exp, sig } = signer.sign(task.id, task.user_id, now().getTime());
      const base = `/api/ai-video/files/${encodeURIComponent(task.id)}?exp=${exp}&sig=${sig}`;
      out.previewUrl = base;
      out.downloadUrl = `${base}&download=1`;
      out.ext = task.stored_ext || (task.kind === 'image' ? 'png' : 'mp4');
    }
    return out;
  }

  function writeSse(res, event, data) {
    if (res.destroyed || res.writableEnded) return false;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      return true;
    } catch { return false; }
  }

  function closeSse(taskId, client) {
    clearInterval(client.heartbeat);
    const set = sseClients.get(taskId);
    if (set) {
      set.delete(client);
      if (!set.size) sseClients.delete(taskId);
    }
    if (!client.res.writableEnded && !client.res.destroyed) {
      try { client.res.end(); } catch { /* 忽略 */ }
    }
  }

  function notify(task) {
    const set = sseClients.get(task.id);
    if (!set) return;
    for (const client of [...set]) {
      if (client.userId !== task.user_id) continue;
      writeSse(client.res, 'task', viewTask(task));
      if (TERMINAL.has(task.status)) closeSse(task.id, client);
    }
  }

  const worker = createWorker({
    store, backendRegistry: registry, storage, config, profiles: configProfiles,
    fetchImpl, resolveHost: deps.resolveHost, spawnImpl: deps.spawnImpl, now, log,
    sleep: deps.sleep, onUpdate: notify, workerId: deps.workerId,
  });

  // ---- 模型列表：优先 GET /v1/models 探测结果，失败回退配置文件 ----
  let modelCache = { at: 0, ids: null };
  async function probeModels(force = false) {
    if (!force && modelCache.ids && now().getTime() - modelCache.at < MODEL_CACHE_MS) return modelCache.ids;
    if (!backendReady(config)) return null;
    try {
      const backend = registry.get(config.backend);
      const ids = await backend.listModels();
      if (Array.isArray(ids) && ids.length) {
        modelCache = { at: now().getTime(), ids };
        return ids;
      }
      return null;
    } catch (e) {
      safeLog(log, `获取上游模型列表失败，回退配置文件：${e && e.message ? e.message : e}`);
      return null;
    }
  }
  async function listModels() {
    const ids = await probeModels(false);
    return mergeModels({ config: modelConfig, probeIds: ids });
  }

  function userFor(req) {
    const key = typeof getUserId === 'function' ? getUserId(req) : 'owner';
    return store.ensureUser(key, { dailyLimit: config.dailyLimit, maxConcurrent: config.maxConcurrentTasks });
  }

  function checkCsrf(req) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
    const marker = String(req.headers['x-requested-with'] || '');
    if (marker !== 'ai-video') throw new AiVideoError('请求缺少必要的安全校验头', { status: 403, code: 'csrf_failed', category: 'client' });
    const origin = req.headers.origin;
    if (origin) {
      let host = '';
      try { host = new URL(origin).host; } catch { host = ''; }
      if (!host || host !== req.headers.host) {
        throw new AiVideoError('不允许跨站请求', { status: 403, code: 'csrf_origin', category: 'client' });
      }
    }
  }

  function taskForUser(id, user) {
    const task = store.getTask(id);
    if (!task || task.user_id !== user.id) throw new AiVideoError('任务不存在', { status: 404, code: 'not_found', category: 'client' });
    return task;
  }

  async function handle(req, res, url) {
    const pathname = url.pathname;
    try {
      // 健康检查不要求登录，但只返回非敏感状态
      if (req.method === 'GET' && pathname === '/api/ai-video/health') {
        return sendJson(res, 200, {
          ok: true,
          enabled: config.enabled,
          ready: backendReady(config),
          backend: config.backend,
          time: now().toISOString(),
        });
      }
      if (typeof isAuthed === 'function' && !isAuthed(req)) {
        throw new AiVideoError('请先登录', { status: 401, code: 'unauthorized', category: 'auth' });
      }
      const user = userFor(req);
      checkCsrf(req);

      if (req.method === 'GET' && pathname === '/api/ai-video/models') {
        const models = await listModels();
        return sendJson(res, 200, { models: models.map(publicProfile), defaultModel: models[0] ? models[0].id : '' });
      }

      if (req.method === 'POST' && pathname === '/api/ai-video/uploads') {
        if (!config.enabled) throw new AiVideoError('AI 创作功能未开启', { status: 503, code: 'disabled', category: 'config' });
        const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (!['image/png', 'image/jpeg', 'image/jpg', 'image/webp'].includes(ct)) {
          throw new AiVideoError('只支持上传 PNG / JPEG / WebP 图片', { status: 415, code: 'unsupported_media_type', category: 'client' });
        }
        const buf = await readRawBody(req, config.maxUploadBytes);
        if (!buf.length) throw new AiVideoError('图片文件为空', { status: 400, code: 'invalid_image', category: 'client' });
        const detected = detectImageType(buf);
        if (!detected) throw new AiVideoError('图片文件无效或格式不受支持', { status: 400, code: 'invalid_image', category: 'client' });
        const id = crypto.randomUUID();
        fs.mkdirSync(config.uploadsDir, { recursive: true });
        await fs.promises.writeFile(path.join(config.uploadsDir, `${id}.${detected.ext}`), buf);
        const upload = store.createUpload({ id, userId: user.id, mime: detected.mime, ext: detected.ext, bytes: buf.length, now: now() });
        safeLog(log, `上传参考图片 upload=${upload.id} user=${user.id} bytes=${buf.length}`);
        return sendJson(res, 201, { upload: { id: upload.id, mime: upload.mime, ext: upload.ext, bytes: upload.bytes } });
      }

      if (req.method === 'POST' && pathname === '/api/ai-video/tasks') {
        if (!config.enabled) throw new AiVideoError('AI 视频功能未开启', { status: 503, code: 'disabled', category: 'config' });
        if (!backendReady(config)) throw new AiVideoError('AI 视频服务未配置', { status: 503, code: 'not_configured', category: 'config' });
        const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (ct !== 'application/json') throw new AiVideoError('请求需要 JSON 格式', { status: 415, code: 'unsupported_media_type', category: 'client' });
        const body = await readJsonBody(req);
        const models = await listModels();
        const profile = findProfile(models, body && body.model);
        if (!profile) throw new AiVideoError('不支持的模型', { status: 400, code: 'invalid_params', category: 'client' });
        const params = validateTaskParams(profile, body);
        // 参考图片（视频首帧 / 图片垫图）：校验模型支持情况、上传归属与文件存在性
        let imageId = '';
        const rawImageId = typeof body.image_id === 'string' ? body.image_id.trim() : '';
        if (rawImageId) {
          if (!profile.supportsImage) {
            throw new AiVideoError('当前模型不支持导入参考图片，请更换模型或去掉图片', { status: 400, code: 'invalid_params', category: 'client' });
          }
          const upload = store.getUpload(rawImageId);
          const safeId = String(rawImageId).replace(/[^a-zA-Z0-9_-]/g, '');
          const fileOk = !!upload && upload.user_id === user.id
            && fs.existsSync(path.join(config.uploadsDir, `${safeId}.${upload.ext}`));
          if (!fileOk) throw new AiVideoError('参考图片不存在或已失效，请重新上传', { status: 400, code: 'invalid_image', category: 'client' });
          imageId = upload.id;
        } else if (profile.requiresImage) {
          throw new AiVideoError('该模型需要先上传一张参考图片', { status: 400, code: 'invalid_params', category: 'client' });
        }
        // 额度与并发限制
        const since = new Date(now().getTime() - 24 * 3600 * 1000).toISOString();
        if (user.daily_limit > 0 && store.countTasksSince(user.id, since) >= user.daily_limit) {
          throw new AiVideoError('今日生成额度已用完，请明天再试', { status: 429, code: 'quota_exceeded', category: 'quota' });
        }
        if (store.countActive(user.id) >= user.max_concurrent) {
          throw new AiVideoError('同时进行的任务已达上限，请等待已有任务完成', { status: 429, code: 'concurrency_exceeded', category: 'quota' });
        }
        const fp = promptFingerprint(params.prompt);
        const task = store.createTask({
          userId: user.id, model: profile.id, kind: profile.kind, family: profile.family,
          imageId, prompt: params.prompt,
          promptHash: fp.promptHash, promptLength: fp.promptLength,
          duration: params.duration, resolution: params.resolution, now: now(),
        });
        safeLog(log, `创建任务 task=${task.id} user=${user.id} model=${profile.id} kind=${profile.kind} promptLen=${fp.promptLength} promptHash=${fp.promptHash}`);
        setImmediate(() => { worker.tick().catch(() => {}); });
        return sendJson(res, 201, { task: viewTask(task) });
      }

      if (req.method === 'DELETE' && pathname === '/api/ai-video/tasks') {
        const kind = String(url.searchParams.get('kind') || '').trim();
        const status = String(url.searchParams.get('status') || '').trim();
        if (kind && !['video', 'image'].includes(kind)) {
          throw new AiVideoError('不支持的分类', { status: 400, code: 'invalid_params', category: 'client' });
        }
        if (status && !['failed', 'succeeded'].includes(status)) {
          throw new AiVideoError('只能清理已完成或已失败的任务', { status: 400, code: 'invalid_params', category: 'client' });
        }
        const rows = store.deleteTasks(user.id, { kind, status });
        for (const row of rows) {
          if (row.stored_key) await storage.delete(row.stored_key, row.stored_ext || 'mp4');
        }
        safeLog(log, `清空历史任务 user=${user.id} kind=${kind || 'all'} status=${status || 'all'} deleted=${rows.length}`);
        return sendJson(res, 200, { ok: true, deleted: rows.length });
      }

      if (req.method === 'GET' && pathname === '/api/ai-video/tasks') {
        const limit = Number(url.searchParams.get('limit') || 20);
        const offset = Number(url.searchParams.get('offset') || 0);
        const rows = store.listTasks(user.id, { limit, offset });
        return sendJson(res, 200, { tasks: rows.map(viewTask), limit: Math.max(1, Math.min(100, limit || 20)), offset: Math.max(0, offset || 0) });
      }

      let m = pathname.match(/^\/api\/ai-video\/tasks\/([A-Za-z0-9_-]+)\/events$/);
      if (req.method === 'GET' && m) {
        const task = taskForUser(m[1], user);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.flushHeaders?.();
        const client = { res, userId: user.id, heartbeat: null };
        writeSse(res, 'task', viewTask(task));
        if (TERMINAL.has(task.status)) { res.end(); return; }
        let set = sseClients.get(task.id);
        if (!set) { set = new Set(); sseClients.set(task.id, set); }
        set.add(client);
        client.heartbeat = setInterval(() => {
          if (res.destroyed || res.writableEnded) return closeSse(task.id, client);
          try { res.write(': ping\n\n'); } catch { closeSse(task.id, client); }
        }, 15000);
        if (client.heartbeat.unref) client.heartbeat.unref();
        req.on('close', () => closeSse(task.id, client));
        return;
      }

      m = pathname.match(/^\/api\/ai-video\/tasks\/([A-Za-z0-9_-]+)$/);
      if (req.method === 'DELETE' && m) {
        const task = taskForUser(m[1], user);
        if (!['succeeded', 'failed'].includes(task.status)) {
          throw new AiVideoError('任务进行中，暂时无法删除', { status: 409, code: 'task_active', category: 'client' });
        }
        if (task.stored_key) await storage.delete(task.stored_key, task.stored_ext || 'mp4');
        store.deleteTask(task.id, user.id);
        safeLog(log, `删除任务 task=${task.id} user=${user.id}`);
        return sendJson(res, 200, { ok: true, deleted: 1 });
      }
      if (req.method === 'GET' && m) {
        const task = taskForUser(m[1], user);
        return sendJson(res, 200, { task: viewTask(task) });
      }

      // 从已生成视频中提取首帧作为参考图，支持“修改此视频”反复迭代。
      m = pathname.match(/^\/api\/ai-video\/tasks\/([A-Za-z0-9_-]+)\/frame$/);
      if (req.method === 'POST' && m) {
        if (!config.enabled) throw new AiVideoError('AI 创作功能未开启', { status: 503, code: 'disabled', category: 'config' });
        const task = taskForUser(m[1], user);
        if ((task.kind || 'video') !== 'video') {
          throw new AiVideoError('只有视频支持提取画面进行修改', { status: 400, code: 'invalid_task_kind', category: 'client' });
        }
        if (task.status !== 'succeeded' || !task.stored_key) {
          throw new AiVideoError('视频尚未生成完成，暂时无法提取画面', { status: 409, code: 'task_not_ready', category: 'client' });
        }
        const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (ct && ct !== 'application/json') throw new AiVideoError('请求需要 JSON 格式', { status: 415, code: 'unsupported_media_type', category: 'client' });
        const body = await readJsonBody(req);
        const maxTime = Number(task.duration) > 0 ? Number(task.duration) : 60;
        const rawTime = body && body.time !== undefined ? Number(body.time) : 0;
        if (!Number.isFinite(rawTime) || rawTime < 0 || rawTime > maxTime) {
          throw new AiVideoError('提取画面的时间点无效', { status: 400, code: 'invalid_params', category: 'client' });
        }
        const time = Math.min(rawTime, Math.max(0, maxTime - 0.1));
        const srcExt = EXT_CONTENT_TYPES[task.stored_ext] ? task.stored_ext : 'mp4';
        const input = storage.pathFor(task.stored_key, srcExt);
        const tmpDir = path.join(config.dataDir, 'ai-video', 'tmp');
        await fs.promises.mkdir(tmpDir, { recursive: true });
        const output = path.join(tmpDir, `frame-${task.id}-${crypto.randomBytes(6).toString('hex')}.jpg`);
        let buf;
        try {
          await extractVideoFrame({
            input, output, ffmpegPath: config.ffmpegPath, timeoutMs: Math.min(config.ffmpegTimeoutMs, 30000),
            time, width: 960, spawnImpl: deps.spawnImpl,
          });
          buf = await fs.promises.readFile(output);
        } catch (e) {
          if (e instanceof AiVideoError) {
            throw new AiVideoError('提取视频画面失败，请稍后重试', { status: 500, code: e.code || 'frame_failed', category: 'compose' });
          }
          throw e;
        } finally {
          await fs.promises.unlink(output).catch(() => {});
        }
        const detected = detectImageType(buf);
        if (!detected) throw new AiVideoError('提取的视频画面无效', { status: 500, code: 'frame_failed', category: 'compose' });
        if (buf.length > config.maxUploadBytes) throw new AiVideoError('提取的视频画面过大', { status: 500, code: 'frame_failed', category: 'compose' });
        const uploadId = crypto.randomUUID();
        fs.mkdirSync(config.uploadsDir, { recursive: true });
        await fs.promises.writeFile(path.join(config.uploadsDir, `${uploadId}.${detected.ext}`), buf);
        const upload = store.createUpload({ id: uploadId, userId: user.id, mime: detected.mime, ext: detected.ext, bytes: buf.length, now: now() });
        safeLog(log, `提取视频首帧 task=${task.id} user=${user.id} upload=${upload.id} bytes=${buf.length}`);
        return sendJson(res, 201, {
          upload: { id: upload.id, mime: upload.mime, ext: upload.ext, bytes: upload.bytes },
          previewUrl: `data:${upload.mime};base64,${buf.toString('base64')}`,
          sourceTaskId: task.id,
        });
      }

      m = pathname.match(/^\/api\/ai-video\/files\/([A-Za-z0-9_-]+)$/);
      if ((req.method === 'GET' || req.method === 'HEAD') && m) {
        const task = taskForUser(m[1], user);
        if (task.status !== 'succeeded' || !task.stored_key) throw new AiVideoError('文件尚未生成完成', { status: 404, code: 'not_ready', category: 'client' });
        const exp = url.searchParams.get('exp');
        const sig = url.searchParams.get('sig');
        if (!signer.verify(task.id, user.id, exp, sig, now().getTime())) {
          throw new AiVideoError('下载链接无效或已过期', { status: 403, code: 'invalid_signature', category: 'client' });
        }
        const ext = EXT_CONTENT_TYPES[task.stored_ext] ? task.stored_ext : 'mp4';
        const filePath = storage.pathFor(task.stored_key, ext);
        let st;
        try { st = await fs.promises.stat(filePath); } catch { st = null; }
        if (!st || !st.isFile()) throw new AiVideoError('文件不存在', { status: 404, code: 'file_missing', category: 'client' });
        const download = url.searchParams.get('download') === '1';
        const filename = `ai-${task.kind === 'image' ? 'image' : 'video'}-${task.id}.${ext}`;
        const baseHeaders = {
          'Content-Type': EXT_CONTENT_TYPES[ext],
          'Accept-Ranges': 'bytes',
          'Cache-Control': download ? 'private, no-store' : 'private, max-age=3600',
          'X-Content-Type-Options': 'nosniff',
          'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${filename}"`,
        };
        const range = parseRange(req.headers.range, st.size);
        if (range && range.invalid) {
          res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${st.size}`, 'Content-Length': 0 });
          res.end();
          return;
        }
        if (range) {
          const len = range.end - range.start + 1;
          res.writeHead(206, { ...baseHeaders, 'Content-Range': `bytes ${range.start}-${range.end}/${st.size}`, 'Content-Length': len });
          if (req.method === 'HEAD') { res.end(); return; }
          const stream = storage.createReadStream(task.stored_key, ext, { start: range.start, end: range.end });
          stream.on('error', () => { try { res.destroy(); } catch { /* 忽略 */ } });
          stream.pipe(res);
          return;
        }
        res.writeHead(200, { ...baseHeaders, 'Content-Length': st.size });
        if (req.method === 'HEAD') { res.end(); return; }
        const stream = storage.createReadStream(task.stored_key, ext);
        stream.on('error', () => { try { res.destroy(); } catch { /* 忽略 */ } });
        stream.pipe(res);
        return;
      }

      throw new AiVideoError('接口不存在', { status: 404, code: 'not_found', category: 'client' });
    } catch (e) {
      const known = e instanceof AiVideoError;
      const status = known ? e.status : 500;
      if (!known) safeLog(log, `AI 视频接口异常 path=${pathname} error=${e && e.message ? e.message : e}`);
      if (res.headersSent) { try { res.end(); } catch { /* 忽略 */ } return; }
      if (url.pathname === '/api/ai-video/tasks' || /\/events$/.test(url.pathname)) {
        // 出错时也保持 JSON 响应，前端按 status/error 处理
      }
      return sendJson(res, status, { error: known ? e.message : '服务器内部错误', code: known ? e.code : 'internal' });
    }
  }

  // 页面保存 AI 设置后热更新：复用同一个 config 对象（worker 持有它的引用），只更新后端地址与密钥。
  function reloadConfig() {
    const next = resolveConfig(envNow(), { dataDir, sessionSecret, ...overrides });
    Object.assign(config, next);
    sanlingBackend.baseUrl = config.baseUrl;
    sanlingBackend.apiKey = config.apiKey;
    sanlingBackend.timeoutMs = config.timeoutMs;
    sanlingBackend.imageTimeoutMs = config.imageTimeoutMs;
    familyBackend.generic = familyBackend.kling = familyBackend.sora = familyBackend.veo = config.backend;
    try {
      const nextModels = loadModelConfig(config.modelsFile);
      modelConfig = nextModels;
      for (const p of nextModels.models.values()) store.upsertProfile(p);
      configProfiles.splice(0, configProfiles.length, ...nextModels.models.values());
    } catch (e) {
      safeLog(log, `重新加载模型配置失败：${e && e.message ? e.message : e}`);
    }
    modelCache = { at: 0, ids: null };
    return config;
  }

  return {
    handle,
    reloadConfig,
    start() { worker.start(); },
    stop() {
      worker.stop();
      for (const [taskId, set] of [...sseClients]) for (const c of [...set]) closeSse(taskId, c);
    },
    worker,
    store,
    config,
    viewTask,
    listModels,
    signer,
    storage,
    backends,
  };
}

module.exports = { createAiVideoModule, readJsonBody, sendJson, detectImageType };
