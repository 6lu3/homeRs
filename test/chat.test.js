'use strict';
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CHAT_|REPORT_|RECEIPT_)/.test(key)));
const connect = async server => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
};
const readJson = async req => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks));
};
const sse = (res, records) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const line = record => 'data: ' + (typeof record === 'string' ? record : JSON.stringify(record));
  const payload = Buffer.from(records.map(line).join('\r\n\r\n') + '\r\n\r\n');
  // 每字节发送，覆盖 UTF-8 字符与事件都跨读取边界。
  for (const byte of payload) res.write(Buffer.from([byte]));
  res.end();
};
const question = { model: 'chat', messages: [{ role: 'user', content: '你好' }] };
const last = arr => arr[arr.length - 1];
const ndjson = async res => (await res.text()).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));

async function start(t, opts = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'home-chat-'));
  const mock = http.createServer((req, res) => {
    (async () => {
      const body = await readJson(req);
      if (opts.provider) return opts.provider(req, res, body);
      sse(res, [{ choices: [{ delta: { content: '你好' } }] }, '[DONE]']);
    })().catch(() => res.destroy());
  });
  const mockPort = await connect(mock);
  const origin = 'http://127.0.0.1:' + mockPort;
  const probe = http.createServer();
  const port = await connect(probe);
  await new Promise(resolve => probe.close(resolve));
  const child = spawn(process.execPath, ['--no-warnings', 'server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...baseEnv, INVENTORY_DATA: data, INVENTORY_PASSWORD: 'test-chat', PORT: String(port), ...opts.env?.(origin) },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  t.after(async () => {
    const exit = child.exitCode === null ? once(child, 'exit') : Promise.resolve();
    child.kill();
    const closed = new Promise(resolve => mock.close(resolve));
    mock.closeAllConnections();
    await Promise.all([exit, closed]);
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const base = 'http://127.0.0.1:' + port;
  const login = async () => {
    const res = await fetch(base + '/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"password":"test-chat"}',
    });
    assert.equal(res.status, 200);
    return res.headers.get('set-cookie').split(';')[0];
  };
  for (let tries = 0; ; tries++) {
    try { if ((await fetch(base + '/api/me')).ok) break; }
    catch { /* 等待子进程开始监听 */ }
    if (child.exitCode !== null || tries === 100) throw new Error('服务器未启动\n' + output);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return {
    base, login,
    post: (cookie, body, signal) => fetch(base + '/api/chat/respond', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body), signal,
    }),
  };
}

test('问答接口需要登录，未配置时显示状态并且拒绝发送', async t => {
  const { base, login, post } = await start(t);
  assert.equal((await fetch(base + '/api/chat/status')).status, 401);
  assert.equal((await post('', question)).status, 401);
  const cookie = await login();
  const status = await fetch(base + '/api/chat/status', { headers: { cookie } });
  assert.equal(status.status, 200);
  assert.equal((await status.json()).enabled, false);
  assert.equal((await post(cookie, question)).status, 503);
});

test('选择已配置的模型，发送上下文并流式返回中文文本', async t => {
  const sent = [];
  const { base, login, post } = await start(t, {
    env: origin => ({
      CHAT_API_URL: origin + '/chat/completions',
      CHAT_API_KEY: 'common-key',
      CHAT_MODELS: JSON.stringify([
        { id: 'chat', label: '普通对话', model: 'provider-chat' },
        { id: 'reasoner', label: '深度思考', model: 'provider-reasoner' },
        { id: 'responses', label: '问答', model: 'provider-responses', url: origin + '/responses', key: 'response-key', format: 'responses' },
      ]),
    }),
    provider(req, res, body) {
      sent.push({ path: req.url, key: req.headers.authorization, body });
      if (req.url === '/responses') {
        return sse(res, [
          { type: 'response.output_text.delta', delta: '回答' },
          { type: 'response.completed', response: { status: 'completed' } },
        ]);
      }
      sse(res, [
        { choices: [{ delta: { reasoning_content: '私有推理' } }] },
        { choices: [{ delta: { content: '你好，' } }] },
        { choices: [{ delta: { content: '世界' }, finish_reason: 'stop' }] },
        '[DONE]',
      ]);
    },
  });
  const cookie = await login();
  const status = await (await fetch(base + '/api/chat/status', { headers: { cookie } })).json();
  assert.equal(status.defaultModel, 'chat');
  assert.deepEqual(status.models, [
    { id: 'chat', label: '普通对话' }, { id: 'reasoner', label: '深度思考' }, { id: 'responses', label: '问答' },
  ]);
  assert.equal(status.limits.maxInputChars, 8000);
  assert.equal(JSON.stringify(status).includes('common-key'), false);
  const messages = [
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '第一答' },
    { role: 'user', content: '追问' },
  ];
  const res = await post(cookie, { model: 'reasoner', messages });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /x-ndjson/);
  assert.equal(res.headers.get('x-accel-buffering'), 'no');
  assert.deepEqual(await ndjson(res), [
    { type: 'delta', text: '你好，' }, { type: 'delta', text: '世界' }, { type: 'done' },
  ]);
  assert.equal(sent[0].path, '/chat/completions');
  assert.equal(sent[0].key, 'Bearer common-key');
  assert.equal(sent[0].body.stream, true);
  assert.equal(sent[0].body.model, 'provider-reasoner');
  assert.deepEqual(sent[0].body.messages, messages);
  assert.deepEqual(await ndjson(await post(cookie, { model: 'responses', messages })), [{ type: 'delta', text: '回答' }, { type: 'done' }]);
  assert.equal(sent[1].path, '/responses');
  assert.equal(sent[1].key, 'Bearer response-key');
  assert.equal(sent[1].body.model, 'provider-responses');
  assert.deepEqual(sent[1].body.input, messages);
  assert.equal(sent[1].body.store, false);
  assert.equal((await post(cookie, { ...question, model: 'https://unconfigured.invalid' })).status, 400);
  assert.equal((await post(cookie, { ...question, messages: [{ role: 'system', content: '管理指令' }] })).status, 400);
  assert.equal((await post(cookie, { ...question, messages: [{ role: 'user', content: '字'.repeat(8001) }] })).status, 400);
  assert.equal(sent.length, 2);
});

