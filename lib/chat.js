'use strict';
const path = require('node:path');
const { extractReplyText } = require('./receipt');
const { createProviderStore, endpoints, requestHeaders, vendorFor, MODEL_LIST_LIMIT } = require('./chat-providers');
const { ServiceError, MAX_RESPONSE_BYTES, timeoutMs, createUsage } = require('./provider-guard');

const LIMITS = {
  maxMessages: 25, maxInputChars: 8000, maxContextChars: 48000, maxAnswerChars: 24000,
  maxAttachments: 4, maxImageBytes: 4 * 1024 * 1024, maxTotalImageBytes: 8 * 1024 * 1024,
  maxFileChars: 12000, maxAttachmentTextChars: 24000,
};
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const FORMATS = new Set(['openai', 'responses', 'anthropic']);
const MODEL_LIST_TTL = 5 * 60 * 1000;
const MODEL_LIST_RETRY = 10 * 1000;
const MODEL_LIST_MAX_STALE = 60 * 60 * 1000;
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const str = value => typeof value === 'string' ? value.trim() : '';
const validUrl = value => {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && !url.hash;
  } catch { return false; }
};
const validKey = key => !!key && !/[\r\n]/.test(key);
const providerName = (value, url) => str(value).slice(0, 60) || new URL(url).host;

const boundedInt = (value, defaultValue, low, high) => {
  const n = value === '' || value == null ? NaN : Number(value);
  return Number.isInteger(n) && n >= low && n <= high ? n : defaultValue;
};

function resolveConfig(fileCfg, env, report) {
  const file = isObject(fileCfg) ? fileCfg : {};
  const pick = (envName, name) => str(env[envName]) || file[name];
  const settings = {
    timeoutSec: boundedInt(pick('CHAT_TIMEOUT_S', 'timeoutSec'), 90, 1, 300),
    dailyLimit: boundedInt(pick('CHAT_DAILY_LIMIT', 'dailyLimit'), 50, 0, 10000),
    maxConcurrent: boundedInt(pick('CHAT_MAX_CONCURRENT', 'maxConcurrent'), 2, 1, 8),
  };
  const unavailable = problem => ({ ...settings, models: [], problem });
  if (file.disabled === true) return unavailable('');
  const custom = fileCfg !== undefined || ['CHAT_API_URL', 'CHAT_API_KEY', 'CHAT_FORMAT', 'CHAT_MODELS'].some(name => str(env[name]));
  if (!custom) {
    if (!report.enabled) return unavailable('请在服务器配置问答模型');
    const { url, key, model, format } = report;
    if (!validUrl(url) || !validKey(key) || !FORMATS.has(format)) return unavailable('已有文字模型的接口配置无效');
    return { ...settings, models: [{ id: 'default', label: model.slice(0, 60), url, key, model, format, provider: providerName('', url) }], problem: '' };
  }

  const baseUrl = str(pick('CHAT_API_URL', 'url'));
  const baseKey = str(pick('CHAT_API_KEY', 'key'));
  const provider = str(pick('CHAT_PROVIDER', 'provider'));
  const baseFormat = str(pick('CHAT_FORMAT', 'format')) || 'openai';
  let options = file.models;
  if (str(env.CHAT_MODELS)) {
    try { options = JSON.parse(env.CHAT_MODELS); }
    catch { return unavailable('CHAT_MODELS 不是合法的 JSON'); }
  }
  if (options === undefined) {
    if (baseFormat !== 'openai') return unavailable('自动获取模型需要 OpenAI 兼容接口');
    if (!validUrl(baseUrl) || !validKey(baseKey)) return unavailable('自动获取模型需要有效的中转站地址和 key');
    return { ...settings, models: [], discovery: { ...endpoints(baseUrl), key: baseKey, provider: providerName(provider, baseUrl) }, problem: '' };
  }
  if (!Array.isArray(options) || !options.length || options.length > 20) return unavailable('请配置 1 到 20 个问答模型');
  const models = [];
  for (const option of options) {
    if (!isObject(option)) return unavailable('问答模型配置格式有误');
    const id = str(option.id), model = str(option.model), label = str(option.label) || model;
    const url = str(option.url) || baseUrl;
    // 指向另一地址时需显式指定 key。不同模型可沿用同一个接口的配置。
    const key = str(option.key) || (url === baseUrl ? baseKey : '');
    const format = str(option.format) || baseFormat;
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id) || models.some(row => row.id === id) ||
        !model || model.length > 160 || label.length > 60) return unavailable('问答模型的标识、名称或显示名称有误');
    if (!validUrl(url) || !validKey(key) || !FORMATS.has(format)) return unavailable('问答模型需要有效的接口地址、key 和格式');
    models.push({ id, label, url, key, model, format, vendor: str(option.vendor).slice(0, 60),
      provider: providerName(str(option.provider) || (url === baseUrl ? provider : ''), url) });
  }
  return { ...settings, models, problem: '' };
}

