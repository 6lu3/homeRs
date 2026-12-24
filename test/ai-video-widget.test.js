'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const widget = require('../public/ai-video/ai-video-widget.js');

test('前端组件纯函数：状态文案、请求体、重试建议', () => {
  assert.equal(widget.statusLabel('processing'), '生成中');
  assert.equal(widget.statusLabel('unknown_state'), '处理中');
  assert.deepEqual(widget.buildTaskPayload({ model: ' kling-v1-6 ', prompt: ' 一只猫 ', duration: '5', resolution: '720p' }), {
    model: 'kling-v1-6', prompt: '一只猫', duration: 5, resolution: '720p',
  });
  assert.equal(widget.canRetry({ status: 'failed', error: { code: 'content_moderation', retryable: false } }), false);
  assert.equal(widget.canRetry({ status: 'failed', error: { code: 'network_error', retryable: true } }), true);
  assert.equal(widget.canRetry({ status: 'processing' }), false);
  assert.match(widget.retrySuggestion({ status: 'failed', error: { code: 'content_moderation' } }), /修改描述/);
  assert.match(widget.retrySuggestion({ status: 'failed', error: { code: 'network_error', retryable: true } }), /重新提交/);
  assert.equal(widget.escapeHtml('<img src=x onerror=1>'), '&lt;img src=x onerror=1&gt;');
});

test('前端组件使用 Shadow DOM 隔离样式，并通过同域接口调用', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'ai-video', 'ai-video-widget.js'), 'utf8');
  assert.ok(src.includes("attachShadow({ mode: 'open' })"));
  assert.ok(src.includes("customElements.define('ai-video-studio'"));
  assert.ok(src.includes("headers['X-Requested-With'] = 'ai-video'"));
  assert.ok(src.includes("credentials: 'same-origin'"));
  // 不应出现中转站地址或密钥
  assert.equal(src.includes('token.sanlingsk.com'), false);
  assert.equal(/sk-[A-Za-z0-9]{8,}/.test(src), false);
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'ai-video.html'), 'utf8');
  assert.ok(html.includes('<ai-video-studio'));
  assert.ok(html.includes('/ai-video/ai-video-widget.js'));
});

test('AI 视频已作为首页同级页内视图接入', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(__dirname, '..', 'public');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  const widget = fs.readFileSync(path.join(root, 'ai-video', 'ai-video-widget.js'), 'utf8');
  assert.ok(html.includes('id="view-ai-video"'));
  assert.ok(html.includes('<ai-video-studio api-base="/api/ai-video"'));
  assert.ok(html.includes('/ai-video/ai-video-widget.js'));
  assert.ok(html.includes('/ai-video/ai-video-view.css'));
  assert.ok(app.includes("if (view === 'ai-video') { $('#view-ai-video').classList.remove('hidden')"));
  assert.ok(app.includes("$('#aiv-back').addEventListener"));
  assert.ok(widget.includes('AiVideoStudio.prototype.enter'));
  assert.ok(widget.includes('AiVideoStudio.prototype.leave'));
});
