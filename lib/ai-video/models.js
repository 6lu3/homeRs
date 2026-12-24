'use strict';
// 按模型维护参数 profile：从配置文件加载，可被 GET /v1/models 的实际模型列表合并。
// 未知模型不会被硬编码拒绝：探测到的模型会得到一份通用 profile，可在配置里覆盖。
const fs = require('node:fs');
const path = require('node:path');
const { AiVideoError } = require('./status');

const POSITIONS = new Set(['top-left', 'top-right', 'bottom-left', 'bottom-right', 'center']);

function familyFromId(id) {
  const s = String(id || '').toLowerCase();
  if (s.startsWith('kling')) return 'kling';
  if (s.startsWith('sora')) return 'sora';
  if (s.startsWith('veo')) return 'veo';
  return 'generic';
}

function normalizeProfile(model, defaults) {
  const d = defaults || {};
  const id = String(model.id || '').trim();
  const durations = Array.isArray(model.durations) && model.durations.length ? model.durations : d.durations || [5, 10];
  const resolutions = Array.isArray(model.resolutions) && model.resolutions.length ? model.resolutions : d.resolutions || ['720p', '1080p'];
  const cleanDurations = [...new Set(durations.map(Number).filter(n => Number.isInteger(n) && n > 0 && n <= 120))].sort((a, b) => a - b);
  const cleanRes = [...new Set(resolutions.map(s => String(s).trim()).filter(Boolean))];
  const pick = (v, list, fallback) => (list.includes(v) ? v : list.includes(fallback) ? fallback : list[0]);
  const defaultDuration = pick(Number(model.defaultDuration), cleanDurations, Number(d.defaultDuration));
  const defaultResolution = pick(String(model.defaultResolution || ''), cleanRes, String(d.defaultResolution || ''));
  return {
    id,
    family: String(model.family || familyFromId(id)),
    label: String(model.label || id).slice(0, 80),
    durations: cleanDurations.length ? cleanDurations : [5],
    resolutions: cleanRes.length ? cleanRes : ['720p'],
    defaultDuration,
    defaultResolution,
    maxPromptLength: Math.max(1, Math.min(20000, Number(model.maxPromptLength) || Number(d.maxPromptLength) || 2000)),
    enabled: model.enabled !== false,
    source: String(model.source || 'config'),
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

// probeIds 来自 GET /v1/models。探测成功时以实际返回为准，配置里 enabled:false 的模型仍可禁用。
function mergeModels({ config, probeIds }) {
  const defaults = config.defaults || {};
  const configured = config.models || new Map();
  const out = [];
  if (Array.isArray(probeIds) && probeIds.length) {
    const seen = new Set();
    for (const rawId of probeIds) {
      const id = String(rawId || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const cfg = configured.get(id);
      if (cfg && cfg.enabled === false) continue;
      if (cfg) out.push(cfg);
      else out.push(normalizeProfile({ id, family: familyFromId(id), label: id, source: 'probe' }, defaults));
    }
    return out;
  }
  for (const p of configured.values()) if (p.enabled !== false) out.push(p);
  return out;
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
  const duration = input.duration === undefined || input.duration === null || input.duration === ''
    ? profile.defaultDuration : Number(input.duration);
  if (!Number.isInteger(duration) || !profile.durations.includes(duration)) {
    throw new AiVideoError(`时长只支持 ${profile.durations.join('、')} 秒`, { code: 'invalid_params', status: 400, category: 'client' });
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
    family: p.family,
    label: p.label,
    durations: p.durations,
    resolutions: p.resolutions,
    defaultDuration: p.defaultDuration,
    defaultResolution: p.defaultResolution,
    maxPromptLength: p.maxPromptLength,
  };
}

module.exports = { POSITIONS, familyFromId, normalizeProfile, loadModelConfig, mergeModels, findProfile, validateTaskParams, publicProfile };
