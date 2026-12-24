'use strict';
// 上游状态归一化与错误分类。绝不直接信任上游字面量：未知状态保持 unknown（非终态）。
const MODERATION_RE = /content.?moder|moderation|content.?filter|sensitive|nsfw|policy|safety|blocked|rejected|审核|违规|敏感|不合规/i;
const INVALID_PARAM_RE = /invalid.?param|invalid.?request|bad.?request|参数错误|参数无效|不支持/i;
const BALANCE_RE = /insufficient|balance|quota|余额|额度|欠费/i;

const STATUS_GROUPS = {
  queued: ['pending', 'queued', 'submitted', 'created', 'waiting', 'waiting_for_gpu', 'start', 'starting', 'init', 'accepted', 'queue'],
  processing: ['processing', 'running', 'in_progress', 'in-progress', 'inprogress', 'generating', 'rendering', 'downloading', 'working', 'busy'],
  succeeded: ['success', 'succeed', 'succeeded', 'completed', 'complete', 'done', 'finished', 'ready'],
  failed: ['failed', 'failure', 'error', 'cancelled', 'canceled', 'expired', 'timeout', 'timed_out', 'rejected', 'blocked', 'aborted'],
};
const STATUS_LOOKUP = new Map();
for (const [state, words] of Object.entries(STATUS_GROUPS)) for (const w of words) STATUS_LOOKUP.set(w, state);

// 返回 { state: 'queued'|'processing'|'succeeded'|'failed'|'unknown', raw, errorCode }
function normalizeStatus(raw, codeHint = '') {
  const text = String(raw == null ? '' : raw).trim();
  const lower = text.toLowerCase().replace(/\s+/g, '_');
  const hint = String(codeHint == null ? '' : codeHint).trim();
  if (MODERATION_RE.test(lower) || MODERATION_RE.test(hint)) {
    return { state: 'failed', raw: text, errorCode: 'content_moderation' };
  }
  const mapped = STATUS_LOOKUP.get(lower);
  if (mapped) return { state: mapped, raw: text, errorCode: '' };
  return { state: 'unknown', raw: text, errorCode: '' };
}

function extractProgress(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const candidates = [payload.progress, payload.percent, payload.percentage, payload.data && payload.data.progress, payload.data && payload.data.percent];
  for (const v of candidates) {
    const n = Number(v);
    if (Number.isFinite(n)) return Math.max(0, Math.min(100, Math.round(n)));
  }
  return null;
}

class UpstreamError extends Error {
  constructor(message, { status = 0, code = '', bodyText = '', timeout = false } = {}) {
    super(message);
    this.name = 'UpstreamError';
    this.status = status;
    this.code = code;
    this.bodyText = bodyText;
    this.timeout = timeout;
  }
}

class AiVideoError extends Error {
  constructor(message, { code = 'internal', status = 500, retryable = false, category = 'internal' } = {}) {
    super(message);
    this.name = 'AiVideoError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.category = category;
  }
}

// 错误分类：决定是否可重试、错误码与面向用户的建议。
// phase: submit | poll | download | compose | storage
function classifyError(err, { phase = 'poll' } = {}) {
  const message = String((err && err.message) || err || '');
  const codeText = String((err && (err.code || (err.bodyText || ''))) || '');
  const status = Number(err && err.status) || 0;
  const lower = `${message} ${codeText}`.toLowerCase();

  if (err && ['unsafe_url', 'ssrf_blocked', 'dns_failed'].includes(err.code)) {
    return { retryable: false, code: 'unsafe_url', category: 'security', message: '上游视频地址未通过安全校验，无法下载' };
  }
  if (err && err.code === 'download_too_large') {
    return { retryable: false, code: 'download_too_large', category: 'upstream', message: '上游生成文件过大，无法处理' };
  }
  if (err && err.code === 'invalid_image') {
    return { retryable: false, code: 'invalid_image', category: 'client', message: '参考图片无效，请重新上传后提交' };
  }
  if (MODERATION_RE.test(lower)) {
    return { retryable: false, code: 'content_moderation', category: 'moderation', message: '内容未通过平台审核，请修改提示词后重新提交' };
  }
  if (BALANCE_RE.test(lower)) {
    return { retryable: false, code: 'insufficient_balance', category: 'billing', message: '视频服务余额不足，请联系站点管理员' };
  }
  if (INVALID_PARAM_RE.test(lower) || status === 400 || status === 422) {
    return { retryable: false, code: 'invalid_params', category: 'client', message: '提交的参数不被视频服务接受，请检查模型、时长、分辨率和参考图片' };
  }
  if (status === 401 || status === 403) {
    return { retryable: false, code: 'upstream_auth', category: 'config', message: '视频服务鉴权失败，请联系站点管理员检查服务端配置' };
  }
  if (status === 404 || status === 410) {
    return { retryable: false, code: 'upstream_not_found', category: 'upstream', message: '视频服务找不到该任务，请重新提交' };
  }
  if (status === 429) {
    return { retryable: true, code: 'rate_limited', category: 'transient', message: 'AI 服务繁忙，稍后自动重试' };
  }
  // HTTP 200 但带业务错误码的响应（中转站常见）：保留上游真实报错，不再当作未知异常空转重试
  if (err && err.name === 'UpstreamError' && !err.network && !err.timeout && (status === 200 || status === 201)) {
    const msg = (message || 'AI 服务返回业务错误').slice(0, 300);
    if (/rate.?limit|too many|throttl|busy|繁忙|限流|稍后/i.test(lower)) {
      return { retryable: true, code: 'rate_limited', category: 'transient', message: msg };
    }
    return { retryable: false, code: 'upstream_error', category: 'upstream', message: msg };
  }
  if (status === 408 || status >= 500) {
    return { retryable: true, code: 'upstream_unavailable', category: 'transient', message: '视频服务暂时不可用，稍后自动重试' };
  }
  if (err && (err.timeout || err.name === 'TimeoutError' || err.name === 'AbortError')) {
    if (phase === 'submit') {
      return { retryable: false, code: 'submit_timeout', category: 'transient', message: '提交请求超时，结果未知，请稍后确认历史任务或重新提交' };
    }
    return { retryable: true, code: 'timeout', category: 'transient', message: '请求超时，稍后自动重试' };
  }
  const netCodes = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'];
  if ((err && netCodes.includes(err.code)) || /fetch failed|network|socket hang up/i.test(message)) {
    return { retryable: true, code: 'network_error', category: 'transient', message: '网络异常，稍后自动重试' };
  }
  if (err && err.code === 'invalid_response') {
    return { retryable: false, code: 'invalid_response', category: 'upstream', message: '视频服务返回的数据无法识别，请联系站点管理员' };
  }
  if (err instanceof AiVideoError) {
    return { retryable: !!err.retryable, code: err.code, category: err.category, message: err.message };
  }
  return { retryable: phase === 'poll' || phase === 'download', code: 'unknown_error', category: 'transient', message: '处理失败，稍后自动重试' };
}

module.exports = { normalizeStatus, extractProgress, classifyError, UpstreamError, AiVideoError, MODERATION_RE };
