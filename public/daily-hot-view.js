// 每日热点：状态行、来源筛选和列表的 HTML 渲染（纯函数，浏览器和 Node 通用）
// 浏览器里是 window.DailyHotView，Node 里是 require('./daily-hot-view')
(function (root) {
  'use strict';
  const SOURCE_LABELS = {
    reddit: 'Reddit', hackernews: 'Hacker News', digg: 'Digg', x: 'X',
    weibo: '微博', zhihu: '知乎', douyin: '抖音', toutiao: '今日头条', rednote: '小红书', baidu: '百度',
    youtube: 'YouTube', arxiv: 'arXiv', techmeme: 'Techmeme',
    polymarket: 'Polymarket', grounding: '网页', bluesky: 'Bluesky',
  };
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const labelFor = source => SOURCE_LABELS[source] || String(source ?? '');

  function sourceOptions(items) {
    const seen = new Set();
    const out = [];
    for (const item of Array.isArray(items) ? items : []) {
      for (const s of Array.isArray(item && item.sources) ? item.sources : []) {
        const id = String(s);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push({ id, label: labelFor(id) });
      }
    }
    return out;
  }

  function filterItems(items, source) {
    const list = Array.isArray(items) ? items : [];
    if (!source) return list;
    return list.filter(i => Array.isArray(i && i.sources) && i.sources.includes(source));
  }

  function formatBeijing(iso) {
    if (typeof iso !== 'string' || !iso.trim()) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const b = new Date(d.getTime() + 8 * 3600 * 1000);
    const hh = String(b.getUTCHours()).padStart(2, '0');
    const mm = String(b.getUTCMinutes()).padStart(2, '0');
    return `${b.getUTCMonth() + 1}月${b.getUTCDate()}日 ${hh}:${mm}`;
  }

  function statusText(view) {
    const v = view || {};
    if (v.state === 'waiting') return '等待首次更新';
    if (v.state === 'unavailable') return '暂时无法获取热点';
    const parts = [];
    if (v.updatedAt) {
      const t = formatBeijing(v.updatedAt);
      if (t) parts.push(`更新于 ${t} · 北京时间`);
    }
    if (v.state === 'empty') parts.push('本期暂无符合条件的热点');
    if (v.state === 'partial' || (Array.isArray(v.unavailableSources) && v.unavailableSources.length)) parts.push('部分来源暂不可用');
    if (v.failure) parts.push('本次更新失败');
    if (Array.isArray(v.skippedSources) && v.skippedSources.length) {
      parts.push(`未接入：${v.skippedSources.map(labelFor).join('、')}`);
    }
    return parts.join(' · ');
  }

  function safeUrl(value) {
    try {
      const u = new URL(String(value));
      return u.protocol === 'https:' ? u.href : '';
    } catch { return ''; }
  }

  function translateBar(translate) {
    if (!translate || typeof translate !== 'object') return '';
    const state = translate.state || 'idle';
    let html = '';
    if (state === 'loading') {
      html = '<span class="dh-translate-note" role="status">正在翻译成中文…</span>';
    } else if (state === 'done') {
      const showOriginal = !!translate.showOriginal;
      const note = showOriginal ? '当前显示英文原文' : (translate.stale ? '已翻译为中文，有新内容' : '已翻译为中文');
      const toggle = showOriginal ? '显示中文' : '显示原文';
      html = `<span class="dh-translate-note">${note}</span>` +
        `<button type="button" class="dh-translate-btn" data-translate-toggle>${toggle}</button>`;
      if (translate.stale && !showOriginal) {
        html += '<button type="button" class="dh-translate-btn start" data-translate-retry>翻译新内容</button>';
      }
    } else if (state === 'error') {
      const reason = translate.error ? `：${esc(translate.error)}` : '';
      html = `<span class="dh-translate-error">翻译暂不可用${reason}</span>` +
        '<button type="button" class="dh-translate-btn" data-translate-retry>重试翻译</button>';
    } else {
      html = '<button type="button" class="dh-translate-btn start" data-translate-retry>翻译成中文</button>';
    }
    return `<div class="dh-translate-bar">${html}</div>`;
  }

  function render({ view, selectedSource = '', readable = false, translate = null } = {}) {
    const v = view || {};
    const items = Array.isArray(v.items) ? v.items : [];
    const opts = sourceOptions(items);
    const active = selectedSource && opts.some(o => o.id === selectedSource) ? selectedSource : '';
    // 国内榜快照按平台交错存了多平台条目：全部只看前 10，选定平台看该平台前 10。
    const shown = filterItems(items, active).slice(0, 10);
    let html = `<p class="dh-status" role="status">${esc(statusText(v))}</p>`;
    if (translate && items.length) html += translateBar(translate);
    const showList = v.state === 'ok' || v.state === 'partial' || v.state === 'empty';
    if (showList && items.length) {
      html += '<div class="dh-filter" role="group" aria-label="来源筛选">' +
        `<button type="button" class="dh-chip${active ? '' : ' active'}" data-source="" aria-pressed="${active ? 'false' : 'true'}">全部</button>` +
        opts.map(o => `<button type="button" class="dh-chip${active === o.id ? ' active' : ''}" data-source="${esc(o.id)}" aria-pressed="${active === o.id ? 'true' : 'false'}">${esc(o.label)}</button>`).join('') +
        '</div>';
      if (!shown.length) {
        html += '<p class="dh-empty muted">该来源下暂无热点</p>';
      } else {
        html += '<ol class="dh-list">' + shown.map((it, i) => {
          const url = safeUrl(it && it.url);
          const title = esc(it && it.title);
          const readAttrs = readable && url
            ? ` data-read-url="${esc(url)}" data-read-title="${esc(it && it.title)}"` : '';
          const titleHtml = url
            ? `<a class="dh-title" href="${esc(url)}" target="_blank" rel="noopener noreferrer"${readAttrs}>${title}</a>`
            : `<span class="dh-title">${title}</span>`;
          const src = (Array.isArray(it && it.sources) ? it.sources : [])
            .map(s => `<span class="dh-src">${esc(labelFor(s))}</span>`).join('');
          const hotText = it && typeof it.hot === 'string' && it.hot.trim()
            ? `<span class="dh-hot">${esc(it.hot.trim())}</span>` : '';
          const translated = it && it.translated
            ? '<span class="dh-translated" title="由 AI 翻译">译</span>' : '';
          const readButton = readable && url
            ? `<button type="button" class="dh-read"${readAttrs}>站内阅读</button>` : '';
          const link = url
            ? `<a class="dh-link" href="${esc(url)}" target="_blank" rel="noopener noreferrer">查看原文</a>`
            : '';
          return `<li class="dh-item"><span class="dh-rank">${i + 1}</span><div class="dh-body">${titleHtml}<p class="dh-why">${esc(it && it.why)}</p><p class="dh-meta">${translated}${src}${hotText}${readButton}${link}</p></div></li>`;
        }).join('') + '</ol>';
      }
    }
    return html;
  }

  const api = { labelFor, sourceOptions, filterItems, formatBeijing, statusText, render };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.DailyHotView = api;
})(typeof window !== 'undefined' ? window : globalThis);
