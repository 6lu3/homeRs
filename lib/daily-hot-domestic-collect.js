'use strict';
// 国内热点采集：串行请求 60s API 的六个平台，解析后写入快照；失败平台不影响其他平台。
// fetch、延时与时钟可注入，方便离线测试。
const { PLATFORMS, parsePlatform, toDomesticSnapshot } = require('./daily-hot-domestic');
const { failedSnapshot } = require('./daily-hot');

const DEFAULT_BASE = 'https://60s.viki.moe';
const MAX_BODY_BYTES = 1024 * 1024;

async function readPayload(res, maxBytes) {
  const cl = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : NaN);
  if (Number.isFinite(cl) && cl > maxBytes) throw new Error('返回过大');
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* 忽略 */ }
          throw new Error('返回过大');
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      try { reader.releaseLock(); } catch { /* 忽略 */ }
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error('返回不是有效的 JSON'); }
  }
  if (typeof res.text === 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('返回过大');
    try { return JSON.parse(text); } catch { throw new Error('返回不是有效的 JSON'); }
  }
  try { return await res.json(); } catch { throw new Error('返回不是有效的 JSON'); }
}

function createDomesticCollector({
  store, fetchImpl = globalThis.fetch, baseUrl = DEFAULT_BASE,
  timeoutMs = 15000, delayMs = 5000, maxBytes = MAX_BODY_BYTES,
  sleep = ms => new Promise(r => setTimeout(r, ms)),
  now = () => new Date(), platforms = PLATFORMS,
} = {}) {
  const base = String(baseUrl).replace(/\/+$/, '');

  async function fetchPlatform(platform) {
    const opts = { headers: { Accept: 'application/json', 'User-Agent': 'home-inventory-daily-hot/1.0' } };
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' && timeoutMs > 0) {
      opts.signal = AbortSignal.timeout(timeoutMs);
    }
    const res = await fetchImpl(base + platform.path, opts);
    if (!res || !res.ok) {
      try { await res?.body?.cancel?.(); } catch { /* 忽略 */ }
      throw new Error('HTTP ' + (res ? res.status : '无响应'));
    }
    try {
      return parsePlatform(platform.id, await readPayload(res, maxBytes));
    } catch (e) {
      try { await res?.body?.cancel?.(); } catch { /* 忽略 */ }
      throw e;
    }
  }

  async function collect() {
    const results = {};
    const failures = [];
    for (let i = 0; i < platforms.length; i++) {
      const platform = platforms[i];
      if (i > 0 && delayMs > 0) await sleep(delayMs);
      try {
        results[platform.id] = { ok: true, items: await fetchPlatform(platform) };
      } catch (e) {
        const message = e && e.message ? e.message : String(e);
        results[platform.id] = { ok: false, error: message };
        failures.push({ id: platform.id, error: message });
      }
    }
    try {
      const snapshot = toDomesticSnapshot(results, { now: now() });
      store.write('domestic', snapshot);
      return { board: 'domestic', ok: true, status: snapshot.status, count: snapshot.items.length, failures };
    } catch (e) {
      const message = e && e.message ? e.message : String(e);
      try {
        const previous = store.read('domestic');
        store.write('domestic', failedSnapshot(previous, { board: 'domestic', now: now() }));
      } catch (writeErr) {
        return { board: 'domestic', ok: false, error: `${message}（写入失败快照失败：${writeErr.message}）`, failures };
      }
      return { board: 'domestic', ok: false, error: message, failures };
    }
  }

  return { collect };
}

module.exports = { DEFAULT_BASE, MAX_BODY_BYTES, createDomesticCollector };
