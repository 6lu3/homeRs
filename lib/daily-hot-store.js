'use strict';
// 每日热点快照的文件存储：每个榜单一个 JSON 文件，先写临时文件再改名。
// 读取遇到缺失、损坏或不认识的快照时返回 null，不让接口 500。
const fs = require('node:fs');
const path = require('node:path');
const { BOARD_IDS } = require('./daily-hot');

const STATUSES = new Set(['ok', 'partial', 'empty', 'failed']);

function createDailyHotStore(dir) {
  const fileFor = board => path.join(dir, board + '.json');
  const checkBoard = board => {
    if (!BOARD_IDS.includes(board)) throw new RangeError('未知榜单');
  };

  function read(board) {
    checkBoard(board);
    try {
      const j = JSON.parse(fs.readFileSync(fileFor(board), 'utf8'));
      if (!j || typeof j !== 'object' || j.schemaVersion !== 1 || j.board !== board
        || !STATUSES.has(j.status) || !Array.isArray(j.items)) return null;
      return j;
    } catch { return null; }
  }

  function write(board, snapshot) {
    checkBoard(board);
    fs.mkdirSync(dir, { recursive: true });
    const file = fileFor(board);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(snapshot));
    fs.renameSync(tmp, file);
    return snapshot;
  }

  return { read, write };
}

module.exports = { createDailyHotStore };