test('首段及时流出，停止后释放并发，服务异常仅显示通用提示', async t => {
  let closeProvider;
  const disconnected = new Promise(resolve => { closeProvider = resolve; });
  const { login, post } = await start(t, {
    env: origin => ({
      CHAT_API_URL: origin + '/chat/completions',
      CHAT_API_KEY: 'test-secret',
      CHAT_MODELS: '[{"id":"chat","model":"chat-model"}]',
      CHAT_MAX_CONCURRENT: '1',
      CHAT_DAILY_LIMIT: '2',
    }),
    provider(req, res, body) {
      if (last(body.messages).content === '你好') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"第一段"}}]}\n\n');
        res.once('close', closeProvider);
      } else {
        res.writeHead(401);
        res.end('test-secret 详细错误');
      }
    },
  });
  const cookie = await login();
  const abort = new AbortController();
  const pending = await post(cookie, question, abort.signal);
  const chunk = await pending.body.getReader().read();
  assert.match(Buffer.from(chunk.value).toString(), /第一段/);
  assert.equal((await post(cookie, question)).status, 429);
  abort.abort();
  await Promise.race([disconnected, new Promise((_resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('提供方仍在运行')), 2000);
    timer.unref();
  })]);
  const failed = await post(cookie, { ...question, messages: [{ role: 'user', content: '鉴权错误' }] });
  assert.equal(failed.status, 502);
  const raw = await failed.text();
  assert.match(raw, /拒绝了请求/);
  assert.doesNotMatch(raw, /test-secret|详细错误/);
  assert.equal((await post(cookie, question)).status, 429);
});

test('已有文字模型可以直接问答，回复半途断开时发送错误', async t => {
  const { base, login, post } = await start(t, {
    env: origin => ({ REPORT_API_URL: origin + '/report', REPORT_API_KEY: 'report-key', REPORT_MODEL: 'report-model' }),
    provider(req, res, body) {
      assert.equal(req.url, '/report');
      assert.equal(req.headers.authorization, 'Bearer report-key');
      assert.equal(body.model, 'report-model');
      sse(res, [{ choices: [{ delta: { content: '部分答案' } }] }]);
    },
  });
  const cookie = await login();
  const status = await (await fetch(base + '/api/chat/status', { headers: { cookie } })).json();
  assert.equal(status.enabled, true);
  assert.deepEqual(status.models, [{ id: status.defaultModel, label: 'report-model' }]);
  const messages = await ndjson(await post(cookie, { ...question, model: status.defaultModel }));
  assert.deepEqual(messages[0], { type: 'delta', text: '部分答案' });
  assert.equal(last(messages).type, 'error');
});

test('支持 Anthropic 流和兼容接口的普通 JSON 回复', async t => {
  const { login, post } = await start(t, {
    env: origin => ({
      CHAT_MODELS: JSON.stringify([
        { id: 'chat', model: 'claude-model', url: origin + '/messages', key: 'anthropic-key', format: 'anthropic' },
        { id: 'json', model: 'chat-model', url: origin + '/completions', key: 'openai-key' },
      ]),
    }),
    provider(req, res, body) {
      if (req.url === '/messages') {
        assert.equal(req.headers['x-api-key'], 'anthropic-key');
        assert.equal(req.headers.authorization, undefined);
        assert.ok(body.max_tokens > 0);
        return sse(res, [
          { type: 'content_block_delta', delta: { type: 'text_delta', text: '逐字回答' } },
          { type: 'message_stop' },
        ]);
      }
      assert.equal(req.url, '/completions');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '整段回答' } }] }));
    },
  });
  const cookie = await login();
  assert.deepEqual(await ndjson(await post(cookie, question)), [
    { type: 'delta', text: '逐字回答' }, { type: 'done' },
  ]);
  assert.deepEqual(await ndjson(await post(cookie, { ...question, model: 'json' })), [
    { type: 'delta', text: '整段回答' }, { type: 'done' },
  ]);
});
