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
fs.writeFileSync(out, Buffer.from('FAKE_MP4_WITH_WATERMARK_AND_METADATA'));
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
