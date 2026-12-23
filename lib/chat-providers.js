'use strict';
// 网页导入的接口与服务器预设分开管理，配置中的密钥和自定义参数只在服务端使用。
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns');
const net = require('node:net');
const https = require('node:https');
const { Readable } = require('node:stream');
const { ServiceError } = require('./provider-guard');

const FORMATS = { openai: 'chat/completions', responses: 'responses', anthropic: 'messages' };
const MODEL_LIST_LIMIT = 5000;
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const str = value => typeof value === 'string' ? value.trim() : '';
const invalid = message => { throw new ServiceError(400, message); };
const printable = value => !/[\x00-\x1f\x7f]/.test(value);

const vendors = [
  [/^(?:gpt|chatgpt|openai|o[134](?:-|$)|codex|dall-e|whisper)/, 'OpenAI'],
  [/^(?:claude|anthropic)/, 'Anthropic'], [/^(?:gemini|gemma|google|palm)/, 'Google'],
  [/^deepseek/, 'DeepSeek'], [/^(?:qwen|qwq|qvq|alibaba|tongyi|通义)/, '通义千问'],
  [/^(?:kimi|moonshot)/, '月之暗面'], [/^(?:glm|chatglm|zhipu|z-ai|zai-org)/, '智谱 AI'],
  [/^(?:doubao|bytedance|字节)/, '字节跳动'], [/^(?:ernie|baidu)/, '百度'],
  [/^(?:hunyuan|tencent)/, '腾讯'], [/^(?:mistral|mixtral|codestral)/, 'Mistral AI'],
  [/^(?:llama|meta-llama|meta\/)/, 'Meta'], [/^(?:grok|x-ai|xai)/, 'xAI'],
  [/^(?:minimax|abab)/, 'MiniMax'], [/^yi-/, '零一万物'], [/^(?:cohere|command-r)/, 'Cohere'],
];

// 中转站可能把全部模型的 owned_by 都写成同一个值。先看模型系列，再看命名空间和所有者。
function vendorFor(model, owner = '') {
  const parts = model.toLowerCase().split('/');
  const known = value => vendors.find(([pattern]) => pattern.test(value))?.[1];
  const family = known(parts.at(-1)) || known(parts[0]);
  if (family) return family;
  const fallback = [str(owner), model.includes('/') ? model.split('/')[0] : ''].find(v =>
    v && v.length <= 60 && printable(v) && !/^(system|organization|user|unknown|default|public|library)$/i.test(v));
  return fallback ? known(fallback.toLowerCase()) || fallback : '未标注';
}

function endpoints(address, format = 'openai', exact = false) {
  const url = new URL(address);
  const base = (url.pathname.replace(/\/+$/, '') || '/v1').replace(/\/(chat\/completions|models|responses|messages)$/, '');
  url.pathname = base + '/models';
  const modelsUrl = url.href;
  url.pathname = base + '/' + FORMATS[format];
  return { modelsUrl, url: exact ? address : url.href };
}

function requestHeaders(cfg) {
  const headers = { ...cfg.headers };
  if (cfg.format === 'anthropic') headers['anthropic-version'] ||= '2023-06-01';
  const auth = cfg.auth || (cfg.format === 'anthropic' ? 'x-api-key' : 'bearer');
  if (auth === 'bearer') headers.authorization = 'Bearer ' + cfg.key;
  else headers[auth] = cfg.key;
  return headers;
}

