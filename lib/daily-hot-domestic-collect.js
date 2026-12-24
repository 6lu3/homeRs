'use strict';
// 国内热点采集：串行请求 60s API 的六个平台，解析后写入快照；失败平台不影响其他平台。
// fetch、延时与时钟可注入，方便离线测试。
const { PLATFORMS, parsePlatform, toDomesticSnapshot } = require('./daily-hot-domestic');
const { failedSnapshot } = require('./daily-hot');

const DEFAULT_BASE = 'https://60s.viki.moe';

function createDomesticCollector({
  store, fetchImpl = globalThis.fetch, baseUrl = DEFAULT_BASE,
  timeoutMs = 15000, delayMs = 5000,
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
    if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : '无响应'));
    let payload;
    try { payload = await res.json(); } catch { throw new Error('返回不是有效的 JSON'); }
    return parsePlatform(platform.id, payload);
  }

  async function collect() {
    const results = {};
    for (let i = 0; i < platforms.length; i++) {
      const platform = platforms[i];
      if (i > 0 && delayMs > 0) await sleep(delayMs);
      try {
        results[platform.id] = { ok: true, items: await fetchPlatform(platform) };
      } catch {
        results[platform.id] = { ok: false };
      }
    }
    try {
      const snapshot = toDomesticSnapshot(results, { now: now() });
      store.write('domestic', snapshot);
      return { board: 'domestic', ok: true, status: snapshot.status, count: snapshot.items.length };
    } catch (e) {
      const message = e && e.message ? e.message : String(e);
      try {
        const previous = store.read('domestic');
        store.write('domestic', failedSnapshot(previous, { board: 'domestic', now: now() }));
      } catch (writeErr) {
        return { board: 'domestic', ok: false, error: `${message}（写入失败快照失败：${writeErr.message}）` };
      }
      return { board: 'domestic', ok: false, error: message };
    }
  }

  return { collect };
}

module.exports = { DEFAULT_BASE, createDomesticCollector };
