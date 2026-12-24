'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeStatus, classifyError, UpstreamError } = require('../lib/ai-video/status');

test('Kling / Sora 状态字面量归一化', () => {
  const kling = {
    submitted: 'queued', processing: 'processing', succeed: 'succeeded', failed: 'failed',
  };
  for (const [raw, expected] of Object.entries(kling)) assert.equal(normalizeStatus(raw).state, expected, raw);
  const sora = {
    queued: 'queued', in_progress: 'processing', completed: 'succeeded', failed: 'failed',
  };
  for (const [raw, expected] of Object.entries(sora)) assert.equal(normalizeStatus(raw).state, expected, raw);
});

test('未知状态保持 unknown，不误判失败', () => {
  for (const raw of ['warming_up', 'new_state_2026', '', null, undefined, 'reviewing']) {
    const r = normalizeStatus(raw);
    assert.equal(r.state, 'unknown', String(raw));
    assert.notEqual(r.state, 'failed');
  }
  // 带错误码提示的审核状态归为失败且标记 content_moderation
  const mod = normalizeStatus('failed', 'content_filter');
  assert.equal(mod.state, 'failed');
  assert.equal(mod.errorCode, 'content_moderation');
});

test('错误分类：审核/参数/鉴权不重试，限流/5xx/网络可重试', () => {
  assert.deepEqual(
    [classifyError({ status: 400 }).retryable, classifyError({ status: 401 }).retryable, classifyError({ status: 422 }).retryable],
    [false, false, false],
  );
  assert.equal(classifyError({ status: 429 }).retryable, true);
  assert.equal(classifyError({ status: 502 }).retryable, true);
  assert.equal(classifyError(new UpstreamError('content_moderation', { status: 400 })).code, 'content_moderation');
  assert.equal(classifyError(new UpstreamError('content_moderation', { status: 400 })).retryable, false);
  assert.equal(classifyError({ message: 'insufficient balance', status: 402 }).code, 'insufficient_balance');
  assert.equal(classifyError({ message: 'insufficient balance', status: 402 }).retryable, false);
  assert.equal(classifyError(new UpstreamError('下载地址指向内网', { code: 'ssrf_blocked' }), { phase: 'download' }).code, 'unsafe_url');
  // HTTP 200 业务错误码：保留上游信息、不重试；限流/繁忙类才重试
  const biz = classifyError(new UpstreamError('任务不存在', { status: 200, code: '404' }), { phase: 'poll' });
  assert.equal(biz.code, 'upstream_error');
  assert.equal(biz.retryable, false);
  assert.equal(biz.message, '任务不存在');
  const busy = classifyError(new UpstreamError('系统繁忙，请稍后再试', { status: 200, code: '1' }), { phase: 'poll' });
  assert.equal(busy.code, 'rate_limited');
  assert.equal(busy.retryable, true);
  assert.equal(classifyError(new UpstreamError('下载地址指向内网', { code: 'ssrf_blocked' }), { phase: 'download' }).retryable, false);
});
