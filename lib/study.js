'use strict';
// 学习计划纯逻辑：天数、覆盖、进度、按月布局（无 I/O，便于测试）

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_RE = /^(\d{4})-(\d{2})$/;
const DAY_MS = 86400000;
const BAD_DATE = '日期格式应为 YYYY-MM-DD';

// YYYY-MM-DD → UTC 毫秒；用真实日历校验，非法返回 NaN
function toMs(s) {
  const m = typeof s === 'string' ? DATE_RE.exec(s) : null;
  if (!m) return NaN;
  const y = +m[1], mo = +m[2], d = +m[3];
  const t = Date.UTC(y, mo - 1, d);
  const c = new Date(t);
  return c.getUTCFullYear() === y && c.getUTCMonth() === mo - 1 && c.getUTCDate() === d ? t : NaN;
}
function ms(s) {
  const t = toMs(s);
  if (Number.isNaN(t)) throw new Error(BAD_DATE);
  return t;
}
const isDate = s => !Number.isNaN(toMs(s));

// 含首尾的天数；结束早于开始为 0
function daysBetween(start, end) {
  const a = ms(start), b = ms(end);
  return b < a ? 0 : Math.round((b - a) / DAY_MS) + 1;
}

function itemsOnDate(items, date) {
  const t = ms(date);
  return items.filter(i => ms(i.start_date) <= t && t <= ms(i.end_date));
}

// 开始日晚于 date 的项，按开始日升序（同日保持输入顺序），最多 limit 项
function upcoming(items, date, limit = 3) {
  const t = ms(date);
  return items
    .map((it, idx) => ({ it, idx, s: ms(it.start_date) }))
    .filter(x => x.s > t)
    .sort((a, b) => a.s - b.s || a.idx - b.idx)
    .slice(0, limit)
    .map(x => x.it);
}

// total 共几天；done 范围内已勾选的天数；dayIndex date 是第几天（范围外为 null）；
// missed 范围内早于 today 且没勾选的天数
function progress(item, checkedDates, date, today) {
  const s = ms(item.start_date), e = ms(item.end_date), d = ms(date), td = ms(today);
  const checked = new Set();
  for (const c of checkedDates) {
    const t = toMs(c);
    if (!Number.isNaN(t) && t >= s && t <= e) checked.add(t);
  }
  const total = e < s ? 0 : Math.round((e - s) / DAY_MS) + 1;
  let missed = 0;
  for (let t = s; t <= e && t < td; t += DAY_MS) if (!checked.has(t)) missed++;
  return {
    total,
    done: checked.size,
    dayIndex: d >= s && d <= e ? Math.round((d - s) / DAY_MS) + 1 : null,
    missed,
  };
}

// 该月内每个项占的日号；只含与该月有交集的项
function monthLayout(items, month) {
  const m = typeof month === 'string' ? MONTH_RE.exec(month) : null;
  if (!m || +m[2] < 1 || +m[2] > 12) throw new Error('月份格式应为 YYYY-MM');
  const y = +m[1], mo = +m[2];
  const first = Date.UTC(y, mo - 1, 1);
  const n = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const last = Date.UTC(y, mo - 1, n);
  const out = [];
  for (const it of items) {
    const s = Math.max(ms(it.start_date), first), e = Math.min(ms(it.end_date), last);
    if (s > e) continue;
    const days = [];
    for (let t = s; t <= e; t += DAY_MS) days.push(new Date(t).getUTCDate());
    out.push({ id: it.id, days });
  }
  return out;
}

// ---- 集数进度 ----
// 计入规则：日期不晚于 end（缺省不设上限）的记录才计入；早于开始日期的照常计入
function counted(records, end) {
  const lim = end == null ? Infinity : ms(end);
  const out = [];
  for (const r of records) {
    const t = ms(r.date);
    if (t <= lim) out.push({ t, episode: r.episode });
  }
  return out;
}
// 日期不晚于（或早于）cut 的最后一条的 episode；同日取靠后的
function lastAt(list, cut, strict) {
  let best = null;
  for (const r of list) {
    if (strict ? r.t < cut : r.t <= cut) if (!best || r.t >= best.t) best = r;
  }
  return best ? best.episode : 0;
}

function episodeAsOf(records, date, end) {
  return lastAt(counted(records, end), ms(date), false);
}

function maxEpisode(records, end) {
  let m = 0;
  for (const r of counted(records, end)) if (r.episode > m) m = r.episode;
  return m;
}

function episodeInfo({ total, records, date, end, dayIndex, totalDays }) {
  if (!Number.isInteger(total) || total <= 0) throw new Error('总集数无效');
  const list = counted(records, end);
  const d = ms(date);
  const episode = lastAt(list, d, false);
  const prev = lastAt(list, d, true);
  const recorded = list.some(r => r.t === d);
  const expected = dayIndex == null ? null : Math.round(total * dayIndex / totalDays);
  return {
    episode,
    prev,
    recorded,
    gain: recorded ? episode - prev : 0,
    percent: Math.min(100, Math.round(episode * 100 / total)),
    expected,
    diff: expected == null ? null : episode - expected,
    finished: episode >= total,
  };
}

function monthGain(records, month, end) {
  const m = typeof month === 'string' ? MONTH_RE.exec(month) : null;
  if (!m || +m[2] < 1 || +m[2] > 12) throw new Error('月份格式应为 YYYY-MM');
  const y = +m[1], mo = +m[2];
  const first = Date.UTC(y, mo - 1, 1);
  const last = Date.UTC(y, mo, 0);
  const list = counted(records, end);
  return lastAt(list, last, false) - lastAt(list, first, true);
}

module.exports = { isDate, daysBetween, itemsOnDate, upcoming, progress, monthLayout, episodeAsOf, maxEpisode, episodeInfo, monthGain };
