'use strict';
// AI 视频模块配置：全部来自环境变量，不读取仓库里的任何密钥。
// 密钥只保存在服务端进程内存里，日志与接口响应都不会输出它。
const path = require('node:path');

const DEFAULTS = {
  enabled: true,
  backend: 'sanling',
  baseUrl: 'https://token.sanlingsk.com',
  apiKey: '',
  timeoutMs: 30000,
  imageTimeoutMs: 180000,
  pollIntervalMs: 5000,
  pollTimeoutMs: 15 * 60 * 1000,
  workerIntervalMs: 2000,
  maxConcurrentJobs: 2,
  dailyLimit: 5,
  maxConcurrentTasks: 2,
  watermarkEnabled: false,
  watermarkText: 'AI 生成',
  watermarkPosition: 'bottom-right',
  watermarkFont: '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  watermarkFontSize: 28,
  maxDownloadBytes: 200 * 1024 * 1024,
  downloadTimeoutMs: 120000,
  ffmpegPath: 'ffmpeg',
  ffmpegTimeoutMs: 120000,
  urlTtlSec: 3600,
  signSecret: '',
  storageDir: '',
  modelsFile: path.join(__dirname, '..', '..', 'config', 'ai-video-models.json'),
  submitMaxAttempts: 2,
  pollMaxBackoffMs: 30000,
  downloadMaxAttempts: 2,
  allowedPorts: [80, 443],
  maxUploadBytes: 10 * 1024 * 1024,
  uploadsDir: '',
};

function intEnv(env, name, def, low, high) {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < low || n > high) return def;
  return n;
}

function boolEnv(env, name, def) {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  return !/^(0|false|no|off)$/i.test(String(raw).trim());
}

function listEnv(env, name, def) {
  const raw = env[name];
  if (!raw) return def;
  const parts = String(raw).split(',').map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n > 0 && n <= 65535);
  return parts.length ? parts : def;
}

function resolveConfig(env = process.env, overrides = {}) {
  const dataDir = overrides.dataDir || env.INVENTORY_DATA || path.join(__dirname, '..', '..', 'data');
  const cfg = {
    enabled: boolEnv(env, 'AI_VIDEO_ENABLED', DEFAULTS.enabled),
    backend: String(env.AI_VIDEO_BACKEND || DEFAULTS.backend).trim().toLowerCase(),
    baseUrl: String(env.AI_VIDEO_BASE_URL || DEFAULTS.baseUrl).trim().replace(/\/+$/, ''),
    apiKey: String(env.AI_VIDEO_API_KEY || '').trim(),
    timeoutMs: intEnv(env, 'AI_VIDEO_TIMEOUT_MS', DEFAULTS.timeoutMs, 1000, 600000),
    imageTimeoutMs: intEnv(env, 'AI_VIDEO_IMAGE_TIMEOUT_MS', DEFAULTS.imageTimeoutMs, 1000, 600000),
    pollIntervalMs: intEnv(env, 'AI_VIDEO_POLL_INTERVAL_MS', DEFAULTS.pollIntervalMs, 100, 3600000),
    pollTimeoutMs: intEnv(env, 'AI_VIDEO_POLL_TIMEOUT_MS', DEFAULTS.pollTimeoutMs, 1000, 24 * 3600 * 1000),
    workerIntervalMs: intEnv(env, 'AI_VIDEO_WORKER_INTERVAL_MS', DEFAULTS.workerIntervalMs, 100, 600000),
    maxConcurrentJobs: intEnv(env, 'AI_VIDEO_MAX_CONCURRENT_JOBS', DEFAULTS.maxConcurrentJobs, 1, 8),
    dailyLimit: intEnv(env, 'AI_VIDEO_DAILY_LIMIT', DEFAULTS.dailyLimit, 0, 10000),
    maxConcurrentTasks: intEnv(env, 'AI_VIDEO_MAX_CONCURRENT_TASKS', DEFAULTS.maxConcurrentTasks, 1, 32),
    watermarkEnabled: boolEnv(env, 'AI_VIDEO_WATERMARK_ENABLED', DEFAULTS.watermarkEnabled),
    watermarkText: String(env.AI_VIDEO_WATERMARK_TEXT || DEFAULTS.watermarkText).slice(0, 40),
    watermarkPosition: String(env.AI_VIDEO_WATERMARK_POSITION || DEFAULTS.watermarkPosition).trim().toLowerCase(),
    watermarkFont: String(env.AI_VIDEO_WATERMARK_FONT || DEFAULTS.watermarkFont),
    watermarkFontSize: intEnv(env, 'AI_VIDEO_WATERMARK_FONT_SIZE', DEFAULTS.watermarkFontSize, 10, 200),
    maxDownloadBytes: intEnv(env, 'AI_VIDEO_MAX_DOWNLOAD_BYTES', DEFAULTS.maxDownloadBytes, 1024, 2 * 1024 * 1024 * 1024),
    downloadTimeoutMs: intEnv(env, 'AI_VIDEO_DOWNLOAD_TIMEOUT_MS', DEFAULTS.downloadTimeoutMs, 1000, 3600000),
    ffmpegPath: String(env.AI_VIDEO_FFMPEG_PATH || DEFAULTS.ffmpegPath).trim(),
    ffmpegTimeoutMs: intEnv(env, 'AI_VIDEO_FFMPEG_TIMEOUT_MS', DEFAULTS.ffmpegTimeoutMs, 1000, 3600000),
    urlTtlSec: intEnv(env, 'AI_VIDEO_URL_TTL_SEC', DEFAULTS.urlTtlSec, 60, 7 * 86400),
    signSecret: String(env.AI_VIDEO_SIGN_SECRET || overrides.sessionSecret || '').trim(),
    storageDir: String(env.AI_VIDEO_STORAGE_DIR || path.join(dataDir, 'ai-video', 'videos')),
    uploadsDir: String(env.AI_VIDEO_UPLOADS_DIR || path.join(dataDir, 'ai-video', 'uploads')),
    maxUploadBytes: intEnv(env, 'AI_VIDEO_MAX_UPLOAD_BYTES', DEFAULTS.maxUploadBytes, 1024, 50 * 1024 * 1024),
    modelsFile: String(env.AI_VIDEO_MODELS_FILE || DEFAULTS.modelsFile),
    submitMaxAttempts: intEnv(env, 'AI_VIDEO_SUBMIT_MAX_ATTEMPTS', DEFAULTS.submitMaxAttempts, 1, 5),
    pollMaxBackoffMs: intEnv(env, 'AI_VIDEO_POLL_MAX_BACKOFF_MS', DEFAULTS.pollMaxBackoffMs, 1000, 3600000),
    downloadMaxAttempts: intEnv(env, 'AI_VIDEO_DOWNLOAD_MAX_ATTEMPTS', DEFAULTS.downloadMaxAttempts, 1, 5),
    allowedPorts: listEnv(env, 'AI_VIDEO_ALLOWED_PORTS', DEFAULTS.allowedPorts),
    dataDir,
  };
  if (!['sanling', 'mock'].includes(cfg.backend)) cfg.backend = 'sanling';
  if (!cfg.signSecret) throw new Error('AI 视频模块缺少签名密钥（AI_VIDEO_SIGN_SECRET 或会话密钥）');
  return cfg;
}

// 服务是否具备真正调用中转站的条件。不输出 key 本身。
function backendReady(cfg) {
  return cfg.enabled && (cfg.backend === 'mock' || (cfg.baseUrl.startsWith('https://') && cfg.apiKey.length > 0));
}

module.exports = { DEFAULTS, resolveConfig, backendReady };
