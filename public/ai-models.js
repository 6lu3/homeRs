'use strict';
// 设置 → AI 设置 → AI 创作模型：管理视频 / 图片模型白名单与参数。
// 只读写模型配置（不含任何密钥），保存后服务端立即重载 AI 创作模块。
window.AiModels = (() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const listValues = text => String(text || '').split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
  const joinList = arr => (Array.isArray(arr) ? arr.join(', ') : '');

  function create(container, { api, toast, confirmAction, onSaved } = {}) {
    let draft = null;
    let loading = false;
    let busy = false;
    let message = '';
    let error = false;

    function modelToDraft(m) {
      return {
        id: m.id || '',
        kind: m.kind === 'image' ? 'image' : 'video',
        family: m.family || '',
        label: m.label || '',
        enabled: m.enabled !== false,
        supportsImage: !!m.supportsImage,
        requiresImage: !!m.requiresImage,
        imageField: m.imageField || 'image',
        imageFormat: m.imageFormat === 'base64' ? 'base64' : 'data_url',
        imageAsArray: !!m.imageAsArray,
        maxPromptLength: m.maxPromptLength ?? 2000,
        durationsText: joinList(m.durations),
        resolutionsText: joinList(m.resolutions),
        defaultDuration: m.defaultDuration ?? 5,
        defaultResolution: m.defaultResolution || '',
        allowCustomDuration: !!m.allowCustomDuration,
        minDuration: m.minDuration ?? 2,
        maxDuration: m.maxDuration ?? 30,
        sizesText: joinList(m.sizes),
        defaultSize: m.defaultSize || '',
        imageEditMode: m.imageEditMode === 'multipart' ? 'multipart' : 'json',
      };
    }

    function viewToDraft(view) {
      return {
        source: (view && view.source) || 'default',
        canReset: !!(view && view.canReset),
        defaults: (view && view.defaults) || {},
        models: ((view && view.models) || []).map(modelToDraft),
      };
    }

    function newModel(kind) {
      const base = (draft && draft.defaults && draft.defaults[kind]) || {};
      return modelToDraft({ ...base, id: '', label: '', kind, enabled: true });
    }

    function sourceText() {
      if (draft.source === 'custom') return '当前使用网页保存的模型配置（data/ai-video-models.json）';
      if (draft.source === 'env') return '当前使用环境变量 AI_VIDEO_MODELS_FILE 指定的模型配置文件';
      return '当前使用仓库默认的模型配置（config/ai-video-models.json）';
    }

    const option = (value, label, current) =>
      `<option value="${esc(value)}"${String(current) === String(value) ? ' selected' : ''}>${esc(label)}</option>`;

    function selectOptions(values, current) {
      const list = values.slice();
      if (current !== '' && current !== undefined && current !== null && !list.map(String).includes(String(current))) list.push(String(current));
      if (!list.length) return '<option value="">（先填写可选值）</option>';
      return list.map(v => option(v, String(v), current)).join('');
    }

    function toInt(raw, label) {
      const text = String(raw ?? '').trim();
      if (!text) throw new Error(`${label}不能为空`);
      const n = Number(text);
      if (!Number.isInteger(n)) throw new Error(`${label}必须是整数`);
      return n;
    }

    function renderModel(m, idx) {
      const isImage = m.kind === 'image';
      const dis = busy ? ' disabled' : '';
      const common = `
        <div class="row">
          <label>模型 ID<input data-model="${idx}" data-field="id" value="${esc(m.id)}" placeholder="例如 kling-v3" autocomplete="off" spellcheck="false"${dis}></label>
          <label>显示名称<input data-model="${idx}" data-field="label" value="${esc(m.label)}" placeholder="例如 Kling v3" autocomplete="off"${dis}></label>
          <label>类型<select data-model="${idx}" data-field="kind"${dis}>
            ${option('video', '视频', m.kind)}${option('image', '图片', m.kind)}
          </select></label>
        </div>
        <div class="row">
          <label>系列（可选）<input data-model="${idx}" data-field="family" value="${esc(m.family)}" placeholder="留空按模型 ID 识别" autocomplete="off" spellcheck="false"${dis}></label>
          <label>提示词最大长度<input type="number" min="1" max="20000" step="1" data-model="${idx}" data-field="maxPromptLength" value="${esc(m.maxPromptLength)}"${dis}></label>
        </div>`;
      let main;
      if (isImage) {
        main = `
          <div class="row">
            <label>可选尺寸（逗号分隔）<input data-model="${idx}" data-field="sizesText" value="${esc(m.sizesText)}" placeholder="1024x1024, 1536x1024" autocomplete="off" spellcheck="false"${dis}></label>
            <label>默认尺寸<select data-model="${idx}" data-field="defaultSize"${dis}>${selectOptions(listValues(m.sizesText), m.defaultSize)}</select></label>
          </div>
          <div class="row">
            <label>图片编辑模式<select data-model="${idx}" data-field="imageEditMode"${dis}>
              ${option('json', 'json（/images/generations 附带 image 字段）', m.imageEditMode)}
              ${option('multipart', 'multipart（/images/edits）', m.imageEditMode)}
            </select></label>
          </div>`;
      } else {
        main = `
          <div class="row">
            <label>可选时长（秒，逗号分隔）<input data-model="${idx}" data-field="durationsText" value="${esc(m.durationsText)}" placeholder="3, 5, 10" autocomplete="off" spellcheck="false"${dis}></label>
            <label>可选分辨率（逗号分隔）<input data-model="${idx}" data-field="resolutionsText" value="${esc(m.resolutionsText)}" placeholder="720p, 1080p" autocomplete="off" spellcheck="false"${dis}></label>
          </div>
          <div class="row">
            <label>默认时长（秒）<select data-model="${idx}" data-field="defaultDuration"${dis}>${selectOptions(listValues(m.durationsText), m.defaultDuration)}</select></label>
            <label>默认分辨率<select data-model="${idx}" data-field="defaultResolution"${dis}>${selectOptions(listValues(m.resolutionsText), m.defaultResolution)}</select></label>
          </div>
          <div class="row">
            <label class="ai-check"><input type="checkbox" data-model="${idx}" data-field="allowCustomDuration"${m.allowCustomDuration ? ' checked' : ''}${dis}> 允许自定义时长</label>
            <label>最短时长（秒）<input type="number" min="1" max="120" step="1" data-model="${idx}" data-field="minDuration" value="${esc(m.minDuration)}"${dis}></label>
            <label>最长时长（秒）<input type="number" min="1" max="120" step="1" data-model="${idx}" data-field="maxDuration" value="${esc(m.maxDuration)}"${dis}></label>
          </div>`;
      }
      const advanced = `
        <details class="ai-extra">
          <summary>参考图与高级参数</summary>
          <div class="row">
            <label class="ai-check"><input type="checkbox" data-model="${idx}" data-field="supportsImage"${m.supportsImage ? ' checked' : ''}${dis}> 支持参考图 / 垫图</label>
            <label class="ai-check"><input type="checkbox" data-model="${idx}" data-field="requiresImage"${m.requiresImage ? ' checked' : ''}${!m.supportsImage || busy ? ' disabled' : ''}> 必须提供参考图</label>
            <label class="ai-check"><input type="checkbox" data-model="${idx}" data-field="imageAsArray"${m.imageAsArray ? ' checked' : ''}${dis}> 参考图字段使用数组</label>
          </div>
          <div class="row">
            <label>参考图字段名<input data-model="${idx}" data-field="imageField" value="${esc(m.imageField)}" placeholder="image" autocomplete="off" spellcheck="false"${dis}></label>
            <label>参考图编码<select data-model="${idx}" data-field="imageFormat"${dis}>
              ${option('data_url', 'data_url', m.imageFormat)}${option('base64', 'base64', m.imageFormat)}
            </select></label>
          </div>
          <p class="muted ai-model-tip">Kling 常用 image + base64；Vidu 常用 images + base64 数组；万相常用 image + data_url；图片模型垫图可选 json 或 multipart。</p>
        </details>`;
      return `<div class="ai-model-card${m.enabled ? '' : ' ai-model-off'}" data-model-box="${idx}">
        <div class="ai-model-head">
          <label class="ai-check"><input type="checkbox" data-model="${idx}" data-field="enabled"${m.enabled ? ' checked' : ''}${dis}> 启用</label>
          <strong>${esc(m.label || m.id || '新模型')}</strong>
          <span class="muted">${esc(m.id || '未填写 ID')}</span>
          <span class="ai-model-actions">
            <button type="button" class="btn small" data-act="move-up" data-model="${idx}"${idx === 0 || busy ? ' disabled' : ''} aria-label="上移">↑</button>
            <button type="button" class="btn small" data-act="move-down" data-model="${idx}"${idx === draft.models.length - 1 || busy ? ' disabled' : ''} aria-label="下移">↓</button>
            <button type="button" class="btn small danger" data-act="delete-model" data-model="${idx}"${dis}>删除</button>
          </span>
        </div>
        ${common}
        ${main}
        ${advanced}
      </div>`;
    }

    function render() {
      if (!draft) {
        container.innerHTML = `<p class="muted">${esc(message || (loading ? '正在读取模型配置…' : '暂时读不到模型配置'))}</p>`;
        return;
      }
      const html = [];
      html.push(`<p class="muted ai-intro">管理「AI 创作」可用的视频和图片模型及参数。只有勾选「启用」的模型才会出现在 AI 创作页，并会与中转站 /v1/models 返回的模型取交集；排在最前面的启用模型是默认模型，可用 ↑ ↓ 调整顺序。保存后立即生效，无需重启。${esc(sourceText())}。</p>`);
      html.push(`<div class="ai-model-toolbar">
        <button type="button" class="btn small" data-act="add-video"${busy ? ' disabled' : ''}>＋ 添加视频模型</button>
        <button type="button" class="btn small" data-act="add-image"${busy ? ' disabled' : ''}>＋ 添加图片模型</button>
      </div>`);
      if (!draft.models.length) html.push('<p class="muted">还没有模型。点上面的按钮添加，或恢复默认模型配置。</p>');
      html.push(draft.models.map(renderModel).join(''));
      html.push(`<div class="ai-actions">
        <button type="button" class="btn primary block" data-act="save-models"${busy ? ' disabled' : ''}>保存模型设置</button>
        ${draft.canReset ? `<button type="button" class="btn block danger" data-act="reset-models"${busy ? ' disabled' : ''}>恢复默认模型配置</button>` : ''}
        <p class="ai-msg${error ? ' err' : ' muted'}">${esc(message)}</p>
      </div>`);
      container.innerHTML = html.join('');
    }

    function buildPayload() {
      const models = draft.models.map((m, i) => {
        const name = m.id.trim() || `第 ${i + 1} 个模型`;
        const out = {
          id: m.id.trim(),
          kind: m.kind,
          family: m.family.trim(),
          label: m.label.trim() || m.id.trim(),
          enabled: !!m.enabled,
          supportsImage: !!m.supportsImage,
          requiresImage: !!m.supportsImage && !!m.requiresImage,
          imageField: m.imageField.trim() || 'image',
          imageFormat: m.imageFormat,
          imageAsArray: !!m.imageAsArray,
          maxPromptLength: toInt(m.maxPromptLength, `${name}的提示词最大长度`),
        };
        if (m.kind === 'image') {
          out.sizes = listValues(m.sizesText);
          out.defaultSize = m.defaultSize || out.sizes[0] || '';
          out.imageEditMode = m.imageEditMode;
        } else {
          out.durations = listValues(m.durationsText).map(v => {
            const n = Number(v);
            if (!Number.isInteger(n)) throw new Error(`${name}的可选时长必须是整数`);
            return n;
          });
          out.resolutions = listValues(m.resolutionsText);
          out.defaultDuration = toInt(m.defaultDuration, `${name}的默认时长`);
          out.defaultResolution = m.defaultResolution || out.resolutions[0] || '';
          out.allowCustomDuration = !!m.allowCustomDuration;
          out.minDuration = toInt(m.minDuration, `${name}的最短时长`);
          out.maxDuration = toInt(m.maxDuration, `${name}的最长时长`);
        }
        return out;
      });
      return { models };
    }

    async function save() {
      if (busy || !draft) return;
      let payload;
      try { payload = buildPayload(); }
      catch (err) { message = err.message; error = true; render(); return; }
      busy = true; message = ''; error = false; render();
      try {
        const view = await api('/api/ai-config/video-models', {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
        });
        draft = viewToDraft(view);
        message = '模型设置已保存，立即生效。';
        if (typeof toast === 'function') toast('AI 创作模型已保存');
        if (typeof onSaved === 'function') onSaved();
      } catch (err) {
        message = err.message || '保存模型设置失败';
        error = true;
      }
      busy = false;
      render();
    }

    async function reset() {
      if (busy || !draft || !draft.canReset) return;
      if (typeof confirmAction === 'function') {
        const ok = await confirmAction('恢复为仓库默认的模型配置？网页里保存的模型设置将被删除。', { title: '恢复默认模型', okText: '恢复默认', danger: true });
        if (!ok) return;
      }
      busy = true; message = ''; error = false; render();
      try {
        const view = await api('/api/ai-config/video-models/reset', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
        });
        draft = viewToDraft(view);
        message = '已恢复默认模型配置。';
        if (typeof toast === 'function') toast('已恢复默认模型配置');
        if (typeof onSaved === 'function') onSaved();
      } catch (err) {
        message = err.message || '恢复默认失败';
        error = true;
      }
      busy = false;
      render();
    }

    function onInput(event) {
      const el = event.target;
      if (!draft || !el.matches || !el.matches('input, select, textarea') || el.dataset.model === undefined) return;
      const m = draft.models[Number(el.dataset.model)];
      const field = el.dataset.field;
      if (!m || !field) return;
      if (el.type === 'checkbox') {
        m[field] = el.checked;
        if (field === 'supportsImage' && !el.checked) m.requiresImage = false;
        if (field === 'supportsImage' || field === 'enabled') { render(); return; }
        return;
      }
      m[field] = el.value;
      if (field === 'kind') {
        const base = (draft.defaults && draft.defaults[m.kind]) || {};
        if (m.kind === 'image') {
          if (!listValues(m.sizesText).length) { m.sizesText = joinList(base.sizes); m.defaultSize = base.defaultSize || ''; }
        } else if (!listValues(m.durationsText).length) {
          m.durationsText = joinList(base.durations);
          m.resolutionsText = joinList(base.resolutions);
          m.defaultDuration = base.defaultDuration ?? 5;
          m.defaultResolution = base.defaultResolution || '';
        }
        render();
        return;
      }
      if (event.type === 'change' && (field === 'durationsText' || field === 'resolutionsText' || field === 'sizesText')) {
        const vals = listValues(m[field]);
        if (field === 'sizesText') {
          if (!vals.includes(m.defaultSize)) m.defaultSize = vals[0] || '';
        } else if (field === 'durationsText') {
          if (!vals.map(String).includes(String(m.defaultDuration))) m.defaultDuration = vals[0] || '';
        } else if (!vals.includes(m.defaultResolution)) {
          m.defaultResolution = vals[0] || '';
        }
        render();
      }
    }

    function onClick(event) {
      const button = event.target.closest && event.target.closest('[data-act]');
      if (!button || !draft) return;
      const act = button.dataset.act;
      if (act === 'add-video' || act === 'add-image') {
        draft.models.push(newModel(act === 'add-image' ? 'image' : 'video'));
        render();
        const card = container.querySelector(`[data-model-box="${draft.models.length - 1}"]`);
        card?.querySelector('input[data-field="id"]')?.focus();
      } else if (act === 'delete-model') {
        draft.models.splice(Number(button.dataset.model), 1);
        render();
      } else if (act === 'move-up' || act === 'move-down') {
        const i = Number(button.dataset.model);
        const j = act === 'move-up' ? i - 1 : i + 1;
        if (j < 0 || j >= draft.models.length) return;
        const [item] = draft.models.splice(i, 1);
        draft.models.splice(j, 0, item);
        render();
      } else if (act === 'save-models') {
        save();
      } else if (act === 'reset-models') {
        reset();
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
        const view = await api('/api/ai-config/video-models', { cache: 'no-store' });
        draft = viewToDraft(view);
        message = '';
        error = false;
      } catch (err) {
        message = err.message || '读取模型配置失败';
        error = true;
      }
      loading = false;
      render();
    }

    return { load };
  }

  return { create };
})();
