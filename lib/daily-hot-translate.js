'use strict';
// 每日热点翻译：把综合热点 / AI 科技榜的英文标题和上榜原因译成中文。
// 复用已配置的文字模型（AI 问答或周报整理），结果按原文指纹缓存在 data/daily-hot/translations.json。
// 网络、配置、目录、时钟都由外部注入，方便离线测试；key 只在请求头里，不写日志、不返回前端。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { buildTextRequest, extractReplyText } = require('./report-ai');
const { ServiceError, callProvider, createUsage, localDate } = require('./provider-guard');

class TranslateError extends ServiceError {
  constructor(status, message) { super(status, message); this.name = 'TranslateError'; }
}

const MAX_TITLE = 200;
const MAX_WHY = 400;
const MAX_ITEMS = 10;
const CACHE_LIMIT = 600;
const TIMEOUT_SEC = 60;
const FORMATS = new Set(['openai', 'anthropic', 'responses']);
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const str = v => (typeof v === 'string' ? v.trim() : '');
const cut = (s, n) => [...String(s ?? '')].slice(0, n).join('');
const hasChinese = s => /[\u3400-\u9fff]/.test(String(s ?? ''));

function validUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch { return false; }
}

function cacheKey(title, why) {
  return crypto.createHash('sha256').update(String(title ?? '') + '\n' + String(why ?? '')).digest('hex').slice(0, 32);
}

// 已经含中文的条目不需要翻译（标题和原因都是中文时跳过）。
function needsTranslation(item) {
  return !hasChinese(item.title) || (!!item.why && !hasChinese(item.why));
}

function normalizeItems(items) {
  const out = [];
  for (const raw of Array.isArray(items) ? items : []) {
    if (!isObj(raw) || out.length >= MAX_ITEMS) continue;
    const title = cut(str(raw.title), MAX_TITLE);
    if (!title) continue;
    const url = str(raw.url);
    if (!validUrl(url)) continue;
    const why = cut(str(raw.why), MAX_WHY);
    out.push({ title, why, url });
  }
  return out;
}

function buildPrompt(items) {
  const rows = items.map((item, index) => ({ id: index + 1, title: item.title, why: item.why }));
  return [
    '你是新闻热点的中文翻译助手。请把下面 JSON 数组里的英文热点标题（title）和上榜原因（why）翻译成自然、准确的简体中文。',
    '',
    '要求：',
    '1. 标题要像中文新闻/科技媒体的标题，简洁通顺，不要逐字硬译。',
    '2. 上榜原因要完整通顺，保留关键事实和数字，不要扩写或加入原文没有的信息。',
    '3. 人名、公司名、产品名、模型名等专有名词保留常用英文原名；没有通行中文译名的不要硬译。',
    '4. 只返回 JSON，不要 markdown 代码块或任何其他说明，格式为：',
    '{"items":[{"id":1,"title":"中文标题","why":"中文原因"}]}',
    '5. id 必须与输入项一一对应，不要遗漏或新增。',
    '',
    '待翻译内容：',
    JSON.stringify(rows),
  ].join('\n');
}

