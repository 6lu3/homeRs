'use strict';
// 按模型维护参数 profile：从配置文件加载，并用 GET /v1/models 的实际返回做可用性过滤。
// 只有配置文件中声明且启用的视频模型会暴露给前端，中转站的其他模型不会进入列表。
const fs = require('node:fs');
const path = require('node:path');
const { AiVideoError } = require('./status');

const POSITIONS = new Set(['top-left', 'top-right', 'bottom-left', 'bottom-right', 'center']);

function familyFromId(id) {
  const s = String(id || '').toLowerCase();
  if (s.startsWith('kling')) return 'kling';
  if (s.startsWith('sora')) return 'sora';
  if (s.startsWith('veo')) return 'veo';
  if (s.startsWith('wan')) return 'wan';
  if (s.startsWith('vidu')) return 'vidu';
  if (s.startsWith('doubao-seedance')) return 'seedance';
  if (s.startsWith('t2v')) return 't2v';
  return 'generic';
}

function normalizeProfile(model, defaults) {
  const d = defaults || {};
  const id = String(model.id || '').trim();
  const kind = (model.kind || d.kind) === 'image' ? 'image' : 'video';
  const pick = (v, list, fallback) => (list.includes(v) ? v : list.includes(fallback) ? fallback : list[0]);
  if (kind === 'image') {
    const sizes = [...new Set((Array.isArray(model.sizes) && model.sizes.length ? model.sizes : d.sizes || ['1024x1024']).map(s => String(s).trim()).filter(Boolean))];
    const cleanSizes = sizes.length ? sizes : ['1024x1024'];
    const supportsImage = model.supportsImage !== undefined ? model.supportsImage === true : d.supportsImage === true;
    const requiresImage = supportsImage && model.requiresImage === true;
    const editModeRaw = model.imageEditMode || d.imageEditMode;
    const imageFormat = (model.imageFormat !== undefined ? model.imageFormat : d.imageFormat) === 'base64' ? 'base64' : 'data_url';
    const imageAsArray = (model.imageAsArray !== undefined ? model.imageAsArray : d.imageAsArray) === true;
    return {
      id, kind, family: String(model.family || familyFromId(id)),
      label: String(model.label || id).slice(0, 80),
      durations: [], resolutions: [], defaultDuration: 0, defaultResolution: '',
      sizes: cleanSizes, defaultSize: pick(String(model.defaultSize || d.defaultSize || ''), cleanSizes, ''),
      allowCustomDuration: false, minDuration: 0, maxDuration: 0,
      supportsImage, requiresImage, imageField: String(model.imageField || d.imageField || 'image'),
      imageFormat, imageAsArray,
      imageEditMode: editModeRaw === 'multipart' ? 'multipart' : 'json',
      maxPromptLength: Math.max(1, Math.min(20000, Number(model.maxPromptLength) || Number(d.maxPromptLength) || 2000)),
      enabled: model.enabled !== false, source: String(model.source || 'config'),
    };
  }
  const durations = Array.isArray(model.durations) && model.durations.length ? model.durations : d.durations || [5, 10];
  const resolutions = Array.isArray(model.resolutions) && model.resolutions.length ? model.resolutions : d.resolutions || ['720p', '1080p'];
  const cleanDurations = [...new Set(durations.map(Number).filter(n => Number.isInteger(n) && n > 0 && n <= 120))].sort((a, b) => a - b);
  const cleanRes = [...new Set(resolutions.map(s => String(s).trim()).filter(Boolean))];
  const defaultDuration = pick(Number(model.defaultDuration), cleanDurations, Number(d.defaultDuration));
  const defaultResolution = pick(String(model.defaultResolution || ''), cleanRes, String(d.defaultResolution || ''));
  const allowCustomDuration = model.allowCustomDuration !== undefined ? model.allowCustomDuration === true : d.allowCustomDuration === true;
  const minDuration = Math.max(1, Math.min(120, Number(model.minDuration) || Number(d.minDuration) || 2));
  const maxDuration = Math.max(minDuration, Math.min(120, Number(model.maxDuration) || Number(d.maxDuration) || 30));
  const supportsImage = model.supportsImage !== undefined ? model.supportsImage === true : d.supportsImage === true;
  const reqImgRaw = model.requiresImage !== undefined ? model.requiresImage : d.requiresImage;
  const requiresImage = supportsImage && reqImgRaw === true;
  const imageFormat = (model.imageFormat !== undefined ? model.imageFormat : d.imageFormat) === 'base64' ? 'base64' : 'data_url';
  const imageAsArray = (model.imageAsArray !== undefined ? model.imageAsArray : d.imageAsArray) === true;
  return {
    id, kind, family: String(model.family || familyFromId(id)),
    label: String(model.label || id).slice(0, 80),
    durations: cleanDurations.length ? cleanDurations : [5],
    resolutions: cleanRes.length ? cleanRes : ['720p'],
    defaultDuration, defaultResolution,
    sizes: [], defaultSize: '',
    allowCustomDuration, minDuration, maxDuration,
    supportsImage, requiresImage, imageField: String(model.imageField || d.imageField || 'image'), imageFormat, imageAsArray, imageEditMode: 'json',
    maxPromptLength: Math.max(1, Math.min(20000, Number(model.maxPromptLength) || Number(d.maxPromptLength) || 2000)),
    enabled: model.enabled !== false, source: String(model.source || 'config'),
  };
}

