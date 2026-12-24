'use strict';
// AI 视频测试辅助：临时数据库、假 FFmpeg、假视频响应。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

function makeTempDir(prefix = 'aiv-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function openDb(dir) {
  return new DatabaseSync(path.join(dir, 'test.db'));
}

// 生成一个假 ffmpeg 可执行脚本：记录收到的参数并把输出文件写成固定内容。
function makeFakeFfmpeg(dir) {
  const script = path.join(dir, 'fake-ffmpeg.js');
  const log = path.join(dir, 'ffmpeg-args.json');
  fs.writeFileSync(script, `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify(args));
const out = args[args.length - 1];
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); crcTable[n] = c >>> 0; }
const crc = buf => { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const tb = Buffer.from(type, 'ascii');
  const cb = Buffer.alloc(4); cb.writeUInt32BE(crc(Buffer.concat([tb, data])), 0);
  return Buffer.concat([len, tb, data, cb]);
};
if (out.endsWith('.png')) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
  fs.writeFileSync(out, Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IEND', Buffer.alloc(0))]));
} else if (out.endsWith('.jpg') || out.endsWith('.jpeg')) {
  fs.writeFileSync(out, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]));
} else {
  fs.writeFileSync(out, Buffer.from('FAKE_MP4_WITH_WATERMARK_AND_METADATA'));
}
`);
  return {
    script, log,
    spawnImpl: (cmd, args, opts) => spawn(process.execPath, [script, ...args], opts),
    readArgs() { try { return JSON.parse(fs.readFileSync(log, 'utf8')); } catch { return null; } },
  };
}

function videoResponse(bytes = Buffer.from('FAKE_UPSTREAM_VIDEO')) {
  return new Response(bytes, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(bytes.length) } });
}

module.exports = { makeTempDir, openDb, makeFakeFfmpeg, videoResponse };
