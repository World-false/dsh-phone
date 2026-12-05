// 摸鱼短剧 · 通用界面工具
(() => {
  'use strict';

  const SVG_NS = 'http' + ':' + '//www.w3.org/2000/svg';

  const ICON_PATHS = {
    play: 'M8 5v14l11-7z',
    pause: 'M7 5h4v14H7V5zm6 0h4v14h-4V5z',
    next: 'M15 5h2v14h-2V5zM5 5v14l9-7-9-7z',
    prev: 'M7 5h2v14H7V5zm12 0v14l-9-7 9-7z',
    back: 'M15.4 5.4L14 4l-8 8 8 8 1.4-1.4L8.8 12l6.6-6.6z',
    search: 'M11 4a7 7 0 015.53 11.29l3.59 3.59-1.41 1.41-3.59-3.59A7 7 0 1111 4zm0 2a5 5 0 100 10 5 5 0 000-10z',
    refresh: 'M17.65 6.35A7.96 7.96 0 0012 4V1L7 6l5 5V8c1.66 0 3.14.69 4.22 1.78A5.98 5.98 0 0118 14c0 3.31-2.69 6-6 6s-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8c0-2.21-.9-4.21-2.35-5.65z',
    history: 'M13 3a9 9 0 00-9 9H1l3.89 3.89.07.14L9 12H6c0-3.87 3.13-7 7-7s7 3.13 7 7-3.13 7-7 7c-1.93 0-3.68-.79-4.94-2.06l-1.42 1.42A8.95 8.95 0 0013 21a9 9 0 000-18zm-1 5v5l4.28 2.54.72-1.21-3.5-2.08V8H12z',
    episodes: 'M4 6h16v2H4V6zm0 5h16v2H4v-2zm0 5h10v2H4v-2z',
    close: 'M6.4 5L5 6.4 10.6 12 5 17.6 6.4 19 12 13.4 17.6 19 19 17.6 13.4 12 19 6.4 17.6 5 12 10.6 6.4 5z',
    trash: 'M9 3h6l1 2h4v2H4V5h4l1-2zM6 9h12l-1 11H7L6 9zm3 2v7h2v-7H9zm4 0v7h2v-7h-2z',
    volume: 'M11 4v16l-5-4H3V8h3l5-4zm3 3.6a6 6 0 010 8.8l-1.3-1.5a4 4 0 000-5.8L14 7.6z',
    mute: 'M11 4v16l-5-4H3V8h3l5-4zm3.3 3.3L15.7 5.9l2.1 2.1 2.1-2.1 1.4 1.4L19.2 9.4l2.1 2.1-1.4 1.4-2.1-2.1-2.1 2.1-1.4-1.4 2.1-2.1-2.1-2.1z',
    pip: 'M19 7h-8v6h8V7zm2-4H3c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 16H3V5h18v14z',
    fullscreen: 'M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z',
    film: 'M18 4l2 4h-3l-2-4h-2l2 4h-3l-2-4H8l2 4H7L5 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V4h-4z',
  };

  function appendChildren(node, children) {
    if (children === null || children === undefined || children === false) return;
    if (Array.isArray(children)) {
      for (const child of children) appendChildren(node, child);
      return;
    }
    if (children instanceof Node) {
      node.appendChild(children);
      return;
    }
    node.appendChild(document.createTextNode(String(children)));
  }

  function el(tag, props, children) {
    const node = document.createElement(tag);
    if (props !== null && props !== undefined) {
      for (const key of Object.keys(props)) {
        const value = props[key];
        if (value === null || value === undefined || value === false) continue;
        if (key === 'class') node.className = String(value);
        else if (key === 'text') node.textContent = String(value);
        else if (key === 'value') node.value = String(value);
        else if (key === 'hidden') node.hidden = Boolean(value);
        else if (key === 'disabled') node.disabled = Boolean(value);
        else if (key === 'dataset') {
          for (const k of Object.keys(value)) node.dataset[k] = String(value[k]);
        } else if (key.startsWith('on') && typeof value === 'function') {
          node.addEventListener(key.slice(2).toLowerCase(), value);
        } else {
          node.setAttribute(key, String(value));
        }
      }
    }
    appendChildren(node, children);
    return node;
  }

  function icon(name, size = 16) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', ICON_PATHS[name] || '');
    svg.appendChild(path);
    return svg;
  }

  function clearChildren(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
    const whole = Math.floor(seconds);
    const min = Math.floor(whole / 60);
    const sec = whole % 60;
    return String(min).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
  }

  window.DshHongguoUI = { el, icon, clearChildren, formatTime };
})();
