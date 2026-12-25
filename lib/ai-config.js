'use strict';
// 全站 AI 统一配置：中转站列表 + 各 AI 服务选择哪个中转站和模型。
// 保存在服务端 data/ai-config.json（权限 600），密钥只在服务端使用，接口只返回 hasKey。
// 优先级：页面里明确选了中转站/关闭的服务以这里为准；仍为“沿用环境变量/旧配置”的服务走原有逻辑。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SERVICE_NAMES = ['chat', 'video', 'receipt', 'asr', 'report', 'translate'];
const LABELS = { chat: 'AI 问答', video: 'AI 创作', receipt: '小票识别', asr: '语音识别', report: '周报整理', translate: '热点翻译' };
const FORMAT_PATHS = { openai: 'chat/completions', responses: 'responses', anthropic: 'messages' };
const MODES = {
  chat: ['env', 'off', 'relay'],
  video: ['env', 'off', 'relay'],
  receipt: ['env', 'off', 'relay'],
  asr: ['env', 'off', 'relay'],
  report: ['env', 'off', 'relay', 'inherit'],
  translate: ['inherit', 'off', 'relay'],
};
const FORMATS = {
  chat: ['openai', 'responses', 'anthropic'],
  receipt: ['openai', 'anthropic', 'responses'],
  asr: ['responses'],
  report: ['', 'openai', 'anthropic', 'responses'],
  translate: ['', 'openai', 'anthropic', 'responses'],
};
const DEFAULT_FORMAT = { chat: 'openai', receipt: 'openai', asr: 'responses', report: '', translate: '' };
const ENV_KEYS = {
  chat: ['CHAT_API_URL', 'CHAT_API_KEY', 'CHAT_FORMAT', 'CHAT_MODELS', 'CHAT_PROVIDER', 'CHAT_TIMEOUT_S', 'CHAT_DAILY_LIMIT', 'CHAT_MAX_CONCURRENT'],
  receipt: ['RECEIPT_API_URL', 'RECEIPT_API_KEY', 'RECEIPT_MODEL', 'RECEIPT_FORMAT', 'RECEIPT_EXTRA', 'RECEIPT_TIMEOUT_S', 'RECEIPT_DAILY_LIMIT'],
  asr: ['ASR_API_URL', 'ASR_API_KEY', 'ASR_MODEL', 'ASR_FORMAT', 'ASR_EXTRA', 'ASR_TIMEOUT_S', 'ASR_DAILY_LIMIT', 'ASR_MAX_SECONDS'],
  report: ['REPORT_API_URL', 'REPORT_API_KEY', 'REPORT_MODEL', 'REPORT_FORMAT', 'REPORT_EXTRA', 'REPORT_TIMEOUT_S', 'REPORT_DAILY_LIMIT'],
  translate: [],
};
const NUMBER_FIELDS = {
  timeoutSec: { low: 1, high: 300, label: '超时时间（秒）' },
  dailyLimit: { low: 0, high: 10000, label: '每日上限' },
  maxConcurrent: { low: 1, high: 8, label: '并发数' },
  maxSeconds: { low: 1, high: 60, label: '最长录音秒数' },
  maxConcurrentTasks: { low: 1, high: 32, label: '并发任务数' },
};
const SERVICE_FIELDS = {
  chat: ['model', 'format', 'timeoutSec', 'dailyLimit', 'maxConcurrent'],
  video: ['dailyLimit', 'maxConcurrentTasks'],
  receipt: ['model', 'format', 'timeoutSec', 'dailyLimit', 'extra'],
  asr: ['model', 'format', 'timeoutSec', 'dailyLimit', 'maxSeconds', 'extra'],
  report: ['model', 'format', 'timeoutSec', 'dailyLimit', 'extra'],
  translate: ['model', 'format', 'timeoutSec', 'dailyLimit', 'extra'],
};
const MAX_RELAYS = 20;
const DEFAULT_MODELS_FILE = path.join(__dirname, '..', 'config', 'ai-video-models.json');
const MAX_VIDEO_MODELS = 200;
const MODEL_LIST_LIMIT = 5000;
const MODEL_LIST_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_RELAY_NAME = '默认中转站';

class AiConfigError extends Error {
  constructor(message, status = 400) { super(message); this.name = 'AiConfigError'; this.status = status; }
}

const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const str = v => (typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim());
const clone = v => JSON.parse(JSON.stringify(v));

function validBaseUrl(value) {
  if (!value || value.length > 2048 || /[\r\n]/.test(value)) return false;
  try {
    const u = new URL(value);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password && !u.search && !u.hash;
  } catch { return false; }
}

// 中转站根地址：去掉常见的接口后缀与结尾的 /v1。
function relayBaseUrl(address) {
  const raw = str(address);
  if (!raw) return '';
  let url;
  try { url = new URL(raw); } catch { return ''; }
  let p = url.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|responses|messages|models)$/i, '').replace(/\/+$/, '');
  p = p.replace(/\/v1$/i, '').replace(/\/+$/, '');
  return url.origin + p;
}

