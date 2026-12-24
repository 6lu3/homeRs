'use strict';
// 任务队列 worker：SQLite 持久化 + 进程内轮询，单机小流量零额外依赖。
// 状态机：queued → submitting → submitted/processing → succeeded | failed
// 上游状态一律先经 normalizeStatus 归一化；未知状态不判失败，按截止时间继续轮询。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { normalizeStatus, classifyError, AiVideoError } = require('./status');
const { downloadToFile } = require('./url-guard');
const { composeVideo, composeImage } = require('./ffmpeg');
const { findProfile, normalizeProfile } = require('./models');
const { safeLog, promptFingerprint, redactText } = require('./log');

const TERMINAL = new Set(['succeeded', 'failed']);
const ACTIVE_POLL = new Set(['submitted', 'processing']);

function createWorker({
  store, backendRegistry, storage, config, profiles = [], fetchImpl = globalThis.fetch,
  resolveHost, spawnImpl, now = () => new Date(), log = console.log, onUpdate,
  workerId = `w-${process.pid}-${crypto.randomBytes(3).toString('hex')}`,
  sleep = ms => new Promise(r => setTimeout(r, ms)),
} = {}) {
  let timer = null;
  let ticking = false;

  const iso = (d = now()) => new Date(d).toISOString();
  const addMs = (isoStr, ms) => new Date(new Date(isoStr).getTime() + ms).toISOString();

  function emit(task) {
    if (typeof onUpdate === 'function' && task) {
      try { onUpdate(task); } catch { /* 忽略推送失败 */ }
    }
  }

  function patch(id, fields) {
    const task = store.updateTask(id, fields);
    emit(task);
    return task;
  }

  function recordCost(task, stage, attempt, cost, rawResponse = '') {
    const c = cost || { amount: 0, currency: '', raw: null, parseStatus: 'missing' };
    const parseStatus = c.parseStatus || 'missing';
    let rawJson = '';
    if (parseStatus !== 'missing') {
      rawJson = JSON.stringify({ raw: c.raw, response: rawResponse || '' });
    }
    store.addLedger({
      taskId: task.id, userId: task.user_id, stage, attempt: attempt || 1,
      amount: Number.isFinite(Number(c.amount)) ? Number(c.amount) : 0,
      currency: c.currency || '', parseStatus, rawJson, now: now(),
    });
    if (parseStatus === 'parsed' && Number(c.amount) > 0) {
      const nextTotal = Number(task.cost_total || 0) + Number(c.amount);
      return { cost_total: nextTotal };
    }
    return {};
  }

  function profileFor(task) {
    return findProfile(profiles, task.model) || normalizeProfile({ id: task.model, label: task.model }, {});
  }

  function deadlineOf(task) {
    const start = new Date(task.started_at || task.created_at).getTime();
    return start + config.pollTimeoutMs;
  }

  function failTask(task, { code, message, retryable = false, attempt = task.attempt_poll, extra = {} }) {
    safeLog(log, `任务失败 task=${task.id} model=${task.model} code=${code} attempt=${attempt}`);
    return patch(task.id, {
      status: 'failed', error_code: code, error_message: message, retryable: retryable ? 1 : 0,
      finished_at: iso(), lease_until: '', worker_id: '', next_poll_at: '', ...extra,
    });
  }

  // 图生视频：读取用户上传的参考图片并转成 data URL 传给上游。
  function imageDataUrlFor(task) {
    if (!task.image_id) return '';
    const up = store.getUpload(task.image_id);
    if (!up || up.user_id !== task.user_id) {
      throw new AiVideoError('参考图片不存在或已失效，请重新上传', { code: 'invalid_image', retryable: false, status: 400, category: 'client' });
    }
    const safeId = String(up.id).replace(/[^a-zA-Z0-9_-]/g, '');
    const ext = /^[a-z0-9]+$/.test(String(up.ext)) ? up.ext : 'png';
    const filePath = path.join(config.uploadsDir, `${safeId}.${ext}`);
    let buf;
    try { buf = fs.readFileSync(filePath); }
    catch {
      throw new AiVideoError('参考图片文件不存在，请重新上传', { code: 'invalid_image', retryable: false, status: 400, category: 'client' });
    }
    if (!buf.length) throw new AiVideoError('参考图片文件为空，请重新上传', { code: 'invalid_image', retryable: false, status: 400, category: 'client' });
    return `data:${up.mime};base64,${buf.toString('base64')}`;
  }

  async function submitTask(task) {
    const attempt = Number(task.attempt_submit || 0) + 1;
    const startedAt = task.started_at || iso();
    patch(task.id, {
      status: 'submitting', attempt_submit: attempt, started_at: startedAt,
      error_code: '', error_message: '', retryable: 0,
    });
    const backend = backendRegistry.forModel(task.model);
    const profile = profileFor(task);
    const isImage = (task.kind || profile.kind) === 'image';
    try {
      const request = { prompt: task.prompt, duration: task.duration, resolution: task.resolution };
      if (profile.supportsImage && task.image_id) request.imageDataUrl = imageDataUrlFor(task);
      const result = await backend.submit(request, { profile, task });
      const ledgerPatch = recordCost(task, 'submit', attempt, result.cost, result.raw);
      const norm = normalizeStatus(result.statusRaw, result.errorCode);
      if (norm.state === 'failed') {
        const classified = classifyError({ message: result.errorMessage, code: result.errorCode, bodyText: norm.errorCode }, { phase: 'submit' });
        const code = norm.errorCode || classified.code;
        const message = norm.errorCode === 'content_moderation' ? '内容未通过平台审核，请修改提示词后重新提交' : (result.errorMessage || classified.message);
        return failTask(task, { code, message, retryable: false, attempt, extra: ledgerPatch });
      }
      // 图片接口通常同步返回结果（URL 或 base64），提交成功后直接进入后处理。
      if (isImage && (result.imageUrl || result.imageB64 || result.videoUrl)) {
        try {
          const stored = await pipelineImage(task, { url: result.imageUrl || result.videoUrl || '', b64: result.imageB64 || '' });
          safeLog(log, `图片任务完成 task=${task.id} model=${task.model} bytes=${stored.bytes}`);
          return patch(task.id, {
            status: 'succeeded', attempt_submit: attempt, upstream_task_id: result.upstreamTaskId || '',
            upstream_status_raw: result.statusRaw || '', progress: 100,
            stored_key: stored.storedKey, stored_ext: stored.ext, stored_bytes: stored.bytes,
            error_code: '', error_message: '', retryable: 0, finished_at: iso(),
            lease_until: '', worker_id: '', next_poll_at: '', ...ledgerPatch,
          });
        } catch (e) {
          const classified = classifyError(e, { phase: 'compose' });
          safeLog(log, `图片后处理失败 task=${task.id} code=${classified.code}`);
          return failTask(task, { code: classified.code, message: classified.message, retryable: false, attempt, extra: ledgerPatch });
        }
      }
      if (!result.upstreamTaskId) {
        throw new AiVideoError('上游未返回任务 ID', { code: 'invalid_response', retryable: false, category: 'upstream' });
      }
      const nextStatus = norm.state === 'processing' ? 'processing' : 'submitted';
      const nextPoll = addMs(iso(), config.pollIntervalMs);
      safeLog(log, `任务已提交 task=${task.id} model=${task.model} attempt=${attempt}`);
      return patch(task.id, {
        status: nextStatus, upstream_task_id: result.upstreamTaskId, upstream_status_raw: result.statusRaw || '',
        progress: Number.isFinite(Number(result.progress)) ? Number(result.progress) : null,
        upstream_video_url: result.videoUrl || '', next_poll_at: nextPoll, lease_until: '', worker_id: '',
        error_code: '', error_message: '', retryable: 0, ...ledgerPatch,
      });
    } catch (e) {
      const classified = classifyError(e, { phase: 'submit' });
      const ledgerPatch = recordCost(task, 'submit', attempt, null, '');
      safeLog(log, `提交失败 task=${task.id} model=${task.model} attempt=${attempt} code=${classified.code} retryable=${classified.retryable}`);
      if (classified.retryable && attempt < config.submitMaxAttempts) {
        const backoff = Math.min(config.pollIntervalMs * attempt, config.pollMaxBackoffMs);
        recordCost(task, 'retry', attempt + 1, null, '');
        return patch(task.id, {
          status: 'queued', error_code: classified.code, error_message: classified.message, retryable: 1,
          next_poll_at: addMs(iso(), backoff), lease_until: '', worker_id: '', ...ledgerPatch,
        });
      }
      return patch(task.id, {
        status: 'failed', error_code: classified.code, error_message: classified.message,
        retryable: classified.code === 'content_moderation' || classified.code === 'invalid_params' ? 0 : 1,
        finished_at: iso(), lease_until: '', worker_id: '', next_poll_at: '', ...ledgerPatch,
      });
    }
  }

  async function pipeline(task, videoUrl) {
    const tmpDir = path.join(config.dataDir, 'ai-video', 'tmp');
    await fs.promises.mkdir(tmpDir, { recursive: true });
    const srcPath = path.join(tmpDir, `${task.id}.src`);
    const outPath = path.join(tmpDir, `${task.id}.out.mp4`);
    let lastErr;
    try {
      for (let attempt = 1; attempt <= config.downloadMaxAttempts; attempt++) {
        try {
          await downloadToFile({
            url: videoUrl, destPath: srcPath, fetchImpl, resolveHost,
            allowedPorts: config.allowedPorts, maxBytes: config.maxDownloadBytes,
            timeoutMs: config.downloadTimeoutMs,
          });
          lastErr = null;
          break;
        } catch (e) {
          lastErr = e;
          const classified = classifyError(e, { phase: 'download' });
          if (!classified.retryable || attempt >= config.downloadMaxAttempts) break;
          await sleep(Math.min(500 * attempt, 2000));
        }
      }
      if (lastErr) throw lastErr;
      await composeVideo({
        input: srcPath, output: outPath, ffmpegPath: config.ffmpegPath, timeoutMs: config.ffmpegTimeoutMs,
        watermarkText: config.watermarkEnabled ? config.watermarkText : '', position: config.watermarkPosition,
        fontFile: config.watermarkFont, fontSize: config.watermarkFontSize, spawnImpl,
      });
      const stored = await storage.putFile(outPath, task.id, 'mp4');
      return { storedKey: stored.key, ext: stored.ext || 'mp4', bytes: stored.bytes };
    } finally {
      await fs.promises.unlink(srcPath).catch(() => {});
      await fs.promises.unlink(outPath).catch(() => {});
    }
  }

  async function downloadWithRetry(url, destPath) {
    let lastErr;
    for (let attempt = 1; attempt <= config.downloadMaxAttempts; attempt++) {
      try {
        await downloadToFile({
          url, destPath, fetchImpl, resolveHost,
          allowedPorts: config.allowedPorts, maxBytes: config.maxDownloadBytes,
          timeoutMs: config.downloadTimeoutMs,
        });
        return;
      } catch (e) {
        lastErr = e;
        const classified = classifyError(e, { phase: 'download' });
        if (!classified.retryable || attempt >= config.downloadMaxAttempts) break;
        await sleep(Math.min(500 * attempt, 2000));
      }
    }
    throw lastErr;
  }

  // 图片后处理：来源可以是上游 URL 或 base64；默认不加水印，写入 PNG 隐式标识后落盘。
  async function pipelineImage(task, { url, b64 } = {}) {
    const tmpDir = path.join(config.dataDir, 'ai-video', 'tmp');
    await fs.promises.mkdir(tmpDir, { recursive: true });
    const srcPath = path.join(tmpDir, `${task.id}.src`);
    const outPath = path.join(tmpDir, `${task.id}.out.png`);
    try {
      if (b64) {
        const buf = Buffer.from(String(b64), 'base64');
        if (!buf.length || buf.length > config.maxDownloadBytes) {
          throw new AiVideoError('上游返回的图片数据无效或过大', { code: 'invalid_response', retryable: false, category: 'upstream' });
        }
        await fs.promises.writeFile(srcPath, buf);
      } else if (url) {
        await downloadWithRetry(url, srcPath);
      } else {
        throw new AiVideoError('上游未返回图片地址', { code: 'invalid_response', retryable: false, category: 'upstream' });
      }
      await composeImage({
        input: srcPath, output: outPath, ffmpegPath: config.ffmpegPath, timeoutMs: config.ffmpegTimeoutMs,
        watermarkText: config.watermarkEnabled ? config.watermarkText : '', position: config.watermarkPosition,
        fontFile: config.watermarkFont, fontSize: config.watermarkFontSize, spawnImpl, taskId: task.id,
      });
      const stored = await storage.putFile(outPath, task.id, 'png');
      return { storedKey: stored.key, ext: stored.ext || 'png', bytes: stored.bytes };
    } finally {
      await fs.promises.unlink(srcPath).catch(() => {});
      await fs.promises.unlink(outPath).catch(() => {});
    }
  }

  async function pollTask(task) {
    const attempt = Number(task.attempt_poll || 0) + 1;
    const deadline = deadlineOf(task);
    if (now().getTime() > deadline) {
      return failTask(task, { code: 'timeout', message: '生成超时，请稍后重新提交', retryable: true, attempt });
    }
    const backend = backendRegistry.forModel(task.model);
    const profile = profileFor(task);
    const isImage = (task.kind || profile.kind) === 'image';
    try {
      const result = await backend.poll(task.upstream_task_id, { task, profile });
      const norm = normalizeStatus(result.statusRaw, result.errorCode);
      const isTerminal = norm.state === 'succeeded' || norm.state === 'failed';
      const hasCost = result.cost && result.cost.parseStatus && result.cost.parseStatus !== 'missing';
      const ledgerPatch = (isTerminal || hasCost) ? recordCost(task, 'poll', attempt, result.cost, result.raw) : {};
      const progress = Number.isFinite(Number(result.progress)) ? Math.max(0, Math.min(100, Number(result.progress))) : (task.progress ?? null);

      if (norm.state === 'succeeded') {
        const imageUrl = isImage ? (result.imageUrl || result.videoUrl || '') : '';
        const imageB64 = isImage ? (result.imageB64 || '') : '';
        const videoUrl = result.videoUrl || task.upstream_video_url || '';
        if (isImage && (imageUrl || imageB64)) {
          try {
            const stored = await pipelineImage(task, { url: imageUrl, b64: imageB64 });
            safeLog(log, `图片任务完成 task=${task.id} model=${task.model} bytes=${stored.bytes}`);
            return patch(task.id, {
              status: 'succeeded', attempt_poll: attempt, upstream_status_raw: result.statusRaw || '',
              progress: 100, upstream_video_url: imageUrl, stored_key: stored.storedKey,
              stored_ext: stored.ext, stored_bytes: stored.bytes,
              error_code: '', error_message: '', retryable: 0, finished_at: iso(), lease_until: '', worker_id: '',
              next_poll_at: '', ...ledgerPatch,
            });
          } catch (e) {
            const classified = classifyError(e, { phase: 'compose' });
            safeLog(log, `图片后处理失败 task=${task.id} code=${classified.code}`);
            return patch(task.id, {
              status: 'failed', attempt_poll: attempt, upstream_status_raw: result.statusRaw || '',
              error_code: classified.code, error_message: classified.message, retryable: 0,
              finished_at: iso(), lease_until: '', worker_id: '', next_poll_at: '', ...ledgerPatch,
            });
          }
        }
        if (!videoUrl) {
          // 上游说成功但还没给视频地址：不判失败，继续轮询直到截止
          if (now().getTime() >= deadline) return failTask(task, { code: 'timeout', message: '生成超时，请稍后重新提交', retryable: true, attempt });
          return patch(task.id, {
            status: 'processing', attempt_poll: attempt, upstream_status_raw: result.statusRaw || '',
            progress, next_poll_at: addMs(iso(), config.pollIntervalMs), lease_until: '', worker_id: '', ...ledgerPatch,
          });
        }
        // 成功：立即下载、合成、落盘，不长期依赖上游 URL
        try {
          const stored = await pipeline(task, videoUrl);
          safeLog(log, `任务完成 task=${task.id} model=${task.model} bytes=${stored.bytes}`);
          return patch(task.id, {
            status: 'succeeded', attempt_poll: attempt, upstream_status_raw: result.statusRaw || '',
            progress: 100, upstream_video_url: videoUrl, stored_key: stored.storedKey,
            stored_ext: stored.ext || 'mp4', stored_bytes: stored.bytes,
            error_code: '', error_message: '', retryable: 0, finished_at: iso(), lease_until: '', worker_id: '',
            next_poll_at: '', ...ledgerPatch,
          });
        } catch (e) {
          const classified = classifyError(e, { phase: 'compose' });
          safeLog(log, `视频后处理失败 task=${task.id} code=${classified.code}`);
          return patch(task.id, {
            status: 'failed', attempt_poll: attempt, upstream_status_raw: result.statusRaw || '',
            error_code: classified.code, error_message: classified.message, retryable: 0,
            finished_at: iso(), lease_until: '', worker_id: '', next_poll_at: '', ...ledgerPatch,
          });
        }
      }

      if (norm.state === 'failed') {
        const code = norm.errorCode || classifyError({ message: result.errorMessage, code: result.errorCode }, { phase: 'poll' }).code;
        const moderation = code === 'content_moderation';
        const message = moderation ? '内容未通过平台审核，请修改提示词后重新提交'
          : (result.errorMessage ? String(result.errorMessage).slice(0, 300) : '上游生成失败，请稍后重试');
        return patch(task.id, {
          status: 'failed', attempt_poll: attempt, upstream_status_raw: result.statusRaw || '',
          error_code: code, error_message: message,
          retryable: ['content_moderation', 'invalid_params'].includes(code) ? 0 : 1,
          finished_at: iso(), lease_until: '', worker_id: '', next_poll_at: '', ...ledgerPatch,
        });
      }

      // queued / processing / unknown：保持非终态，继续轮询；未知状态不判失败
      if (now().getTime() >= deadline) {
        return failTask(task, { code: 'timeout', message: '生成超时，请稍后重新提交', retryable: true, attempt });
      }
      const nextStatus = norm.state === 'processing' ? 'processing' : (task.status === 'processing' ? 'processing' : 'submitted');
      return patch(task.id, {
        status: nextStatus, attempt_poll: attempt, upstream_status_raw: result.statusRaw || '',
        progress, next_poll_at: addMs(iso(), config.pollIntervalMs), lease_until: '', worker_id: '',
        ...ledgerPatch,
      });
    } catch (e) {
      const classified = classifyError(e, { phase: 'poll' });
      const pollErrors = Number(task.poll_errors || 0) + 1;
      if (classified.retryable && now().getTime() < deadline) {
        // 轮询阶段网络异常/限流/5xx 不误杀任务，指数退避后重试
        const backoff = Math.min(config.pollIntervalMs * (2 ** Math.min(pollErrors, 5)), config.pollMaxBackoffMs);
        const errInfo = e
          ? `err=${e.name || 'Error'} status=${e.status || 0} code=${e.code || ''} message="${redactText(e.message || String(e), 160)}" body="${redactText(e.bodyText || '', 200)}"`
          : '';
        safeLog(log, `轮询异常 task=${task.id} code=${classified.code} errors=${pollErrors} 稍后重试 ${errInfo}`);
        return patch(task.id, {
          attempt_poll: attempt, poll_errors: pollErrors, error_code: classified.code,
          error_message: classified.message, retryable: 1,
          next_poll_at: addMs(iso(), backoff), lease_until: '', worker_id: '',
        });
      }
      if (classified.retryable && now().getTime() >= deadline) {
        return failTask(task, { code: 'timeout', message: '生成超时，请稍后重新提交', retryable: true, attempt });
      }
      return failTask(task, { code: classified.code, message: classified.message, retryable: false, attempt });
    }
  }

  async function processTask(task) {
    if (!task) return;
    try {
      if (task.status === 'queued') await submitTask(task);
      else if (ACTIVE_POLL.has(task.status)) await pollTask(task);
    } catch (e) {
      // 兜底：任何未预期异常都不能让任务永远占着租约
      safeLog(log, `任务处理异常 task=${task.id} error=${e && e.message ? e.message : e}`);
      try {
        patch(task.id, { lease_until: '', worker_id: '', next_poll_at: addMs(iso(), config.pollIntervalMs) });
      } catch { /* 忽略 */ }
    }
  }

  async function tick() {
    if (ticking) return 0;
    ticking = true;
    try {
      store.recoverStaleLeases(now());
      const leaseMs = Math.max(config.timeoutMs, config.imageTimeoutMs || 0) + 30000;
      const tasks = store.claimTasks(workerId, now(), leaseMs, config.maxConcurrentJobs);
      for (const task of tasks) await processTask(task);
      return tasks.length;
    } catch (e) {
      safeLog(log, `worker tick 失败 error=${e && e.message ? e.message : e}`);
      return 0;
    } finally {
      ticking = false;
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => { tick().catch(() => {}); }, config.workerIntervalMs);
    if (timer.unref) timer.unref();
    setImmediate(() => { tick().catch(() => {}); });
  }
  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  return { tick, start, stop, processTask, submitTask, pollTask, workerId };
}

module.exports = { createWorker };
