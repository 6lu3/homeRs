'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { render } = require('../public/chat-markdown');

class TestNode {
  constructor(tag, value = '') {
    this.tag = tag;
    this.value = value;
    this.children = [];
    this.attributes = {};
  }
  append(...nodes) { this.children.push(...nodes); }
  setAttribute(key, value) { this.attributes[key] = String(value); }
  get textContent() { return this.value + this.children.map(child => child.textContent).join(''); }
  set textContent(value) { this.value = value; this.children = []; }
  set innerHTML(_html) { throw new Error('Markdown rendering must not interpret raw HTML'); }
}
const document = {
  createElement: tag => new TestNode(tag),
  createDocumentFragment: () => new TestNode('#fragment'),
  createTextNode: value => new TestNode('#text', value),
};

test('renders headings, paragraphs, inline formatting, quotes and lists', () => {
  const result = render(document, '# 标题\r\n\r\n先看 **重点** 和 `变量`。\n\n> 引用\n> 下一行\n\n- 第一项\n* 第二项\n\n3. 步骤三\n4. 步骤四');
  assert.deepEqual(result.children.map(block => block.tag), ['h1', 'p', 'blockquote', 'ul', 'ol']);
  const [heading, paragraph, quote, unordered, ordered] = result.children;
  assert.equal(heading.textContent, '标题');
  assert.deepEqual(paragraph.children.filter(node => node.tag !== '#text').map(node => [node.tag, node.textContent]), [['strong', '重点'], ['code', '变量']]);
  assert.equal(quote.textContent, '引用\n下一行');
  assert.deepEqual(unordered.children.map(node => [node.tag, node.textContent]), [['li', '第一项'], ['li', '第二项']]);
  assert.equal(ordered.attributes.start, '3');
  assert.deepEqual(ordered.children.map(node => node.textContent), ['步骤三', '步骤四']);
});

test('keeps fenced code verbatim and renders an unfinished stream fence', () => {
  const source = 'before\n\n' + '```js\n  <img src=x>\n\n  new Map()\n```\n\n' + '~~~~text\n' + 'x'.repeat(6000);
  const [, complete, unfinished] = render(document, source).children;
  assert.equal(complete.tag, 'pre');
  assert.equal(complete.attributes['data-language'], 'js');
  assert.equal(complete.children[0].tag, 'code');
  assert.equal(complete.textContent, '  <img src=x>\n\n  new Map()');
  assert.equal(unfinished.textContent, 'x'.repeat(6000));
});

test('shows raw HTML and unsafe Markdown links as text', () => {
  const source = '<img src=x onerror="sample"> <script>sample</script> [执行](javascript:sample) [数据](data:text/html,sample) [协议](//example.com) [伪装](https://user@example.com/) ![图片](https://example.com/p.png)';
  const [paragraph] = render(document, source).children;
  assert.equal(paragraph.textContent, source);
  assert.ok(paragraph.children.every(node => node.tag === '#text'));
});

test('uses safe external links, allows parentheses in URLs and preserves escaped delimiters', () => {
  const [paragraph] = render(document, '\\[文字] [使用文档](https://example.com/wiki/A_(B))，再看 _强调_').children;
  const [, link, , emphasis] = paragraph.children;
  assert.equal(paragraph.children[0].textContent, '[文字] ');
  assert.equal(link.tag, 'a');
  assert.equal(link.textContent, '使用文档');
  assert.deepEqual(link.attributes, {
    href: 'https://example.com/wiki/A_(B)',
    target: '_blank',
    rel: 'noopener noreferrer',
  });
  assert.equal(emphasis.tag, 'em');
  assert.equal(emphasis.textContent, '强调');
});