function loadModelConfig(filePath) {
  let raw;
  try { raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''); }
  catch { throw new Error(`无法读取模型配置文件：${filePath}`); }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error(`模型配置文件不是合法 JSON：${filePath}`); }
  const defaults = parsed && typeof parsed.defaults === 'object' && parsed.defaults ? parsed.defaults : {};
  const models = Array.isArray(parsed && parsed.models) ? parsed.models : [];
  const byId = new Map();
  for (const m of models) {
    if (!m || typeof m !== 'object' || !m.id) continue;
    byId.set(String(m.id), normalizeProfile(m, defaults));
  }
  return { defaults, models: byId };
}

// 只有配置文件中声明且启用的模型才可用。
// probeIds 来自 GET /v1/models：探测成功时只保留“配置里启用 且 中转站实际返回”的模型，
// 不会把中转站的其他模型（文字、图片等）带进视频列表；探测失败时回退配置里启用的模型。
function mergeModels({ config, probeIds }) {
  const configured = config.models || new Map();
  const enabled = [...configured.values()].filter(p => p.enabled !== false);
  if (Array.isArray(probeIds) && probeIds.length) {
    const available = new Set(probeIds.map(id => String(id || '').trim()).filter(Boolean));
    return enabled.filter(p => available.has(p.id));
  }
  return enabled;
}

function findProfile(profiles, modelId) {
  const id = String(modelId || '').trim();
  return profiles.find(p => p.id === id) || null;
}

// 提交前按模型 profile 校验参数；非法参数在创建任务前拦截。
function validateTaskParams(profile, input) {
  if (!profile) throw new AiVideoError('不支持的模型', { code: 'invalid_params', status: 400, category: 'client' });
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new AiVideoError('请求格式不正确', { code: 'invalid_params', status: 400, category: 'client' });
  }
  const rawPrompt = input.prompt;
  if (typeof rawPrompt !== 'string') throw new AiVideoError('prompt 必须是文字', { code: 'invalid_params', status: 400, category: 'client' });
  const prompt = rawPrompt.trim();
  if (!prompt) throw new AiVideoError('prompt 不能为空', { code: 'invalid_params', status: 400, category: 'client' });
  const len = [...prompt].length;
  if (len > profile.maxPromptLength) {
    throw new AiVideoError(`prompt 不能超过 ${profile.maxPromptLength} 个字符`, { code: 'invalid_params', status: 400, category: 'client' });
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(prompt)) {
    throw new AiVideoError('prompt 含有不支持的不可见控制字符', { code: 'invalid_params', status: 400, category: 'client' });
  }
  if (profile.kind === 'image') {
    const size = input.size === undefined || input.size === null || input.size === ''
      ? profile.defaultSize : String(input.size).trim();
    if (!profile.sizes.includes(size)) {
      throw new AiVideoError(`图片尺寸只支持 ${profile.sizes.join('、')}`, { code: 'invalid_params', status: 400, category: 'client' });
    }
    return { prompt, size, duration: 0, resolution: size };
  }
  const duration = input.duration === undefined || input.duration === null || input.duration === ''
    ? profile.defaultDuration : Number(input.duration);
  const durationOk = Number.isInteger(duration) && (profile.durations.includes(duration) ||
    (profile.allowCustomDuration && duration >= profile.minDuration && duration <= profile.maxDuration));
  if (!durationOk) {
    const hint = profile.allowCustomDuration
      ? `时长支持 ${profile.durations.join('、')} 秒，或 ${profile.minDuration}~${profile.maxDuration} 秒之间的整数`
      : `时长只支持 ${profile.durations.join('、')} 秒`;
    throw new AiVideoError(hint, { code: 'invalid_params', status: 400, category: 'client' });
  }
  const resolution = input.resolution === undefined || input.resolution === null || input.resolution === ''
    ? profile.defaultResolution : String(input.resolution).trim();
  if (!profile.resolutions.includes(resolution)) {
    throw new AiVideoError(`分辨率只支持 ${profile.resolutions.join('、')}`, { code: 'invalid_params', status: 400, category: 'client' });
  }
  return { prompt, duration, resolution };
}

function publicProfile(p) {
  return {
    id: p.id,
    kind: p.kind || 'video',
    family: p.family,
    label: p.label,
    durations: p.durations,
    resolutions: p.resolutions,
    defaultDuration: p.defaultDuration,
    defaultResolution: p.defaultResolution,
    sizes: p.sizes || [],
    defaultSize: p.defaultSize || '',
    allowCustomDuration: !!p.allowCustomDuration,
    minDuration: p.minDuration,
    maxDuration: p.maxDuration,
    supportsImage: !!p.supportsImage,
    requiresImage: !!p.requiresImage,
    imageField: p.imageField || 'image',
    imageEditMode: p.imageEditMode || 'json',
    maxPromptLength: p.maxPromptLength,
  };
}

module.exports = { POSITIONS, familyFromId, normalizeProfile, loadModelConfig, mergeModels, findProfile, validateTaskParams, publicProfile };
