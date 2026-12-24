'use strict';
// 日志脱敏：任何进入日志的字符串都先过一遍脱敏；prompt 只记录长度和哈希。
const crypto = require('node:crypto');

const KEY_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi,
  /\bsk-[A-Za-z0-9_-]{6,}\b/g,
  /\b(?:api[_-]?key|apikey|token|secret|password)\s*[:=]\s*["']?[^\s"',}]{4,}/gi,
  /\b[A-Za-z0-9_-]{32,}\b/g, // 过长的连续 token 串一律视为密钥（UUID 除外）
];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function redactText(value, maxLen = 500) {
  let s = String(value == null ? '' : value);
  for (const re of KEY_PATTERNS) {
    s = s.replace(re, m => UUID_RE.test(m) ? m : '[REDACTED]');
  }
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > maxLen ? s.slice(0, maxLen) + '…' : s;
}

function promptFingerprint(prompt) {
  const text = String(prompt || '');
  return {
    promptLength: [...text].length,
    promptHash: crypto.createHash('sha256').update(text).digest('hex').slice(0, 16),
  };
}

function redactObject(obj, maxLen = 500) {
  if (typeof obj === 'string') return redactText(obj, maxLen);
  if (obj == null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.slice(0, 50).map(v => redactObject(v, maxLen));
  const out = {};
  for (const [k, v] of Object.entries(obj).slice(0, 80)) {
    if (/key|token|secret|password|authorization|cookie/i.test(k)) out[k] = '[REDACTED]';
    else out[k] = redactObject(v, maxLen);
  }
  return out;
}

function safeLog(log, message, extra) {
  try {
    if (extra === undefined) log(`[ai-video] ${redactText(message)}`);
    else log(`[ai-video] ${redactText(message)} ${redactText(JSON.stringify(redactObject(extra)))}`);
  } catch { /* 日志失败不影响主流程 */ }
}

module.exports = { redactText, promptFingerprint, redactObject, safeLog };
