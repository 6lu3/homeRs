'use strict';

window.ChatView = (() => {
  const STORAGE_KEY = 'inventory_chat_v1';
  const MAX_THREADS = 20;
  const MAX_SAVED_MESSAGES = 80;
  const STORAGE_LIMIT = 1200000;
  const DEFAULT_LIMITS = {
    maxMessages: 25, maxInputChars: 8000, maxContextChars: 48000,
    maxAttachments: 4, maxImageBytes: 4 * 1024 * 1024, maxTotalImageBytes: 8 * 1024 * 1024,
    maxFileChars: 12000, maxAttachmentTextChars: 24000,
  };
  const TEXT_FILE_RE = /\.(txt|md|markdown|csv|tsv|json|log|xml|ya?ml|ini|conf|cfg|js|mjs|cjs|ts|tsx|jsx|py|java|go|rs|c|h|cpp|cs|php|rb|sh|bash|zsh|sql|html?|css|scss|less|toml)$/i;
  const IMAGE_FILE_RE = /\.(png|jpe?g|webp|gif)$/i;

  function create(view, { api, onBack, onExpired, confirmDelete }) {
    const el = id => document.getElementById(id);
    const form = el('chat-form');
    const text = el('chat-text');
    const modelOpener = el('chat-model-open');
    const modelDialog = el('chat-model-dialog');
    const modelSearch = el('chat-model-search');
    const modelVendor = el('chat-model-vendor');
    const modelList = el('chat-model-list');
    const modelStatus = el('chat-model-status');
    const modelRefresh = el('chat-model-refresh');
    const addModelButton = el('chat-add-model');
    const feedback = el('chat-feedback');
    const history = el('chat-history');
    const sidebar = el('chat-sidebar');
    const drawer = el('chat-history-dialog');
    const scroll = el('chat-scroll');
    const messages = el('chat-messages');
    const sendButton = el('chat-send');
    const stopButton = el('chat-stop');
    const attachButton = el('chat-attach');
    const attachInput = el('chat-file');
    const attachBox = el('chat-attachments');

    const providerDialog = el('chat-provider-dialog');
    const providerExisting = el('chat-provider-existing');
    const providerName = el('chat-provider-name');
    const providerUrl = el('chat-provider-url');
    const providerKey = el('chat-provider-key');
    const providerFormat = el('chat-provider-format');
    const providerAuth = el('chat-provider-auth');
    const providerTimeout = el('chat-provider-timeout');
    const providerExact = el('chat-provider-exact');
    const providerStream = el('chat-provider-stream');
    const providerHeaders = el('chat-provider-headers');
    const providerExtra = el('chat-provider-extra');
    const providerMore = el('chat-provider-more');
    const providerError = el('chat-provider-error');
    const providerFetch = el('chat-provider-fetch');
    const providerSave = el('chat-provider-save');
    const providerDelete = el('chat-provider-delete');
    const providerConfirmDelete = el('chat-provider-confirm-delete');
    const importSearch = el('chat-import-search');
    const importList = el('chat-import-list');
    const importSelect = el('chat-import-select');
    const manualBox = el('chat-manual');
    const manualId = el('chat-manual-id');
    const manualLabel = el('chat-manual-label');
    const manualVendor = el('chat-manual-vendor');

    const stored = readSaved();
    let threads = stored.threads;
    let current = threads.find(thread => thread.id === stored.selected) || null;
    let preferredModel = stored.model;
    let selectedModelId = '';
    let limits = DEFAULT_LIMITS;
    let enabled = false;
    let configMessage = '';
    let modelChoices = [], autoModels = false, statusLoading = false;
    let request = null;
    let pendingAttachments = [], attachBusy = false;
    let visible = false, statusToken = 0, draftToken = 0;

    let providers = [];
    let providerReturnToModels = false;
    let editingProviderId = '';
    let providerBusy = false;
    const selectedModels = new Map();
    let previewRows = new Map();

    function sanitizeSavedAttachments(value) {
      if (!Array.isArray(value)) return [];
      return value.filter(item => item && (item.kind === 'image' || item.kind === 'file') && typeof item.name === 'string')
        .slice(0, DEFAULT_LIMITS.maxAttachments).map(item => {
          const name = item.name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120) || '附件';
          const mime = typeof item.mime === 'string' ? item.mime.slice(0, 120) : '';
          if (item.kind === 'image') {
            const dataUrl = typeof item.dataUrl === 'string' && /^data:image\/[a-z0-9.+-]+;base64,/i.test(item.dataUrl) ? item.dataUrl : '';
            return dataUrl ? { kind: 'image', name, mime: mime || 'image/jpeg', dataUrl } : { kind: 'image', name, mime: mime || 'image/jpeg' };
          }
          const text = typeof item.text === 'string' ? item.text.slice(0, DEFAULT_LIMITS.maxFileChars) : '';
          return text ? { kind: 'file', name, mime: mime || 'text/plain', text, ...(item.truncated ? { truncated: true } : {}) } : null;
        }).filter(Boolean);
    }

    function readSaved() {
      const initial = { threads: [], selected: '', model: '' };
      try {
        const data = JSON.parse(localStorage.getItem(STORAGE_KEY));
        if (!Array.isArray(data?.threads)) return initial;
        const threads = data.threads.filter(thread => typeof thread?.id === 'string' && Array.isArray(thread.messages))
          .slice(0, MAX_THREADS).map(thread => ({
            id: thread.id,
            messages: thread.messages.filter(message => ['user', 'assistant'].includes(message?.role)
              && ((typeof message.text === 'string' && message.text)
                || (Array.isArray(message.attachments) && message.attachments.length))).slice(-MAX_SAVED_MESSAGES)
              .map(message => {
                const attachments = sanitizeSavedAttachments(message.attachments);
                return {
                  role: message.role,
                  text: typeof message.text === 'string' ? message.text : '',
                  model: typeof message.model === 'string' ? message.model : '',
                  interrupted: Boolean(message.interrupted),
                  ...(attachments.length ? { attachments } : {}),
                };
              }),
          })).filter(thread => thread.messages.length);
        return { threads, selected: data.selected, model: typeof data.model === 'string' ? data.model : '' };
      } catch { return initial; }
    }

    function save() {
      try {
        const data = { threads: [], selected: current?.id, model: preferredModel };
        let length = 0;
        for (const thread of threads) {
          const recent = { id: thread.id, messages: thread.messages.slice(-MAX_SAVED_MESSAGES) };
          const size = JSON.stringify(recent).length;
          if (size + length > STORAGE_LIMIT) {
            const kept = [];
            let remaining = STORAGE_LIMIT - length;
            for (const message of recent.messages.slice().reverse()) {
              remaining -= JSON.stringify(message).length + 1;
              if (remaining < 0) break;
              kept.unshift(message);
            }
            if (kept.length) data.threads.push({ id: thread.id, messages: kept });
            break;
          }
          data.threads.push(recent);
          length += size;
        }
        localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
      } catch { /* 私密浏览或存储空间不足时，当前页面仍可对话。 */ }
    }

    function label(thread) {
      const first = thread.messages.find(message => message.role === 'user');
      return ((first?.text || first?.attachments?.[0]?.name || '对话').trim().replace(/\s+/g, ' ').slice(0, 80)) || '对话';
    }

    function addIcon(button, symbol) {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      const use = document.createElementNS(svg.namespaceURI, 'use');
      svg.setAttribute('class', 'ico');
      svg.setAttribute('aria-hidden', 'true');
      use.setAttribute('href', '#' + symbol);
      svg.append(use);
      button.append(svg);
    }

    function historyUi() {
      history.replaceChildren();
      if (!threads.length) {
        const empty = document.createElement('p');
        empty.className = 'chat-history-empty';
        empty.textContent = '暂无对话';
        history.append(empty);
        return;
      }
      for (const thread of threads) {
        const row = document.createElement('div');
        row.className = 'chat-thread-row';
        row.classList.toggle('active', thread === current);
        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'chat-thread';
        open.dataset.thread = thread.id;
        open.textContent = label(thread);
        if (thread === current) open.setAttribute('aria-current', 'true');
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'chat-icon chat-thread-delete';
        remove.dataset.deleteThread = thread.id;
        remove.setAttribute('aria-label', '删除对话：' + label(thread));
        addIcon(remove, 'i-trash');
        row.append(open, remove);
        history.append(row);
      }
    }

    function setFeedback(message = '', error = false) {
      feedback.textContent = message;
      feedback.dataset.error = String(error);
    }

    function showAvailability() {
      setFeedback(configMessage, !enabled && Boolean(configMessage));
    }

    function selectedOption() {
      return modelChoices.find(option => option.id === selectedModelId) || null;
    }

    function modelAttribution(option) {
      return [option.vendor, option.label, option.provider].filter(Boolean).join(' · ');
    }

    function populateVendors() {
      const currentValue = modelVendor.value;
      const names = [...new Set(modelChoices.map(option => option.vendor || '未标注'))]
        .sort((a, b) => a.localeCompare(b, 'zh-CN'));
      modelVendor.replaceChildren(new Option('全部厂商', ''));
      for (const name of names) modelVendor.add(new Option(name, name));
      modelVendor.value = names.includes(currentValue) ? currentValue : '';
    }

    function drawModelPicker() {
      const chosen = selectedOption();
      const selectedLabel = chosen ? modelAttribution(chosen) : statusLoading ? '正在读取…' : '选择模型';
      modelOpener.setAttribute('aria-label', '选择回答模型：' + selectedLabel);
      modelOpener.title = selectedLabel;
      el('chat-selected-model').textContent = selectedLabel;
      modelRefresh.classList.toggle('hidden', !autoModels);
      modelRefresh.disabled = statusLoading;
      modelRefresh.textContent = statusLoading ? '正在刷新…' : '刷新模型';
      if (!modelDialog.open) return;
      const query = modelSearch.value.trim().toLocaleLowerCase();
      const vendor = modelVendor.value;
      const matches = modelChoices.filter(option => {
        if (vendor && (option.vendor || '未标注') !== vendor) return false;
        if (!query) return true;
        return [option.label, option.id, option.provider, option.vendor]
          .some(value => String(value || '').toLocaleLowerCase().includes(query));
      });
      const detail = statusLoading ? '正在获取模型…' : configMessage;
      const count = autoModels ? `共 ${modelChoices.length} 个模型` : '';
      const resultCount = query || vendor ? `找到 ${matches.length} 个模型` : count;
      modelStatus.textContent = [detail, resultCount].filter(Boolean).join(' · ');
      modelStatus.dataset.error = String(!statusLoading && Boolean(configMessage) && !enabled);
      if (modelStatus.textContent === '' && !matches.length) {
        modelStatus.textContent = modelChoices.length ? '没有符合条件的模型' : '暂无可用模型';
      }
      const focused = modelList.contains(document.activeElement) ? document.activeElement.dataset.model : null;
      const buttons = document.createDocumentFragment();
      for (const option of matches) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'chat-model-option';
        button.dataset.model = option.id;
        button.setAttribute('aria-pressed', String(selectedModelId === option.id));
        const main = document.createElement('span');
        main.className = 'chat-model-option-main';
        const name = document.createElement('span');
        name.className = 'chat-model-option-name';
        name.textContent = option.label;
        const meta = document.createElement('span');
        meta.className = 'chat-model-option-meta';
        meta.textContent = [option.vendor, option.provider].filter(Boolean).join(' · ');
        main.append(name, meta);
        button.append(main);
        if (selectedModelId === option.id) {
          const selected = document.createElement('span');
          selected.className = 'chat-model-current';
          selected.textContent = '当前';
          button.append(selected);
        }
        buttons.append(button);
      }
      modelList.replaceChildren(buttons);
      if (focused !== null) {
        const match = Array.from(modelList.children).find(button => button.dataset.model === focused);
        (match || modelSearch).focus();
      }
    }

    function openModelDialog() {
      populateVendors();
      modelSearch.value = '';
      modelVendor.value = '';
      if (!modelDialog.open) modelDialog.showModal();
      drawModelPicker();
      modelSearch.focus();
    }

    function updateComposer() {
      sendButton.disabled = !enabled || Boolean(request) || (!text.value.trim() && !pendingAttachments.length) || !selectedModelId;
      sendButton.classList.toggle('hidden', Boolean(request));
      stopButton.classList.toggle('hidden', !request);
      attachButton.disabled = Boolean(request) || attachBusy;
      text.style.height = 'auto';
      if (text.scrollHeight) text.style.height = text.scrollHeight + 'px';
    }

    function attachIcon(symbol) {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('class', 'ico');
      svg.setAttribute('aria-hidden', 'true');
      const use = document.createElementNS(svg.namespaceURI, 'use');
      use.setAttribute('href', '#' + symbol);
      svg.append(use);
      return svg;
    }

    function isImageFile(file) {
      return /^image\/(png|jpeg|webp|gif)$/i.test(file.type || '') || IMAGE_FILE_RE.test(file.name || '');
    }

    function isTextFile(file) {
      const type = file.type || '';
      return /^text\//i.test(type) || /^application\/(json|xml|javascript|x-yaml|yaml)$/i.test(type) || TEXT_FILE_RE.test(file.name || '');
    }

    function compressImage(file) {
      return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => {
          try {
            const width = img.naturalWidth, height = img.naturalHeight;
            if (!width || !height) throw new Error('empty image');
            const scale = Math.min(1, 1280 / Math.max(width, height), Math.sqrt(1.5e6 / (width * height)));
            const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
            const canvas = document.createElement('canvas');
            canvas.width = w; canvas.height = h;
            const ctx = canvas.getContext('2d');
            if (!ctx) throw new Error('canvas unavailable');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, w, h);
            ctx.drawImage(img, 0, 0, w, h);
            let out = canvas.toDataURL('image/jpeg', 0.82);
            if (out.length > 1.2e6) out = canvas.toDataURL('image/jpeg', 0.62);
            resolve(out);
          } catch (error) { reject(error); }
          finally { URL.revokeObjectURL(url); }
        };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('decode failed')); };
        img.src = url;
      });
    }

    function renderPendingAttachments() {
      attachBox.replaceChildren();
      attachBox.hidden = !pendingAttachments.length;
      for (const item of pendingAttachments) {
        const chip = document.createElement('div');
        chip.className = 'chat-attach-chip';
        if (item.kind === 'image' && item.dataUrl) {
          const img = document.createElement('img');
          img.src = item.dataUrl;
          img.alt = item.name;
          chip.append(img);
        } else {
          chip.append(attachIcon(item.kind === 'image' ? 'i-image' : 'i-file-text'));
        }
        const name = document.createElement('span');
        name.className = 'chat-attach-name';
        name.textContent = item.name;
        chip.append(name);
        if (item.kind === 'file' && item.truncated) {
          const meta = document.createElement('span');
          meta.className = 'chat-attach-meta';
          meta.textContent = '已截断';
          chip.append(meta);
        }
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'chat-attach-remove';
        remove.title = '移除 ' + item.name;
        remove.setAttribute('aria-label', remove.title);
        remove.append(attachIcon('i-x'));
        remove.addEventListener('click', () => {
          pendingAttachments = pendingAttachments.filter(entry => entry !== item);
          renderPendingAttachments();
          updateComposer();
          text.focus();
        });
        chip.append(remove);
        attachBox.append(chip);
      }
    }

    function renderMessageAttachments(attachments) {
      const box = document.createElement('div');
      box.className = 'chat-attachments message-attachments';
      for (const item of attachments) {
        if (item.kind === 'image' && item.dataUrl) {
          const img = document.createElement('img');
          img.className = 'chat-attach-preview';
          img.src = item.dataUrl;
          img.alt = item.name || '图片';
          img.loading = 'lazy';
          box.append(img);
        } else {
          const chip = document.createElement('span');
          chip.className = 'chat-attach-chip';
          chip.append(attachIcon(item.kind === 'image' ? 'i-image' : 'i-file-text'));
          const name = document.createElement('span');
          name.className = 'chat-attach-name';
          name.textContent = item.name || '附件';
          chip.append(name);
          box.append(chip);
        }
      }
      return box;
    }

    async function addFiles(fileList) {
      const files = Array.from(fileList || []);
      if (!files.length || attachBusy) return;
      attachBusy = true;
      updateComposer();
      let problem = '';
      try {
        for (const file of files) {
          if (pendingAttachments.length >= limits.maxAttachments) {
            problem = `每条消息最多添加 ${limits.maxAttachments} 个附件`;
            break;
          }
          const name = (file.name || '附件').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120) || '附件';
          if (isImageFile(file)) {
            if (file.size > 30 * 1024 * 1024) { problem = `图片 ${name} 超过 30MB，无法添加`; continue; }
            try {
              const dataUrl = await compressImage(file);
              const bytes = Math.floor((dataUrl.length - dataUrl.indexOf(',') - 1) * 3 / 4);
              if (bytes > limits.maxImageBytes) { problem = `图片 ${name} 压缩后仍超过大小限制`; continue; }
              pendingAttachments.push({ id: Date.now() + '-' + Math.random().toString(36).slice(2), kind: 'image', name, mime: 'image/jpeg', size: bytes, dataUrl });
            } catch { problem = `图片 ${name} 无法读取`; }
            continue;
          }
          if (isTextFile(file)) {
            const used = pendingAttachments.reduce((sum, item) => sum + (item.kind === 'file' ? item.text.length : 0), 0);
            let content;
            try { content = await file.text(); } catch { problem = `文件 ${name} 无法读取`; continue; }
            content = content.replace(/\u0000/g, '');
            if (!content.trim()) { problem = `文件 ${name} 是空的`; continue; }
            let truncated = false;
            if (content.length > limits.maxFileChars) { content = content.slice(0, limits.maxFileChars); truncated = true; }
            if (used + content.length > limits.maxAttachmentTextChars) { problem = `文本文件合计不能超过 ${limits.maxAttachmentTextChars} 字`; continue; }
            pendingAttachments.push({ id: Date.now() + '-' + Math.random().toString(36).slice(2), kind: 'file', name, mime: file.type || 'text/plain', size: file.size, text: content, truncated });
            continue;
          }
          problem = `仅支持图片或文本文件：${name}`;
        }
      } finally {
        attachBusy = false;
        renderPendingAttachments();
        updateComposer();
        if (problem) setFeedback(problem, true);
      }
    }

    async function loadStatus(refresh = false) {
      if (refresh && statusLoading) return;
      const token = ++statusToken;
      statusLoading = true;
      drawModelPicker();
      try {
        const status = await api('/api/chat/status' + (refresh ? '?refresh=1' : ''));
        if (token !== statusToken || !visible) return;
        limits = { ...DEFAULT_LIMITS, ...status.limits };
        text.maxLength = limits.maxInputChars;
        autoModels = Boolean(status.autoModels);
        const models = (status.models || []).filter(option => option && typeof option.id === 'string' && option.id);
        modelChoices = models;
        const previous = selectedModelId;
        const desired = preferredModel || previous;
        enabled = Boolean(status.enabled && models.length);
        configMessage = enabled ? status.warning || ''
          : [status.problem, '也可以点「＋ 添加模型」在网页中导入模型。'].filter(Boolean).join('；');
        const has = id => Boolean(id) && models.some(option => option.id === id);
        if (enabled) {
          selectedModelId = has(desired) ? desired
            : has(previous) ? previous
            : has(status.defaultModel) ? status.defaultModel : models[0].id;
          if (desired && desired !== selectedModelId) {
            preferredModel = selectedModelId;
            save();
            const fallback = selectedOption();
            configMessage = [configMessage, '原选模型已不可用，已切换为 ' + (fallback ? fallback.label : selectedModelId)]
              .filter(Boolean).join(' · ');
          }
        } else {
          selectedModelId = '';
        }
        populateVendors();
      } catch (error) {
        if (token !== statusToken || !visible) return;
        if (autoModels && modelChoices.length) {
          configMessage = '刷新失败，仍可使用上次获取的模型。';
        } else {
          enabled = false;
          modelChoices = [];
          selectedModelId = '';
          populateVendors();
          configMessage = error.message || '暂时无法读取问答模型';
        }
      } finally {
        if (token === statusToken && visible) {
          statusLoading = false;
          drawModelPicker();
          if (!request) showAvailability();
          updateComposer();
        }
      }
    }

    // ---------- 模型服务导入 ----------
    function showProviderError(message) {
      providerError.textContent = message;
      providerError.dataset.error = 'true';
    }

    function clearProviderError() {
      providerError.textContent = '';
      delete providerError.dataset.error;
    }

    function updateProviderBusy() {
      providerFetch.disabled = providerBusy;
      providerSave.disabled = providerBusy;
    }

    function updateProviderSaveCount() {
      providerSave.textContent = selectedModels.size ? `保存 ${selectedModels.size} 个模型` : '保存模型';
    }

    function populateProviderSelect() {
      const currentId = editingProviderId;
      providerExisting.replaceChildren(new Option('新建服务', ''));
      for (const provider of providers) providerExisting.add(new Option(provider.name, provider.id));
      providerExisting.value = providers.some(provider => provider.id === currentId) ? currentId : '';
    }

    function resetManualForm() {
      manualId.value = '';
      manualId.readOnly = false;
      manualLabel.value = '';
      manualVendor.value = '';
      el('chat-manual-title').textContent = '手动添加模型';
      el('chat-manual-add').textContent = '添加到列表';
    }

    function showManual() {
      manualBox.classList.remove('hidden');
    }

    function hideManual() {
      manualBox.classList.add('hidden');
      resetManualForm();
    }

    function hideDeleteConfirm() {
      providerConfirmDelete.classList.add('hidden');
    }

    function resetProviderForm() {
      editingProviderId = '';
      selectedModels.clear();
      previewRows = new Map();
      providerExisting.value = '';
      providerName.value = '';
      providerUrl.value = '';
      providerKey.value = '';
      providerKey.placeholder = '只保存在服务器，不会显示在网页';
      providerFormat.value = 'openai';
      providerAuth.value = '';
      providerTimeout.value = '';
      providerExact.checked = false;
      providerStream.checked = true;
      providerHeaders.value = '';
      providerHeaders.placeholder = '{"X-Client":"home"}';
      providerExtra.value = '';
      providerExtra.placeholder = '{"temperature":0.3}';
      providerMore.open = false;
      importSearch.value = '';
      hideManual();
      hideDeleteConfirm();
      providerDelete.classList.add('hidden');
      clearProviderError();
      el('chat-provider-title').textContent = '导入模型服务';
      renderImportList();
    }

    function fillProviderForm(provider) {
      editingProviderId = provider.id;
      selectedModels.clear();
      previewRows = new Map();
      providerName.value = provider.name || '';
      providerUrl.value = provider.url || '';
      providerKey.value = '';
      providerKey.placeholder = '留空表示继续使用已保存的 Key';
      providerFormat.value = provider.format || 'openai';
      providerAuth.value = provider.auth || '';
      providerTimeout.value = provider.timeoutSec == null ? '' : String(provider.timeoutSec);
      providerExact.checked = Boolean(provider.exact);
      providerStream.checked = provider.stream !== false;
      providerHeaders.value = '';
      providerHeaders.placeholder = provider.hasHeaders
        ? '已保存额外请求头；留空保持不变，输入 {} 清除' : '{"X-Client":"home"}';
      providerExtra.value = '';
      providerExtra.placeholder = provider.hasExtra
        ? '已保存额外参数；留空保持不变，输入 {} 清除' : '{"temperature":0.3}';
      providerMore.open = false;
      importSearch.value = '';
      hideManual();
      hideDeleteConfirm();
      providerDelete.classList.remove('hidden');
      clearProviderError();
      for (const row of provider.models || []) {
        if (!row || typeof row.model !== 'string' || !row.model) continue;
        const item = { model: row.model, label: row.label || row.model, vendor: row.vendor || '未标注' };
        selectedModels.set(item.model, item);
        previewRows.set(item.model, item);
      }
      el('chat-provider-title').textContent = '编辑模型服务';
      renderImportList();
    }

    function filterRows() {
      const query = importSearch.value.trim().toLocaleLowerCase();
      return [...previewRows.values()].filter(row => !query
        || [row.model, row.label, row.vendor].some(value => String(value || '').toLocaleLowerCase().includes(query)));
    }

    function updateImportTools() {
      const rows = filterRows();
      const allSelected = rows.length > 0 && rows.every(row => selectedModels.has(row.model));
      importSelect.textContent = allSelected ? '取消全选' : '全选';
      importSelect.disabled = !rows.length;
      updateProviderSaveCount();
    }

    function renderImportList() {
      const rows = filterRows();
      const fragment = document.createDocumentFragment();
      for (const row of rows) {
        const item = document.createElement('div');
        item.className = 'chat-import-row';
        const main = document.createElement('label');
        main.className = 'chat-import-main';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.dataset.check = row.model;
        box.checked = selectedModels.has(row.model);
        const info = document.createElement('span');
        info.className = 'chat-import-info';
        const name = document.createElement('span');
        name.className = 'chat-import-name';
        name.textContent = row.label;
        const meta = document.createElement('span');
        meta.className = 'chat-import-meta';
        meta.textContent = [row.model !== row.label ? row.model : '', row.vendor].filter(Boolean).join(' · ');
        info.append(name, meta);
        main.append(box, info);
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'chat-import-edit';
        edit.dataset.editModel = row.model;
        edit.textContent = '编辑';
        edit.setAttribute('aria-label', '编辑模型 ' + row.label);
        item.append(main, edit);
        fragment.append(item);
      }
      if (!rows.length) {
        const empty = document.createElement('p');
        empty.className = 'chat-import-empty';
        empty.textContent = previewRows.size ? '没有符合条件的模型' : '获取模型后在这里勾选，或手动添加模型';
        fragment.append(empty);
      }
      importList.replaceChildren(fragment);
      updateImportTools();
    }

    function parseObjectField(value, fieldLabel, keepEmpty) {
      const raw = value.trim();
      if (!raw) return keepEmpty ? undefined : {};
      let parsed;
      try { parsed = JSON.parse(raw); }
      catch { throw new Error(fieldLabel + '须为 JSON 对象'); }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(fieldLabel + '须为 JSON 对象');
      }
      return parsed;
    }

    function buildProviderBody() {
      const editing = providers.find(provider => provider.id === editingProviderId) || null;
      const body = {
        name: providerName.value.trim(),
        url: providerUrl.value.trim(),
        key: providerKey.value.trim(),
        format: providerFormat.value,
        auth: providerAuth.value,
        exact: providerExact.checked,
        stream: providerStream.checked,
      };
      const timeoutRaw = providerTimeout.value.trim();
      if (!timeoutRaw) {
        body.timeoutSec = null;
      } else {
        const timeoutSec = Number(timeoutRaw);
        if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 300) {
          throw new Error('超时须为 1 到 300 秒的整数');
        }
        body.timeoutSec = timeoutSec;
      }
      const headers = parseObjectField(providerHeaders.value, '额外请求头', Boolean(editing?.hasHeaders));
      if (headers !== undefined) body.headers = headers;
      const extra = parseObjectField(providerExtra.value, '额外请求参数', Boolean(editing?.hasExtra));
      if (extra !== undefined) body.extra = extra;
      return body;
    }

    function applyPreview(models) {
      const next = new Map();
      for (const item of models) {
        const id = typeof item?.model === 'string' ? item.model : '';
        if (!id) continue;
        const fetched = { model: id, label: item.label || id, vendor: item.vendor || '未标注' };
        const chosen = selectedModels.get(id);
        const row = chosen ? { ...fetched, label: chosen.label, vendor: chosen.vendor } : fetched;
        next.set(id, row);
        if (chosen) selectedModels.set(id, row);
      }
      for (const [id, row] of selectedModels) if (!next.has(id)) next.set(id, row);
      previewRows = next;
      renderImportList();
    }

    async function fetchModels() {
      if (providerBusy) return;
      clearProviderError();
      let body;
      try { body = buildProviderBody(); }
      catch (error) { showProviderError(error.message); return; }
      if (editingProviderId) body.id = editingProviderId;
      providerBusy = true;
      updateProviderBusy();
      try {
        const data = await api('/api/chat/providers/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        applyPreview(Array.isArray(data?.models) ? data.models : []);
      } catch (error) {
        showProviderError(error.message || '获取模型失败，请稍后再试');
      } finally {
        providerBusy = false;
        updateProviderBusy();
      }
    }

    async function loadProviders() {
      try {
        const data = await api('/api/chat/providers');
        providers = Array.isArray(data?.providers) ? data.providers : [];
      } catch { /* 读取失败时保留已有列表 */ }
      populateProviderSelect();
    }

    function openProviderDialog(returnToModels) {
      providerReturnToModels = returnToModels;
      if (modelDialog.open) modelDialog.close();
      resetProviderForm();
      populateProviderSelect();
      if (!providerDialog.open) providerDialog.showModal();
      providerName.focus();
      loadProviders();
    }

    function closeProviderDialog() {
      if (providerDialog.open) providerDialog.close();
      if (providerReturnToModels) {
        providerReturnToModels = false;
        openModelDialog();
      }
    }

    async function saveProvider() {
      if (providerBusy) return;
      clearProviderError();
      if (!selectedModels.size) {
        showProviderError('请先获取并勾选模型，或手动添加模型');
        return;
      }
      let body;
      try { body = buildProviderBody(); }
      catch (error) { showProviderError(error.message); return; }
      body.models = [...selectedModels.values()].map(({ model, label, vendor }) => ({ model, label, vendor }));
      const editing = editingProviderId;
      providerBusy = true;
      updateProviderBusy();
      try {
        await api(editing ? '/api/chat/providers/' + encodeURIComponent(editing) : '/api/chat/providers', {
          method: editing ? 'PUT' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        providerKey.value = '';
        providerHeaders.value = '';
        providerExtra.value = '';
        resetProviderForm();
        if (providerDialog.open) providerDialog.close();
        await loadProviders();
        await loadStatus();
        openModelDialog();
      } catch (error) {
        showProviderError(error.message || '保存模型失败，请稍后再试');
      } finally {
        providerBusy = false;
        updateProviderBusy();
      }
    }

    async function deleteProvider() {
      if (!editingProviderId || providerBusy) return;
      clearProviderError();
      providerBusy = true;
      updateProviderBusy();
      try {
        await api('/api/chat/providers/' + encodeURIComponent(editingProviderId), {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
        });
        resetProviderForm();
        if (providerDialog.open) providerDialog.close();
        await loadProviders();
        await loadStatus();
        openModelDialog();
      } catch (error) {
        showProviderError(error.message || '删除服务失败，请稍后再试');
        hideDeleteConfirm();
        if (editingProviderId) providerDelete.classList.remove('hidden');
      } finally {
        providerBusy = false;
        updateProviderBusy();
      }
    }

    function addManualModel() {
      const id = manualId.value.trim();
      if (!id) {
        showProviderError('请填写模型 ID');
        manualId.focus();
        return;
      }
      const cleanText = value => !/[\x00-\x1f\x7f]/.test(value);
      const name = manualLabel.value.trim() || id;
      const vendor = manualVendor.value.trim()
        || previewRows.get(id)?.vendor || selectedModels.get(id)?.vendor || '未标注';
      if (id.length > 1024 || name.length > 1024 || vendor.length > 60 || !cleanText(id + name + vendor)) {
        showProviderError('模型 ID 或显示名称过长，厂商最多 60 字');
        return;
      }
      const row = { model: id, label: name, vendor };
      previewRows.set(id, row);
      selectedModels.set(id, row);
      clearProviderError();
      resetManualForm();
      renderImportList();
    }

    function editImportModel(id) {
      const row = previewRows.get(id) || selectedModels.get(id);
      if (!row) return;
      showManual();
      manualId.value = row.model;
      manualId.readOnly = true;
      manualLabel.value = row.label || '';
      manualVendor.value = row.vendor && row.vendor !== '未标注' ? row.vendor : '';
      el('chat-manual-title').textContent = '编辑模型 ' + row.model;
      el('chat-manual-add').textContent = '更新模型';
      manualLabel.focus();
    }

    function goToBottom() { scroll.scrollTop = scroll.scrollHeight; }
    function nearBottom() { return scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 90; }

    function makeMessage(message, pending = false) {
      const row = document.createElement('article');
      row.className = 'chat-message ' + message.role;
      row.setAttribute('aria-label', message.role === 'user' ? '你的问题' : 'AI 回答');
      const answer = document.createElement('div');
      answer.className = 'chat-answer';
      answer.dir = 'auto';
      if (message.role === 'assistant') {
        const title = document.createElement('p');
        title.className = 'chat-model-name';
        title.textContent = message.model || 'AI';
        row.append(title);
      }
      row.append(answer);
      if (message.role === 'user' || pending) {
        answer.classList.toggle('streaming', pending);
        answer.textContent = message.text || '';
        if (message.role === 'user' && Array.isArray(message.attachments) && message.attachments.length) {
          answer.classList.add('has-attachments');
          answer.append(renderMessageAttachments(message.attachments));
        }
      } else {
        finishMessage(row, answer, message);
      }
      return { row, answer };
    }

    function finishMessage(row, answer, message) {
      answer.classList.remove('streaming');
      answer.replaceChildren(ChatMarkdown.render(document, message.text));
      const tools = document.createElement('div');
      tools.className = 'chat-reply-tools';
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'chat-icon';
      copy.title = '复制回答';
      copy.setAttribute('aria-label', copy.title);
      addIcon(copy, 'i-copy');
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(message.text);
          if (!request) setFeedback('已复制回答');
        } catch {
          const range = document.createRange();
          range.selectNodeContents(answer);
          const selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          if (!request) setFeedback('已选中回答，可手动复制');
        }
      });
      tools.append(copy);
      if (message.interrupted) {
        const stopped = document.createElement('span');
        stopped.textContent = '生成中断';
        tools.append(stopped);
      }
      row.append(tools);
    }

    function renderMessages() {
      messages.replaceChildren();
      showEmpty(!current?.messages.length);
      for (const message of current?.messages || []) messages.append(makeMessage(message).row);
      goToBottom();
    }

    function showEmpty(empty) {
      el('chat-empty').classList.toggle('hidden', !empty);
      scroll.parentElement.classList.toggle('is-empty', empty);
    }

    function showThread(thread) {
      stop(false);
      draftToken++;
      current = thread;
      text.value = '';
      pendingAttachments = [];
      renderPendingAttachments();
      renderMessages();
      historyUi();
      showAvailability();
      updateComposer();
      save();
    }

    function closeDrawer() {
      if (drawer.open) drawer.close();
      if (sidebar.parentElement === drawer) view.prepend(sidebar);
    }

    function openDrawer() {
      if (drawer.open) return;
      drawer.append(sidebar);
      drawer.showModal();
      el('chat-new').focus();
    }

    function contextFor(thread) {
      const answer = [];
      let chars = 0, fileChars = 0, imageBytes = 0;
      for (const msg of thread.messages.slice(-limits.maxMessages).reverse()) {
        const attachments = (Array.isArray(msg.attachments) ? msg.attachments : [])
          .filter(item => item.kind === 'file'
            ? typeof item.text === 'string' && item.text
            : typeof item.dataUrl === 'string' && item.dataUrl)
          .slice(0, limits.maxAttachments);
        const fileLen = attachments.reduce((sum, item) => sum + (item.kind === 'file' ? item.text.length : 0), 0);
        const imageSize = attachments.reduce((sum, item) => sum + (item.kind === 'image'
          ? Math.floor((item.dataUrl.length - item.dataUrl.indexOf(',') - 1) * 3 / 4) : 0), 0);
        const msgChars = msg.text.length + fileLen;
        if (chars + msgChars > limits.maxContextChars) break;
        if (fileChars + fileLen > limits.maxAttachmentTextChars || imageBytes + imageSize > limits.maxTotalImageBytes) break;
        const entry = { role: msg.role, content: msg.text };
        if (attachments.length) {
          entry.attachments = attachments.map(item => item.kind === 'image'
            ? { kind: 'image', name: item.name, mime: item.mime || 'image/jpeg', dataUrl: item.dataUrl }
            : { kind: 'file', name: item.name, mime: item.mime || 'text/plain', text: item.text });
        }
        answer.unshift(entry);
        chars += msgChars;
        fileChars += fileLen;
        imageBytes += imageSize;
      }
      if (answer[0]?.role === 'assistant') answer.shift();
      return answer;
    }

    async function readReply(response, active) {
      if (!response.body) throw new Error('浏览器无法读取流式回答');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '', doneEvent = false;
      function consume(line) {
        if (!line.trim() || request !== active) return;
        let event;
        try { event = JSON.parse(line); }
        catch { throw new Error('回答格式异常，请重试'); }
        if (event.type === 'error') throw new Error(event.message || '回答生成失败');
        if (event.type === 'done') { doneEvent = true; return; }
        if (event.type !== 'delta' || typeof event.text !== 'string' || doneEvent) return;
        const follow = nearBottom();
        active.message.text += event.text;
        active.answer.textContent = active.message.text;
        if (follow) goToBottom();
      }
      try {
        while (request === active && !doneEvent) {
          const chunk = await reader.read();
          buffer += decoder.decode(chunk.value, { stream: !chunk.done });
          const lines = buffer.split('\n');
          buffer = lines.pop();
          for (const line of lines) consume(line);
          if (chunk.done) { consume(buffer); break; }
        }
        if (request === active && (!doneEvent || !active.message.text.trim())) throw new Error('回答未完整返回，请重试');
      } finally {
        try { await reader.cancel(); } catch { /* 请求已关闭 */ }
        reader.releaseLock();
      }
    }

    function finish(active, error = false, feedbackText = '') {
      if (request !== active) return;
      request = null;
      const follow = nearBottom();
      if (active.message.text.trim()) {
        active.message.interrupted = error;
        active.thread.messages.push(active.message);
        finishMessage(active.row, active.answer, active.message);
      } else {
        active.row.remove();
      }
      setFeedback(feedbackText, error && Boolean(feedbackText));
      updateComposer();
      save();
      if (follow) goToBottom();
    }

    function stop(notify = true) {
      if (!request) return;
      const active = request;
      active.controller.abort();
      finish(active, true, notify ? '已停止生成' : '');
    }

    async function submit() {
      const prompt = text.value.trim();
      if (!enabled || request || (!prompt && !pendingAttachments.length) || !selectedModelId) return;
      if (prompt.length > limits.maxInputChars) {
        setFeedback(`问题请控制在 ${limits.maxInputChars} 字以内`, true);
        return;
      }
      if (!current) current = { id: window.crypto.randomUUID?.() || Date.now() + '-' + Math.random().toString(36).slice(2), messages: [] };
      const thread = current;
      const attachments = pendingAttachments.map(item => item.kind === 'image'
        ? { kind: 'image', name: item.name, mime: item.mime, dataUrl: item.dataUrl }
        : { kind: 'file', name: item.name, mime: item.mime, text: item.text, ...(item.truncated ? { truncated: true } : {}) });
      const question = { role: 'user', text: prompt, ...(attachments.length ? { attachments } : {}) };
      const selected = selectedModelId;
      const chosen = selectedOption();
      thread.messages.push(question);
      if (thread.messages.length >= MAX_SAVED_MESSAGES) thread.messages.splice(0, thread.messages.length - MAX_SAVED_MESSAGES + 1);
      threads = [thread, ...threads.filter(item => item !== thread)].slice(0, MAX_THREADS);
      const body = { model: selected, messages: contextFor(thread) };
      const message = { role: 'assistant', text: '', model: chosen ? modelAttribution(chosen) : '' };
      const pending = makeMessage(message, true);
      const active = { ...pending, thread, message, controller: new AbortController() };
      request = active;
      draftToken++;
      text.value = '';
      pendingAttachments = [];
      renderPendingAttachments();
      showEmpty(false);
      messages.append(makeMessage(question).row, active.row);
      goToBottom();
      historyUi();
      save();
      setFeedback('正在生成…');
      updateComposer();
      try {
        const response = await fetch('/api/chat/respond', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body), signal: active.controller.signal,
        });
        if (request !== active) return;
        if (response.status === 401) { onExpired(); return; }
        if (!response.ok) {
          const problem = await response.json().catch(() => null);
          throw new Error(problem?.error || '答复请求失败，请重试');
        }
        await readReply(response, active);
        finish(active);
      } catch (error) {
        finish(active, true, error.message || '答复请求失败，请重试');
      }
    }

    form.addEventListener('submit', event => { event.preventDefault(); submit(); });
    text.addEventListener('input', updateComposer);
    attachButton.addEventListener('click', () => { if (!attachButton.disabled) attachInput.click(); });
    attachInput.addEventListener('change', () => {
      const files = Array.from(attachInput.files || []);
      attachInput.value = '';
      if (files.length) addFiles(files);
    });
    text.addEventListener('paste', event => {
      const files = event.clipboardData?.files;
      const plain = event.clipboardData?.getData('text/plain') || '';
      if (files && files.length && !plain.trim()) {
        event.preventDefault();
        addFiles(files);
      }
    });
    text.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        submit();
      }
    });
    modelOpener.addEventListener('click', openModelDialog);
    el('chat-model-close').addEventListener('click', () => modelDialog.close());
    modelDialog.addEventListener('click', event => { if (event.target === modelDialog) modelDialog.close(); });
    modelSearch.addEventListener('input', drawModelPicker);
    modelVendor.addEventListener('change', drawModelPicker);
    modelRefresh.addEventListener('click', () => loadStatus(true));
    modelList.addEventListener('click', event => {
      const button = event.target.closest('[data-model]');
      if (!button || !enabled) return;
      selectedModelId = button.dataset.model;
      preferredModel = selectedModelId;
      save();
      drawModelPicker();
      updateComposer();
      modelDialog.close();
    });
    modelSearch.addEventListener('keydown', event => {
      if (event.key === 'ArrowDown' && modelList.firstElementChild) {
        event.preventDefault();
        modelList.firstElementChild.focus();
      } else if (event.key === 'Enter' && modelList.childElementCount === 1) {
        event.preventDefault();
        modelList.firstElementChild.click();
      }
    });
    modelList.addEventListener('keydown', event => {
      const button = event.target.closest('[data-model]');
      if (!button) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const next = event.key === 'ArrowDown' ? button.nextElementSibling : button.previousElementSibling || modelSearch;
        next?.focus();
      }
    });

    addModelButton.addEventListener('click', () => openProviderDialog(false));
    el('chat-provider-open').addEventListener('click', () => openProviderDialog(true));
    el('chat-provider-close').addEventListener('click', closeProviderDialog);
    providerDialog.addEventListener('cancel', event => { event.preventDefault(); closeProviderDialog(); });
    providerDialog.addEventListener('click', event => { if (event.target === providerDialog) closeProviderDialog(); });
    providerExisting.addEventListener('change', () => {
      const provider = providers.find(item => item.id === providerExisting.value);
      if (provider) fillProviderForm(provider);
      else resetProviderForm();
    });
    providerFetch.addEventListener('click', fetchModels);
    providerSave.addEventListener('click', saveProvider);
    providerDelete.addEventListener('click', () => {
      providerDelete.classList.add('hidden');
      providerConfirmDelete.classList.remove('hidden');
    });
    providerConfirmDelete.addEventListener('click', deleteProvider);
    el('chat-manual-open').addEventListener('click', () => {
      showManual();
      clearProviderError();
      manualId.focus();
    });
    el('chat-manual-cancel').addEventListener('click', hideManual);
    el('chat-manual-add').addEventListener('click', addManualModel);
    importSearch.addEventListener('input', renderImportList);
    importSelect.addEventListener('click', () => {
      const rows = filterRows();
      if (!rows.length) return;
      const allSelected = rows.every(row => selectedModels.has(row.model));
      for (const row of rows) {
        if (allSelected) selectedModels.delete(row.model);
        else selectedModels.set(row.model, { model: row.model, label: row.label, vendor: row.vendor });
      }
      renderImportList();
    });
    importList.addEventListener('change', event => {
      const box = event.target.closest('[data-check]');
      if (!box) return;
      const id = box.dataset.check;
      if (box.checked) {
        const row = previewRows.get(id) || selectedModels.get(id) || { model: id, label: id, vendor: '未标注' };
        selectedModels.set(id, { model: id, label: row.label, vendor: row.vendor });
      } else {
        selectedModels.delete(id);
      }
      updateImportTools();
    });
    importList.addEventListener('click', event => {
      const edit = event.target.closest('[data-edit-model]');
      if (edit) editImportModel(edit.dataset.editModel);
    });

    stopButton.addEventListener('click', () => { stop(); text.focus(); });
    el('chat-back').addEventListener('click', onBack);
    el('chat-history-toggle').addEventListener('click', openDrawer);
    el('chat-history-close').addEventListener('click', closeDrawer);
    drawer.addEventListener('close', () => {
      if (sidebar.parentElement === drawer) view.prepend(sidebar);
    });
    drawer.addEventListener('click', event => { if (event.target === drawer) closeDrawer(); });
    window.matchMedia('(min-width: 760px)').addEventListener('change', event => { if (event.matches) closeDrawer(); });
    el('chat-new').addEventListener('click', () => { closeDrawer(); showThread(null); text.focus(); });
    history.addEventListener('click', async event => {
      const open = event.target.closest('[data-thread]');
      const remove = event.target.closest('[data-delete-thread]');
      if (!open && !remove) return;
      const thread = threads.find(item => item.id === (open ? open.dataset.thread : remove.dataset.deleteThread));
      if (!thread) return;
      closeDrawer();
      if (open) {
        if (thread !== current) showThread(thread);
        text.focus();
        return;
      }
      if (!await confirmDelete(label(thread)) || !visible) return;
      threads = threads.filter(item => item !== thread);
      if (thread === current) { showThread(null); text.focus(); }
      else { historyUi(); save(); el('chat-new').focus(); }
    });

    resetProviderForm();
    updateProviderBusy();

    return {
      enter() {
        visible = true;
        renderMessages();
        historyUi();
        updateComposer();
        loadStatus();
        loadProviders();
        el('chat-back').focus();
      },
      leave() {
        visible = false;
        statusToken++;
        statusLoading = false;
        draftToken++;
        closeDrawer();
        if (modelDialog.open) modelDialog.close();
        if (providerDialog.open) providerDialog.close();
        providerReturnToModels = false;
        stop(false);
      },
      draftToken: () => draftToken,
      dictate(value, token) {
        if (!visible || token !== draftToken) return;
        const question = text.value.trimEnd();
        text.value = (question ? question + ' ' + value : value).slice(0, text.maxLength);
        updateComposer();
        text.focus();
      },
    };
  }

  return { create };
})();