// 宽松解析模型回复：只接受序号在范围内的条目，重复序号以先出现的为准，截断超长内容。
function parseTranslationReply(text, count) {
  const out = new Map();
  const s = String(text ?? '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return out;
  let json;
  try { json = JSON.parse(s.slice(a, b + 1)); } catch { return out; }
  if (!isObj(json) || !Array.isArray(json.items)) return out;
  for (const row of json.items) {
    if (!isObj(row)) continue;
    const id = Number(row.id);
    if (!Number.isInteger(id) || id < 1 || id > count || out.has(id)) continue;
    const title = cut(str(row.title), MAX_TITLE);
    if (!title) continue;
    out.set(id, { title, why: cut(str(row.why), MAX_WHY) });
  }
  return out;
}

function createDailyHotTranslator({ getConfig, dataDir, fetchImpl = fetch, log = console.log, now = () => Date.now(), today = localDate } = {}) {
  if (!dataDir) throw new Error('热点翻译需要 dataDir');
  const file = path.join(dataDir, 'translations.json');
  try { fs.mkdirSync(dataDir, { recursive: true }); } catch { /* 写入缓存或用量文件失败时会自己记日志 */ }
  const usage = createUsage({ file: path.join(dataDir, 'translate-usage.json'), today, log, label: '热点翻译' });
  let cache = null;
  let inflight = null;

  function loadCache() {
    if (cache) return cache;
    cache = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (isObj(parsed)) {
        for (const [key, row] of Object.entries(parsed)) {
          if (!isObj(row)) continue;
          const title = cut(str(row.title), MAX_TITLE);
          if (!title || !/^[a-f0-9]{32}$/.test(key)) continue;
          cache[key] = { title, why: cut(str(row.why), MAX_WHY), at: Number(row.at) || 0 };
        }
      }
    } catch { /* 首次使用或文件损坏：从空缓存开始 */ }
    return cache;
  }

  function saveCache() {
    try {
      const rows = Object.entries(cache)
        .sort((a, b) => (b[1].at || 0) - (a[1].at || 0))
        .slice(0, CACHE_LIMIT);
      cache = Object.fromEntries(rows);
      fs.mkdirSync(dataDir, { recursive: true });
      const temp = file + '.' + crypto.randomUUID() + '.tmp';
      fs.writeFileSync(temp, JSON.stringify(cache), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, file);
    } catch { log('热点翻译：翻译缓存写入失败'); }
  }

  function cachedFor(item) {
    return loadCache()[cacheKey(item.title, item.why)] || null;
  }

  function collect(list) {
    const out = {};
    for (const item of list) {
      const hit = cachedFor(item);
      if (hit) out[item.url] = { title: hit.title, why: hit.why };
    }
    return out;
  }

  async function requestTranslations(missing) {
    let cfg;
    try { cfg = getConfig && await getConfig(); } catch { cfg = null; }
    if (!cfg || !cfg.enabled || !cfg.url || !cfg.key || !cfg.model) {
      throw new TranslateError(503, (cfg && cfg.problem) || '还没有配置可用的文字模型，请先在 AI 设置里配置 AI 问答或周报模型');
    }
    const dailyLimit = Number.isInteger(cfg.dailyLimit) && cfg.dailyLimit >= 0 ? cfg.dailyLimit : 0;
    if (dailyLimit > 0 && !usage.tryConsume(dailyLimit)) {
      throw new TranslateError(429, '今天的热点翻译次数用完了，请明天再试或调高每日上限');
    }
    const format = FORMATS.has(cfg.format) ? cfg.format : 'openai';
    const req = buildTextRequest({ ...cfg, format, extra: isObj(cfg.extra) ? cfg.extra : {} }, buildPrompt(missing));
    const raw = await callProvider({
      fetchImpl, url: req.url, headers: req.headers, body: req.body,
      timeoutSec: Number(cfg.timeoutSec) > 0 ? Number(cfg.timeoutSec) : TIMEOUT_SEC,
      log, unreadable: '没有读懂 AI 的翻译结果，请重试', ErrorClass: TranslateError, label: '热点翻译',
      messages: {
        timeout: 'AI 翻译超时，请稍后再试',
        connect: '连不上 AI 服务，请稍后再试',
        rejected: 'AI 服务拒绝了请求，请检查模型配置',
        failed: status => `AI 服务出错（HTTP ${status}），请稍后再试`,
      },
    });
    let json;
    try { json = JSON.parse(raw); } catch { throw new TranslateError(502, 'AI 返回了无法理解的内容，请重试'); }
    const parsed = parseTranslationReply(extractReplyText(format, json), missing.length);
    if (!parsed.size) throw new TranslateError(502, 'AI 返回了无法理解的翻译内容，请重试');
    const map = loadCache();
    const at = now();
    for (const [id, tr] of parsed) {
      const item = missing[id - 1];
      map[cacheKey(item.title, item.why)] = { title: tr.title, why: tr.why || item.why, at };
    }
    saveCache();
  }

  async function translate(items) {
    const list = normalizeItems(items).filter(needsTranslation);
    if (!list.length) return {};
    // 同一时间只向上游发一个翻译请求；并发的第二个请求等前一个完成后复用结果。
    // 最多两轮，避免模型漏返回某些条目时反复调用上游。
    for (let round = 0; round < 2; round++) {
      const missing = list.filter(item => !cachedFor(item));
      if (!missing.length) break;
      if (!inflight) {
        inflight = (async () => {
          try { await requestTranslations(missing); }
          finally { inflight = null; }
        })();
      }
      await inflight;
    }
    return collect(list);
  }

  return { translate, file };
}

module.exports = {
  createDailyHotTranslator, TranslateError, buildPrompt, parseTranslationReply, hasChinese, cacheKey,
  MAX_TITLE, MAX_WHY, MAX_ITEMS,
};
