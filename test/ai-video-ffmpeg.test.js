'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildFfmpegArgs, escapeDrawtext } = require('../lib/ai-video/ffmpeg');

test('FFmpeg 参数包含可见水印与隐式元数据标识', () => {
  const args = buildFfmpegArgs({
    input: 'in.mp4', output: 'out.mp4', watermarkText: 'AI 生成',
    position: 'bottom-right', fontFile: '/fonts/NotoSansCJK.ttf', fontSize: 28,
  });
  const vf = args[args.indexOf('-vf') + 1];
  assert.ok(vf.includes("drawtext=text='AI 生成'"));
  assert.ok(vf.includes("fontfile='/fonts/NotoSansCJK.ttf'"));
  assert.ok(vf.includes('x=w-tw-24:y=h-th-24'));
  assert.ok(args.includes('-map_metadata'));
  const meta = args.filter((a, i) => args[i - 1] === '-metadata');
  assert.ok(meta.some(m => m.includes('comment=AI 生成')));
  assert.ok(meta.some(m => m.includes('ai_generated=true')));
  assert.ok(meta.some(m => m.startsWith('title=')));
  assert.ok(args.includes('use_metadata_tags+faststart'));
  assert.equal(args[args.length - 1], 'out.mp4');
});

test('水印位置与特殊字符转义', () => {
  const args = buildFfmpegArgs({ input: 'i.mp4', output: 'o.mp4', watermarkText: "a'b:c%d", position: 'center', fontSize: 18 });
  const vf = args[args.indexOf('-vf') + 1];
  assert.ok(vf.includes('x=(w-tw)/2:y=(h-th)/2'));
  assert.ok(vf.includes("a\\'b\\:c\\%d"));
  assert.ok(vf.includes('font=Sans'));
  assert.equal(escapeDrawtext('a\\b'), 'a\\\\b');
  const tl = buildFfmpegArgs({ input: 'i', output: 'o', position: 'top-left' });
  assert.ok(tl[tl.indexOf('-vf') + 1].includes('x=24:y=24'));
});
