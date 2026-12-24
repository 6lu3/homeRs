'use strict';
// 视频后端抽象：submit / poll / listModels。业务层只依赖这个接口，迁移官方 SDK 时替换实现即可。
// 对接 token.sanlingsk.com 的实现中，字段解析采取“多候选键 + 防御式提取”；
// 不确定的字段（如 Sora/Veo 的时长与分辨率命名）集中标记 TODO，联调后按实际响应修正。
const { UpstreamError } = require('./status');
const { redactText } = require('./log');

const MAX_JSON_BYTES = 2 * 1024 * 1024;

async function readJsonLimited(res, maxBytes = MAX_JSON_BYTES) {
  const len = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : NaN);
  if (Number.isFinite(len) && len > maxBytes) {
    try { await res.body?.cancel?.(); } catch { /* 忽略 */ }
    throw new UpstreamError('上游响应过大', { code: 'invalid_response' });
  }
  let text;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        try { await reader.cancel(); } catch { /* 忽略 */ }
        throw new UpstreamError('上游响应过大', { code: 'invalid_response' });
      }
      chunks.push(Buffer.from(value));
    }
    text = Buffer.concat(chunks).toString('utf8');
  } else {
    text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new UpstreamError('上游响应过大', { code: 'invalid_response' });
  }
  try { return { json: JSON.parse(text), text }; }
  catch { throw new UpstreamError('上游返回不是有效的 JSON', { code: 'invalid_response', bodyText: text.slice(0, 2000) }); }
}

