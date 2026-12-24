'use strict';
// 本地对象存储适配器 + 后端签名下载 URL。
// 默认落盘到 data/ai-video/videos，不暴露静态目录；下载必须经过后端校验登录态与签名。
// 以后换 S3/OSS/COS：实现同样的 putFile/pathFor/delete 接口即可，业务层不变。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { AiVideoError } = require('./status');

const KEY_RE = /^[a-zA-Z0-9_-]{8,80}$/;
const EXT_RE = /^(mp4|webm|png|jpg|webp)$/;

function createLocalStorage({ dir }) {
  fs.mkdirSync(dir, { recursive: true });
  const safeKey = key => {
    const k = String(key || '');
    if (!KEY_RE.test(k)) throw new AiVideoError('无效的文件标识', { code: 'invalid_key', status: 400, category: 'client' });
    return k;
  };
  return {
    name: 'local',
    async putFile(tempPath, key, ext = 'mp4') {
      const k = safeKey(key);
      const e = EXT_RE.test(String(ext || '')) ? String(ext) : 'mp4';
      const dest = path.join(dir, `${k}.${e}`);
      try { await fs.promises.rename(tempPath, dest); }
      catch {
        await fs.promises.copyFile(tempPath, dest);
        await fs.promises.unlink(tempPath).catch(() => {});
      }
      const st = await fs.promises.stat(dest);
      return { key: k, ext: e, bytes: st.size };
    },
    pathFor(key, ext = 'mp4') {
      const e = EXT_RE.test(String(ext || '')) ? String(ext) : 'mp4';
      return path.join(dir, `${safeKey(key)}.${e}`);
    },
    async exists(key, ext = 'mp4') {
      try { const st = await fs.promises.stat(this.pathFor(key, ext)); return st.isFile() && st.size > 0; } catch { return false; }
    },
    async delete(key, ext = 'mp4') {
      try { await fs.promises.unlink(this.pathFor(key, ext)); } catch { /* 忽略 */ }
    },
    createReadStream(key, ext = 'mp4', options) { return fs.createReadStream(this.pathFor(key, ext), options); },
  };
}

function createSigner({ secret, ttlSec = 3600 }) {
  const key = String(secret || '');
  if (!key) throw new Error('缺少签名密钥');
  const digest = (taskId, userId, exp) => crypto.createHmac('sha256', key).update(`${taskId}:${userId}:${exp}`).digest('base64url');
  return {
    sign(taskId, userId, now = Date.now()) {
      const exp = Math.floor((now + ttlSec * 1000) / 1000);
      return { exp, sig: digest(String(taskId), String(userId), String(exp)) };
    },
    verify(taskId, userId, exp, sig, now = Date.now()) {
      const e = Number(exp);
      if (!Number.isInteger(e) || e <= 0) return false;
      if (e * 1000 < now) return false;
      const expected = Buffer.from(digest(String(taskId), String(userId), String(e)));
      const actual = Buffer.from(String(sig || ''));
      return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
    },
  };
}

module.exports = { createLocalStorage, createSigner, KEY_RE, EXT_RE };
