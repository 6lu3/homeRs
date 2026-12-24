'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildFfmpegArgs, buildImageFfmpegArgs, injectPngMetadata, pngMetadataFor, crc32, escapeDrawtext } = require('../lib/ai-video/ffmpeg');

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

test('图片水印参数包含可见水印与 PNG 输出', () => {
  const args = buildImageFfmpegArgs({ input: 'in.png', output: 'out.png', watermarkText: 'AI 生成', position: 'bottom-right', fontSize: 36 });
  const vf = args[args.indexOf('-vf') + 1];
  assert.ok(vf.includes("drawtext=text='AI 生成'"));
  assert.ok(vf.includes('x=w-tw-24:y=h-th-24'));
  assert.equal(args[args.indexOf('-frames:v') + 1], '1');
  assert.ok(args.includes('png'));
  assert.equal(args[args.length - 1], 'out.png');
});

test('PNG 隐式标识注入：追加 tEXt/iTXt 块到 IEND 之前且 CRC 正确', () => {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const tb = Buffer.from(type, 'ascii');
    const cb = Buffer.alloc(4); cb.writeUInt32BE(crc32(Buffer.concat([tb, data])), 0);
    return Buffer.concat([len, tb, data, cb]);
  };
  const ihdr = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
  const png = Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IEND', Buffer.alloc(0))]);
  const out = injectPngMetadata(png, pngMetadataFor('AI 生成', 'task-123'));
  assert.ok(out.length > png.length);
  assert.ok(out.subarray(0, 8).equals(sig));
  assert.ok(out.includes(Buffer.from('AI-Generated')));
  assert.ok(out.includes(Buffer.from('AI 生成', 'utf8')));
  assert.ok(out.includes(Buffer.from('task-123')));
  // 最后仍是 IEND 块
  assert.equal(out.subarray(out.length - 8, out.length - 4).toString('ascii'), 'IEND');
  // CRC 校验新插入的所有块
  let pos = 8;
  let sawIhdr = false;
  while (pos < out.length) {
    const len = out.readUInt32BE(pos);
    const type = out.subarray(pos + 4, pos + 8).toString('ascii');
    const data = out.subarray(pos + 8, pos + 8 + len);
    const expect = out.readUInt32BE(pos + 8 + len);
    assert.equal(crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])), expect);
    if (type === 'IHDR') sawIhdr = true;
    pos += 12 + len;
  }
  assert.ok(sawIhdr);
  assert.equal(pos, out.length);
  // 非 PNG 数据原样返回
  const raw = Buffer.from('not a png');
  assert.equal(injectPngMetadata(raw, { A: 'b' }), raw);
});