const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const firstString = (obj, keys) => {
  for (const k of keys) {
    const v = obj && obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return '';
};
const firstValue = (obj, keys) => {
  for (const k of keys) {
    if (obj && obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k];
  }
  return undefined;
};

// 把上游错误体转成安全、可读的消息：不包含 key，长度受控。
function extractErrorMessage(payload, text, status) {
  const data = isObj(payload) ? (isObj(payload.data) ? payload.data : payload) : {};
  const raw = firstString(data, ['error', 'error_message', 'message', 'msg', 'fail_reason', 'detail'])
    || (isObj(data.error) ? firstString(data.error, ['message', 'msg', 'code']) : '')
    || (typeof payload === 'string' ? payload : '');
  const msg = redactText(raw, 200);
  return msg || `上游服务返回 HTTP ${status}`;
}

function extractTaskId(payload) {
  const root = isObj(payload) ? payload : {};
  const data = isObj(root.data) ? root.data : root;
  const nested = isObj(data.data) ? data.data : null;
  return firstString(data, ['task_id', 'taskId', 'id', 'job_id', 'jobId'])
    || (nested ? firstString(nested, ['task_id', 'taskId', 'id']) : '')
    || firstString(root, ['task_id', 'taskId', 'id']);
}

function extractStatusRaw(payload) {
  const root = isObj(payload) ? payload : {};
  const data = isObj(root.data) ? root.data : root;
  const nested = isObj(data.data) ? data.data : null;
  const out = nested && isObj(nested.output) ? nested.output : null;
  return firstString(data, ['status', 'task_status', 'taskStatus', 'state'])
    || firstString(root, ['status', 'state'])
    || (out ? firstString(out, ['task_status', 'status']) : '')
    || (nested ? firstString(nested, ['task_status', 'status']) : '');
}

function extractErrorCode(payload) {
  const root = isObj(payload) ? payload : {};
  const data = isObj(root.data) ? root.data : root;
  return firstString(data, ['error_code', 'errorCode', 'code', 'fail_code']) || firstString(root, ['error_code', 'errorCode', 'code']);
}

function extractVideoUrl(payload) {
  const root = isObj(payload) ? payload : {};
  const data = isObj(root.data) ? root.data : root;
  const direct = firstString(data, ['video_url', 'videoUrl', 'url', 'result_url', 'output_url', 'download_url']);
  if (direct) return direct;
  // 兼容中转站把真实结果嵌在 data.data.output 里的结构
  const deepOutput = isObj(data.data) && isObj(data.data.output) ? data.data.output : null;
  if (deepOutput) {
    const u = firstString(deepOutput, ['video_url', 'videoUrl', 'url', 'download_url', 'result_url']);
    if (u) return u;
  }
  for (const key of ['result', 'output', 'video', 'videos', 'data']) {
    const v = data[key];
    if (typeof v === 'string' && /^https?:\/\//i.test(v)) return v;
    if (isObj(v)) {
      const nested = firstString(v, ['video_url', 'videoUrl', 'url', 'download_url', 'result_url']);
      if (nested) return nested;
      if (Array.isArray(v.videos) && v.videos.length) {
        const first = v.videos[0];
        if (typeof first === 'string') return first;
        if (isObj(first)) {
          const nested2 = firstString(first, ['video_url', 'videoUrl', 'url', 'download_url']);
          if (nested2) return nested2;
        }
      }
    }
    if (Array.isArray(v) && v.length) {
      const first = v[0];
      if (typeof first === 'string') return first;
      if (isObj(first)) {
        const nested2 = firstString(first, ['video_url', 'videoUrl', 'url', 'download_url']);
        if (nested2) return nested2;
      }
    }
  }
  return '';
}

// 图片结果提取：兼容 OpenAI 风格 data:[{url|b64_json}] 与常见中转字段。
function stripDataUrl(v) {
  const s = String(v || '').trim();
  const m = s.match(/^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/s);
  return m ? m[1].replace(/\s+/g, '') : '';
}

function extractImageData(payload) {
  const root = isObj(payload) ? payload : {};
  const data = isObj(root.data) ? root.data : root;
  const candidates = [];
  if (Array.isArray(root.data)) candidates.push(...root.data);
  if (Array.isArray(data.data)) candidates.push(...data.data);
  if (Array.isArray(data.images)) candidates.push(...data.images);
  if (Array.isArray(data)) candidates.push(...data);
  if (isObj(data.image)) candidates.push(data.image);
  candidates.push(data, root);
  for (const item of candidates) {
    if (!item) continue;
    if (typeof item === 'string') {
      if (/^https?:\/\//i.test(item)) return { url: item, b64: '' };
      if (/^data:image\//i.test(item)) return { url: '', b64: stripDataUrl(item) };
      continue;
    }
    if (isObj(item)) {
      const b64raw = firstValue(item, ['b64_json', 'b64', 'base64', 'image_base64', 'imageBase64']);
      const b64 = b64raw ? stripDataUrl(b64raw) || String(b64raw).replace(/\s+/g, '') : '';
      const url = firstString(item, ['image_url', 'imageUrl', 'url', 'download_url', 'result_url']);
      if (url) return { url, b64: '' };
      if (b64) return { url: '', b64 };
    }
  }
  return { url: '', b64: '' };
}

function extractProgressRaw(payload) {
  const root = isObj(payload) ? payload : {};
  const data = isObj(root.data) ? root.data : root;
  return firstValue(data, ['progress', 'percent', 'percentage']) ?? firstValue(root, ['progress', 'percent', 'percentage']);
}

// 成本字段兼容多种命名；解析失败返回 null，由账本层记 0 并保留原始响应。
function extractCost(payload) {
  const root = isObj(payload) ? payload : {};
  const sources = [root, isObj(root.data) ? root.data : null, isObj(root.usage) ? root.usage : null, isObj(root.data) && isObj(root.data.usage) ? root.data.usage : null].filter(Boolean);
  const keys = ['cost', 'total_cost', 'totalCost', 'amount', 'price', 'credits', 'credit', 'usage_cost', 'fee'];
  for (const src of sources) {
    for (const k of keys) {
      if (src[k] === undefined || src[k] === null || src[k] === '') continue;
      let n;
      if (typeof src[k] === 'number') n = src[k];
      else {
        const cleaned = String(src[k]).replace(/[^\d.+-]/g, '');
        n = cleaned === '' || cleaned === '.' || cleaned === '-' || cleaned === '+' ? NaN : Number(cleaned);
      }
      if (Number.isFinite(n)) return { amount: n, currency: String(src.currency || src.unit || ''), raw: src[k], parseStatus: 'parsed' };
      return { amount: 0, currency: '', raw: src[k], parseStatus: 'parse_failed' };
    }
  }
  return { amount: 0, currency: '', raw: null, parseStatus: 'missing' };
}

// 参考图在视频请求里的编码：data_url（默认，data:image/...;base64,...）、base64（仅原始 base64）、
// 以及是否包成数组（Vidu 的 images 字段）。由模型 profile 配置，出错时可自动尝试其他常见格式。
function encodeVideoImage(dataUrl, profile) {
  const fmt = profile.imageFormat === 'base64' ? 'base64' : 'data_url';
  const value = fmt === 'base64' ? (stripDataUrl(dataUrl) || dataUrl) : dataUrl;
  return profile.imageAsArray === true ? [value] : value;
}

function videoImageVariants(profile) {
  const field = profile.imageField || 'image';
  const fmt = profile.imageFormat === 'base64' ? 'base64' : 'data_url';
  const arr = profile.imageAsArray === true;
  const first = { imageField: field, imageFormat: fmt, imageAsArray: arr };
  const all = [
    first,
    { imageField: field, imageFormat: fmt === 'base64' ? 'data_url' : 'base64', imageAsArray: arr },
    { imageField: 'image', imageFormat: 'base64', imageAsArray: false },
    { imageField: 'image', imageFormat: 'data_url', imageAsArray: false },
    { imageField: 'images', imageFormat: 'base64', imageAsArray: true },
    { imageField: 'images', imageFormat: 'data_url', imageAsArray: true },
    { imageField: 'images', imageFormat: 'base64', imageAsArray: false },
    { imageField: 'images', imageFormat: 'data_url', imageAsArray: false },
    { imageField: 'image', imageFormat: 'base64', imageAsArray: true },
    { imageField: 'image', imageFormat: 'data_url', imageAsArray: true },
  ];
  const seen = new Set();
  return all.filter(v => {
    const key = v.imageField + '|' + v.imageFormat + '|' + v.imageAsArray;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function isVideoImageFallbackEligible(err) {
  if (!err) return false;
  const msg = `${err.message || ''} ${err.bodyText || ''}`;
  if (/content.?moder|moderation|审核|违规|敏感|insufficient|balance|余额|quota|billing/i.test(msg)) return false;
  const status = Number(err.status);
  const paramLike = status === 400 || status === 422 || /invalid.?param|参数/i.test(msg);
  const imageLike = /image|图片|解码|decode|first_frame|参考图/i.test(msg);
  return paramLike && imageLike;
}

function buildSubmitBody(profile, request) {
  // 图片模型走 OpenAI 兼容的 /v1/images/generations（TODO：与中转站确认实际字段与返回格式）。
  if (profile.kind === 'image') {
    const body = {
      model: profile.id,
      prompt: request.prompt,
      size: request.resolution || request.size || profile.defaultSize || '1024x1024',
      n: 1,
    };
    // 参考图/垫图：以 data URL 传入，字段名由 profile.imageField 控制（默认 image）。
    // TODO(image-edit): 若中转站对参考图要求别的字段名（如 image_url / images）或走 multipart
    // /v1/images/edits，改配置里的 imageField / imageEditMode 或在此按 family 映射即可。
    if (profile.supportsImage && request.imageDataUrl) {
      body[profile.imageField || 'image'] = request.imageDataUrl;
    }
    return body;
  }
  // 通用字段；TODO：真实联调确认中转站对每个模型要求的字段名（例如 Sora 可能用 seconds/size）。
  // 目前按 profile.family 留出适配点，默认发送 duration/resolution。
  const body = {
    model: profile.id,
    prompt: request.prompt,
    duration: request.duration,
    resolution: request.resolution,
  };
  // 图生视频：把用户上传的图片以 data URL 传入；字段名由 profile.imageField 控制（默认 image）。
  // TODO(i2v): 各家实际字段名可能不同（如 Kling 的 image、Vidu 的 images、Wan 的 first_frame_image），
  // 如中转站要求不同字段，改配置文件里的 imageField 或在此按 family 映射即可。
  if (profile.supportsImage && request.imageDataUrl) {
    const field = profile.imageField || 'image';
    body[field] = encodeVideoImage(request.imageDataUrl, profile);
  }
  if (profile.family === 'kling') {
    // TODO(kling): 确认 kling 系列是否需要 mode / aspect_ratio 等额外字段；未确认前不发送额外字段，避免被中转站拒绝。
  }
  if (profile.family === 'sora') {
    // TODO(sora): 中转站若要求 seconds/size，在这里改映射，不改业务层。
  }
  if (profile.family === 'veo') {
    // TODO(veo): 确认 veo 系列时长/分辨率字段名。
  }
  if (profile.family === 'wan') {
    // TODO(wan): 确认万相 wan3.0-video / wan3_480 / wan3_720 / wan3_1080 是否接受 duration/resolution 字段。
  }
  if (profile.family === 'seedance') {
    // TODO(seedance): 确认 Doubao-Seedance 系列时长/分辨率字段名。
  }
  if (profile.family === 'vidu') {
    // TODO(vidu): 确认 Vidu 系列时长/分辨率字段名。
  }
  if (profile.family === 't2v') {
    // TODO(t2v): 确认通用 t2v 系列时长/分辨率字段名。
  }
  return body;
}

function isSuccessCode(code) {
  if ([0, 200, '0', '200'].includes(code)) return true;
  if (typeof code === 'string') {
    const c = code.trim().toLowerCase();
    return c === 'success' || c === 'succeeded' || c === 'ok';
  }
  return false;
}

function parseDataUrl(dataUrl) {
  const m = String(dataUrl || '').match(/^data:([^;,]+);base64,(.+)$/s);
  if (!m) return null;
  const buffer = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  if (!buffer.length) return null;
  return { mime: m[1], buffer };
}

function isImageFallbackEligible(err) {
  if (!err) return false;
  const msg = `${err.message || ''} ${err.code || ''} ${err.bodyText || ''}`;
  if (/content.?moder|moderation|审核|违规|敏感|insufficient|balance|余额|额度|quota|billing/i.test(msg)) return false;
  return [400, 404, 405, 415, 422].includes(Number(err.status));
}

function buildImageSubmitResult(json, text) {
  const taskId = extractTaskId(json);
  const image = extractImageData(json);
  const hasImmediate = !!(image.url || image.b64);
  if (!taskId && !hasImmediate) throw new UpstreamError('上游未返回任务 ID', { code: 'invalid_response', bodyText: text.slice(0, 2000) });
  return {
    upstreamTaskId: taskId,
    statusRaw: extractStatusRaw(json) || (hasImmediate ? 'succeeded' : 'submitted'),
    errorCode: extractErrorCode(json),
    errorMessage: '',
    videoUrl: image.url,
    imageUrl: image.url,
    imageB64: image.b64,
    progress: extractProgressRaw(json),
    cost: extractCost(json),
    raw: text.slice(0, 4000),
  };
}

class TokenSanlingBackend {
  constructor({ baseUrl, apiKey, fetchImpl = globalThis.fetch, timeoutMs = 30000, imageTimeoutMs = 180000, log = () => {} }) {
    this.name = 'sanling';
    this.baseUrl = String(baseUrl || 'https://token.sanlingsk.com').replace(/\/+$/, '');
    this.apiKey = String(apiKey || '');
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.imageTimeoutMs = imageTimeoutMs;
    this.log = log;
  }

  ready() { return !!this.apiKey && this.baseUrl.startsWith('https://'); }

  async request(method, path, body, options = {}) {
    if (!this.ready()) throw new UpstreamError('视频服务未配置', { code: 'not_configured' });
    const headers = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: 'application/json',
      'User-Agent': 'home-inventory-ai-video/1.0',
    };
    let fetchBody;
    if (options.formData) {
      fetchBody = options.formData;
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      fetchBody = JSON.stringify(body);
    }
    const effectiveTimeout = Number(options.timeoutMs) || this.timeoutMs;
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(Math.max(1, Math.min(effectiveTimeout, 2 ** 31 - 1))) : undefined;
    let res;
    try {
      res = await this.fetchImpl(this.baseUrl + path, {
        method, headers, body: fetchBody, signal, redirect: 'error',
      });
    } catch (e) {
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new UpstreamError('上游请求超时', { timeout: true, code: 'timeout' });
      const err = new UpstreamError('连接上游失败', { code: e && e.code ? e.code : 'network_error' });
      err.network = true;
      throw err;
    }
    let parsed;
    try { parsed = await readJsonLimited(res); }
    catch (e) {
      if (!res.ok) throw new UpstreamError(`上游服务返回 HTTP ${res.status}`, { status: res.status, bodyText: '' });
      throw e;
    }
    const { json, text } = parsed;
    if (!res.ok) {
      throw new UpstreamError(extractErrorMessage(json, text, res.status), {
        status: res.status, code: extractErrorCode(json), bodyText: text.slice(0, 2000),
      });
    }
    // 有些中转站 HTTP 200 但 code 非成功码，视为业务错误。
    // 兼容数字 0/200 以及 New API 等中转站使用的 "success"/"ok" 字符串成功码。
    if (isObj(json) && json.code !== undefined && !isSuccessCode(json.code)) {
      throw new UpstreamError(extractErrorMessage(json, text, res.status), {
        status: res.status, code: String(json.code), bodyText: text.slice(0, 2000),
      });
    }
    return { json, text };
  }

  async submitImageJson(request, profile) {
    // TODO(image): 确认中转站图片接口路径；默认按 OpenAI 兼容的 /v1/images/generations。
    // 图片生成是同步接口，耗时通常明显长于普通请求，使用更长的 imageTimeoutMs
    const { json, text } = await this.request('POST', '/v1/images/generations', buildSubmitBody(profile, request), { timeoutMs: this.imageTimeoutMs });
    return buildImageSubmitResult(json, text);
  }

  async submitImageMultipart(request, profile) {
    const parsed = parseDataUrl(request.imageDataUrl);
    if (!parsed) throw new UpstreamError('参考图片数据无效', { code: 'invalid_image' });
    // TODO(image-edit): OpenAI 兼容的图片编辑接口；文件字段名与附加字段按 profile.imageField 发送。
    const fd = new FormData();
    fd.append('model', profile.id);
    fd.append('prompt', request.prompt);
    fd.append('size', request.resolution || request.size || profile.defaultSize || '1024x1024');
    fd.append('n', '1');
    const field = profile.imageField || 'image';
    const ext = parsed.mime === 'image/jpeg' ? 'jpg' : parsed.mime === 'image/webp' ? 'webp' : 'png';
    fd.append(field, new Blob([parsed.buffer], { type: parsed.mime }), `reference.${ext}`);
    const { json, text } = await this.request('POST', '/v1/images/edits', undefined, { formData: fd, timeoutMs: this.imageTimeoutMs });
    return buildImageSubmitResult(json, text);
  }

  // 带参考图的图片生成：按 profile.imageEditMode 先尝试一种接口（JSON 附加 image 字段或 multipart /images/edits），
  // 若上游以参数/路径/格式类 4xx 拒绝，再自动回退到另一种，兼容不同中转站实现。
  async submitImage(request, profile) {
    if (!request.imageDataUrl) return this.submitImageJson(request, profile);
    const first = profile.imageEditMode === 'multipart' ? 'multipart' : 'json';
    const order = first === 'multipart' ? ['multipart', 'json'] : ['json', 'multipart'];
    let lastErr;
    for (let i = 0; i < order.length; i++) {
      const kind = order[i];
      try {
        return kind === 'multipart' ? await this.submitImageMultipart(request, profile) : await this.submitImageJson(request, profile);
      } catch (e) {
        lastErr = e;
        if (i === order.length - 1 || !isImageFallbackEligible(e)) throw e;
        this.log(`图片参考图接口 ${kind} 不被接受，自动尝试另一种格式：${e && e.message ? e.message : e}`);
      }
    }
    throw lastErr;
  }

  async submitVideoOnce(request, profile) {
    const body = buildSubmitBody(profile, request);
    const { json, text } = await this.request('POST', '/v1/video/generations', body);
    const taskId = extractTaskId(json);
    if (!taskId) throw new UpstreamError('上游未返回任务 ID', { code: 'invalid_response', bodyText: text.slice(0, 2000) });
    return {
      upstreamTaskId: taskId,
      statusRaw: extractStatusRaw(json) || 'submitted',
      errorCode: extractErrorCode(json),
      errorMessage: '',
      videoUrl: extractVideoUrl(json),
      imageUrl: '',
      imageB64: '',
      progress: extractProgressRaw(json),
      cost: extractCost(json),
      raw: text.slice(0, 4000),
    };
  }

  async submit(request, { profile }) {
    if (profile.kind === 'image') return this.submitImage(request, profile);
    if (!request.imageDataUrl || !profile.supportsImage) return this.submitVideoOnce(request, profile);
    // 不同模型对参考图的字段名/编码要求不同（Kling 需原始 base64、Vidu 需 images 数组等）。
    // 先按配置发送；若上游明确报图片解码/缺字段类参数错误，再自动尝试其他常见格式。
    const variants = videoImageVariants(profile);
    let lastErr;
    for (let i = 0; i < variants.length; i++) {
      const prof = Object.assign({}, profile, variants[i]);
      try {
        const result = await this.submitVideoOnce(request, prof);
        result.imageVariant = variants[i].imageField + '/' + variants[i].imageFormat + (variants[i].imageAsArray ? '[]' : '');
        return result;
      } catch (e) {
        lastErr = e;
        if (i === variants.length - 1 || !isVideoImageFallbackEligible(e)) throw e;
        const label = variants[i].imageField + '/' + variants[i].imageFormat + (variants[i].imageAsArray ? '[]' : '');
        this.log(`${profile.id} 参考图格式 ${label} 不被接受，尝试其他格式：${e && e.message ? e.message : e}`);
      }
    }
    throw lastErr;
  }

  async poll(upstreamTaskId, { profile } = {}) {
    const isImage = !!(profile && profile.kind === 'image');
    // TODO(image): 确认异步图片任务查询路径；默认与 OpenAI 兼容的 /v1/images/generations/{id}。
    const endpoint = isImage ? `/v1/images/generations/${encodeURIComponent(upstreamTaskId)}` : `/v1/video/generations/${encodeURIComponent(upstreamTaskId)}`;
    const { json, text } = await this.request('GET', endpoint);
    const errorCode = extractErrorCode(json);
    const image = isImage ? extractImageData(json) : { url: '', b64: '' };
    return {
      statusRaw: extractStatusRaw(json),
      errorCode,
      errorMessage: extractErrorMessage(json, text, 200) === `上游服务返回 HTTP 200` ? '' : extractErrorMessage(json, text, 200),
      videoUrl: isImage ? image.url : extractVideoUrl(json),
      imageUrl: image.url,
      imageB64: image.b64,
      progress: extractProgressRaw(json),
      cost: extractCost(json),
      raw: text.slice(0, 4000),
    };
  }

  async listModels() {
    const { json } = await this.request('GET', '/v1/models');
    const root = isObj(json) ? json : {};
    const arr = Array.isArray(root.data) ? root.data
      : Array.isArray(root.models) ? root.models
        : Array.isArray(root.data && root.data.models) ? root.data.models : [];
    const ids = [];
    for (const item of arr) {
      if (typeof item === 'string') ids.push(item);
      else if (isObj(item)) {
        const id = firstString(item, ['id', 'model', 'name']);
        if (id) ids.push(id);
      }
    }
    return ids;
  }
}

// 按模型家族路由到对应 backend；目前所有模型都走中转站，预留注册表方便以后换官方 SDK。
function createBackendRegistry({ backends = {}, familyBackend = {} } = {}) {
  return {
    forModel(modelId) {
      const s = String(modelId || '').toLowerCase();
      let family = 'generic';
      if (s.startsWith('kling')) family = 'kling';
      else if (s.startsWith('sora')) family = 'sora';
      else if (s.startsWith('veo')) family = 'veo';
      const name = familyBackend[family] || familyBackend.generic || 'sanling';
      const backend = backends[name];
      if (!backend) throw new Error(`未注册视频后端：${name}`);
      return backend;
    },
    get(name) { return backends[name]; },
    list() { return Object.keys(backends); },
  };
}

module.exports = {
  TokenSanlingBackend, createBackendRegistry, readJsonLimited,
  extractTaskId, extractStatusRaw, extractVideoUrl, extractImageData, extractCost, extractErrorMessage, buildSubmitBody,
};
