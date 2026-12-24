'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { isPrivateIp, assertSafeUrl, downloadToFile } = require('../lib/ai-video/url-guard');
const { makeTempDir } = require('./helpers/ai-video');

const publicResolve = async () => ['93.184.216.34'];

test('拦截内网、保留地址与不安全协议', async () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '0.0.0.0', '100.64.0.1', '224.0.0.1']) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  assert.equal(isPrivateIp('93.184.216.34'), false);
  assert.equal(isPrivateIp('2606:4700:4700::1111'), false);

  await assert.rejects(() => assertSafeUrl('http://127.0.0.1/a.mp4'), /内网|保留/);
  await assert.rejects(() => assertSafeUrl('http://localhost/a.mp4', { resolveHost: async () => ['127.0.0.1'] }), /内网|保留/);
  await assert.rejects(() => assertSafeUrl('https://cdn.example.com/a.mp4', { resolveHost: async () => ['10.1.2.3'] }), /内网|保留/);
  await assert.rejects(() => assertSafeUrl('file:///etc/passwd'), /协议/);
  await assert.rejects(() => assertSafeUrl('https://user:pass@cdn.example.com/a.mp4'), /认证/);
  await assert.rejects(() => assertSafeUrl('https://cdn.example.com:6379/a.mp4'), /端口/);
  await assertSafeUrl('https://cdn.example.com/a.mp4', { resolveHost: publicResolve });
});

test('重定向到内网被拦截', async () => {
  const dir = makeTempDir();
  const destPath = path.join(dir, 'v.mp4');
  const fetchImpl = async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret' } });
  await assert.rejects(
    () => downloadToFile({ url: 'https://cdn.example.com/a.mp4', destPath, fetchImpl, resolveHost: publicResolve, timeoutMs: 5000 }),
    /内网|保留/,
  );
  assert.equal(fs.existsSync(destPath), false);
});

test('下载大小上限与正常下载', async () => {
  const dir = makeTempDir();
  const destPath = path.join(dir, 'v.mp4');
  const bigFetch = async () => new Response(Buffer.alloc(100), { status: 200, headers: { 'content-type': 'video/mp4' } });
  await assert.rejects(
    () => downloadToFile({ url: 'https://cdn.example.com/a.mp4', destPath, fetchImpl: bigFetch, resolveHost: publicResolve, maxBytes: 10, timeoutMs: 5000 }),
    /过大/,
  );
  assert.equal(fs.existsSync(destPath), false);

  const okFetch = async () => new Response(Buffer.from('VIDEO-BYTES'), { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '11' } });
  const r = await downloadToFile({ url: 'https://cdn.example.com/a.mp4', destPath, fetchImpl: okFetch, resolveHost: publicResolve, maxBytes: 1024, timeoutMs: 5000 });
  assert.equal(r.bytes, 11);
  assert.equal(fs.readFileSync(destPath, 'utf8'), 'VIDEO-BYTES');
});