// 由中转站根地址与接口格式拼出完整接口地址；原地址已带接口后缀也能正确处理。
function endpointUrl(address, format = 'openai') {
  const raw = str(address);
  if (!raw) return '';
  let url;
  try { url = new URL(raw); } catch { return ''; }
  let p = url.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|responses|messages|models)$/i, '').replace(/\/+$/, '');
  if (!p) p = '/v1';
  const suffix = FORMAT_PATHS[format] || FORMAT_PATHS.openai;
  return url.origin + p + '/' + suffix;
}

// 中转站模型列表地址：与接口地址同源，去掉接口后缀后拼 /models。
function modelsUrl(address) {
  const raw = str(address);
  if (!raw) return '';
  let url;
  try { url = new URL(raw); } catch { return ''; }
  let p = url.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|responses|messages|models)$/i, '').replace(/\/+$/, '');
  if (!p) p = '/v1';
  return url.origin + p + '/models';
}

async function readLimitedText(response, signal, maxBytes) {
  if (!response.body) return '';
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  for await (const chunk of response.body) {
    if (signal && signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new AiConfigError('中转站返回的模型列表过长', 502);
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

function stripEnv(env, keys) {
  const out = {};
  for (const [k, v] of Object.entries(env || {})) if (!keys.includes(k)) out[k] = v;
  return out;
}

function serviceDefaults(name) {
  const s = { mode: name === 'translate' ? 'inherit' : 'env', relayId: '' };
  for (const field of SERVICE_FIELDS[name]) {
    if (field === 'format') s.format = DEFAULT_FORMAT[name];
    else if (field === 'model') s.model = '';
    else if (field === 'extra') s.extra = {};
    else s[field] = null;
  }
  return s;
}

function defaultData() {
  const services = {};
  for (const name of SERVICE_NAMES) services[name] = serviceDefaults(name);
  return { relays: [], services };
}

function friendly(name) { return LABELS[name] || name; }

function normalizeNumber(name, field, raw) {
  const def = NUMBER_FIELDS[field];
  if (raw === undefined || raw === null || raw === '') return null;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(n) || n < def.low || n > def.high) {
    throw new AiConfigError(`${friendly(name)}的${def.label}须为 ${def.low} 到 ${def.high} 的整数`);
  }
  return n;
}

function normalizeRelayInput(list, previousRelays) {
  if (!Array.isArray(list)) throw new AiConfigError('中转站列表格式不正确');
  if (list.length > MAX_RELAYS) throw new AiConfigError(`最多添加 ${MAX_RELAYS} 个中转站`);
  const prevById = new Map((previousRelays || []).map(r => [r.id, r]));
  const ids = new Set();
  const names = new Set();
  return list.map(item => {
    if (!isObj(item)) throw new AiConfigError('中转站配置格式不正确');
    const baseUrl = str(item.baseUrl).replace(/\/+$/, '');
    if (!validBaseUrl(baseUrl)) throw new AiConfigError('中转站地址须为 http(s) 网址，不能带账号、查询参数或片段');
    let id = str(item.id);
    if (!id) id = crypto.randomUUID();
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/i.test(id)) throw new AiConfigError('中转站标识格式不正确');
    if (ids.has(id)) throw new AiConfigError('中转站标识重复');
    ids.add(id);
    const name = (str(item.name) || (() => { try { return new URL(baseUrl).host; } catch { return DEFAULT_RELAY_NAME; } })()).slice(0, 60);
    if (/[\x00-\x1f\x7f]/.test(name)) throw new AiConfigError('中转站名称包含不支持的字符');
    if (names.has(name.toLowerCase())) throw new AiConfigError('中转站名称不能重复');
    names.add(name.toLowerCase());
    let apiKey = str(item.apiKey);
    if (!apiKey && prevById.has(id)) apiKey = prevById.get(id).apiKey || '';
    if (item.clearKey === true) apiKey = '';
    if (apiKey && (apiKey.length > 4096 || !/^[\x21-\x7e]+$/.test(apiKey))) {
      throw new AiConfigError('中转站 API Key 格式不正确，不能包含空格或换行');
    }
    return { id, name, baseUrl, apiKey };
  });
}

function normalizeService(name, input, previous, relayIds) {
  const prev = previous || serviceDefaults(name);
  const src = isObj(input) ? input : {};
  const mode = str(src.mode !== undefined ? src.mode : prev.mode) || 'env';
  if (!MODES[name].includes(mode)) throw new AiConfigError(`${friendly(name)}的配置方式无效`);
  let relayId = '';
  if (mode === 'relay') {
    relayId = str(src.relayId !== undefined ? src.relayId : prev.relayId);
    if (!relayId || !relayIds.has(relayId)) throw new AiConfigError(`请为${friendly(name)}选择中转站`);
  }
  const out = { mode, relayId };
  for (const field of SERVICE_FIELDS[name]) {
    const raw = src[field] !== undefined ? src[field] : prev[field];
    if (field === 'format') {
      const format = raw === undefined || raw === null ? DEFAULT_FORMAT[name] : str(raw);
      if (!FORMATS[name].includes(format)) throw new AiConfigError(`${friendly(name)}的接口格式不支持`);
      out.format = format;
    } else if (field === 'model') {
      const model = str(raw);
      if (model.length > 160 || /[\x00-\x1f\x7f]/.test(model)) throw new AiConfigError(`${friendly(name)}的模型名称过长或包含不支持的字符`);
      out.model = model;
    } else if (field === 'extra') {
      if (raw === undefined || raw === null || raw === '') out.extra = {};
      else if (!isObj(raw)) throw new AiConfigError(`${friendly(name)}的额外参数须为 JSON 对象`);
      else {
        let text;
        try { text = JSON.stringify(raw); } catch { throw new AiConfigError(`${friendly(name)}的额外参数须为 JSON 对象`); }
        if (text.length > 8192) throw new AiConfigError(`${friendly(name)}的额外参数不能超过 8192 个字符`);
        out.extra = clone(raw);
      }
    } else {
      out[field] = normalizeNumber(name, field, raw);
    }
  }
  return out;
}

function normalizePayload(input, previous) {
  if (!isObj(input)) throw new AiConfigError('AI 配置格式不正确');
  const prev = previous || defaultData();
  const relays = input.relays !== undefined
    ? normalizeRelayInput(input.relays, prev.relays)
    : clone(prev.relays);
  const relayIds = new Set(relays.map(r => r.id));
  const inputServices = isObj(input.services) ? input.services : {};
  const services = {};
  for (const name of SERVICE_NAMES) {
    services[name] = normalizeService(name, inputServices[name] !== undefined ? inputServices[name] : prev.services[name], prev.services[name], relayIds);
  }
  return { relays, services };
}

function createAiConfig({ dataDir, log = console.log } = {}) {
  if (!dataDir) throw new Error('AI 配置需要 dataDir');
  const file = path.join(dataDir, 'ai-config.json');
  let data = defaultData();
  let exists = false;
  let damaged = false;

  function read() {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); }
    catch (e) {
      if (e && e.code === 'ENOENT') return;
      damaged = true; exists = true;
      log('AI 配置文件读取失败');
      return;
    }
    exists = true;
    try {
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
      if (!isObj(parsed)) throw new Error();
      data = normalizePayload({ relays: parsed.relays || [], services: parsed.services || {} }, defaultData());
    } catch {
      damaged = true;
      log('AI 配置文件格式有误，请在设置中重新保存或检查 data/ai-config.json');
    }
  }
  read();

  const relayById = id => data.relays.find(r => r.id === id) || null;
  const modelsOverrideFile = path.join(dataDir, 'ai-video-models.json');

  function publicView() {
    const view = {
      configured: exists && !damaged,
      relays: data.relays.map(r => ({ id: r.id, name: r.name, baseUrl: r.baseUrl, hasKey: !!r.apiKey })),
      services: clone(data.services),
    };
    if (damaged) view.error = 'AI 配置文件无法读取，请检查或删除 data/ai-config.json 后重新保存';
    return view;
  }

  function save(input) {
    if (damaged) throw new AiConfigError('AI 配置文件无法读取，请先修复或删除 data/ai-config.json 后再保存');
    const next = normalizePayload(input, data);
    const temp = file + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temp, JSON.stringify({ version: 1, relays: next.relays, services: next.services }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, file);
    } catch {
      try { fs.unlinkSync(temp); } catch {}
      throw new AiConfigError('保存 AI 配置失败，请检查数据目录的写入权限');
    }
    data = next;
    exists = true;
    return publicView();
  }

  function serviceInputs(name, legacySection, env = process.env) {
    if (!SERVICE_NAMES.includes(name)) throw new Error('未知的 AI 服务：' + name);
    const s = data.services[name];
    if (s.mode === 'env') return { fileCfg: legacySection, env };
    const stripped = stripEnv(env, ENV_KEYS[name] || []);
    if (s.mode === 'off') {
      if (name === 'chat' || name === 'translate') return { fileCfg: { disabled: true }, env: stripped };
      if (name === 'report') return { fileCfg: {}, env: stripped };
      return { fileCfg: { url: '', key: '', model: '' }, env: stripped };
    }
    if (name === 'report' && s.mode === 'inherit') {
      const fileCfg = {};
      if (s.model) fileCfg.model = s.model;
      if (s.format) fileCfg.format = s.format;
      if (s.extra && Object.keys(s.extra).length) fileCfg.extra = clone(s.extra);
      if (s.timeoutSec !== null) fileCfg.timeoutSec = s.timeoutSec;
      if (s.dailyLimit !== null) fileCfg.dailyLimit = s.dailyLimit;
      return { fileCfg, env: stripped };
    }
    if (name === 'translate') {
      if (s.mode === 'off') return { fileCfg: { disabled: true }, env: stripped };
      if (s.mode === 'inherit') {
        const fileCfg = { inherit: true };
        if (s.model) fileCfg.model = s.model;
        if (s.format) fileCfg.format = s.format;
        if (s.extra && Object.keys(s.extra).length) fileCfg.extra = clone(s.extra);
        if (s.timeoutSec !== null) fileCfg.timeoutSec = s.timeoutSec;
        if (s.dailyLimit !== null) fileCfg.dailyLimit = s.dailyLimit;
        return { fileCfg, env: stripped };
      }
      const relay = relayById(s.relayId);
      if (!relay) return { fileCfg: {}, env: stripped };
      const format = s.format || 'openai';
      const fileCfg = { url: endpointUrl(relay.baseUrl, format), key: relay.apiKey, model: s.model, format };
      if (s.extra && Object.keys(s.extra).length) fileCfg.extra = clone(s.extra);
      if (s.timeoutSec !== null) fileCfg.timeoutSec = s.timeoutSec;
      if (s.dailyLimit !== null) fileCfg.dailyLimit = s.dailyLimit;
      return { fileCfg, env: stripped };
    }
    const relay = relayById(s.relayId);
    if (!relay) return { fileCfg: name === 'report' ? {} : name === 'chat' ? { disabled: true } : { url: '', key: '', model: '' }, env: stripped };
    if (name === 'chat') {
      const format = s.format || 'openai';
      const fileCfg = { url: endpointUrl(relay.baseUrl, format), key: relay.apiKey, format, provider: relay.name };
      if (s.model) fileCfg.models = [{ id: 'default', model: s.model, label: s.model }];
      if (s.timeoutSec !== null) fileCfg.timeoutSec = s.timeoutSec;
      if (s.dailyLimit !== null) fileCfg.dailyLimit = s.dailyLimit;
      if (s.maxConcurrent !== null) fileCfg.maxConcurrent = s.maxConcurrent;
      return { fileCfg, env: stripped };
    }
    if (name === 'video') return { fileCfg: null, env: stripped };
    const format = name === 'asr' ? 'responses' : (s.format || 'openai');
    const fileCfg = {
      url: endpointUrl(relay.baseUrl, format),
      key: relay.apiKey,
      model: s.model,
      format,
    };
    if (s.extra && Object.keys(s.extra).length) fileCfg.extra = clone(s.extra);
    if (s.timeoutSec !== null) fileCfg.timeoutSec = s.timeoutSec;
    if (s.dailyLimit !== null) fileCfg.dailyLimit = s.dailyLimit;
    if (name === 'asr' && s.maxSeconds !== null) fileCfg.maxSeconds = s.maxSeconds;
    return { fileCfg, env: stripped };
  }

  // 网页里保存过模型配置时，用 data/ai-video-models.json 覆盖仓库默认文件。
  function withModelsOverride(out) {
    if (!str(out.AI_VIDEO_MODELS_FILE) && fs.existsSync(modelsOverrideFile)) {
      return { ...out, AI_VIDEO_MODELS_FILE: modelsOverrideFile };
    }
    return out;
  }

  function videoEnv(env = process.env) {
    const s = data.services.video;
    if (s.mode === 'env') return withModelsOverride(env);
    if (s.mode === 'off') return withModelsOverride({ ...env, AI_VIDEO_ENABLED: '0' });
    const relay = relayById(s.relayId);
    if (!relay) return withModelsOverride({ ...env, AI_VIDEO_ENABLED: '0' });
    const out = {
      ...env,
      AI_VIDEO_ENABLED: '1',
      AI_VIDEO_BASE_URL: relayBaseUrl(relay.baseUrl),
      AI_VIDEO_API_KEY: relay.apiKey || '',
    };
    if (s.dailyLimit !== null) out.AI_VIDEO_DAILY_LIMIT = String(s.dailyLimit);
    if (s.maxConcurrentTasks !== null) out.AI_VIDEO_MAX_CONCURRENT_TASKS = String(s.maxConcurrentTasks);
    return withModelsOverride(out);
  }

  function importFromEnv({ legacy = {}, env = process.env, sessionSecret = '' } = {}) {
    const { resolveConfig: resolveReceipt } = require('./receipt');
    const { resolveConfig: resolveAsr } = require('./asr');
    const reportAi = require('./report-ai');
    const { resolveConfig: resolveChat } = require('./chat');
    const { resolveConfig: resolveVideo } = require('./ai-video/config');

    const relays = clone(data.relays);
    const relayMap = new Map(relays.map(r => [r.id, r]));
    const services = clone(data.services);
    // 已经在页面里设置过的服务不覆盖，只导入仍为“沿用环境变量 / 旧配置”的服务。
    const canTake = name => data.services[name].mode === 'env';

    function pickRelay(address, key) {
      if (!address || !key || /^replace-with/i.test(key)) return '';
      const root = relayBaseUrl(address);
      if (!root || !validBaseUrl(root)) return '';
      const found = relays.find(r => r.baseUrl.replace(/\/+$/, '') === root && r.apiKey === key);
      if (found) return found.id;
      let host = DEFAULT_RELAY_NAME;
      try { host = new URL(root).host; } catch {}
      let name = host;
      for (let n = 2; relays.some(r => r.name.toLowerCase() === name.toLowerCase()); n++) name = `${host} ${n}`;
      const id = 'r-' + crypto.randomBytes(4).toString('hex');
      const relay = { id, name: name.slice(0, 60), baseUrl: root, apiKey: key };
      relays.push(relay);
      relayMap.set(id, relay);
      return id;
    }

    const rc = resolveReceipt(legacy.receipt, env);
    if (canTake('receipt') && rc.url && rc.key) {
      const relayId = pickRelay(rc.url, rc.key);
      if (relayId) services.receipt = {
        ...services.receipt, mode: 'relay', relayId,
        model: rc.model || '', format: FORMATS.receipt.includes(rc.format) ? rc.format : 'openai',
        timeoutSec: rc.timeoutSec, dailyLimit: rc.dailyLimit, extra: isObj(rc.extra) ? rc.extra : {},
      };
    }

    const ac = resolveAsr(legacy.asr, env);
    if (canTake('asr') && ac.url && ac.key) {
      const relayId = pickRelay(ac.url, ac.key);
      if (relayId) services.asr = {
        ...services.asr, mode: 'relay', relayId,
        model: ac.model || '', format: 'responses',
        timeoutSec: ac.timeoutSec, dailyLimit: ac.dailyLimit, maxSeconds: ac.maxSeconds,
        extra: isObj(ac.extra) ? ac.extra : {},
      };
    }

    const rp = reportAi.resolveConfig(legacy.report, env, rc);
    if (canTake('report') && rp.inherited) {
      const ownText = (envKey, fileKey) => str(env[envKey]) || str(legacy.report && legacy.report[fileKey]);
      let ownExtra;
      if (str(env.REPORT_EXTRA)) {
        try { const v = JSON.parse(env.REPORT_EXTRA); if (isObj(v)) ownExtra = v; } catch {}
      } else if (isObj(legacy.report && legacy.report.extra)) ownExtra = legacy.report.extra;
      const ownFormat = ownText('REPORT_FORMAT', 'format');
      services.report = {
        ...services.report, mode: 'inherit', relayId: '',
        model: ownText('REPORT_MODEL', 'model'),
        format: FORMATS.report.includes(ownFormat) ? ownFormat : '',
        timeoutSec: rp.timeoutSec, dailyLimit: rp.dailyLimit,
        extra: ownExtra || {},
      };
    } else if (canTake('report') && rp.enabled && rp.url && rp.key) {
      const relayId = pickRelay(rp.url, rp.key);
      if (relayId) services.report = {
        ...services.report, mode: 'relay', relayId,
        model: rp.model || '', format: FORMATS.report.includes(rp.format) && rp.format ? rp.format : 'openai',
        timeoutSec: rp.timeoutSec, dailyLimit: rp.dailyLimit, extra: isObj(rp.extra) ? rp.extra : {},
      };
    }

    const cc = resolveChat(legacy.chat, env, rp);
    let chatUrl = '', chatKey = '', chatModel = '', chatFormat = 'openai';
    if (cc.models && cc.models.length) {
      const first = cc.models[0];
      chatUrl = str(env.CHAT_API_URL) || str(legacy.chat && legacy.chat.url) || first.url;
      chatKey = first.key;
      chatFormat = FORMATS.chat.includes(first.format) ? first.format : 'openai';
      chatModel = cc.models.length === 1 || chatFormat !== 'openai' ? first.model : '';
    } else if (cc.discovery) {
      chatUrl = str(env.CHAT_API_URL) || str(legacy.chat && legacy.chat.url);
      chatKey = cc.discovery.key;
    }
    if (canTake('chat') && chatUrl && chatKey) {
      const relayId = pickRelay(chatUrl, chatKey);
      if (relayId) services.chat = {
        ...services.chat, mode: 'relay', relayId,
        model: chatModel, format: chatFormat,
        timeoutSec: cc.timeoutSec, dailyLimit: cc.dailyLimit, maxConcurrent: cc.maxConcurrent,
      };
    }

    const vc = resolveVideo(env, { dataDir, sessionSecret: sessionSecret || 'import' });
    if (canTake('video') && vc.baseUrl && vc.apiKey && vc.backend !== 'mock') {
      const relayId = pickRelay(vc.baseUrl, vc.apiKey);
      if (relayId) services.video = {
        ...services.video, mode: vc.enabled ? 'relay' : 'off', relayId: vc.enabled ? relayId : '',
        dailyLimit: vc.dailyLimit, maxConcurrentTasks: vc.maxConcurrentTasks,
      };
    }

    return save({ relays, services });
  }

  // 用已保存的中转站（或页面里尚未保存的新地址/密钥）拉取可用模型列表。
  // 密钥只用于请求上游，绝不写入返回内容或错误信息。
  async function listModels(input = {}, { fetchImpl = fetch, timeoutSec = 15 } = {}) {
    const src = isObj(input) ? input : {};
    const relay = src.relayId ? relayById(str(src.relayId)) : null;
    if (src.relayId && !relay && !str(src.baseUrl)) throw new AiConfigError('找不到对应的中转站，请先保存中转站后再获取模型');
    const baseUrl = str(src.baseUrl) || (relay && relay.baseUrl) || '';
    if (!validBaseUrl(baseUrl)) throw new AiConfigError('请先填写正确的接口地址（http(s)://…）');
    const apiKey = str(src.apiKey) || (relay && relay.apiKey) || '';
    if (!apiKey) throw new AiConfigError('请先填写该中转站的 API Key');
    const url = modelsUrl(baseUrl);
    const limit = Number.isFinite(timeoutSec) && timeoutSec > 0 ? Math.min(timeoutSec, 30) : 15;
    const signal = AbortSignal.timeout(limit * 1000);
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers: { authorization: 'Bearer ' + apiKey, accept: 'application/json' },
        redirect: 'error',
        signal,
      });
    } catch (e) {
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
        throw new AiConfigError('获取模型列表超时，请检查中转站地址或稍后再试', 504);
      }
      throw new AiConfigError('无法连接中转站，请检查接口地址或网络', 502);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 401 || response.status === 403) throw new AiConfigError('中转站拒绝了模型列表请求，请检查 API Key', 502);
      if (response.status === 404) throw new AiConfigError('该中转站没有提供模型列表接口（HTTP 404），可以手动填写模型名称', 502);
      throw new AiConfigError(`中转站暂时无法提供模型列表（HTTP ${response.status}）`, 502);
    }
    let text;
    try { text = await readLimitedText(response, signal, MODEL_LIST_MAX_BYTES); }
    catch (e) {
      if (e instanceof AiConfigError) throw e;
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
        throw new AiConfigError('获取模型列表超时，请检查中转站地址或稍后再试', 504);
      }
      throw new AiConfigError('中转站返回的模型列表无法读取', 502);
    }
    let parsed;
    try { parsed = JSON.parse(text); } catch { throw new AiConfigError('中转站返回的模型列表格式不正确', 502); }
    const rows = Array.isArray(parsed?.data) ? parsed.data : Array.isArray(parsed?.models) ? parsed.models : null;
    if (!rows || rows.length > MODEL_LIST_LIMIT) throw new AiConfigError('中转站返回的模型列表格式不正确或过长', 502);
    const seen = new Map();
    for (const row of rows) {
      const rawId = typeof row === 'string' ? row : (isObj(row) ? row.id : '');
      const id = typeof rawId === 'string' ? rawId.trim() : '';
      if (!id || id.length > 1024 || /[\x00-\x1f\x7f]/.test(id)) continue;
      const rawLabel = isObj(row) ? str(row.display_name) || str(row.name) : '';
      const label = rawLabel && rawLabel.length <= 1024 && !/[\x00-\x1f\x7f]/.test(rawLabel) ? rawLabel : id;
      if (!seen.has(id)) seen.set(id, { id, label });
    }
    const models = [...seen.values()].sort((a, b) => a.id.localeCompare(b.id));
    if (!models.length) throw new AiConfigError('中转站没有返回可用模型', 502);
    return { models };
  }

  // ---------- AI 创作模型配置管理（视频 / 图片模型白名单与参数） ----------
  function modelsSource(env = process.env) {
    const envFile = str(env.AI_VIDEO_MODELS_FILE);
    if (envFile) return { file: envFile, source: 'env', envSet: true };
    if (fs.existsSync(modelsOverrideFile)) return { file: modelsOverrideFile, source: 'custom', envSet: false };
    return { file: DEFAULT_MODELS_FILE, source: 'default', envSet: false };
  }

  function readModelsFile(file) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); }
    catch { throw new AiConfigError('无法读取 AI 创作模型配置文件，请检查 config/ai-video-models.json'); }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { throw new AiConfigError('AI 创作模型配置文件不是合法 JSON'); }
    if (!isObj(parsed)) throw new AiConfigError('AI 创作模型配置文件格式不正确');
    return parsed;
  }

  function publicModel(p) {
    const out = {
      id: p.id, kind: p.kind, family: p.family, label: p.label, enabled: p.enabled !== false,
      supportsImage: !!p.supportsImage, requiresImage: !!p.requiresImage,
      imageField: p.imageField || 'image',
      imageFormat: p.imageFormat === 'base64' ? 'base64' : 'data_url',
      imageAsArray: !!p.imageAsArray,
      maxPromptLength: p.maxPromptLength,
    };
    if (p.kind === 'image') {
      out.sizes = p.sizes || [];
      out.defaultSize = p.defaultSize || '';
      out.imageEditMode = p.imageEditMode === 'multipart' ? 'multipart' : 'json';
    } else {
      out.durations = p.durations || [];
      out.resolutions = p.resolutions || [];
      out.defaultDuration = p.defaultDuration;
      out.defaultResolution = p.defaultResolution;
      out.allowCustomDuration = !!p.allowCustomDuration;
      out.minDuration = p.minDuration;
      out.maxDuration = p.maxDuration;
    }
    return out;
  }

  function modelsConfigView(env = process.env) {
    const src = modelsSource(env);
    const raw = readModelsFile(src.file);
    const { normalizeProfile } = require('./ai-video/models');
    const defaults = isObj(raw.defaults) ? raw.defaults : {};
    const models = [];
    for (const m of Array.isArray(raw.models) ? raw.models : []) {
      if (!isObj(m) || !str(m.id)) continue;
      models.push(publicModel(normalizeProfile(m, defaults)));
    }
    const defaultVideo = publicModel(normalizeProfile({ id: '__default__', kind: 'video' }, defaults));
    const defaultImage = publicModel(normalizeProfile({ id: '__default__', kind: 'image' }, defaults));
    delete defaultVideo.id;
    delete defaultImage.id;
    return {
      source: src.source,
      canReset: src.source === 'custom',
      defaults: { video: defaultVideo, image: defaultImage },
      models,
    };
  }

  function validateModelInput(id, item, p) {
    const label = `模型「${id}」`;
    for (const field of ['label', 'family']) {
      if (item[field] !== undefined && typeof item[field] !== 'string') throw new AiConfigError(`${label}的${field === 'label' ? '显示名称' : '系列'}格式不正确`);
      if (typeof item[field] === 'string' && /[\x00-\x1f\x7f]/.test(item[field])) throw new AiConfigError(`${label}的${field === 'label' ? '显示名称' : '系列'}包含不支持的字符`);
    }
    if (typeof item.label === 'string' && item.label.trim().length > 80) throw new AiConfigError(`${label}的显示名称不能超过 80 个字符`);
    if (typeof item.family === 'string' && item.family.trim().length > 40) throw new AiConfigError(`${label}的系列不能超过 40 个字符`);
    for (const field of ['enabled', 'supportsImage', 'requiresImage', 'imageAsArray', 'allowCustomDuration']) {
      if (item[field] !== undefined && typeof item[field] !== 'boolean') {
        throw new AiConfigError(`${label}的${field === 'supportsImage' || field === 'requiresImage' || field === 'imageAsArray' ? '参考图设置' : '开关'}须为布尔值`);
      }
    }
    if (item.maxPromptLength !== undefined) {
      const n = Number(item.maxPromptLength);
      if (!Number.isInteger(n) || n < 1 || n > 20000) throw new AiConfigError(`${label}的提示词最大长度须为 1 到 20000 的整数`);
    }
    if (item.imageField !== undefined) {
      if (typeof item.imageField !== 'string' || !item.imageField.trim() || item.imageField.trim().length > 40 || /[\x00-\x1f\x7f\s]/.test(item.imageField.trim())) {
        throw new AiConfigError(`${label}的参考图字段名格式不正确`);
      }
    }
    if (item.imageFormat !== undefined && !['data_url', 'base64'].includes(item.imageFormat)) {
      throw new AiConfigError(`${label}的参考图格式只支持 data_url 或 base64`);
    }
    if (p.kind === 'video') {
      if (item.durations !== undefined) {
        if (!Array.isArray(item.durations) || !item.durations.length) throw new AiConfigError(`${label}至少需要一个可选时长`);
        for (const v of item.durations) {
          const n = Number(v);
          if (!Number.isInteger(n) || n < 1 || n > 120) throw new AiConfigError(`${label}的时长须为 1 到 120 的整数`);
        }
      }
      if (item.resolutions !== undefined) {
        if (!Array.isArray(item.resolutions) || !item.resolutions.length) throw new AiConfigError(`${label}至少需要一个可选分辨率`);
        for (const v of item.resolutions) {
          if (typeof v !== 'string' || !v.trim() || v.trim().length > 32 || /[\x00-\x1f\x7f]/.test(v)) throw new AiConfigError(`${label}的分辨率格式不正确`);
        }
      }
      if (item.defaultDuration !== undefined && !p.durations.includes(Number(item.defaultDuration))) {
        throw new AiConfigError(`${label}的默认时长必须在可选时长中`);
      }
      if (item.defaultResolution !== undefined && !p.resolutions.includes(String(item.defaultResolution).trim())) {
        throw new AiConfigError(`${label}的默认分辨率必须在可选分辨率中`);
      }
      if (item.minDuration !== undefined || item.maxDuration !== undefined) {
        const min = item.minDuration !== undefined ? Number(item.minDuration) : p.minDuration;
        const max = item.maxDuration !== undefined ? Number(item.maxDuration) : p.maxDuration;
        if (!Number.isInteger(min) || min < 1 || min > 120) throw new AiConfigError(`${label}的最短时长须为 1 到 120 的整数`);
        if (!Number.isInteger(max) || max < 1 || max > 120) throw new AiConfigError(`${label}的最长时长须为 1 到 120 的整数`);
        if (min > max) throw new AiConfigError(`${label}的最短时长不能大于最长时长`);
      }
    } else {
      if (item.sizes !== undefined) {
        if (!Array.isArray(item.sizes) || !item.sizes.length) throw new AiConfigError(`${label}至少需要一个可选尺寸`);
        for (const v of item.sizes) {
          if (typeof v !== 'string' || !/^\d{1,5}x\d{1,5}$/i.test(v.trim())) throw new AiConfigError(`${label}的尺寸格式不正确，例如 1024x1024`);
        }
      }
      if (item.defaultSize !== undefined && !p.sizes.includes(String(item.defaultSize).trim())) {
        throw new AiConfigError(`${label}的默认尺寸必须在可选尺寸中`);
      }
      if (item.imageEditMode !== undefined && !['json', 'multipart'].includes(item.imageEditMode)) {
        throw new AiConfigError(`${label}的图片编辑模式只支持 json 或 multipart`);
      }
    }
  }

  function saveModelsConfig(input, env = process.env) {
    if (!isObj(input) || !Array.isArray(input.models)) throw new AiConfigError('模型配置格式不正确');
    if (input.models.length > MAX_VIDEO_MODELS) throw new AiConfigError(`最多配置 ${MAX_VIDEO_MODELS} 个模型`);
    const src = modelsSource(env);
    const raw = readModelsFile(src.file);
    const defaults = isObj(raw.defaults) ? raw.defaults : {};
    const { normalizeProfile } = require('./ai-video/models');
    const seen = new Set();
    const models = [];
    for (const item of input.models) {
      if (!isObj(item)) throw new AiConfigError('模型配置格式不正确');
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      if (!id) throw new AiConfigError('模型 ID 不能为空');
      if (id.length > 160 || /[\x00-\x1f\x7f\s]/.test(id)) throw new AiConfigError(`模型 ID「${id.slice(0, 40)}」格式不正确（不能含空格或控制字符）`);
      if (seen.has(id)) throw new AiConfigError(`模型 ID「${id}」重复`);
      seen.add(id);
      if (item.kind !== undefined && item.kind !== 'video' && item.kind !== 'image') throw new AiConfigError(`模型「${id}」的类型无效`);
      const p = normalizeProfile({ ...item, id }, defaults);
      validateModelInput(id, item, p);
      models.push(publicModel(p));
    }
    const target = src.envSet ? src.file : modelsOverrideFile;
    const content = {
      _comment: '由网页「AI 设置 → AI 创作模型」保存。默认值来自 config/ai-video-models.json；只有启用的模型会在 AI 创作页显示。',
      defaults,
      models,
    };
    const temp = target + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(temp, JSON.stringify(content, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, target);
    } catch {
      try { fs.unlinkSync(temp); } catch {}
      throw new AiConfigError('保存模型配置失败，请检查数据目录的写入权限');
    }
    return modelsConfigView(env);
  }

  function resetModelsConfig(env = process.env) {
    const src = modelsSource(env);
    if (src.envSet) throw new AiConfigError('模型配置由环境变量 AI_VIDEO_MODELS_FILE 指定，无法在网页恢复默认');
    try { fs.unlinkSync(modelsOverrideFile); }
    catch (e) { if (!e || e.code !== 'ENOENT') throw new AiConfigError('恢复默认模型配置失败，请检查数据目录权限'); }
    return modelsConfigView(env);
  }

  function chatProvidersFile() { return path.join(dataDir, 'chat-providers.json'); }

  function exportBundle({ includeSecrets = false } = {}) {
    const bundle = {
      version: 1,
      exportedAt: new Date().toISOString(),
      aiConfig: {
        relays: data.relays.map(r => ({ id: r.id, name: r.name, baseUrl: r.baseUrl, apiKey: includeSecrets ? r.apiKey : '' })),
        services: clone(data.services),
      },
    };
    if (includeSecrets) {
      try {
        const rows = JSON.parse(fs.readFileSync(chatProvidersFile(), 'utf8'));
        if (Array.isArray(rows)) bundle.chatProviders = rows;
      } catch { /* 没有导入过的问答服务 */ }
    }
    return bundle;
  }

  function importBundle(bundle) {
    if (!isObj(bundle) || bundle.version !== 1 || !isObj(bundle.aiConfig)) throw new AiConfigError('配置文件格式不正确，需要本程序导出的 version 1 配置');
    if (bundle.chatProviders !== undefined) {
      if (!Array.isArray(bundle.chatProviders) || bundle.chatProviders.some(row => !isObj(row) || !/^[a-f0-9-]{36}$/.test(str(row.id)) || !Array.isArray(row.models) || !str(row.key))) {
        throw new AiConfigError('配置文件里的问答服务格式不正确');
      }
    }
    const view = save(bundle.aiConfig);
    if (bundle.chatProviders !== undefined) {
      const target = chatProvidersFile();
      const temp = target + '.' + crypto.randomUUID() + '.tmp';
      try {
        fs.writeFileSync(temp, JSON.stringify(bundle.chatProviders), { mode: 0o600, flag: 'wx' });
        fs.renameSync(temp, target);
      } catch {
        try { fs.unlinkSync(temp); } catch {}
        throw new AiConfigError('保存问答服务配置失败，请检查数据目录写入权限');
      }
    }
    return view;
  }

  return { publicView, save, serviceInputs, videoEnv, importFromEnv, exportBundle, importBundle, listModels, modelsConfig: modelsConfigView, saveModelsConfig, resetModelsConfig, file };
}

module.exports = { createAiConfig, AiConfigError, endpointUrl, relayBaseUrl, modelsUrl, SERVICE_NAMES, MODES, FORMATS };
