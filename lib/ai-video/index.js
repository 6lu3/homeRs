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
  db, dataDir, isAuthed, getUserId, sessionSecret, env = process.env, overrides = {},
  deps = {}, log = console.log,
} = {}) {
  if (!db) throw new Error('AI 视频模块需要数据库连接');
  const config = resolveConfig(env, { dataDir, sessionSecret, ...overrides });
  const store = createStore(db);
  const modelConfig = loadModelConfig(config.modelsFile);
  for (const p of modelConfig.models.values()) store.upsertProfile(p);

  const now = deps.now || (() => new Date());
  const fetchImpl = deps.fetchImpl || globalThis.fetch;

  const sanlingBackend = new TokenSanlingBackend({
    baseUrl: config.baseUrl, apiKey: config.apiKey, fetchImpl, timeoutMs: config.timeoutMs, log,
  });
  const mockBackend = createMockBackend(deps.mockOptions || {});
  const backends = { sanling: sanlingBackend, mock: mockBackend };
  const familyBackend = { generic: config.backend, kling: config.backend, sora: config.backend, veo: config.backend };
  const registry = createBackendRegistry({ backends, familyBackend });

  const storage = deps.storage || createLocalStorage({ dir: config.storageDir });
  const signer = createSigner({ secret: config.signSecret, ttlSec: config.urlTtlSec });
  const configProfiles = [...modelConfig.models.values()];

  const sseClients = new Map(); // taskId -> Set<{ res, userId, heartbeat }>

  function viewTask(task) {
    const out = {
      id: task.id,
      model: task.model,
      family: task.family || '',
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
          userId: user.id, model: profile.id, family: profile.family, prompt: params.prompt,
          promptHash: fp.promptHash, promptLength: fp.promptLength,
          duration: params.duration, resolution: params.resolution, now: now(),
        });
        safeLog(log, `创建任务 task=${task.id} user=${user.id} model=${profile.id} promptLen=${fp.promptLength} promptHash=${fp.promptHash}`);
        setImmediate(() => { worker.tick().catch(() => {}); });
        return sendJson(res, 201, { task: viewTask(task) });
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
      if (req.method === 'GET' && m) {
        const task = taskForUser(m[1], user);
        return sendJson(res, 200, { task: viewTask(task) });
      }

      m = pathname.match(/^\/api\/ai-video\/files\/([A-Za-z0-9_-]+)$/);
      if (req.method === 'GET' && m) {
        const task = taskForUser(m[1], user);
        if (task.status !== 'succeeded' || !task.stored_key) throw new AiVideoError('视频尚未生成完成', { status: 404, code: 'not_ready', category: 'client' });
        const exp = url.searchParams.get('exp');
        const sig = url.searchParams.get('sig');
        if (!signer.verify(task.id, user.id, exp, sig, now().getTime())) {
          throw new AiVideoError('下载链接无效或已过期', { status: 403, code: 'invalid_signature', category: 'client' });
        }
        const filePath = storage.pathFor(task.stored_key);
        let st;
        try { st = await fs.promises.stat(filePath); } catch { st = null; }
        if (!st || !st.isFile()) throw new AiVideoError('视频文件不存在', { status: 404, code: 'file_missing', category: 'client' });
        const download = url.searchParams.get('download') === '1';
        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Content-Length': st.size,
          'Cache-Control': 'private, no-store',
          'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="ai-video-${task.id}.mp4"`,
        });
        storage.createReadStream(task.stored_key).pipe(res);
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

  return {
    handle,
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

module.exports = { createAiVideoModule, readJsonBody, sendJson };
