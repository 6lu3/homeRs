'use strict';
// 国内热点：解析 60s API 各平台热榜、格式化热度，并按平台名次交错合并成快照。
// 纯函数，无 I/O，可直接用假数据离线测试。

const MAX_ITEMS = 10;
const MAX_TITLE = 200;
const MAX_HOT = 40;
const MAX_URL = 2048;

// 平台顺序固定，同时决定交错合并时的先后。
const PLATFORMS = [
  { id: 'weibo', label: '微博', path: '/v2/weibo', linkField: 'link', hotField: 'hot_value', hotKind: 'count' },
  { id: 'zhihu', label: '知乎', path: '/v2/zhihu', linkField: 'link', hotField: 'hot_value_desc', hotKind: 'desc' },
  { id: 'douyin', label: '抖音', path: '/v2/douyin', linkField: 'link', hotField: 'hot_value', hotKind: 'count' },
  { id: 'toutiao', label: '今日头条', path: '/v2/toutiao', linkField: 'link', hotField: 'hot_value', hotKind: 'count' },
  { id: 'rednote', label: '小红书', path: '/v2/rednote', linkField: 'link', hotField: 'score', hotKind: 'score' },
  { id: 'baidu', label: '百度', path: '/v2/baidu/hot', linkField: 'url', hotField: 'score_desc', hotKind: 'score' },
];

const cut = (s, n) => [...String(s ?? '')].slice(0, n).join('');

function httpsUrl(value) {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw || raw.length > MAX_URL) return '';
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' ? u.href : '';
  } catch { return ''; }
}

function formatCount(n) {
  const trim = s => s.replace(/\.0$/, '');
  if (n >= 1e8) return `${trim((n / 1e8).toFixed(1))} 亿`;
  if (n >= 1e4) return `${trim((n / 1e4).toFixed(1))} 万`;
  return String(n);
}

function hotText(platform, raw) {
  let text = '';
  if (platform.hotKind === 'count') {
    const n = typeof raw[platform.hotField] === 'number' ? raw[platform.hotField] : NaN;
    if (Number.isFinite(n) && n > 0) text = `热度 ${formatCount(n)}`;
  } else if (platform.hotKind === 'desc') {
    const v = raw[platform.hotField];
    if (typeof v === 'string') text = v.trim();
  } else {
    const v = raw[platform.hotField];
    if (typeof v === 'string' || typeof v === 'number') {
      const s = String(v).trim();
      if (s) text = `热度 ${s}`;
    }
  }
  return cut(text, MAX_HOT);
}

function parsePlatform(platformId, payload) {
  const platform = PLATFORMS.find(p => p.id === platformId);
  if (!platform) throw new RangeError('未知平台');
  if (!payload || typeof payload !== 'object' || payload.code !== 200 || !Array.isArray(payload.data)) {
    throw new Error(`${platform.label}接口返回异常`);
  }
  const items = [];
  for (const raw of payload.data) {
    if (!raw || typeof raw !== 'object') continue;
    const title = cut(String(raw.title ?? '').trim(), MAX_TITLE);
    if (!title) continue;
    const url = httpsUrl(raw[platform.linkField]);
    if (!url) continue;
    const item = { rank: items.length + 1, title, why: '', sources: [platformId], url };
    const hot = hotText(platform, raw);
    if (hot) item.hot = hot;
    items.push(item);
    if (items.length >= MAX_ITEMS) break;
  }
  return items;
}

// platformResults: { weibo: { ok: true, items }, zhihu: { ok: false }, ... }
function toDomesticSnapshot(platformResults, { now } = {}) {
  if (!platformResults || typeof platformResults !== 'object' || Array.isArray(platformResults)) {
    throw new Error('平台结果格式不正确');
  }
  const sourceStatus = {};
  const unavailableSources = [];
  const byPlatform = {};
  for (const p of PLATFORMS) {
    const r = platformResults[p.id];
    if (r && r.ok) {
      sourceStatus[p.id] = 'ok';
      byPlatform[p.id] = Array.isArray(r.items) ? r.items.slice(0, MAX_ITEMS) : [];
    } else {
      sourceStatus[p.id] = 'error';
      unavailableSources.push(p.id);
      byPlatform[p.id] = [];
    }
  }
  if (unavailableSources.length === PLATFORMS.length) throw new Error('所有来源均不可用');

  const items = [];
  for (let i = 0; i < MAX_ITEMS; i++) {
    for (const p of PLATFORMS) {
      const it = byPlatform[p.id][i];
      if (it) items.push(it);
    }
  }
  const status = items.length === 0 ? 'empty' : unavailableSources.length ? 'partial' : 'ok';
  const updatedAt = now instanceof Date && !Number.isNaN(now.getTime()) ? now.toISOString() : new Date().toISOString();
  return {
    schemaVersion: 1,
    board: 'domestic',
    status,
    updatedAt,
    items,
    sourceStatus,
    unavailableSources,
    skippedSources: [],
    warnings: [],
    failure: null,
  };
}

module.exports = { PLATFORMS, parsePlatform, toDomesticSnapshot };
