const assert = require('node:assert/strict');
const { test } = require('node:test');

function setup() {
  const { create } = require('../public/ha-view');
  class Element extends EventTarget {
    constructor() {
      super();
      const classes = new Set();
      this.classList = {
        add: name => classes.add(name),
        remove: name => classes.delete(name),
        contains: name => classes.has(name),
        toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
      };
      this.textContent = '';
      this.attributes = new Map();
    }
    setAttribute(key, value) { this.attributes.set(key, value); }
    getAttribute(key) { return this.attributes.get(key); }
    replaceChildren(...children) { this.children = children; }
    focus() { doc.activeElement = this; }
  }
  const doc = new Element();
  doc.fullscreenEnabled = true;
  doc.createElement = () => new Element();
  const view = new Element();
  view.ownerDocument = doc;
  const viewport = new Element();
  viewport.matches = false;
  doc.defaultView = { matchMedia: () => viewport };
  const ids = ['stage', 'status', 'more', 'actions', 'reload', 'open', 'fullscreen'];
  const nodes = Object.fromEntries(ids.map(id => [id, new Element()]));
  nodes.stage.replaceChildren();
  nodes.status.classList.add('hidden');
  view.querySelector = selector => nodes[selector.slice(4)];
  const timers = new Map();
  let nextTimer = 0;
  const control = create(view, {
    setTimeout(callback, delay) {
      assert.equal(delay, 15000);
      timers.set(++nextTimer, callback);
      return nextTimer;
    },
    clearTimeout(id) { timers.delete(id); },
  });
  return { ...control, nodes, timers, view, doc };
}

test('opens the fixed HA origin on demand and removes it on exit', () => {
  const { open, close, nodes, timers } = setup();
  assert.equal(nodes.stage.children.length, 0);
  open();
  const [frame] = nodes.stage.children;
  assert.equal(frame.src, 'https://ha.61u3.top/');
  assert.equal(nodes.open.href, frame.src);
  assert.match(frame.title, /Home Assistant/);
  assert.match(nodes.status.textContent, /正在加载/);
  close();
  assert.equal(nodes.stage.children.length, 0);
  assert.equal(timers.size, 0);
  assert.equal(nodes.status.classList.contains('hidden'), true);
});

test('timeout is advisory and a subsequent load clears it', () => {
  const { open, nodes, timers } = setup();
  open();
  const timeout = [...timers.values()][0];
  timeout();
  assert.match(nodes.status.textContent, /重新加载或独立打开/);
  assert.doesNotMatch(nodes.status.textContent, /离线|在线/);
  nodes.stage.children[0].dispatchEvent(new Event('load'));
  assert.equal(nodes.status.classList.contains('hidden'), true);
});

test('a replaced iframe and its old timer cannot update the new view', () => {
  const { open, close, nodes, timers } = setup();
  open();
  const [oldFrame] = nodes.stage.children;
  const oldTimeout = [...timers.values()][0];
  nodes.reload.dispatchEvent(new Event('click'));
  assert.notEqual(nodes.stage.children[0], oldFrame);
  oldFrame.dispatchEvent(new Event('load'));
  oldTimeout();
  assert.match(nodes.status.textContent, /正在加载/);
  assert.equal(nodes.status.classList.contains('hidden'), false);
  close();
  nodes.reload.dispatchEvent(new Event('click'));
  assert.equal(nodes.stage.children.length, 0);
});