// 网页可填任意服务域名。连线时只使用本次解析中允许的公网 IP，避免二次解析到本机或内网。
const reserved = new net.BlockList();
for (const cidr of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3', '2001::/23', '2001:db8::/32', '2002::/16']) {
  const [address, bits] = cidr.split('/');
  reserved.addSubnet(address, +bits, net.isIPv6(address) ? 'ipv6' : 'ipv4');
}
function publicIp(address) {
  if (net.isIPv4(address)) return !reserved.check(address);
  return net.isIPv6(address) && /^[23][0-9a-f]{3}:/i.test(address) && !reserved.check(address, 'ipv6');
}
function validateAddress(value, trusted) {
  let address;
  try { address = new URL(value); } catch { invalid('请输入完整的接口 URL'); }
  if (value.length > 2048 || !/^https?:$/.test(address.protocol) || address.username || address.password ||
      address.search || address.hash || !printable(value)) invalid('接口 URL 不能带账号、密码、查询参数或片段');
  if (!trusted.has(address.origin)) {
    const host = address.hostname.replace(/^\[|\]$/g, '');
    if (address.protocol !== 'https:' || /(^|\.)localhost\.?$/i.test(host) || (net.isIP(host) && !publicIp(host))) {
      invalid('请使用公网 HTTPS 地址。内网服务需要先在服务器配置可信来源');
    }
  }
  return address;
}
function lookupPublic(host, opts, callback) {
  dns.lookup(host, { all: true, family: opts.family }, (error, results) => {
    const rows = results?.filter(row => publicIp(row.address));
    if (error || !rows?.length) return callback(new Error('无法连接公网接口'));
    if (opts.all) return callback(null, rows);
    callback(null, rows[0].address, rows[0].family);
  });
}
function providerFetch(url, { method, headers, body, signal }) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method, headers, signal, lookup: lookupPublic, agent: false }, res => {
      const status = res.statusCode;
      resolve({ ok: status >= 200 && status < 300, status, headers: new Headers(res.headers), body: Readable.toWeb(res) });
    });
    req.on('error', reject);
    req.end(body);
  });
}

function cleanSettings(value, headers) {
  if (!isObject(value) || JSON.stringify(value).length > 8192 || Object.keys(value).length > 40) {
    invalid('额外请求头和参数须为 JSON 对象，每项最多 8192 字符、40 个字段');
  }
  const result = {};
  for (const [name, field] of Object.entries(value)) {
    const key = headers ? name.toLowerCase() : name;
    if (!/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(key) || ['constructor', 'prototype'].includes(key)) invalid('额外设置字段名称无效');
    if (headers) {
      if (/^(?:authorization|api-key|x-api-key|host|cookie|content-.*|accept|accept-encoding|connection|transfer-encoding|upgrade|expect|te|trailer|proxy-.*|forwarded|x-forwarded-.*)$/i.test(key)
          || typeof field !== 'string' || !/^[\x20-\x7e]+$/.test(field)) invalid('额外请求头无效，请检查字段名称和值，认证方式请单独选择');
    } else if (['model', 'messages', 'input', 'stream', 'store'].includes(key)) invalid('额外参数不能覆盖模型、对话内容、流式或存储设置');
    result[key] = field;
  }
  return result;
}

function cleanModels(models) {
  if (!Array.isArray(models) || !models.length || models.length > MODEL_LIST_LIMIT) invalid('请选择或填写要导入的模型');
  const seen = new Set();
  return models.map(row => {
    const model = str(row?.model), label = str(row?.label) || model;
    const vendor = str(row?.vendor) || vendorFor(model);
    if (!model || model.length > 1024 || label.length > 1024 || vendor.length > 60 || !printable(model + label + vendor)) {
      invalid('请检查模型 ID、显示名称和厂商，厂商最多 60 字');
    }
    if (seen.has(model)) invalid('同一服务中的模型 ID 不能重复');
    seen.add(model);
    return { model, label, vendor };
  });
}