function imageMatchesMime(mime, buf) {
  if (buf.length < 12) return false;
  if (mime === 'image/png') return buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (mime === 'image/jpeg') return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (mime === 'image/gif') return ['GIF87a', 'GIF89a'].includes(buf.subarray(0, 6).toString('ascii'));
  if (mime === 'image/webp') return buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  return false;
}

function cleanAttachmentName(value) {
  const name = (typeof value === 'string' ? value : '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 120);
  if (!name) throw new ServiceError(400, '附件缺少文件名');
  return name;
}

function readAttachments(value, role, totals) {
  if (value === undefined) return null;
  if (role !== 'user') throw new ServiceError(400, '只有用户消息可以携带附件');
  if (!Array.isArray(value)) throw new ServiceError(400, '对话附件格式不对');
  if (!value.length) return null;
  if (value.length > LIMITS.maxAttachments) throw new ServiceError(400, `每条消息最多添加 ${LIMITS.maxAttachments} 个附件`);
  return value.map(item => {
    if (!isObject(item)) throw new ServiceError(400, '对话附件格式不对');
    const name = cleanAttachmentName(item.name);
    if (item.kind === 'image') {
      const match = typeof item.dataUrl === 'string' && /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(item.dataUrl);
      if (!match) throw new ServiceError(400, '图片附件格式不对');
      const mime = match[1].toLowerCase();
      if (!IMAGE_MIMES.has(mime)) throw new ServiceError(400, '仅支持 PNG、JPEG、WebP 或 GIF 图片');
      const base64 = match[2];
      if (Math.floor(base64.length * 3 / 4) - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0) > LIMITS.maxImageBytes) {
        throw new ServiceError(400, '单张图片不能超过 4MB');
      }
      const buf = Buffer.from(base64, 'base64');
      if (!buf.length || buf.length > LIMITS.maxImageBytes) throw new ServiceError(400, '单张图片不能超过 4MB');
      if (!imageMatchesMime(mime, buf)) throw new ServiceError(400, '图片内容与格式不符');
      totals.imageBytes += buf.length;
      if (totals.imageBytes > LIMITS.maxTotalImageBytes) throw new ServiceError(400, '本次对话的图片总量过大');
      return { kind: 'image', name, mime, dataUrl: item.dataUrl, base64 };
    }
    if (item.kind === 'file') {
      const text = typeof item.text === 'string' ? item.text : '';
      if (!text.trim()) throw new ServiceError(400, '文件内容为空');
      if (text.includes('\0')) throw new ServiceError(400, '文件内容不是有效的文本');
      if (text.length > LIMITS.maxFileChars) throw new ServiceError(400, `单个文本文件不能超过 ${LIMITS.maxFileChars} 字`);
      totals.fileChars += text.length;
      if (totals.fileChars > LIMITS.maxAttachmentTextChars) throw new ServiceError(400, '文本文件总长度超出限制');
      const mime = typeof item.mime === 'string' ? item.mime.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 120) : '';
      return { kind: 'file', name, mime: mime || 'text/plain', text };
    }
    throw new ServiceError(400, '仅支持图片或文本文件附件');
  });
}

function readMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > LIMITS.maxMessages) {
    throw new ServiceError(400, '对话上下文格式不对或过长');
  }
  let total = 0;
  const totals = { imageBytes: 0, fileChars: 0 };
  const result = messages.map(message => {
    if (!isObject(message) || !['user', 'assistant'].includes(message.role) || typeof message.content !== 'string') {
      throw new ServiceError(400, '对话消息格式不对');
    }
    const content = message.content;
    const attachments = readAttachments(message.attachments, message.role, totals);
    const max = message.role === 'user' ? LIMITS.maxInputChars : LIMITS.maxAnswerChars;
    if ((!content.trim() && !attachments) || content.length > max) throw new ServiceError(400, '对话消息为空或过长');
    const fileChars = attachments ? attachments.reduce((sum, item) => sum + (item.kind === 'file' ? item.text.length : 0), 0) : 0;
    total += content.length + fileChars;
    return attachments ? { role: message.role, content, attachments } : { role: message.role, content };
  });
  if (total > LIMITS.maxContextChars) throw new ServiceError(400, '对话上下文过长');
  if (result.at(-1).role !== 'user') throw new ServiceError(400, '最后一条消息需要是用户提问');
  return result;
}

