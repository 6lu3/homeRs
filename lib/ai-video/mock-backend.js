'use strict';
// 本地/测试用 Mock 视频后端：不访问任何真实服务，不烧钱。
// 可脚本化每个任务的返回序列、失败、成本字段与下载地址，用于完整链路验收测试。
const { UpstreamError } = require('./status');

const TINY_MP4_B64 = 'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAAAhtZGF0';

function createMockBackend(options = {}) {
  const state = {
    nextId: 1,
    tasks: new Map(),
    polls: 0,
    submits: 0,
    models: options.models || ['kling-v3', 'kling-v2-5-turbo', 'kling-v2-6', 'wan3.0-video', 'viduq2', 'i2v_720', 'gpt-image-2'],
  };

  // script: { submit: [responseOrError...], poll: [responseOrError...] }
  // 每项可以是对象（作为 poll 结果返回）或 Error（抛出）。
  function scriptFor(taskId) {
    const s = options.script || {};
    const submitList = s.submit || [];
    const pollList = s.poll || [];
    return { submitList, pollList, idx: state.tasks.get(taskId)?.pollIndex ?? 0 };
  }

  function nextFromList(list, index) {
    if (!list.length) return null;
    const item = list[Math.min(index, list.length - 1)];
    if (item instanceof Error) throw item;
    return item;
  }

  return {
    name: 'mock',
    ready() { return true; },
    state,
    async submit(request, { profile } = {}) {
      state.submits++;
      const s = options.script || {};
      if (options.failSubmit) {
        const f = options.failSubmit;
        if (f instanceof Error) throw f;
        throw new UpstreamError(f.message || '提交失败', { status: f.status || 500, code: f.code || '', bodyText: f.bodyText || '' });
      }
      const fromScript = nextFromList(s.submit || [], state.submits - 1);
      if (fromScript) {
        const id = fromScript.upstreamTaskId || `mock-${state.nextId++}`;
        state.tasks.set(id, { request, profile, pollIndex: 0, created: true });
        return { statusRaw: 'submitted', errorCode: '', errorMessage: '', videoUrl: '', progress: 0, cost: { amount: 0, currency: '', raw: null, parseStatus: 'missing' }, raw: '{}', ...fromScript, upstreamTaskId: id };
      }
      const id = `mock-${state.nextId++}`;
      state.tasks.set(id, { request, profile, pollIndex: 0 });
      const cost = options.submitCost !== undefined
        ? { amount: options.submitCost, currency: options.currency || 'USD', raw: options.submitCost, parseStatus: 'parsed' }
        : { amount: 0, currency: '', raw: null, parseStatus: 'missing' };
      // 图片模型默认同步返回图片地址（贴近 OpenAI 兼容接口的真实行为）
      if (profile && profile.kind === 'image') {
        const imageUrl = options.imageUrl || 'https://cdn.example.com/images/mock.png';
        return { upstreamTaskId: id, statusRaw: 'succeeded', errorCode: '', errorMessage: '', videoUrl: imageUrl, imageUrl, imageB64: options.imageB64 || '', progress: 100, cost, raw: JSON.stringify({ data: [{ url: imageUrl }] }) };
      }
      return { upstreamTaskId: id, statusRaw: 'submitted', errorCode: '', errorMessage: '', videoUrl: '', progress: 0, cost, raw: JSON.stringify({ task_id: id, status: 'submitted' }) };
    },
    async poll(upstreamTaskId) {
      state.polls++;
      const t = state.tasks.get(upstreamTaskId);
      if (!t) throw new UpstreamError('任务不存在', { status: 404, code: 'not_found' });
      const s = options.script || {};
      const pollList = s.poll || [];
      const idx = t.pollIndex || 0;
      let result;
      if (pollList.length) {
        const item = pollList[Math.min(idx, pollList.length - 1)];
        t.pollIndex = idx + 1;
        if (item instanceof Error) throw item;
        result = { ...item };
      } else {
        const total = options.pollsBeforeDone ?? 1;
        t.pollIndex = idx + 1;
        if (idx < total - 1) result = { statusRaw: 'processing', progress: Math.round((idx + 1) / total * 100), videoUrl: '', cost: { amount: 0, currency: '', raw: null, parseStatus: 'missing' } };
        else result = { statusRaw: 'succeeded', progress: 100, videoUrl: options.videoUrl || 'https://cdn.example.com/videos/mock.mp4', cost: options.pollCost !== undefined ? { amount: options.pollCost, currency: options.currency || 'USD', raw: options.pollCost, parseStatus: 'parsed' } : { amount: 0, currency: '', raw: null, parseStatus: 'missing' } };
      }
      const cost = result.cost || { amount: 0, currency: '', raw: null, parseStatus: 'missing' };
      return {
        statusRaw: result.statusRaw || 'processing',
        errorCode: result.errorCode || '',
        errorMessage: result.errorMessage || '',
        videoUrl: result.videoUrl || '',
        imageUrl: result.imageUrl || '',
        imageB64: result.imageB64 || '',
        progress: result.progress ?? null,
        cost,
        raw: JSON.stringify({ task_id: upstreamTaskId, status: result.statusRaw || 'processing' }),
      };
    },
    async listModels() {
      if (options.listModelsError) throw options.listModelsError;
      return state.models.slice();
    },
    reset() { state.nextId = 1; state.tasks.clear(); state.polls = 0; state.submits = 0; },
  };
}

module.exports = { createMockBackend, TINY_MP4_B64 };
