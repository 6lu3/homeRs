/* AI 视频生成组件：原生 Web Component + Shadow DOM，样式完全隔离，可直接嵌入任意页面。
   用法：<script src="/ai-video/ai-video-widget.js"></script> <ai-video-studio></ai-video-studio>
   属性：api-base（默认 /api/ai-video）、history-limit（默认 20）、default-model */
(function (global) {
  'use strict';

  var STATUS_LABELS = {
    queued: '排队中',
    submitting: '提交中',
    submitted: '已提交',
    processing: '生成中',
    succeeded: '已完成',
    failed: '失败',
  };
  var TERMINAL = { succeeded: true, failed: true };

  function statusLabel(status) {
    return STATUS_LABELS[status] || '处理中';
  }

  function buildTaskPayload(input) {
    var src = input || {};
    var payload = {
      model: String(src.model || '').trim(),
      prompt: String(src.prompt || '').trim(),
      duration: Number(src.duration),
      resolution: String(src.resolution || '').trim(),
    };
    if (!Number.isInteger(payload.duration)) payload.duration = Number(src.duration);
    return payload;
  }

  function retrySuggestion(task) {
    if (!task || !task.error) return '';
    var code = task.error.code || '';
    if (code === 'content_moderation') return '提示词可能触发了内容审核，请修改描述后重新提交。';
    if (code === 'invalid_params') return '当前模型不支持所选参数，请调整时长或分辨率。';
    if (code === 'quota_exceeded') return '今日额度已用完，请明天再试。';
    if (code === 'upstream_auth' || code === 'insufficient_balance') return '请联系站点管理员检查视频服务配置。';
    if (task.error.retryable) return '这是临时问题，可以点击“重新提交”再试一次。';
    return '请调整参数或稍后重新提交。';
  }

  function canRetry(task) {
    if (!task || task.status !== 'failed') return false;
    if (task.error && ['content_moderation', 'invalid_params'].indexOf(task.error.code) !== -1) return false;
    return true;
  }

  function formatTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var p = function (n) { return String(n).padStart(2, '0'); };
    return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { STATUS_LABELS, statusLabel, buildTaskPayload, retrySuggestion, canRetry, formatTime, escapeHtml };
  }
  if (typeof global.HTMLElement === 'undefined' || typeof global.customElements === 'undefined') return;

  var CSS = [
    ':host { display: block; color: var(--text, #1f2937); font: inherit; line-height: 1.5; }',
    '* { box-sizing: border-box; }',
    '.wrap { max-width: 920px; margin: 0 auto; display: grid; gap: 14px; }',
    '.card { background: var(--card, #fff); border: 1px solid var(--border, #e5e7eb); border-radius: var(--radius-card, 14px); padding: 14px; box-shadow: var(--shadow-card, 0 1px 3px rgba(0,0,0,.06)); }',
    '.row { display: grid; gap: 10px; grid-template-columns: repeat(3, minmax(0, 1fr)); }',
    '@media (max-width: 620px) { .row { grid-template-columns: 1fr; } }',
    'label { display: grid; gap: 4px; font-size: 13px; color: var(--muted, #6b7280); }',
    'select, textarea, input { width: 100%; font: inherit; color: inherit; background: var(--field-bg, #f9fafb); border: 1px solid var(--border, #e5e7eb); border-radius: var(--radius-btn, 10px); padding: 9px 10px; }',
    'textarea { min-height: 96px; resize: vertical; }',
    '.hint { font-size: 12px; color: var(--muted, #6b7280); margin-top: 4px; }',
    '.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-top: 12px; }',
    'button { font: inherit; border: 0; border-radius: var(--radius-btn, 10px); padding: 9px 16px; cursor: pointer; background: var(--primary, #2563eb); color: #fff; }',
    'button:disabled { opacity: .55; cursor: not-allowed; }',
    'button.ghost { background: transparent; color: var(--primary-dark, #1d4ed8); border: 1px solid var(--border, #e5e7eb); }',
    '.err { color: #b91c1c; background: #fef2f2; border: 1px solid #fecaca; border-radius: 10px; padding: 10px 12px; font-size: 14px; }',
    '.ok { color: #166534; background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 10px; padding: 10px 12px; font-size: 14px; }',
    '.bar { height: 8px; border-radius: 999px; background: var(--field-bg, #f3f4f6); overflow: hidden; margin-top: 8px; }',
    '.bar > i { display: block; height: 100%; background: var(--primary, #2563eb); transition: width .3s; }',
    '.bar.indeterminate > i { width: 35%; animation: slide 1.2s infinite ease-in-out; }',
    '@keyframes slide { from { transform: translateX(-100%); } to { transform: translateX(320%); } }',
    '.status-line { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; font-size: 14px; }',
    '.badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; background: var(--primary-soft, #eff6ff); color: var(--primary-dark, #1d4ed8); }',
    '.badge.failed { background: #fef2f2; color: #b91c1c; }',
    '.badge.succeeded { background: #f0fdf4; color: #166534; }',
    'video { width: 100%; max-height: 70vh; border-radius: 10px; background: #000; display: block; }',
    '.meta { font-size: 12px; color: var(--muted, #6b7280); margin-top: 6px; word-break: break-word; }',
    '.history { display: grid; gap: 8px; }',
    '.history-item { display: flex; justify-content: space-between; gap: 10px; align-items: center; text-align: left; width: 100%; background: var(--field-bg, #f9fafb); color: inherit; border: 1px solid transparent; padding: 10px 12px; }',
    '.history-item[aria-current="true"] { border-color: var(--primary, #2563eb); }',
    '.history-item .t { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 62vw; }',
    '.history-item .s { font-size: 12px; color: var(--muted, #6b7280); white-space: nowrap; }',
    '.empty { color: var(--muted, #6b7280); font-size: 14px; }',
    '.spacer { flex: 1; }',
    '.title { font-size: 16px; font-weight: 600; margin: 0 0 10px; }',
  ].join('\n');

  var TEMPLATE = [
    '<style>' + CSS + '</style>',
    '<div class="wrap">',
    '  <div id="login-msg" class="card err" hidden>请先登录后再使用 AI 视频生成。<a href="/">返回登录</a></div>',
    '  <div id="main">',
    '    <section class="card" aria-label="创建视频">',
    '      <h3 class="title">AI 视频生成</h3>',
    '      <div class="row">',
    '        <label>模型<select id="model"></select></label>',
    '        <label>时长<select id="duration"></select></label>',
    '        <label>分辨率<select id="resolution"></select></label>',
    '      </div>',
    '      <label style="margin-top:10px">提示词<textarea id="prompt" placeholder="描述你想生成的画面，例如：海边日落，一只橘猫在沙滩上奔跑，电影感镜头"></textarea></label>',
    '      <div id="prompt-hint" class="hint"></div>',
    '      <div class="actions">',
    '        <button id="submit" type="button">生成视频</button>',
    '        <span id="quota-note" class="hint"></span>',
    '      </div>',
    '      <div id="form-error" class="err" hidden style="margin-top:10px"></div>',
    '    </section>',
    '    <section id="current" class="card" aria-live="polite" hidden>',
    '      <h3 class="title">当前任务</h3>',
    '      <div id="current-body"></div>',
    '    </section>',
    '    <section class="card" aria-label="历史任务">',
    '      <h3 class="title">历史任务</h3>',
    '      <div id="history" class="history"></div>',
    '    </section>',
    '  </div>',
    '</div>',
  ].join('');

  function AiVideoStudio() {
    var self = Reflect.construct(HTMLElement, [], AiVideoStudio);
    self.attachShadow({ mode: 'open' });
    self.shadowRoot.innerHTML = TEMPLATE;
    self._state = { models: [], current: null, history: [], es: null, pollTimer: null, loading: false };
    return self;
  }
  AiVideoStudio.prototype = Object.create(HTMLElement.prototype);
  AiVideoStudio.prototype.constructor = AiVideoStudio;
  Object.setPrototypeOf(AiVideoStudio, HTMLElement);

  AiVideoStudio.observedAttributes = ['api-base', 'history-limit', 'default-model'];

  AiVideoStudio.prototype.$ = function (sel) { return this.shadowRoot.querySelector(sel); };

  AiVideoStudio.prototype.apiBase = function () {
    return (this.getAttribute('api-base') || '/api/ai-video').replace(/\/+$/, '');
  };

  AiVideoStudio.prototype.connectedCallback = function () {
    var self = this;
    if (this._bound) return;
    this._bound = true;
    this.$('#submit').addEventListener('click', function () { self.submit(); });
    this.$('#model').addEventListener('change', function () { self.applyModelProfile(); });
    this.$('#prompt').addEventListener('input', function () { self.updatePromptHint(); });
    this.$('#history').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-task-id]');
      if (btn) self.selectTask(btn.getAttribute('data-task-id'));
    });
    this.$('#current-body').addEventListener('click', function (e) {
      var act = e.target.getAttribute && e.target.getAttribute('data-act');
      if (act === 'retry' && self._state.current) self.submit(self._state.current);
    });
    this.loadModels().then(function () { return self.loadHistory(); });
  };

  AiVideoStudio.prototype.disconnectedCallback = function () {
    this.stopWatching();
  };

  // 供 SPA 视图进入/离开时调用：进入时恢复界面并刷新数据，离开时停止进度订阅。
  AiVideoStudio.prototype.enter = function () {
    this.$('#login-msg').hidden = true;
    this.$('#main').hidden = false;
    var self = this;
    var ready = this._state.models.length ? Promise.resolve() : this.loadModels();
    ready.then(function () { return self.loadHistory(); }).then(function () {
      if (self._state.current && !TERMINAL[self._state.current.status] && !self._state.es && !self._state.pollTimer) {
        self.watchTask(self._state.current.id);
      }
    });
  };

  AiVideoStudio.prototype.leave = function () {
    this.stopWatching();
  };

  AiVideoStudio.prototype.api = async function (path, options) {
    var opts = options || {};
    var headers = Object.assign({ Accept: 'application/json' }, opts.headers || {});
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['X-Requested-With'] = 'ai-video';
    }
    var res = await fetch(this.apiBase() + path, {
      method: opts.method || 'GET',
      headers: headers,
      credentials: 'same-origin',
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    var data = {};
    try { data = await res.json(); } catch (e) { data = {}; }
    if (!res.ok) {
      var err = new Error(data.error || ('请求失败（HTTP ' + res.status + '）'));
      err.status = res.status;
      err.code = data.code || '';
      throw err;
    }
    return data;
  };

  AiVideoStudio.prototype.showFormError = function (msg) {
    var el = this.$('#form-error');
    if (!msg) { el.hidden = true; el.textContent = ''; return; }
    el.hidden = false;
    el.textContent = msg;
  };

  AiVideoStudio.prototype.loadModels = async function () {
    var self = this;
    try {
      var data = await this.api('/models');
      this._state.models = data.models || [];
      var select = this.$('#model');
      select.innerHTML = '';
      this._state.models.forEach(function (m) {
        var opt = document.createElement('option');
        opt.value = m.id;
        opt.textContent = m.label || m.id;
        select.appendChild(opt);
      });
      var wanted = this.getAttribute('default-model') || data.defaultModel || '';
      if (wanted && this._state.models.some(function (m) { return m.id === wanted; })) select.value = wanted;
      this.applyModelProfile();
    } catch (e) {
      if (e.status === 401) this.showLogin();
      else this.showFormError('加载模型失败：' + e.message);
    }
  };

  AiVideoStudio.prototype.currentProfile = function () {
    var id = this.$('#model').value;
    return this._state.models.find(function (m) { return m.id === id; }) || null;
  };

  AiVideoStudio.prototype.applyModelProfile = function () {
    var profile = this.currentProfile();
    var dur = this.$('#duration');
    var res = this.$('#resolution');
    dur.innerHTML = '';
    res.innerHTML = '';
    if (!profile) return;
    profile.durations.forEach(function (d) {
      var opt = document.createElement('option');
      opt.value = String(d);
      opt.textContent = d + ' 秒';
      dur.appendChild(opt);
    });
    profile.resolutions.forEach(function (r) {
      var opt = document.createElement('option');
      opt.value = r;
      opt.textContent = r;
      res.appendChild(opt);
    });
    dur.value = String(profile.defaultDuration);
    res.value = profile.defaultResolution;
    this.updatePromptHint();
  };

  AiVideoStudio.prototype.updatePromptHint = function () {
    var profile = this.currentProfile();
    var text = this.$('#prompt').value.trim();
    if (!profile) { this.$('#prompt-hint').textContent = ''; return; }
    var len = Array.from(text).length;
    this.$('#prompt-hint').textContent = len + ' / ' + profile.maxPromptLength + ' 字符';
  };

  AiVideoStudio.prototype.showLogin = function () {
    this.$('#login-msg').hidden = false;
    this.$('#main').hidden = true;
  };

  AiVideoStudio.prototype.submit = async function (retryOf) {
    if (this._state.loading) return;
    var profile = this.currentProfile();
    if (!profile) { this.showFormError('请先选择模型'); return; }
    var payload = retryOf ? {
      model: retryOf.model, prompt: retryOf.prompt, duration: retryOf.duration, resolution: retryOf.resolution,
    } : buildTaskPayload({
      model: profile.id,
      prompt: this.$('#prompt').value,
      duration: this.$('#duration').value,
      resolution: this.$('#resolution').value,
    });
    if (!payload.prompt) { this.showFormError('请填写提示词'); return; }
    if (Array.from(payload.prompt).length > profile.maxPromptLength) {
      this.showFormError('提示词不能超过 ' + profile.maxPromptLength + ' 个字符');
      return;
    }
    this._state.loading = true;
    this.$('#submit').disabled = true;
    this.showFormError('');
    try {
      var data = await this.api('/tasks', { method: 'POST', body: payload });
      this._state.current = data.task;
      this.renderCurrent();
      this.watchTask(data.task.id);
      this.dispatchEvent(new CustomEvent('ai-video-task', { detail: data.task, bubbles: true }));
    } catch (e) {
      if (e.status === 401) this.showLogin();
      else this.showFormError(e.message || '提交失败');
    } finally {
      this._state.loading = false;
      this.$('#submit').disabled = false;
    }
  };

  AiVideoStudio.prototype.stopWatching = function () {
    if (this._state.es) { try { this._state.es.close(); } catch (e) {} this._state.es = null; }
    if (this._state.pollTimer) { clearInterval(this._state.pollTimer); this._state.pollTimer = null; }
  };

  AiVideoStudio.prototype.isViewing = function (id) {
    return !!(this._state.current && this._state.current.id === id);
  };

  AiVideoStudio.prototype.onTaskUpdate = function (task) {
    if (this.isViewing(task.id)) {
      this._state.current = task;
      this.renderCurrent();
    }
    var idx = this._state.history.findIndex(function (t) { return t.id === task.id; });
    if (idx >= 0) this._state.history[idx] = task;
    else this._state.history.unshift(task);
    this.renderHistory();
    if (TERMINAL[task.status]) {
      this.stopWatching();
      if (task.id === (this._state.current && this._state.current.id)) {
        this.loadHistory();
        this.dispatchEvent(new CustomEvent('ai-video-done', { detail: task, bubbles: true }));
      }
    }
  };

  // 进度订阅：优先 SSE，断线/不支持时自动降级为轮询
  AiVideoStudio.prototype.watchTask = function (id) {
    var self = this;
    this.stopWatching();
    if (typeof EventSource !== 'undefined') {
      try {
        var es = new EventSource(this.apiBase() + '/tasks/' + encodeURIComponent(id) + '/events', { withCredentials: true });
        this._state.es = es;
        es.addEventListener('task', function (ev) {
          try { self.onTaskUpdate(JSON.parse(ev.data)); } catch (e) {}
        });
        es.onerror = function () {
          if (self._state.es === es) { try { es.close(); } catch (e) {} self._state.es = null; }
          self.startPolling(id);
        };
        return;
      } catch (e) { /* 降级轮询 */ }
    }
    this.startPolling(id);
  };

  AiVideoStudio.prototype.startPolling = function (id) {
    var self = this;
    if (this._state.pollTimer) clearInterval(this._state.pollTimer);
    var poll = async function () {
      try {
        var data = await self.api('/tasks/' + encodeURIComponent(id));
        self.onTaskUpdate(data.task);
      } catch (e) {
        if (e.status === 401) { self.stopWatching(); self.showLogin(); }
      }
    };
    poll();
    this._state.pollTimer = setInterval(poll, 2000);
  };

  AiVideoStudio.prototype.selectTask = async function (id) {
    var self = this;
    try {
      var data = await this.api('/tasks/' + encodeURIComponent(id));
      this._state.current = data.task;
      this.renderCurrent();
      if (!TERMINAL[data.task.status]) this.watchTask(id);
      else this.stopWatching();
      this.renderHistory();
    } catch (e) {
      this.showFormError(e.message || '加载任务失败');
    }
  };

  AiVideoStudio.prototype.loadHistory = async function () {
    try {
      var limit = Number(this.getAttribute('history-limit')) || 20;
      var data = await this.api('/tasks?limit=' + encodeURIComponent(limit));
      this._state.history = data.tasks || [];
      this.renderHistory();
    } catch (e) {
      if (e.status === 401) this.showLogin();
    }
  };

  AiVideoStudio.prototype.renderHistory = function () {
    var self = this;
    var root = this.$('#history');
    var list = this._state.history;
    if (!list.length) { root.innerHTML = '<div class="empty">还没有任务</div>'; return; }
    root.innerHTML = list.map(function (t) {
      var current = self._state.current && self._state.current.id === t.id;
      var cls = 'badge' + (t.status === 'failed' ? ' failed' : t.status === 'succeeded' ? ' succeeded' : '');
      return '<button type="button" class="history-item" data-task-id="' + escapeHtml(t.id) + '" aria-current="' + (current ? 'true' : 'false') + '">' +
        '<span class="t">' + escapeHtml(t.prompt || '') + '</span>' +
        '<span class="s"><span class="' + cls + '">' + escapeHtml(statusLabel(t.status)) + '</span> ' + escapeHtml(t.model || '') + ' · ' + escapeHtml(formatTime(t.createdAt)) + '</span>' +
        '</button>';
    }).join('');
  };

  AiVideoStudio.prototype.renderCurrent = function () {
    var task = this._state.current;
    var section = this.$('#current');
    var body = this.$('#current-body');
    if (!task) { section.hidden = true; body.innerHTML = ''; return; }
    section.hidden = false;
    var badgeCls = 'badge' + (task.status === 'failed' ? ' failed' : task.status === 'succeeded' ? ' succeeded' : '');
    var progress = task.progress == null ? null : Math.max(0, Math.min(100, Number(task.progress)));
    var html = '';
    html += '<div class="status-line"><span class="' + badgeCls + '">' + escapeHtml(statusLabel(task.status)) + '</span>' +
      '<span>' + escapeHtml(task.model || '') + ' · ' + escapeHtml(String(task.duration || '')) + ' 秒 · ' + escapeHtml(task.resolution || '') + '</span>' +
      '<span class="spacer"></span><span class="meta">' + escapeHtml(formatTime(task.createdAt)) + '</span></div>';
    if (!TERMINAL[task.status]) {
      html += progress == null
        ? '<div class="bar indeterminate" aria-label="生成中"><i></i></div>'
        : '<div class="bar" aria-label="进度 ' + progress + '%"><i style="width:' + progress + '%"></i></div>';
      html += '<div class="meta">' + (task.status === 'queued' || task.status === 'submitting' ? '任务已提交，等待视频服务接收…' : '正在生成视频，离开页面后可稍后在历史任务中查看。') + '</div>';
    }
    if (task.status === 'succeeded' && task.previewUrl) {
      html += '<div style="margin-top:10px"><video controls playsinline preload="metadata" src="' + escapeHtml(task.previewUrl) + '"></video></div>';
      html += '<div class="actions"><a href="' + escapeHtml(task.downloadUrl || task.previewUrl) + '" download><button type="button">下载视频（含 AI 生成标识）</button></a>' +
        '<span class="meta">已自动合成“AI 生成”水印与文件元数据标识</span></div>';
    }
    if (task.status === 'failed') {
      html += '<div class="err" style="margin-top:10px">' + escapeHtml((task.error && task.error.message) || '生成失败') +
        '<div class="meta" style="margin-top:4px">' + escapeHtml(retrySuggestion(task)) + '</div></div>';
      if (canRetry(task)) html += '<div class="actions"><button type="button" class="ghost" data-act="retry">重新提交</button></div>';
    }
    html += '<div class="meta">提示词：' + escapeHtml(task.prompt || '') + '</div>';
    body.innerHTML = html;
  };

  customElements.define('ai-video-studio', AiVideoStudio);
  global.AiVideoStudio = { STATUS_LABELS: STATUS_LABELS, statusLabel: statusLabel, buildTaskPayload: buildTaskPayload };
})(typeof globalThis !== 'undefined' ? globalThis : window);
