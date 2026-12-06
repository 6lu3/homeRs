(function (root) {
  'use strict';
  const HA_URL = 'https://ha.61u3.top/';

  function create(view, timers = view.ownerDocument.defaultView) {
    const doc = view.ownerDocument;
    const stage = view.querySelector('#ha-stage');
    const status = view.querySelector('#ha-status');
    const more = view.querySelector('#ha-more');
    const actions = view.querySelector('#ha-actions');
    const reload = view.querySelector('#ha-reload');
    const link = view.querySelector('#ha-open');
    const fullscreen = view.querySelector('#ha-fullscreen');
    const narrow = doc.defaultView.matchMedia('(max-width: 719px)');
    let frame = null;
    let timer;

    link.href = HA_URL;

    function setStatus(message = '') {
      status.textContent = message;
      status.classList.toggle('hidden', !message);
    }

    function setMenu(expanded, restoreFocus = false) {
      view.classList.toggle('ha-actions-open', expanded);
      more.setAttribute('aria-expanded', String(expanded));
      if (restoreFocus && narrow.matches) more.focus();
    }

    function clearLoad() {
      timers.clearTimeout(timer);
      frame = null;
      stage.replaceChildren();
    }

    function open() {
      clearLoad();
      setStatus('正在加载 Home Assistant…');
      const next = doc.createElement('iframe');
      frame = next;
      next.title = 'Home Assistant 智能家居控制台';
      next.addEventListener('load', () => {
        if (frame !== next) return;
        timers.clearTimeout(timer);
        setStatus();
      }, { once: true });
      next.src = HA_URL;
      timer = timers.setTimeout(() => {
        if (frame === next) setStatus('如果仍未显示，可重新加载或独立打开。');
      }, 15000);
      stage.replaceChildren(next);
    }

    function exitFullscreen() {
      if (doc.fullscreenElement === view) return doc.exitFullscreen();
    }

    function close() {
      clearLoad();
      setStatus();
      setMenu(false);
      exitFullscreen()?.catch(() => {});
    }

    more.addEventListener('click', () => {
      setMenu(!view.classList.contains('ha-actions-open'));
    });
    narrow.addEventListener('change', () => {
      const focusedAction = narrow.matches && actions.contains(doc.activeElement);
      setMenu(false, focusedAction);
    });
    view.addEventListener('keydown', event => {
      if (event.key === 'Escape' && view.classList.contains('ha-actions-open')) {
        event.preventDefault();
        setMenu(false, true);
      }
    });
    view.addEventListener('focusout', event => {
      if (!view.classList.contains('ha-actions-open')) return;
      const fromControls = event.target === more || actions.contains(event.target);
      const toControls = event.relatedTarget === more || actions.contains(event.relatedTarget);
      if (fromControls && !toControls) setMenu(false);
    });
    view.addEventListener('pointerdown', event => {
      if (view.classList.contains('ha-actions-open') &&
          !more.contains(event.target) && !actions.contains(event.target)) setMenu(false);
    });
    reload.addEventListener('click', () => {
      if (!frame) return;
      setMenu(false, true);
      open();
    });
    link.addEventListener('click', () => setMenu(false, true));
    fullscreen.addEventListener('click', async () => {
      const current = frame;
      setMenu(false, true);
      try {
        if (doc.fullscreenElement === view) await exitFullscreen();
        else if (doc.fullscreenEnabled) {
          await view.requestFullscreen();
          if (!frame) await exitFullscreen();
        } else if (frame === current && frame) {
          setStatus('此浏览器不支持全屏，可独立打开。');
        }
      } catch {
        if (frame === current && frame) setStatus('无法切换全屏，可独立打开。');
      }
    });
    doc.addEventListener('fullscreenchange', () => {
      fullscreen.textContent = doc.fullscreenElement === view ? '退出全屏' : '全屏';
    });

    return { open, close };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { create };
  else root.HaView = { create };
})(typeof window !== 'undefined' ? window : globalThis);
