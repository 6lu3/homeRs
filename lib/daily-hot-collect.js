'use strict';
// 每日热点的采集逻辑：拼装上游参数、解析输出、启动子进程、编排两张榜的采集。
// 子进程与时钟可通过参数注入，方便离线测试。
const { spawn } = require('node:child_process');
const { MAX_ITEMS, toSnapshot, failedSnapshot } = require('./daily-hot');

const BOARDS = { general: { domain: '' }, ai: { domain: 'AI' } };

function buildDiscoverArgs({ scriptPath, domain = '', lookbackDays = 2, sources = [] } = {}) {
  const args = [scriptPath, '--discover'];
  if (domain) args.push(domain);
  args.push('--emit=json', '--no-browser-cookies', '--lookback-days', String(lookbackDays));
  const list = (Array.isArray(sources) ? sources : [])
    .map(s => String(s).trim()).filter(Boolean);
  if (list.length) args.push('--search', list.join(','));
  return args;
}

function parseDiscoverOutput(stdout) {
  const text = String(stdout ?? '').trim();
  try { return JSON.parse(text); } catch { /* 尝试截取 JSON 主体 */ }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(text.slice(start, end + 1)); } catch { /* 下面统一报错 */ }
  }
  throw new Error('上游输出不是有效的 JSON');
}

function runProcess({
  command, args, timeoutMs = 300000,
  maxStdout = 8 * 1024 * 1024, maxStderr = 64 * 1024, env,
}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      env: env ? { ...process.env, ...env } : process.env,
    });
    const out = [], err = [];
    let outLen = 0, errLen = 0, settled = false;
    let timer = null;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { child.kill(); } catch { /* 进程可能已退出 */ }
      fn(value);
    };

    timer = setTimeout(() => finish(reject, new Error('采集超时')), timeoutMs);

    child.stdout.on('data', chunk => {
      outLen += chunk.length;
      if (outLen > maxStdout) return finish(reject, new Error('上游输出过大'));
      out.push(chunk);
    });
    child.stderr.on('data', chunk => {
      errLen += chunk.length;
      if (errLen > maxStderr) return finish(reject, new Error('上游输出过大'));
      err.push(chunk);
    });
    child.on('error', e => finish(reject, new Error('无法启动采集程序：' + e.message)));
    child.on('close', code => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      if (code !== 0) {
        const tail = [...stderr.trim()].slice(-500).join('');
        return reject(new Error(tail ? `采集程序退出：${tail}` : `采集程序退出码 ${code}`));
      }
      resolve({ stdout, stderr });
    });
  });
}

function mergeFallbackRaw(raw, extra) {
  const previous = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const prevStatus = previous.source_status && typeof previous.source_status === 'object'
    ? previous.source_status : {};
  const prevHn = prevStatus.hackernews;
  const hnStatus = prevHn && typeof prevHn === 'object' ? { ...prevHn, state: 'ok' } : 'ok';
  return {
    ...previous,
    kind: previous.kind || 'discovery',
    results: [...(Array.isArray(previous.results) ? previous.results : []), ...extra],
    source_status: { ...prevStatus, hackernews: hnStatus },
  };
}

function createCollector({ store, discover, boards = BOARDS, now = () => new Date(), fallback = null }) {
  async function collectBoard(boardId) {
    const board = boards[boardId];
    if (!board) throw new RangeError('未知榜单');
    const at = now();
    try {
      const raw = await discover({ board: boardId, domain: board.domain });
      let snapshot = toSnapshot(raw, { board: boardId, now: at });
      if (snapshot.items.length < MAX_ITEMS && typeof fallback === 'function') {
        try {
          const extra = await fallback({
            board: boardId,
            existing: snapshot.items,
            limit: MAX_ITEMS - snapshot.items.length,
          });
          if (Array.isArray(extra) && extra.length) {
            snapshot = toSnapshot(mergeFallbackRaw(raw, extra), { board: boardId, now: at });
          }
        } catch { /* 兜底失败时保留上游结果 */ }
      }
      store.write(boardId, snapshot);
      return { board: boardId, ok: true, status: snapshot.status };
    } catch (e) {
      const message = e && e.message ? e.message : String(e);
      try {
        const previous = store.read(boardId);
        store.write(boardId, failedSnapshot(previous, { board: boardId, now: at }));
      } catch (writeErr) {
        return { board: boardId, ok: false, error: `${message}（写入失败快照失败：${writeErr.message}）` };
      }
      return { board: boardId, ok: false, error: message };
    }
  }

  async function collectAll() {
    const results = [];
    for (const boardId of Object.keys(boards)) results.push(await collectBoard(boardId));
    return results;
  }

  return { collectBoard, collectAll };
}

module.exports = {
  BOARDS, buildDiscoverArgs, parseDiscoverOutput, runProcess, createCollector,
};
