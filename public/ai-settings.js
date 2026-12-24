'use strict';
// 设置 → AI 设置：统一管理所有 AI 功能的中转站与模型，密钥只在服务端。
window.AiSettings = (() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const FORMAT_OPTIONS = {
    chat: [['openai', 'OpenAI 兼容（chat/completions）'], ['responses', 'OpenAI Responses'], ['anthropic', 'Anthropic（messages）']],
    receipt: [['openai', 'OpenAI 兼容（chat/completions）'], ['responses', 'OpenAI Responses'], ['anthropic', 'Anthropic（messages）']],
    asr: [['responses', 'OpenAI Responses']],
    report: [['', '跟随小票识别 / 默认'], ['openai', 'OpenAI 兼容（chat/completions）'], ['responses', 'OpenAI Responses'], ['anthropic', 'Anthropic（messages）']],
  };
  const MODE_TEXT = { env: '沿用环境变量 / 旧配置', off: '关闭（不使用）', inherit: '沿用小票识别的配置' };
  const SERVICES = [
    {
      name: 'chat', label: 'AI 问答', hint: '网页里的 AI 问答对话；模型留空时会自动从该中转站获取模型列表。',
      modes: ['env', 'off'], hasModel: true, hasFormat: true, modelHint: '留空自动获取，或填写模型 ID',
      numbers: [['timeoutSec', '超时（秒，1–300）', '默认 90'], ['dailyLimit', '每日上限（0 不限）', '默认 50'], ['maxConcurrent', '并发数（1–8）', '默认 2']],
    },
    {
      name: 'video', label: 'AI 创作（视频 / 图片）', hint: 'AI 视频与图片生成；接口地址会自动使用中转站根地址。',
      modes: ['env', 'off'],
      numbers: [['dailyLimit', '每日额度（0 不限）', '默认 5'], ['maxConcurrentTasks', '同时任务数（1–32）', '默认 2']],
    },
    {
      name: 'receipt', label: '小票识别', hint: '拍小票自动录入物品。',
      modes: ['env', 'off'], hasModel: true, hasFormat: true, modelHint: '例如 gpt-4o-mini',
      numbers: [['timeoutSec', '超时（秒）', '默认 60'], ['dailyLimit', '每日上限（0 不限）', '默认 30']], hasExtra: true,
    },
    {
      name: 'asr', label: '语音识别', hint: '语音录入 / 语音输入。',
      modes: ['env', 'off'], hasModel: true, hasFormat: true, modelHint: '例如 gpt-4o-audio-preview',
      numbers: [['timeoutSec', '超时（秒）', '默认 30'], ['dailyLimit', '每日上限（0 不限）', '默认 100'], ['maxSeconds', '最长录音（秒，1–60）', '默认 30']], hasExtra: true,
    },
    {
      name: 'report', label: '周报整理', hint: '把本周记录整理成周报草稿；可沿用图片识别的中转站和模型，也可单独指定。',
      modes: ['env', 'inherit', 'off'], hasModel: true, hasFormat: true, modelHint: '留空沿用小票识别的模型',
      numbers: [['timeoutSec', '超时（秒）', '默认 90'], ['dailyLimit', '每日上限（0 不限）', '默认 20']], hasExtra: true,
    },
  ];

  function create(container, { api, toast, onSaved } = {}) {
    let draft = null;
    let statuses = {};
    let loading = false;
    let busy = false;
    let message = '';
    let error = false;

    const newId = () => 'r-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

    function createDraft(view) {
      const services = {};
      for (const svc of SERVICES) {
        const s = (view && view.services && view.services[svc.name]) || {};
        services[svc.name] = {
          mode: ['env', 'off', 'relay', 'inherit'].includes(s.mode) ? s.mode : 'env',
          relayId: s.relayId || '',
          model: s.model || '',
          format: s.format !== undefined ? s.format : '',
          timeoutSec: s.timeoutSec ?? '',
          dailyLimit: s.dailyLimit ?? '',
          maxConcurrent: s.maxConcurrent ?? '',
          maxConcurrentTasks: s.maxConcurrentTasks ?? '',
          maxSeconds: s.maxSeconds ?? '',
          extraText: s.extra && Object.keys(s.extra).length ? JSON.stringify(s.extra) : '',
        };
      }
      return {
        configured: !!(view && view.configured),
        error: (view && view.error) || '',
        relays: ((view && view.relays) || []).map(r => ({
          id: r.id, name: r.name || '', baseUrl: r.baseUrl || '', hasKey: !!r.hasKey, apiKey: '', clearKey: false,
        })),
        services,
      };
    }

    function statusText(name) {
      const s = statuses[name];
      if (!s) return '';
      if (name === 'video') {
        if (!s.enabled) return '当前状态：已关闭';
        return s.ready ? '当前状态：可用' : '当前状态：已开启，但缺少可用的中转站或 API Key';
      }
      if (name === 'chat') {
        if (!s.enabled) return '当前状态：不可用' + (s.problem ? '（' + s.problem + '）' : '');
        return '当前状态：可用' + (s.warning ? '（' + s.warning + '）' : '');
      }
      if (name === 'asr') return s.enabled ? `当前状态：可用（最长 ${s.maxSeconds || 30} 秒）` : '当前状态：未启用';
      if (name === 'report') {
        if (!s.enabled) return '当前状态：未启用' + (s.problem ? '（' + s.problem + '）' : '');
        return '当前状态：可用' + (s.hasTemplate ? '' : '（还没上传周报模板）');
      }
      return s.enabled ? '当前状态：可用' : '当前状态：未启用';
    }

    async function loadStatuses() {
      const calls = {
        chat: '/api/chat/status',
        video: '/api/ai-video/health',
        receipt: '/api/receipt/status',
        asr: '/api/asr/status',
        report: '/api/report/status',
      };
      const opts = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? { signal: AbortSignal.timeout(4000), cache: 'no-store' } : { cache: 'no-store' };
      const entries = await Promise.all(Object.entries(calls).map(async ([name, url]) => {
        try { return [name, await api(url, opts)]; } catch { return [name, null]; }
      }));
      statuses = Object.fromEntries(entries);
    }

    function formatSelect(name, current) {
      return (FORMAT_OPTIONS[name] || []).map(([value, label]) =>
        `<option value="${esc(value)}"${String(current) === value ? ' selected' : ''}>${esc(label)}</option>`).join('');
    }

    function numberField(svc, field, label, placeholder) {
      const s = draft.services[svc.name];
      return `<label>${esc(label)}<input type="number" min="0" step="1" inputmode="numeric" data-svc="${svc.name}" data-field="${field}" value="${esc(s[field])}" placeholder="${esc(placeholder)}"></label>`;
    }

    function renderRelay(r) {
      const id = esc(r.id);
      return `<div class="ai-relay" data-relay-box="${id}">
        <div class="ai-relay-head"><strong>${esc(r.name || '未命名中转站')}</strong><button type="button" class="btn small danger" data-act="delete-relay" data-relay="${id}">删除</button></div>
        <div class="row">
          <label>名称<input data-relay="${id}" data-field="name" value="${esc(r.name)}" maxlength="60" placeholder="例如：主中转站" autocomplete="off"></label>
          <label>接口地址<input data-relay="${id}" data-field="baseUrl" value="${esc(r.baseUrl)}" placeholder="https://…（可带 /v1）" autocomplete="off" spellcheck="false"></label>
        </div>
        <label>API Key<input type="password" data-relay="${id}" data-field="apiKey" value="" placeholder="${r.hasKey ? '已保存，留空表示不修改' : '只保存在服务器，不会显示在网页'}" autocomplete="new-password" spellcheck="false"></label>
        ${r.hasKey ? `<label class="ai-check"><input type="checkbox" data-relay="${id}" data-field="clearKey"${r.clearKey ? ' checked' : ''}> 保存时清除已保存的 Key</label>` : ''}
      </div>`;
    }

    function renderService(svc) {
      const s = draft.services[svc.name];
      const selected = s.mode === 'relay' ? s.relayId : s.mode;
      const modes = [...svc.modes];
      if (svc.name === 'report' && modes.includes('env')) modes.splice(1, 0, 'inherit');
      let options = modes.map(m => `<option value="${m}"${selected === m ? ' selected' : ''}>${esc(MODE_TEXT[m])}</option>`).join('');
      options += draft.relays.map(r => `<option value="${esc(r.id)}"${selected === r.id ? ' selected' : ''}>使用中转站：${esc(r.name || r.baseUrl || '未命名')}</option>`).join('');
      const fields = [];
      if (svc.hasModel) fields.push(`<label>模型<input data-svc="${svc.name}" data-field="model" value="${esc(s.model)}" placeholder="${esc(svc.modelHint || '')}" autocomplete="off" spellcheck="false"></label>`);
      if (svc.hasFormat) fields.push(`<label>接口格式<select data-svc="${svc.name}" data-field="format">${formatSelect(svc.name, s.format)}</select></label>`);
      const numbers = (svc.numbers || []).map(([field, label, placeholder]) => numberField(svc, field, label, placeholder));
      if (numbers.length) fields.push(`<div class="row">${numbers.join('')}</div>`);
      if (svc.hasExtra) {
        fields.push(`<details class="ai-extra"><summary>额外参数（JSON，可选）</summary><textarea rows="2" data-svc="${svc.name}" data-field="extra" spellcheck="false" placeholder='{"temperature":0.3}'>${esc(s.extraText)}</textarea></details>`);
      }
      const status = statusText(svc.name);
      return `<div class="ai-service" data-svc-box="${svc.name}">
        <div class="ai-service-head"><strong>${esc(svc.label)}</strong></div>
        <p class="muted ai-hint">${esc(svc.hint)}</p>
        <label>使用哪个中转站<select data-svc="${svc.name}" data-field="mode">${options}</select></label>
        ${status ? `<p class="ai-status">${esc(status)}</p>` : ''}
        ${fields.join('')}
      </div>`;
    }

    function render() {
      if (!draft) {
        container.innerHTML = `<p class="muted">${esc(message || (loading ? '正在读取 AI 设置…' : '暂时读不到 AI 设置'))}</p>`;
        return;
      }
      const html = [];
      html.push('<p class="muted ai-intro">所有 AI 功能共用下面的中转站。配置保存在服务器的 data/ai-config.json，保存后立即生效；密钥只保存在服务器，不会显示在网页。环境变量仍可作为部署默认值；迁移服务器时可复制 data 目录，或用 node scripts/ai-config.js export --with-secrets 导出。AI 问答里单独导入的服务仍在问答页「管理服务」中维护。</p>');
      if (draft.error) html.push(`<p class="err">${esc(draft.error)}</p>`);
      html.push('<div class="ai-block"><h4>中转站</h4>');
      if (!draft.relays.length) html.push('<p class="muted">还没有添加中转站。各服务可以继续沿用环境变量 / 旧配置，也可以添加中转站后在下面选择。</p>');
      html.push(`<div class="ai-relays">${draft.relays.map(renderRelay).join('')}</div>`);
      html.push('<button type="button" class="btn small" data-act="add-relay">＋ 添加中转站</button></div>');
      html.push(`<div class="ai-block"><h4>AI 服务</h4>${SERVICES.map(renderService).join('')}</div>`);
      html.push(`<div class="ai-actions">
        <button type="button" class="btn primary block" data-act="save"${busy ? ' disabled' : ''}>保存 AI 设置</button>
        <button type="button" class="btn block" data-act="import-env"${busy ? ' disabled' : ''}>从环境变量 / 旧配置导入</button>
        <p class="ai-msg${error ? ' err' : ' muted'}">${esc(message)}</p>
      </div>`);
      container.innerHTML = html.join('');
    }

    function findRelay(id) {
      return draft && draft.relays.find(r => r.id === id);
    }

    function onInput(event) {
      const el = event.target;
      if (!draft || !el.matches || !el.matches('input, select, textarea')) return;
      if (el.dataset.relay && el.dataset.field) {
        const relay = findRelay(el.dataset.relay);
        if (!relay) return;
        if (el.dataset.field === 'clearKey') relay.clearKey = el.checked;
        else relay[el.dataset.field] = el.value;
      } else if (el.dataset.svc && el.dataset.field) {
        const svc = draft.services[el.dataset.svc];
        if (!svc) return;
        if (el.dataset.field === 'mode') {
          const v = el.value;
          if (['env', 'off', 'inherit'].includes(v)) { svc.mode = v; svc.relayId = ''; }
          else { svc.mode = 'relay'; svc.relayId = v; }
        } else {
          svc[el.dataset.field] = el.value;
        }
      }
    }

    function buildPayload() {
      const relays = draft.relays.map(r => {
        const out = { id: r.id, name: r.name, baseUrl: r.baseUrl, apiKey: r.apiKey || '' };
        if (r.clearKey) out.clearKey = true;
        return out;
      });
      const services = {};
      for (const svc of SERVICES) {
        const s = draft.services[svc.name];
        const out = { mode: s.mode, relayId: s.mode === 'relay' ? s.relayId : '' };
        if (svc.hasModel) out.model = s.model || '';
        if (svc.hasFormat) out.format = svc.name === 'asr' ? 'responses' : (s.format || '');
        for (const [field, label] of svc.numbers || []) {
          const raw = s[field];
          if (raw === '' || raw === null || raw === undefined) out[field] = null;
          else {
            const n = Number(raw);
            if (!Number.isInteger(n)) throw new Error(`${svc.label}的${label.replace(/（.*?）/g, '')}须为整数`);
            out[field] = n;
          }
        }
        if (svc.hasExtra) {
          const text = String(s.extraText || '').trim();
          if (!text) out.extra = {};
          else {
            let parsed;
            try { parsed = JSON.parse(text); } catch { throw new Error(`${svc.label}的额外参数不是合法的 JSON`); }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${svc.label}的额外参数须为 JSON 对象`);
            out.extra = parsed;
          }
        }
        services[svc.name] = out;
      }
      return { relays, services };
    }

    async function save() {
      if (busy || !draft) return;
      let payload;
      try { payload = buildPayload(); }
      catch (err) { message = err.message; error = true; render(); return; }
      busy = true; message = ''; error = false; render();
      try {
        const view = await api('/api/ai-config', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
        draft = createDraft(view);
        message = '已保存，立即生效。';
        if (typeof toast === 'function') toast('AI 设置已保存');
        if (typeof onSaved === 'function') onSaved();
      } catch (err) {
        message = err.message || '保存失败';
        error = true;
      }
      busy = false;
      await loadStatuses();
      render();
    }

    async function importEnv() {
      if (busy || !draft) return;
      busy = true; message = ''; error = false; render();
      try {
        const view = await api('/api/ai-config/import-env', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        draft = createDraft(view);
        message = '已从环境变量 / 旧配置导入并生效；如需调整请修改后再保存。';
        if (typeof toast === 'function') toast('已导入现有 AI 配置');
        if (typeof onSaved === 'function') onSaved();
      } catch (err) {
        message = err.message || '导入失败';
        error = true;
      }
      busy = false;
      await loadStatuses();
      render();
    }

    function onClick(event) {
      const button = event.target.closest && event.target.closest('[data-act]');
      if (!button || !draft) return;
      const act = button.dataset.act;
      if (act === 'add-relay') {
        draft.relays.push({ id: newId(), name: '', baseUrl: '', hasKey: false, apiKey: '', clearKey: false });
        render();
      } else if (act === 'delete-relay') {
        const id = button.dataset.relay;
        draft.relays = draft.relays.filter(r => r.id !== id);
        for (const svc of SERVICES) {
          const s = draft.services[svc.name];
          if (s.mode === 'relay' && s.relayId === id) { s.mode = 'env'; s.relayId = ''; }
        }
        render();
      } else if (act === 'save') {
        save();
      } else if (act === 'import-env') {
        importEnv();
      }
    }

    container.addEventListener('input', onInput);
    container.addEventListener('change', onInput);
    container.addEventListener('click', onClick);

    async function load() {
      if (busy) return;
      loading = true;
      if (!draft) render();
      try {
        const view = await api('/api/ai-config', { cache: 'no-store' });
        draft = createDraft(view);
        message = '';
        error = false;
        await loadStatuses();
        if (typeof onSaved === 'function' && draft.configured) onSaved();
      } catch (err) {
        message = err.message || '读取 AI 设置失败';
        error = true;
      }
      loading = false;
      render();
    }

    return { load };
  }

  return { create };
})();