const fileTextPart = item => `[文件：${item.name}]\n${item.text}`;

function contentFor(message, format) {
  if (!message.attachments) return message.content;
  const parts = [];
  if (message.content.trim()) {
    parts.push(format === 'anthropic'
      ? { type: 'text', text: message.content }
      : { type: format === 'responses' ? 'input_text' : 'text', text: message.content });
  }
  for (const item of message.attachments) {
    if (item.kind === 'image') {
      if (format === 'anthropic') parts.push({ type: 'image', source: { type: 'base64', media_type: item.mime, data: item.base64 } });
      else if (format === 'responses') parts.push({ type: 'input_image', image_url: item.dataUrl });
      else parts.push({ type: 'image_url', image_url: { url: item.dataUrl } });
    } else {
      parts.push({ type: format === 'anthropic' ? 'text' : format === 'responses' ? 'input_text' : 'text', text: fileTextPart(item) });
    }
  }
  return parts;
}

function buildRequest(cfg, messages) {
  const headers = { ...requestHeaders(cfg), 'content-type': 'application/json', accept: 'text/event-stream, application/json' };
  const common = { ...cfg.extra, model: cfg.model, stream: cfg.stream !== false };
  const formatted = messages.map(message => ({ role: message.role, content: contentFor(message, cfg.format) }));
  let body;
  if (cfg.format === 'anthropic') body = { max_tokens: 4096, ...common, messages: formatted };
  else if (cfg.format === 'responses') body = { ...common, input: formatted, store: false };
  else body = { ...common, messages: formatted };
  return { headers, body };
}

const malformedReply = () => new ServiceError(502, '问答服务返回的内容无法读取，请重试');
const interruptedReply = () => new ServiceError(502, '回复中断，请重试');

async function* responseText(body, signal) {
  if (!body) throw malformedReply();
  const decoder = new TextDecoder();
  let bytes = 0;
  for await (const chunk of body) {
    signal.throwIfAborted();
    bytes += chunk.byteLength;
    if (bytes > MAX_RESPONSE_BYTES) throw new ServiceError(502, '回复内容过长，已停止生成');
    yield decoder.decode(chunk, { stream: true });
  }
  const tail = decoder.decode();
  if (tail) yield tail;
}

// SSE 允许一条事件跨多个 data 行，且 HTTP 分块可能切在 CRLF 或 UTF-8 字符中间。
async function* sseData(chunks) {
  let parts = [];
  let data = [];
  let swallowNewline = false;
  const endOfLine = /\r\n?|\n/g;
  for await (const chunk of chunks) {
    if (!chunk) continue;
    let start = swallowNewline && chunk.startsWith('\n') ? 1 : 0;
    swallowNewline = chunk.endsWith('\r');
    endOfLine.lastIndex = start;
    let match;
    while ((match = endOfLine.exec(chunk)) !== null) {
      parts.push(chunk.slice(start, match.index));
      const line = parts.join('');
      parts = [];
      start = endOfLine.lastIndex;
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      else if (line === '' && data.length) {
        const event = data.join('\n');
        data = [];
        if (event) yield event;
      }
    }
    if (start < chunk.length) parts.push(chunk.slice(start));
  }
  const lastLine = parts.join('');
  if (lastLine.startsWith('data:')) data.push(lastLine.slice(5).replace(/^ /, ''));
  const event = data.join('\n');
  if (event) yield event;
}

const parseProviderJson = text => {
  try { return JSON.parse(text); }
  catch { throw malformedReply(); }
};

