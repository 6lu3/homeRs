'use strict';
// 上游视频下载的 SSRF 防护：只允许 http/https，拒绝内网/保留地址，逐跳校验重定向，限制大小与超时。
const dns = require('node:dns').promises;
const fs = require('node:fs');
const { UpstreamError } = require('./status');

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function isPrivateIpv4(ip) {
  const n = ipv4ToInt(ip);
  if (n === null) return true;
  const inRange = (base, bits) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (n & mask) === (ipv4ToInt(base) & mask);
  };
  return [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
    ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
    ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
    ['224.0.0.0', 4], ['240.0.0.0', 4],
  ].some(([base, bits]) => inRange(base, bits));
}

function expandIpv6(ip) {
  let s = ip.toLowerCase().split('%')[0];
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  if (!s.includes(':')) return null;
  // 内嵌 IPv4：::ffff:127.0.0.1
  const v4Match = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Match) {
    const n = ipv4ToInt(v4Match[1]);
    if (n === null) return null;
    s = s.slice(0, -v4Match[1].length) + `${((n >>> 16) & 0xffff).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  const groups = [...left, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...right];
  if (groups.length !== 8 || groups.some(g => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map(g => parseInt(g, 16));
}

function isPrivateIpv6(ip) {
  const g = expandIpv6(ip);
  if (!g) return true;
  // :: 与 ::1
  if (g.every(x => x === 0)) return true;
  if (g.slice(0, 7).every(x => x === 0) && g[7] === 1) return true;
  // IPv4 映射 ::ffff:a.b.c.d
  if (g.slice(0, 5).every(x => x === 0) && g[5] === 0xffff) {
    const ipv4 = `${(g[6] >> 8) & 255}.${g[6] & 255}.${(g[7] >> 8) & 255}.${g[7] & 255}`;
    return isPrivateIpv4(ipv4);
  }
  const first = g[0];
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return true; // multicast
  if (first === 0x2001 && g[1] === 0x0db8) return true; // 文档地址
  if (first === 0x0064 && g[1] === 0xff9b) return true; // NAT64
  if (first === 0x2001 && g[1] === 0x0000) return true; // Teredo
  return false;
}

function isPrivateIp(ip) {
  const s = String(ip || '').trim();
  if (!s) return true;
  if (s.includes(':')) return isPrivateIpv6(s);
  return isPrivateIpv4(s);
}

function validateUrlSyntax(raw, { allowedPorts = [80, 443] } = {}) {
  let url;
  try { url = new URL(String(raw)); } catch { throw new UpstreamError('下载地址不合法', { code: 'unsafe_url' }); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new UpstreamError('下载地址协议不被允许', { code: 'unsafe_url' });
  if (url.username || url.password) throw new UpstreamError('下载地址不能包含认证信息', { code: 'unsafe_url' });
  const port = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80);
  if (!allowedPorts.includes(port)) throw new UpstreamError('下载地址端口不被允许', { code: 'unsafe_url' });
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) throw new UpstreamError('下载地址缺少主机名', { code: 'unsafe_url' });
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') ||
      host === 'metadata.google.internal' || host === 'metadata' || host === 'instance-data') {
    throw new UpstreamError('下载地址指向内网主机', { code: 'ssrf_blocked' });
  }
  return url;
}

async function defaultResolveHost(host) {
  const rows = await dns.lookup(host, { all: true, verbatim: true });
  return rows.map(r => r.address);
}

async function assertSafeUrl(raw, { resolveHost = defaultResolveHost, allowPrivate = false, allowedPorts = [80, 443] } = {}) {
  const url = validateUrlSyntax(raw, { allowedPorts });
  if (allowPrivate) return url;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addresses;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) addresses = [host];
  else {
    try { addresses = await resolveHost(host); }
    catch { throw new UpstreamError('无法解析下载地址', { code: 'dns_failed' }); }
  }
  if (!Array.isArray(addresses) || !addresses.length) throw new UpstreamError('无法解析下载地址', { code: 'dns_failed' });
  for (const addr of addresses) {
    if (isPrivateIp(addr)) throw new UpstreamError('下载地址指向内网或保留地址', { code: 'ssrf_blocked' });
  }
  return url;
}

// 把上游视频下载到本地文件；流式写入并限制字节数。
async function downloadToFile({
  url, destPath, fetchImpl = globalThis.fetch, resolveHost, allowPrivate = false,
  allowedPorts = [80, 443], maxBytes = 200 * 1024 * 1024, timeoutMs = 120000,
  maxRedirects = 3, headers = {},
} = {}) {
  let current = url;
  let res;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    await assertSafeUrl(current, { resolveHost, allowPrivate, allowedPorts });
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(Math.max(1, Math.round(timeoutMs))) : undefined;
    try {
      res = await fetchImpl(current, { method: 'GET', redirect: 'manual', headers, signal });
    } catch (e) {
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new UpstreamError('下载超时', { code: 'download_timeout', timeout: true });
      throw new UpstreamError('下载失败：' + (e && e.message ? e.message : '网络错误'), { code: e && e.code });
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : '';
      try { await res.body?.cancel?.(); } catch { /* 忽略 */ }
      if (!loc) throw new UpstreamError('下载重定向缺少目标', { code: 'download_redirect' });
      let next;
      try { next = new URL(loc, current).toString(); } catch { throw new UpstreamError('下载重定向地址不合法', { code: 'unsafe_url' }); }
      current = next;
      continue;
    }
    break;
  }
  if (!res || [301, 302, 303, 307, 308].includes(res.status)) throw new UpstreamError('下载重定向次数过多', { code: 'download_redirect' });
  if (!res.ok) {
    try { await res.body?.cancel?.(); } catch { /* 忽略 */ }
    throw new UpstreamError(`下载上游视频失败（HTTP ${res.status}）`, { status: res.status, code: 'download_http' });
  }
  const len = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : NaN);
  if (Number.isFinite(len) && len > maxBytes) {
    try { await res.body?.cancel?.(); } catch { /* 忽略 */ }
    throw new UpstreamError('上游视频文件过大', { code: 'download_too_large' });
  }
  let total = 0;
  let handle;
  try {
    handle = await fs.promises.open(destPath, 'w');
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            try { await reader.cancel(); } catch { /* 忽略 */ }
            throw new UpstreamError('上游视频文件过大', { code: 'download_too_large' });
          }
          await handle.write(Buffer.from(value));
        }
      } finally {
        try { reader.releaseLock(); } catch { /* 忽略 */ }
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      total = buf.length;
      if (total > maxBytes) throw new UpstreamError('上游视频文件过大', { code: 'download_too_large' });
      await handle.write(buf);
    }
    await handle.close();
    handle = null;
    if (total === 0) throw new UpstreamError('上游视频文件为空', { code: 'download_empty' });
    return { bytes: total, finalUrl: current };
  } catch (e) {
    try { await handle?.close(); } catch { /* 忽略 */ }
    try { await fs.promises.unlink(destPath); } catch { /* 忽略 */ }
    if (e instanceof UpstreamError) throw e;
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new UpstreamError('下载超时', { code: 'download_timeout', timeout: true });
    throw e;
  }
}

module.exports = {
  isPrivateIp, isPrivateIpv4, isPrivateIpv6, validateUrlSyntax, assertSafeUrl,
  defaultResolveHost, downloadToFile,
};
