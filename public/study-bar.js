// 学习项的集数进度条：HTML 渲染（纯函数，浏览器和 Node 通用）
// 浏览器里是 window.StudyBar.render，Node 里是 require('./study-bar').render
// 进度值只输出数字；labelledBy 仅允许安全的元素 ID，不接受标题或 HTML
(function (root) {
  'use strict';
  const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const pct1 = (v, total) => Math.round(v / total * 1000) / 10; // 保留一位小数的百分比

  function render({ episode, total, expected, labelledBy } = {}) {
    if (!Number.isInteger(total) || total <= 0) return '';
    const ep = Math.round(clamp(num(episode), 0, total));
    const hasExp = expected !== null && expected !== undefined && Number.isFinite(Number(expected));
    const exp = hasExp ? Math.round(clamp(Number(expected), 0, total)) : null;
    let text = `第 ${ep} 集，共 ${total} 集，进度 ${Math.min(100, Math.round(ep * 100 / total))}%`;
    if (hasExp) {
      const diff = ep - exp;
      text += `，按计划应到第 ${exp} 集，` + (diff > 0 ? `超前 ${diff} 集` : diff < 0 ? `落后 ${-diff} 集` : '刚好');
    }
    const marker = hasExp ? `<div class="sbar-marker" style="left:${pct1(exp, total)}%"></div>` : '';
    const name = typeof labelledBy === 'string' && /^[A-Za-z][A-Za-z0-9_-]*$/.test(labelledBy)
      ? `aria-labelledby="${labelledBy}"` : 'aria-label="学习集数进度"';
    return `<div class="sbar${ep >= total ? ' done' : ''}" role="progressbar" ${name} aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${ep}" aria-valuetext="${text}">` +
      `<div class="sbar-fill" style="width:${pct1(ep, total)}%"></div>${marker}</div>`;
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { render };
  else root.StudyBar = { render };
})(typeof window !== 'undefined' ? window : globalThis);