function createProviderStore({ dataDir, trustedOrigins = '', fetchImpl }) {
  const trusted = new Set(str(trustedOrigins).split(',').map(v => v.trim().replace(/\/+$/, '')));
  const file = path.join(dataDir, 'chat-providers.json');
  let entries = [], damaged = false;
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(saved)) throw new Error();
    entries = saved.map(row => {
      if (!/^[a-f0-9-]{36}$/.test(row.id)) throw new Error();
      return { ...prepare(row), id: row.id, models: cleanModels(row.models) };
    });
  } catch (e) { damaged = e.code !== 'ENOENT'; }

  function find(id) {
    const entry = entries.find(row => row.id === id);
    if (!entry) throw new ServiceError(404, '该服务已不存在，请重新打开设置');
    return entry;
  }

  function prepare(input, previous) {
    if (!isObject(input)) invalid('请填写服务配置');
    const address = validateAddress(str(input.url), trusted);
    const url = address.href;
    const name = str(input.name) || address.host;
    const format = input.format ?? 'openai', auth = input.auth ?? '';
    if (name.length > 60 || !printable(name)) invalid('服务名称最多 60 字');
    if (typeof format !== 'string' || !Object.hasOwn(FORMATS, format)) invalid('请选择支持的接口格式');
    if (!['', 'bearer', 'x-api-key', 'api-key'].includes(auth)) invalid('请选择支持的认证方式');
    const unchanged = previous && previous.url === url && previous.format === format && previous.exact === !!input.exact;
    const key = str(input.key) || (unchanged && previous.key);
    if (!key || key.length > 4096 || !/^[\x21-\x7e]+$/.test(key)) {
      invalid(previous && !unchanged ? '接口地址或格式改变后请重新填写 API Key' : '请输入有效的 API Key');
    }
    const timeoutSec = input.timeoutSec ?? null;
    if (timeoutSec !== null && (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 300)) invalid('超时须为 1 到 300 秒的整数');
    const headers = cleanSettings(input.headers ?? (unchanged ? previous.headers : {}), true);
    const extra = cleanSettings(input.extra ?? (unchanged ? previous.extra : {}), false);
    return { name, url, key, format, auth, headers, extra, timeoutSec, exact: !!input.exact, stream: input.stream !== false };
  }

  function commit(next) {
    if (damaged) throw new ServiceError(500, '模型配置文件无法读取，请先检查服务器上的 chat-providers.json');
    const temp = file + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temp, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, file);
      entries = next;
    } catch {
      try { fs.unlinkSync(temp); } catch {}
      throw new ServiceError(500, '保存模型配置失败，请检查数据目录写入权限');
    }
  }

  function summary(entry) {
    const { id, name, url, format, auth, stream, timeoutSec, exact, models, headers, extra } = entry;
    return { id, name, url, format, auth, stream, timeoutSec, exact, models,
      hasHeaders: !!Object.keys(headers).length, hasExtra: !!Object.keys(extra).length };
  }

  function config(entry) {
    return { ...entry, ...endpoints(entry.url, entry.format, entry.exact), imported: true };
  }

  return {
    list() {
      if (damaged) throw new ServiceError(500, '请检查服务器上的 chat-providers.json');
      return entries.map(summary);
    },
    preview(input) { return config(prepare(input, input?.id ? find(input.id) : null)); },
    save(input, id) {
      const entry = { ...prepare(input, id ? find(id) : null), id: id || crypto.randomUUID(), models: cleanModels(input.models) };
      if (entries.some(row => row.id !== id && row.name.toLowerCase() === entry.name.toLowerCase())) {
        throw new ServiceError(409, '已有同名服务，请更换服务名称或编辑已有服务');
      }
      if (!id && entries.length >= 30) invalid('最多可添加 30 个服务');
      if (entry.models.length + entries.reduce((sum, p) => sum + (p.id === id ? 0 : p.models.length), 0) > MODEL_LIST_LIMIT) {
        invalid('网页导入的模型合计不能超过 5000 个');
      }
      commit(id ? entries.map(row => row.id === id ? entry : row) : [...entries, entry]);
      return summary(entry);
    },
    remove(id) {
      find(id);
      commit(entries.filter(row => row.id !== id));
      return { ok: true };
    },
    models() {
      return entries.flatMap(entry => {
        const cfg = config(entry);
        return entry.models.map(row => ({ ...cfg, ...row, provider: entry.name, id: 'import:' + entry.id + ':' + row.model }));
      });
    },
    fetch(url, options) {
      validateAddress(url, trusted);
      if (fetchImpl) return fetchImpl(url, options);
      return trusted.has(new URL(url).origin) ? fetch(url, options) : providerFetch(url, options);
    },
  };
}

module.exports = { createProviderStore, endpoints, requestHeaders, vendorFor, MODEL_LIST_LIMIT };
