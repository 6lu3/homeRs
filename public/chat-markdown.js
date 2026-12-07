(function (root) {
  'use strict';

  // Small Markdown subset for chat replies. Build DOM nodes only, even for raw HTML fragments.
  const INLINE = new RegExp([
    /\\(?<escaped>[\\`*_![\]()<>])/,
    /(?<!`)(?<ticks>`+)(?<code>[^`\n]+)\k<ticks>(?!`)/,
    /(?<image>!?)\[(?<label>[^[\]\n]+)\]\((?<url>(?:[^\s()<>]|\([^\s()<>]*\))+)\)/,
    /\*\*(?<strong>[^*\n]+)\*\*/,
    /__(?<strongAlt>[^_\n]+)__/,
    /\*(?<emphasis>[^*\n]+)\*/,
    /(?<![\p{L}\p{N}_])_(?<emphasisAlt>[^_\n]+)_(?![\p{L}\p{N}_])/,
    /<[^<>\n]*>/,
  ].map(pattern => pattern.source).join('|'), 'gu');
  const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
  const FENCE_END = /^ {0,3}(`+|~+)[ \t]*$/;
  const HEADING = /^ {0,3}(#{1,6})[ \t]+(.+)$/;
  const QUOTE = /^ {0,3}>[ \t]?(.*)$/;
  const LIST = /^ {0,3}(?:([-+*])|(\d{1,9})[.)])[ \t]+(.+)$/;
  const RULE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;

  function linkTarget(text) {
    if (!/^https?:\/\//i.test(text) || /[\u0000-\u001f\u007f\\]/.test(text)) return '';
    try {
      const url = new URL(text);
      return url.username || url.password ? '' : url.href;
    } catch {
      return '';
    }
  }

  function inline(document, element, source) {
    let plain = '', offset = 0;
    for (const match of source.matchAll(INLINE)) {
      plain += source.slice(offset, match.index);
      offset = match.index + match[0].length;
      const { escaped, code, image, label, url, strong, strongAlt, emphasis, emphasisAlt } = match.groups;
      const href = url && !image ? linkTarget(url) : '';
      let child;
      if (escaped) {
        plain += escaped;
      } else if (code) {
        child = document.createElement('code');
        child.textContent = code;
      } else if (href) {
        child = document.createElement('a');
        child.setAttribute('href', href);
        child.setAttribute('target', '_blank');
        child.setAttribute('rel', 'noopener noreferrer');
        child.textContent = label;
      } else if (strong || strongAlt || emphasis || emphasisAlt) {
        const bold = strong || strongAlt;
        child = document.createElement(bold ? 'strong' : 'em');
        child.textContent = bold || emphasis || emphasisAlt;
      } else {
        plain += match[0];
      }
      if (child) {
        if (plain) element.append(document.createTextNode(plain));
        element.append(child);
        plain = '';
      }
    }
    plain += source.slice(offset);
    if (plain) element.append(document.createTextNode(plain));
    return element;
  }

  function render(document, text) {
    const fragment = document.createDocumentFragment();
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    const paragraph = [];
    function flushParagraph() {
      if (!paragraph.length) return;
      fragment.append(inline(document, document.createElement('p'), paragraph.join('\n')));
      paragraph.length = 0;
    }

    for (let i = 0; i < lines.length;) {
      const line = lines[i];
      if (!line.trim()) {
        flushParagraph();
        i++;
        continue;
      }

      const fence = FENCE.exec(line);
      const heading = HEADING.exec(line);
      const quote = QUOTE.exec(line);
      const item = LIST.exec(line);
      if (fence) {
        flushParagraph();
        const code = document.createElement('code');
        const pre = document.createElement('pre');
        const language = /^[ \t]*([a-zA-Z0-9+#._-]{1,32})(?:[ \t]|$)/.exec(fence[2]);
        if (language) pre.setAttribute('data-language', language[1]);
        const body = [];
        while (++i < lines.length) {
          const ending = FENCE_END.exec(lines[i]);
          if (ending && ending[1][0] === fence[1][0] && ending[1].length >= fence[1].length) break;
          body.push(lines[i]);
        }
        code.textContent = body.join('\n');
        pre.append(code);
        fragment.append(pre);
        i++;
      } else if (heading) {
        flushParagraph();
        fragment.append(inline(document, document.createElement('h' + heading[1].length), heading[2].replace(/[ \t]+#+[ \t]*$/, '')));
        i++;
      } else if (RULE.test(line)) {
        flushParagraph();
        fragment.append(document.createElement('hr'));
        i++;
      } else if (quote) {
        flushParagraph();
        const blockquote = document.createElement('blockquote');
        const quoted = [];
        for (let next = quote; next; next = QUOTE.exec(lines[i] || '')) {
          quoted.push(next[1]);
          i++;
        }
        blockquote.append(inline(document, document.createElement('p'), quoted.join('\n')));
        fragment.append(blockquote);
      } else if (item) {
        flushParagraph();
        const ordered = item[2] !== undefined;
        const list = document.createElement(ordered ? 'ol' : 'ul');
        if (ordered && Number(item[2]) !== 1) list.setAttribute('start', Number(item[2]));
        for (let next = item; next && (next[2] !== undefined) === ordered && !RULE.test(lines[i]); next = LIST.exec(lines[i] || '')) {
          list.append(inline(document, document.createElement('li'), next[3]));
          i++;
        }
        fragment.append(list);
      } else {
        paragraph.push(line.trim());
        i++;
      }
    }
    flushParagraph();
    return fragment;
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { render };
  else root.ChatMarkdown = { render };
})(typeof window !== 'undefined' ? window : globalThis);
