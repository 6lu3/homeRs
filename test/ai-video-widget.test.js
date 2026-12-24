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
  assert.deepEqual(widget.buildTaskPayload({ kind: 'video', model: 'i2v_720', prompt: ' 动起来 ', duration: '8', resolution: '1080p', imageId: 'up-1' }), {
    model: 'i2v_720', prompt: '动起来', duration: 8, resolution: '1080p', image_id: 'up-1',
  });
  assert.deepEqual(widget.buildTaskPayload({ kind: 'image', model: 'gpt-image-2', prompt: ' 赛博猫 ', size: '1536x1024' }), {
    model: 'gpt-image-2', prompt: '赛博猫', size: '1536x1024',
  });
  assert.deepEqual(widget.buildTaskPayload({ kind: 'image', model: 'gpt-image-2', prompt: ' 改成夜景 ', size: '1024x1024', imageId: 'up-2' }), {
    model: 'gpt-image-2', prompt: '改成夜景', size: '1024x1024', image_id: 'up-2',
  });
  // 模式分组：文生 / 图生视频 / 图片
  const groups = widget.groupModelsByMode([
    { id: 'kling-v3', kind: 'video', supportsImage: false, requiresImage: false },
    { id: 'i2v', kind: 'video', supportsImage: true, requiresImage: true },
    { id: 'gpt-image-2', kind: 'image' },
    { id: 'kling-i2v-optional', kind: 'video', supportsImage: true, requiresImage: false },
  ]);
  assert.deepEqual(groups.text.map(m => m.id), ['kling-v3', 'kling-i2v-optional']);
  assert.deepEqual(groups.image2video.map(m => m.id), ['i2v']);
  assert.deepEqual(groups.image.map(m => m.id), ['gpt-image-2']);
  assert.equal(widget.modeForProfile({ kind: 'image' }), 'image');
  assert.equal(widget.modeForProfile({ kind: 'video', requiresImage: true }), 'image2video');
  assert.equal(widget.modeForProfile({ kind: 'video' }), 'text');
  // 上传校验
  assert.equal(widget.validateUploadFile({ type: 'image/png', size: 1024 }), '');
  assert.match(widget.validateUploadFile({ type: 'image/gif', size: 1024 }), /PNG/);
  assert.match(widget.validateUploadFile({ type: 'image/png', size: 20 * 1024 * 1024 }), /10MB/);
  assert.match(widget.validateUploadFile({ type: 'image/png', size: 0 }), /为空/);
  // 图片任务判定
  assert.equal(widget.isImageTask({ kind: 'image' }), true);
  assert.equal(widget.isImageTask({ kind: 'video', ext: 'png' }), true);
  assert.equal(widget.isImageTask({ kind: 'video', ext: 'mp4' }), false);
  assert.match(widget.retrySuggestion({ status: 'failed', error: { code: 'invalid_image' } }), /重新上传/);
  assert.equal(widget.canRetry({ status: 'failed', error: { code: 'content_moderation', retryable: false } }), false);
  assert.equal(widget.canRetry({ status: 'failed', error: { code: 'invalid_image' } }), false);
  assert.equal(widget.canRetry({ status: 'failed', error: { code: 'network_error', retryable: true } }), true);
  assert.equal(widget.canRetry({ status: 'processing' }), false);
  assert.match(widget.retrySuggestion({ status: 'failed', error: { code: 'content_moderation' } }), /修改描述/);
  assert.match(widget.retrySuggestion({ status: 'failed', error: { code: 'network_error', retryable: true } }), /重新提交/);
  assert.equal(widget.escapeHtml('<img src=x onerror=1>'), '&lt;img src=x onerror=1&gt;');
});

