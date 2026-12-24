'use strict';
// FFmpeg 合成：输出 MP4，并强制写入显式水印（画面可见）和隐式标识（文件 metadata）。
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const { AiVideoError } = require('./status');

const POSITION_EXPR = {
  'top-left': 'x=24:y=24',
  'top-right': 'x=w-tw-24:y=24',
  'bottom-left': 'x=24:y=h-th-24',
  'bottom-right': 'x=w-tw-24:y=h-th-24',
  center: 'x=(w-tw)/2:y=(h-th)/2',
};

function escapeDrawtext(text) {
  return String(text).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/:/g, '\\:').replace(/%/g, '\\%');
}

function buildFfmpegArgs({ input, output, watermarkText = 'AI 生成', position = 'bottom-right', fontFile = '', fontSize = 28 }) {
  const pos = POSITION_EXPR[position] ? position : 'bottom-right';
  const font = fontFile ? `:fontfile='${String(fontFile).replace(/'/g, "\\'")}'` : ':font=Sans';
  const draw = `drawtext=text='${escapeDrawtext(watermarkText)}'${font}:fontcolor=white@0.85:fontsize=${Math.max(10, Math.round(fontSize))}:box=1:boxcolor=black@0.45:boxborderw=8:${POSITION_EXPR[pos]}`;
  return [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-i', input,
    '-map_metadata', '-1',
    '-vf', draw,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k',
    '-metadata', 'title=AI Generated Video',
    '-metadata', `comment=${watermarkText}（AI 生成视频）`,
    '-metadata', `description=本视频由 AI 生成，包含可见水印与隐式标识`,
    '-metadata', 'ai_generated=true',
    '-metadata', 'ai_generated_tool=home-inventory-ai-video',
    '-movflags', 'use_metadata_tags+faststart',
    output,
  ];
}

function runFfmpeg({ ffmpegPath = 'ffmpeg', args, timeoutMs = 120000, spawnImpl = spawn }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (e) {
      reject(new AiVideoError('无法启动视频合成程序', { code: 'ffmpeg_unavailable', retryable: false, category: 'config' }));
      return;
    }
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* 忽略 */ }
      reject(new AiVideoError('视频合成超时', { code: 'ffmpeg_timeout', retryable: false, category: 'compose' }));
    }, Math.max(1000, Math.min(timeoutMs, 2 ** 31 - 1)));
    child.stderr?.on('data', chunk => {
      if (stderr.length < 4000) stderr += String(chunk);
    });
    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const code = err && err.code === 'ENOENT' ? 'ffmpeg_unavailable' : 'ffmpeg_error';
      reject(new AiVideoError('视频合成程序不可用', { code, retryable: false, category: 'config' }));
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve({ stderr: stderr.slice(0, 1000) });
      else reject(new AiVideoError('视频合成失败', { code: 'ffmpeg_failed', retryable: false, category: 'compose' }));
    });
  });
}

async function composeVideo({ input, output, ffmpegPath, timeoutMs, watermarkText, position, fontFile, fontSize, spawnImpl }) {
  const font = fontFile && fs.existsSync(fontFile) ? fontFile : '';
  const args = buildFfmpegArgs({ input, output, watermarkText, position, fontFile: font, fontSize });
  await runFfmpeg({ ffmpegPath, args, timeoutMs, spawnImpl });
  let st;
  try { st = await fs.promises.stat(output); } catch { st = null; }
  if (!st || !st.isFile() || st.size === 0) {
    throw new AiVideoError('视频合成未生成有效文件', { code: 'ffmpeg_failed', retryable: false, category: 'compose' });
  }
  return { args, size: st.size };
}

module.exports = { buildFfmpegArgs, escapeDrawtext, runFfmpeg, composeVideo, POSITION_EXPR };