function streamResult(data, format) {
  if (data.trim() === '[DONE]') return { done: true };
  const event = parseProviderJson(data);
  if (event?.error || event?.type === 'error' || event?.type === 'response.failed') throw interruptedReply();
  if (format === 'responses') {
    if (event?.type === 'response.incomplete') throw interruptedReply();
    return {
      text: event?.type === 'response.output_text.delta' ? event.delta : '',
      done: event?.type === 'response.completed',
    };
  }
  if (format === 'anthropic') {
    return {
      text: event?.type === 'content_block_delta' && event.delta?.type === 'text_delta' ? event.delta.text : '',
      done: event?.type === 'message_stop',
    };
  }
  const choice = event?.choices?.[0];
  if (choice?.finish_reason === 'content_filter') throw new ServiceError(502, '问答服务未能提供此回复');
  return { text: choice?.delta?.content, done: !!choice?.finish_reason };
}

async function fetchModelList(discovery, fetchImpl, timeoutSec) {
  const signal = AbortSignal.timeout(timeoutMs(Math.min(timeoutSec, 15)));
  const response = await fetchImpl(discovery.modelsUrl, {
    method: 'GET',
    headers: { ...requestHeaders(discovery), accept: 'application/json' },
    redirect: 'error',
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403) {
      throw new ServiceError(502, '服务拒绝了模型列表请求，请检查 API Key 和认证方式');
    }
    throw new ServiceError(502, '中转站模型列表不可用，请检查接口地址或稍后再试');
  }
  let raw = '';
  for await (const chunk of responseText(response.body, signal)) raw += chunk;
  const data = JSON.parse(raw)?.data;
  if (!Array.isArray(data) || data.length > MODEL_LIST_LIMIT) {
    throw new ServiceError(502, '中转站返回的模型列表格式不正确或过长');
  }
  const models = new Map();
  for (const row of data) {
    const id = row?.id;
    if (typeof id !== 'string' || !id.trim() || id.length > 1024 || /[\x00-\x1f\x7f]/.test(id)) continue;
    const label = str(row.display_name) || str(row.name) || id;
    if (id.startsWith('import:') || label.length > 1024) continue;
    const vendor = vendorFor(id, row.owned_by || row.provider);
    models.set(id, { id, label, vendor, provider: discovery.provider, url: discovery.url, key: discovery.key,
      model: id, format: discovery.format || 'openai' });
  }
  if (!models.size) throw new ServiceError(502, '中转站没有返回可用模型');
  return [...models.values()];
}