test('作品库筛选：按视频/图片分类、按状态过滤，失败任务排在最后', () => {
  const tasks = [
    { id: 'a', kind: 'video', status: 'failed', createdAt: '2026-01-04T00:00:00Z' },
    { id: 'b', kind: 'video', status: 'succeeded', createdAt: '2026-01-03T00:00:00Z' },
    { id: 'c', kind: 'image', status: 'processing', createdAt: '2026-01-02T00:00:00Z' },
    { id: 'd', kind: 'image', status: 'succeeded', createdAt: '2026-01-01T00:00:00Z' },
    { id: 'e', kind: 'video', status: 'queued', createdAt: '2026-01-05T00:00:00Z' },
  ];
  assert.deepEqual(widget.filterHistory(tasks, { kind: 'all', status: 'all' }).map(t => t.id), ['c', 'e', 'b', 'd', 'a']);
  assert.deepEqual(widget.filterHistory(tasks, { kind: 'video', status: 'all' }).map(t => t.id), ['e', 'b', 'a']);
  assert.deepEqual(widget.filterHistory(tasks, { kind: 'image', status: 'all' }).map(t => t.id), ['c', 'd']);
  assert.deepEqual(widget.filterHistory(tasks, { kind: 'all', status: 'failed' }).map(t => t.id), ['a']);
  assert.deepEqual(widget.filterHistory(tasks, { kind: 'all', status: 'succeeded' }).map(t => t.id), ['b', 'd']);
  assert.deepEqual(widget.filterHistory(tasks, { kind: 'all', status: 'active' }).map(t => t.id), ['c', 'e']);
  assert.deepEqual(widget.filterHistory(tasks, { kind: 'video', status: 'failed' }).map(t => t.id), ['a']);
  assert.deepEqual(widget.filterHistory([], { kind: 'image', status: 'failed' }), []);
  // 无 kind 字段的旧任务按扩展名判断类型
  assert.equal(widget.filterHistory([{ id: 'x', ext: 'png', status: 'succeeded' }], { kind: 'image' }).length, 1);
  assert.deepEqual(widget.historyCounts(tasks), {
    all: 5, video: 3, image: 2, succeeded: 2, failed: 1, active: 2,
  });
});

test('前端组件使用 Shadow DOM 隔离样式，并通过同域接口调用', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'ai-video', 'ai-video-widget.js'), 'utf8');
  assert.ok(src.includes("attachShadow({ mode: 'open' })"));
  assert.ok(src.includes("customElements.define('ai-video-studio'"));
  assert.ok(src.includes("headers['X-Requested-With'] = 'ai-video'"));
  assert.ok(src.includes("credentials: 'same-origin'"));
  // 新模式与上传能力
  assert.ok(src.includes("data-mode=\"image2video\""));
  assert.ok(src.includes("data-mode=\"image\""));
  assert.ok(src.includes("apiBase() + '/uploads'"));
  assert.ok(src.includes('type="file"'));
  assert.ok(src.includes("accept=\"image/png,image/jpeg,image/webp\""));
  assert.ok(src.includes('drop'));
  assert.ok(src.includes('paste'));
  // 作品库分类与清空
  assert.ok(src.includes('data-kind="all"'));
  assert.ok(src.includes('data-kind="video"'));
  assert.ok(src.includes('data-kind="image"'));
  assert.ok(src.includes('data-status="failed"'));
  assert.ok(src.includes('id="clear-failed"'));
  assert.ok(src.includes('id="confirm-clear"'));
  assert.ok(src.includes("method: 'DELETE'"));
  // 非 GET 请求都携带 CSRF 头
  assert.ok(src.includes("if (opts.body !== undefined || (opts.method && opts.method !== 'GET'))"));
  // 不应出现中转站地址或密钥
  assert.equal(src.includes('token.sanlingsk.com'), false);
  assert.equal(/sk-[A-Za-z0-9]{8,}/.test(src), false);
  // 不再提供独立页面，只在首页页内视图中使用
  assert.equal(fs.existsSync(path.join(__dirname, '..', 'public', 'ai-video.html')), false);
  // 作品库不加载 <video>，结果区支持滚动定位与自动播放
  assert.ok(src.includes('lib-thumb video-ready'));
  assert.equal(src.includes('lib-thumb"><video'), false);
  assert.ok(src.includes('scrollToCurrent'));
  assert.ok(src.includes('this._autoplayCurrent'));
  // 视频可反复修改：提取首帧 + 恢复参数 + 修改提示
  assert.ok(src.includes('data-act="tweak"'));
  assert.ok(src.includes('AiVideoStudio.prototype.tweakTask'));
  assert.ok(src.includes("id=\"tweak-note\""));
  assert.ok(src.includes("'/frame'"));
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
  assert.equal(html.includes('ai-video.html'), false);
  assert.ok(app.includes("if (view === 'ai-video') { $('#view-ai-video').classList.remove('hidden')"));
  assert.ok(app.includes("$('#aiv-back').addEventListener"));
  assert.ok(widget.includes('AiVideoStudio.prototype.enter'));
  assert.ok(widget.includes('AiVideoStudio.prototype.leave'));
});
