'use strict';

window.ChatView = (() => {
  const STORAGE_KEY = 'inventory_chat_v1';
  const MAX_THREADS = 20;
  const MAX_SAVED_MESSAGES = 80;
  const STORAGE_LIMIT = 1200000;
  const DEFAULT_LIMITS = { maxMessages: 25, maxInputChars: 8000, maxContextChars: 48000 };

  function create(view, { api, onBack, onExpired, confirmDelete }) {
    const el = id => document.getElementById(id);
    const form = el('chat-form');
    const text = el('chat-text');
    const model = el('chat-model');
    const modelOpener = el('chat-model-open');
    const modelDialog = el('chat-model-dialog');
    const modelSearch = el('chat-model-search');
    const modelList = el('chat-model-list');
    const modelStatus = el('chat-model-status');
    const modelRefresh = el('chat-model-refresh');
    const feedback = el('chat-feedback');
    const history = el('chat-history');
    const sidebar = el('chat-sidebar');
    const drawer = el('chat-history-dialog');
    const scroll = el('chat-scroll');
    const messages = el('chat-messages');
    const sendButton = el('chat-send');
    const stopButton = el('chat-stop');

    const stored = readSaved();
    let threads = stored.threads;
    let current = threads.find(thread => thread.id === stored.selected) || null;
    let preferredModel = stored.model;
    let limits = DEFAULT_LIMITS;
    let enabled = false;
    let configMessage = '';
    let modelChoices = [], autoModels = false, statusLoading = false;
    let request = null;
    let visible = false, statusToken = 0, draftToken = 0;

    function readSaved() {
      const initial = { threads: [], selected: '', model: '' };
      try {
        const data = JSON.parse(localStorage.getItem(STORAGE_KEY));
        if (!Array.isArray(data?.threads)) return initial;
        const threads = data.threads.filter(thread => typeof thread?.id === 'string' && Array.isArray(thread.messages))
          .slice(0, MAX_THREADS).map(thread => ({
            id: thread.id,
            messages: thread.messages.filter(message => ['user', 'assistant'].includes(message?.role)
              && typeof message.text === 'string' && message.text).slice(-MAX_SAVED_MESSAGES)
              .map(message => ({
                role: message.role,
                text: message.text,
                model: typeof message.model === 'string' ? message.model : '',
                interrupted: Boolean(message.interrupted),
              })),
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
      return (thread.messages.find(message => message.role === 'user')?.text || '对话')
        .trim().replace(/\s+/g, ' ').slice(0, 80);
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

    function drawModelPicker() {
      const useSearch = autoModels || modelChoices.length > 20;
      model.classList.toggle('hidden', useSearch);
      el('chat-model-chevron').classList.toggle('hidden', useSearch);
      modelOpener.classList.toggle('hidden', !useSearch);
      const selectedLabel = model.value ? model.selectedOptions[0]?.textContent : statusLoading ? '正在读取…' : '选择模型';
      modelOpener.setAttribute('aria-label', '选择回答模型：' + selectedLabel);
      modelOpener.title = selectedLabel;
      el('chat-selected-model').textContent = selectedLabel;
      modelRefresh.classList.toggle('hidden', !autoModels);
      modelRefresh.disabled = statusLoading;
      modelRefresh.textContent = statusLoading ? '正在刷新…' : '刷新模型';
      if (!modelDialog.open) return;
      if (!useSearch) {
        modelDialog.close();
        model.focus();
        return;
      }
      const query = modelSearch.value.trim().toLocaleLowerCase();
      const matches = modelChoices.filter(option =>
        option.label.toLocaleLowerCase().includes(query) || option.id.toLocaleLowerCase().includes(query));
      const detail = statusLoading ? '正在获取模型…' : configMessage;
      const count = autoModels ? `共 ${modelChoices.length} 个模型` : '';
      const resultCount = query ? `找到 ${matches.length} 个模型` : count;
      modelStatus.textContent = [detail, resultCount].filter(Boolean).join(' · ');
      modelStatus.dataset.error = String(!statusLoading && Boolean(configMessage) && !enabled);
      if (modelStatus.textContent === '' && !matches.length) modelStatus.textContent = '暂无可用模型';
      const focused = modelList.contains(document.activeElement) ? document.activeElement.dataset.model : null;
      const buttons = document.createDocumentFragment();
      for (const option of matches) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'chat-model-option';
        button.dataset.model = option.id;
        button.setAttribute('aria-pressed', String(model.value === option.id));
        const name = document.createElement('span');
        name.textContent = option.label;
        button.append(name);
        if (model.value === option.id) {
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

    function updateComposer() {
      sendButton.disabled = !enabled || Boolean(request) || !text.value.trim() || !model.value;
      sendButton.classList.toggle('hidden', Boolean(request));
      stopButton.classList.toggle('hidden', !request);
      text.style.height = 'auto';
      if (text.scrollHeight) text.style.height = text.scrollHeight + 'px';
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
        const models = status.models || [];
        modelChoices = models;
        const previous = model.value;
        const desired = preferredModel || previous;
        enabled = Boolean(status.enabled && models.length);
        model.replaceChildren();
        for (const option of models) model.add(new Option(option.label, option.id));
        if (!enabled) model.add(new Option('未配置', ''));
        model.value = models.some(option => option.id === preferredModel) ? preferredModel
          : models.some(option => option.id === previous) ? previous
          : models.some(option => option.id === status.defaultModel) ? status.defaultModel : models[0]?.id || '';
        model.disabled = !enabled;
        configMessage = enabled ? status.warning || '' : status.problem || '问答模型未配置，请在服务器上配置后重试。';
        if (enabled && desired && desired !== model.value) {
          preferredModel = model.value;
          save();
          configMessage = [configMessage, '原选模型已不可用，已切换为 ' + model.selectedOptions[0].textContent].filter(Boolean).join(' · ');
        }
        if (enabled && previous && !models.some(option => option.id === previous)) {
          preferredModel = model.value;
          save();
          configMessage = [configMessage, '原模型已不在列表中，已切换到 ' + model.selectedOptions[0].textContent].filter(Boolean).join('。');
        }
      } catch (error) {
        if (token !== statusToken || !visible) return;
        if (autoModels && modelChoices.length) {
          configMessage = '刷新失败，仍可使用上次获取的模型。';
        } else {
          enabled = false;
          modelChoices = [];
          model.replaceChildren(new Option('暂不可用', ''));
          model.disabled = true;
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
        answer.textContent = message.text;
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
      let chars = 0;
      for (const msg of thread.messages.slice(-limits.maxMessages).reverse()) {
        if (chars + msg.text.length > limits.maxContextChars) break;
        answer.unshift({ role: msg.role, content: msg.text });
        chars += msg.text.length;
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
      if (!enabled || request || !prompt || !model.value) return;
      if (prompt.length > limits.maxInputChars) {
        setFeedback(`问题请控制在 ${limits.maxInputChars} 字以内`, true);
        return;
      }
      if (!current) current = { id: window.crypto.randomUUID?.() || Date.now() + '-' + Math.random().toString(36).slice(2), messages: [] };
      const thread = current;
      const question = { role: 'user', text: prompt };
      const selected = model.value;
      thread.messages.push(question);
      if (thread.messages.length >= MAX_SAVED_MESSAGES) thread.messages.splice(0, thread.messages.length - MAX_SAVED_MESSAGES + 1);
      threads = [thread, ...threads.filter(item => item !== thread)].slice(0, MAX_THREADS);
      const body = { model: selected, messages: contextFor(thread) };
      const message = { role: 'assistant', text: '', model: model.selectedOptions[0]?.textContent || '' };
      const pending = makeMessage(message, true);
      const active = { ...pending, thread, message, controller: new AbortController() };
      request = active;
      draftToken++;
      text.value = '';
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
    text.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        submit();
      }
    });
    model.addEventListener('change', () => { preferredModel = model.value; save(); drawModelPicker(); updateComposer(); });
    modelOpener.addEventListener('click', () => {
      modelSearch.value = '';
      modelDialog.showModal();
      drawModelPicker();
      modelSearch.focus();
    });
    el('chat-model-close').addEventListener('click', () => modelDialog.close());
    modelDialog.addEventListener('click', event => { if (event.target === modelDialog) modelDialog.close(); });
    modelSearch.addEventListener('input', drawModelPicker);
    modelRefresh.addEventListener('click', () => loadStatus(true));
    modelList.addEventListener('click', event => {
      const button = event.target.closest('[data-model]');
      if (!button || !enabled) return;
      model.value = button.dataset.model;
      model.dispatchEvent(new Event('change', { bubbles: true }));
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

    return {
      enter() {
        visible = true;
        renderMessages();
        historyUi();
        updateComposer();
        loadStatus();
        el('chat-back').focus();
      },
      leave() {
        visible = false;
        statusToken++;
        statusLoading = false;
        draftToken++;
        closeDrawer();
        if (modelDialog.open) modelDialog.close();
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