function createChatService({ getConfig, dataDir, trustedOrigins, fetchImpl, log = console.log, now = Date.now }) {
  const providers = createProviderStore({ dataDir, trustedOrigins, fetchImpl });
  const serverFetch = fetchImpl || fetch;
  const usage = createUsage({ file: path.join(dataDir, 'chat-usage.json'), log, label: 'AI 问答' });
  let active = 0;
  let modelCache;

  async function serverModels(refresh = false) {
    const cfg = getConfig();
    const discovery = cfg.discovery;
    if (!discovery) {
      modelCache = undefined;
      return cfg;
    }
    if (!modelCache || modelCache.discovery.modelsUrl !== discovery.modelsUrl ||
        modelCache.discovery.url !== discovery.url || modelCache.discovery.key !== discovery.key ||
        modelCache.discovery.provider !== discovery.provider) {
      modelCache = { discovery, models: [], updated: -Infinity, attempted: -Infinity, problem: '', pending: null };
    }
    const entry = modelCache;
    const fresh = now() - entry.updated < MODEL_LIST_TTL && !entry.problem;
    if (entry.pending) await entry.pending;
    else if ((!fresh || refresh) && now() - entry.attempted >= MODEL_LIST_RETRY) {
      entry.attempted = now();
      entry.pending = (async () => {
        try {
          entry.models = await fetchModelList(discovery, serverFetch, cfg.timeoutSec);
          entry.updated = now();
          entry.problem = '';
        } catch (error) {
          entry.problem = error instanceof ServiceError ? error.message
            : error?.name === 'TimeoutError' || error?.name === 'AbortError' ? '获取模型列表超时，请稍后再试'
              : '无法获取中转站模型列表，请检查接口地址或稍后再试';
          log('AI 问答：获取模型列表失败');
        } finally {
          entry.attempted = now();
          entry.pending = null;
        }
      })();
      await entry.pending;
    }
    const models = now() - entry.updated < MODEL_LIST_MAX_STALE ? entry.models : [];
    return {
      ...cfg,
      models,
      problem: models.length ? '' : entry.problem,
      warning: models.length && entry.problem ? '更新模型列表失败，暂时使用上次获取的列表' : '',
    };
  }

  return {
    listProviders() { return { providers: providers.list() }; },
    saveProvider: providers.save,
    deleteProvider: providers.remove,
    async previewProvider(input) {
      const cfg = providers.preview(input);
      try {
        const models = await fetchModelList(cfg, providers.fetch, cfg.timeoutSec || getConfig().timeoutSec);
        return { models: models.map(({ model, label, vendor }) => ({ model, label, vendor })) };
      } catch (error) {
        if (error instanceof ServiceError) throw error;
        if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new ServiceError(504, '读取列表超时，可手动添加模型');
        throw new ServiceError(502, '无法读取模型列表，请核对接口或手动添加模型');
      }
    },
    async status({ refresh = false } = {}) {
      const cfg = await serverModels(refresh);
      const models = [...cfg.models, ...providers.models()];
      return {
        enabled: !!models.length, models: models.map(({ id, label, vendor, provider, model }) => ({
          id, label, provider, vendor: vendor || vendorFor(model),
        })),
        defaultModel: models[0]?.id || '', problem: models.length ? '' : cfg.problem, limits: LIMITS,
        autoModels: Boolean(cfg.discovery), warning: cfg.warning || (models.length && cfg.discovery && cfg.problem ? cfg.problem : ''),
      };
    },
    async respond(body, { disconnected, onReady, onDelta }) {
      disconnected.throwIfAborted();
      // 已导入的模型按服务独立路由，发送时无需等待其他中转站更新列表。
      const imported = typeof body?.model === 'string' && body.model.startsWith('import:');
      const cfg = imported ? { ...getConfig(), models: providers.models() } : await serverModels();
      if (!imported && !cfg.models.length && !providers.models().length) throw new ServiceError(503, cfg.problem || 'AI 问答未配置');
      const model = cfg.models.find(option => option.id === body?.model);
      if (!model) throw new ServiceError(400, '请选择已配置的问答模型');
      const messages = readMessages(body.messages);
      disconnected.throwIfAborted();
      if (active >= cfg.maxConcurrent) throw new ServiceError(429, '当前问答较多，请稍后再试');
      if (!usage.tryConsume(cfg.dailyLimit)) throw new ServiceError(429, '今天的问答次数用完了');
      active++;
      const signal = AbortSignal.any([disconnected, AbortSignal.timeout(timeoutMs(model.timeoutSec || cfg.timeoutSec))]);
      try {
        const req = buildRequest(model, messages);
        const send = imported ? providers.fetch : serverFetch;
        const res = await send(model.url, {
          method: 'POST', headers: req.headers, body: JSON.stringify(req.body), signal, redirect: 'error',
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          log('AI 问答：上游 HTTP ' + res.status);
          if (res.status === 401 || res.status === 403) throw new ServiceError(502, '问答服务拒绝了请求，请检查服务器上的 key');
          if (res.status === 429) throw new ServiceError(429, '模型服务请求较多或额度不足，请稍后再试');
          throw new ServiceError(502, '问答服务暂时不可用，请稍后再试');
        }
        const chunks = responseText(res.body, signal);
        let chars = 0;
        let hasText = false;
        const emit = async text => {
          if (typeof text !== 'string' || !text) return;
          chars += text.length;
          if (chars > LIMITS.maxAnswerChars) throw new ServiceError(502, '回复内容过长，已停止生成');
          hasText ||= !!text.trim();
          await onDelta(text, signal);
        };
        if (/json/i.test(res.headers.get('content-type') || '')) {
          let raw = '';
          for await (const part of chunks) raw += part;
          const text = extractReplyText(model.format, parseProviderJson(raw));
          if (!text.trim() || text.length > LIMITS.maxAnswerChars) throw malformedReply();
          onReady();
          await emit(text);
        } else {
          onReady();
          let done = false;
          for await (const data of sseData(chunks)) {
            const event = streamResult(data, model.format);
            await emit(event.text);
            if (event.done) { done = true; break; }
          }
          if (!done) throw interruptedReply();
        }
        if (!hasText) throw new ServiceError(502, '模型没有返回文字，请换个问法或模型');
      } catch (err) {
        if (disconnected.aborted) throw disconnected.reason;
        if (err instanceof ServiceError) throw err;
        if (signal.aborted) throw new ServiceError(504, '问答超时，请稍后再试');
        log('AI 问答：模型连接中断');
        throw new ServiceError(502, '连不上问答服务，请稍后再试');
      } finally {
        active--;
      }
    },
  };
}

module.exports = { resolveConfig, createChatService, fetchModelList };
