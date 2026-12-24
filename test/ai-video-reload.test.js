'use strict';
// AI 视频模块热切换配置：node --test test/ai-video-reload.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createAiVideoModule } = require('../lib/ai-video');
const { makeTempDir, openDb, makeFakeFfmpeg } = require('./helpers/ai-video');

test('getEnv + reloadConfig：切换中转站后状态和上游地址立即更新，无需重启', async () => {
  const dir = makeTempDir('aiv-reload-');
  const db = openDb(dir);
  try {
    const modelsFile = path.join(__dirname, '..', 'config', 'ai-video-models.json');
    const ffmpeg = makeFakeFfmpeg(dir);
    let env = {
      AI_VIDEO_BACKEND: 'sanling',
      AI_VIDEO_BASE_URL: 'https://a.example.com',
      AI_VIDEO_API_KEY: 'sk-aaa',
      AI_VIDEO_WORKER_INTERVAL_MS: '600000',
      AI_VIDEO_MODELS_FILE: modelsFile,
      AI_VIDEO_FFMPEG_PATH: ffmpeg.script,
    };
    const mod = createAiVideoModule({
      db, dataDir: dir, sessionSecret: 'test-secret', log: () => {},
      isAuthed: () => true, getEnv: () => env, deps: { now: () => new Date('2026-12-24T00:00:00Z') },
    });
    assert.equal(mod.config.baseUrl, 'https://a.example.com');
    assert.equal(mod.backends.sanling.apiKey, 'sk-aaa');

    env = { ...env, AI_VIDEO_BASE_URL: 'https://b.example.com', AI_VIDEO_API_KEY: 'sk-bbb', AI_VIDEO_DAILY_LIMIT: '9', AI_VIDEO_MAX_CONCURRENT_TASKS: '4' };
    mod.reloadConfig();
    assert.equal(mod.config.baseUrl, 'https://b.example.com');
    assert.equal(mod.config.apiKey, 'sk-bbb');
    assert.equal(mod.config.dailyLimit, 9);
    assert.equal(mod.config.maxConcurrentTasks, 4);
    assert.equal(mod.backends.sanling.baseUrl, 'https://b.example.com');
    assert.equal(mod.backends.sanling.apiKey, 'sk-bbb');
    env = { ...env, AI_VIDEO_ENABLED: '0', AI_VIDEO_BASE_URL: 'https://c.example.com' };
    mod.reloadConfig();
    assert.equal(mod.config.enabled, false);
    assert.equal(mod.backends.sanling.baseUrl, 'https://c.example.com');
    assert.equal(mod.backends.sanling.apiKey, 'sk-bbb');
  } finally {
    try { db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
