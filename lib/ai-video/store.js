'use strict';
// 数据层：复用现有 inventory.db，所有表以 aiv_ 前缀避免与个人网站既有表冲突。
const crypto = require('node:crypto');

function nowIso(now) { return (now ? new Date(now) : new Date()).toISOString(); }
function addMs(iso, ms) { return new Date(new Date(iso).getTime() + ms).toISOString(); }

function createStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS aiv_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_key TEXT NOT NULL UNIQUE,
      daily_limit INTEGER NOT NULL DEFAULT 5,
      max_concurrent INTEGER NOT NULL DEFAULT 2,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS aiv_tasks (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES aiv_users(id),
      model TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'video',
      family TEXT NOT NULL DEFAULT '',
      image_id TEXT NOT NULL DEFAULT '',
      prompt TEXT NOT NULL,
      prompt_hash TEXT NOT NULL,
      prompt_length INTEGER NOT NULL DEFAULT 0,
      duration INTEGER NOT NULL,
      resolution TEXT NOT NULL,
      status TEXT NOT NULL,
      upstream_task_id TEXT NOT NULL DEFAULT '',
      upstream_status_raw TEXT NOT NULL DEFAULT '',
      progress INTEGER,
      upstream_video_url TEXT NOT NULL DEFAULT '',
      stored_key TEXT NOT NULL DEFAULT '',
      stored_ext TEXT NOT NULL DEFAULT 'mp4',
      stored_bytes INTEGER NOT NULL DEFAULT 0,
      error_code TEXT NOT NULL DEFAULT '',
      error_message TEXT NOT NULL DEFAULT '',
      retryable INTEGER NOT NULL DEFAULT 0,
      attempt_submit INTEGER NOT NULL DEFAULT 0,
      attempt_poll INTEGER NOT NULL DEFAULT 0,
      poll_errors INTEGER NOT NULL DEFAULT 0,
      next_poll_at TEXT NOT NULL DEFAULT '',
      lease_until TEXT NOT NULL DEFAULT '',
      worker_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      started_at TEXT NOT NULL DEFAULT '',
      finished_at TEXT NOT NULL DEFAULT '',
      cost_total REAL NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_aiv_tasks_user ON aiv_tasks(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_aiv_tasks_status ON aiv_tasks(status, next_poll_at);
    CREATE TABLE IF NOT EXISTS aiv_cost_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      stage TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 1,
      amount REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT '',
      parse_status TEXT NOT NULL DEFAULT 'missing',
      raw_json TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_aiv_ledger_task ON aiv_cost_ledger(task_id);
    CREATE TABLE IF NOT EXISTS aiv_model_profiles (
      model TEXT PRIMARY KEY,
      profile_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS aiv_uploads (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      mime TEXT NOT NULL,
      ext TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  // 旧库升级：补齐任务表新增列
  {
    const cols = db.prepare('PRAGMA table_info(aiv_tasks)').all().map(c => c.name);
    if (!cols.includes('kind')) db.exec("ALTER TABLE aiv_tasks ADD COLUMN kind TEXT NOT NULL DEFAULT 'video'");
    if (!cols.includes('image_id')) db.exec("ALTER TABLE aiv_tasks ADD COLUMN image_id TEXT NOT NULL DEFAULT ''");
    if (!cols.includes('stored_ext')) db.exec("ALTER TABLE aiv_tasks ADD COLUMN stored_ext TEXT NOT NULL DEFAULT 'mp4'");
  }

  const stmts = {
    getUser: db.prepare('SELECT * FROM aiv_users WHERE user_key = ?'),
    insertUser: db.prepare('INSERT INTO aiv_users (user_key, daily_limit, max_concurrent, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'),
    updateUser: db.prepare('UPDATE aiv_users SET daily_limit = ?, max_concurrent = ?, updated_at = ? WHERE id = ?'),
    insertTask: db.prepare(`INSERT INTO aiv_tasks
      (id, user_id, model, kind, family, image_id, prompt, prompt_hash, prompt_length, duration, resolution, status, created_at, updated_at, next_poll_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    insertUpload: db.prepare('INSERT INTO aiv_uploads (id, user_id, mime, ext, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
    getUpload: db.prepare('SELECT * FROM aiv_uploads WHERE id = ?'),
    deleteTaskById: db.prepare('DELETE FROM aiv_tasks WHERE id = ? AND user_id = ?'),
    deleteLedgerByTask: db.prepare('DELETE FROM aiv_cost_ledger WHERE task_id = ?'),
    getTask: db.prepare('SELECT * FROM aiv_tasks WHERE id = ?'),
    listTasks: db.prepare('SELECT * FROM aiv_tasks WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?'),
    countTasksSince: db.prepare("SELECT COUNT(*) AS c FROM aiv_tasks WHERE user_id = ? AND created_at >= ? AND status != 'failed'"),
    countActive: db.prepare("SELECT COUNT(*) AS c FROM aiv_tasks WHERE user_id = ? AND status IN ('queued','submitting','submitted','processing')"),
    insertLedger: db.prepare('INSERT INTO aiv_cost_ledger (task_id, user_id, stage, attempt, amount, currency, parse_status, raw_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    listLedger: db.prepare('SELECT * FROM aiv_cost_ledger WHERE task_id = ? ORDER BY id'),
    upsertProfile: db.prepare('INSERT INTO aiv_model_profiles (model, profile_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(model) DO UPDATE SET profile_json = excluded.profile_json, updated_at = excluded.updated_at'),
    listProfiles: db.prepare('SELECT * FROM aiv_model_profiles ORDER BY model'),
  };

  const ALLOWED_TASK_FIELDS = new Set([
    'status', 'upstream_task_id', 'upstream_status_raw', 'progress', 'upstream_video_url',
    'stored_key', 'stored_ext', 'stored_bytes', 'error_code', 'error_message', 'retryable', 'attempt_submit',
    'attempt_poll', 'poll_errors', 'next_poll_at', 'lease_until', 'worker_id', 'started_at',
    'finished_at', 'cost_total', 'updated_at', 'family',
  ]);

  function ensureUser(userKey, { dailyLimit = 5, maxConcurrent = 2 } = {}) {
    const key = String(userKey || '').slice(0, 128);
    if (!key) throw new Error('缺少用户标识');
    let row = stmts.getUser.get(key);
    if (!row) {
      const t = nowIso();
      stmts.insertUser.run(key, dailyLimit, maxConcurrent, t, t);
      row = stmts.getUser.get(key);
    } else if (Number(row.daily_limit) !== Number(dailyLimit) || Number(row.max_concurrent) !== Number(maxConcurrent)) {
      // 已有用户的额度/并发以最新配置为准，避免改环境变量后不生效
      stmts.updateUser.run(dailyLimit, maxConcurrent, nowIso(), row.id);
      row = stmts.getUser.get(key);
    }
    return row;
  }

  function createTask({ id, userId, model, kind = 'video', family, imageId = '', prompt, promptHash, promptLength, duration, resolution, now }) {
    const taskId = id || crypto.randomUUID();
    const t = nowIso(now);
    stmts.insertTask.run(taskId, userId, model, kind === 'image' ? 'image' : 'video', family || '', imageId || '', prompt, promptHash, promptLength || 0, duration || 0, resolution, 'queued', t, t, t);
    return getTask(taskId);
  }

  function getTask(id) { return stmts.getTask.get(String(id || '')) || null; }
  function listTasks(userId, { limit = 20, offset = 0 } = {}) {
    const lim = Math.max(1, Math.min(100, Number(limit) || 20));
    const off = Math.max(0, Number(offset) || 0);
    return stmts.listTasks.all(userId, lim, off);
  }
  function countTasksSince(userId, sinceIso) { return stmts.countTasksSince.get(userId, sinceIso).c; }
  function countActive(userId) { return stmts.countActive.get(userId).c; }

  function updateTask(id, fields) {
    const keys = Object.keys(fields).filter(k => ALLOWED_TASK_FIELDS.has(k));
    if (!keys.length) return getTask(id);
    const sets = keys.map(k => `${k} = ?`).join(', ');
    const vals = keys.map(k => fields[k] === undefined ? null : fields[k]);
    if (!keys.includes('updated_at')) { vals.push(nowIso()); }
    db.prepare(`UPDATE aiv_tasks SET ${sets}${keys.includes('updated_at') ? '' : ', updated_at = ?'} WHERE id = ?`).run(...vals, id);
    return getTask(id);
  }

  // 认领可执行任务：queued（提交）或已提交/处理中且到轮询时间、租约已过期的任务。
  function claimTasks(workerId, now, leaseMs, limit) {
    const t = nowIso(now);
    const leaseUntil = addMs(t, leaseMs);
    const rows = db.prepare(`
      SELECT * FROM aiv_tasks
      WHERE (status = 'queued' AND next_poll_at <= ? AND (lease_until = '' OR lease_until <= ?))
         OR (status IN ('submitted','processing') AND next_poll_at <= ? AND (lease_until = '' OR lease_until <= ?))
      ORDER BY created_at ASC LIMIT ?
    `).all(t, t, t, t, Math.max(1, limit));
    const claimed = [];
    for (const row of rows) {
      const res = db.prepare("UPDATE aiv_tasks SET worker_id = ?, lease_until = ?, updated_at = ? WHERE id = ? AND (worker_id = ? OR lease_until = '' OR lease_until <= ?)")
        .run(workerId, leaseUntil, t, row.id, row.worker_id, t);
      if (res.changes > 0) claimed.push(getTask(row.id));
    }
    return claimed;
  }

  // 恢复过期租约：submitted/processing 释放租约等待重新轮询；submitting 状态未知，标记失败避免重复扣费。
  function recoverStaleLeases(now) {
    const t = nowIso(now);
    db.prepare("UPDATE aiv_tasks SET status = 'failed', error_code = 'submit_interrupted', error_message = '提交过程中服务中断，结果未知，请稍后重新提交', retryable = 1, lease_until = '', worker_id = '', finished_at = ?, updated_at = ? WHERE status = 'submitting' AND lease_until != '' AND lease_until <= ?")
      .run(t, t, t);
    db.prepare("UPDATE aiv_tasks SET lease_until = '', worker_id = '', updated_at = ? WHERE status IN ('submitted','processing') AND lease_until != '' AND lease_until <= ?")
      .run(t, t);
  }

  function addLedger({ taskId, userId, stage, attempt = 1, amount = 0, currency = '', parseStatus = 'missing', rawJson = '', now }) {
    stmts.insertLedger.run(taskId, userId, stage, attempt, Number.isFinite(Number(amount)) ? Number(amount) : 0, String(currency || '').slice(0, 16), parseStatus, String(rawJson || '').slice(0, 4000), nowIso(now));
  }
  function listLedger(taskId) { return stmts.listLedger.all(taskId); }

  function createUpload({ id, userId, mime, ext, bytes, now }) {
    const uploadId = id || crypto.randomUUID();
    stmts.insertUpload.run(uploadId, userId, mime, ext, bytes, nowIso(now));
    return getUpload(uploadId);
  }
  function getUpload(id) { return stmts.getUpload.get(String(id || '')) || null; }

  function deleteTask(id, userId) {
    const task = getTask(id);
    if (!task || (userId !== undefined && task.user_id !== userId)) return null;
    stmts.deleteLedgerByTask.run(task.id);
    stmts.deleteTaskById.run(task.id, task.user_id);
    return task;
  }

  // 批量清理：只删除已结束（succeeded/failed）的任务，可按 kind 与 status 过滤。
  function deleteTasks(userId, { kind = '', status = '' } = {}) {
    const conds = ['user_id = ?', "status IN ('succeeded','failed')"];
    const params = [userId];
    if (kind === 'video' || kind === 'image') { conds.push('kind = ?'); params.push(kind); }
    if (status === 'failed' || status === 'succeeded') { conds.push('status = ?'); params.push(status); }
    const rows = db.prepare(`SELECT * FROM aiv_tasks WHERE ${conds.join(' AND ')}`).all(...params);
    const delTask = db.prepare('DELETE FROM aiv_tasks WHERE id = ?');
    const delLedger = db.prepare('DELETE FROM aiv_cost_ledger WHERE task_id = ?');
    for (const row of rows) {
      delLedger.run(row.id);
      delTask.run(row.id);
    }
    return rows;
  }

  function upsertProfile(profile, now) {
    stmts.upsertProfile.run(profile.id, JSON.stringify(profile), nowIso(now));
  }
  function listProfiles() {
    return stmts.listProfiles.all().map(r => { try { return JSON.parse(r.profile_json); } catch { return null; } }).filter(Boolean);
  }

  return {
    ensureUser, createTask, getTask, listTasks, countTasksSince, countActive, updateTask,
    claimTasks, recoverStaleLeases, addLedger, listLedger, upsertProfile, listProfiles,
    createUpload, getUpload, deleteTask, deleteTasks,
  };
}

module.exports = { createStore, nowIso, addMs };
