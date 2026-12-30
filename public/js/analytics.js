// 每个文档使用独立的访问编号，不跨页追踪访客。预览不参与运营统计。
(() => {
  'use strict';
  const prefix = '/article/';
  if (!location.pathname.startsWith(prefix) || new URLSearchParams(location.search).has('preview_theme')) return;
  let slug = location.pathname.slice(prefix.length);
  try { slug = decodeURIComponent(slug); } catch { return; }
  const visit = crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  const body = document.querySelector('[data-article-body]');
  if (!body || !slug) return;
  let started = document.hidden ? null : Date.now();
  let viewed = false, elapsed = 0, maxDepth = 0;

  function send(event_type, value) {
    const data = { page_slug: slug, event_type, value, visit_id: visit };
    try {
      if (navigator.sendBeacon?.('/api/analytics', new Blob([JSON.stringify(data)], { type: 'application/json' }))) return;
    } catch {}
    fetch('/api/analytics', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data), keepalive: true,
    }).catch(() => {});
  }

  function depth() {
    const rect = body.getBoundingClientRect();
    if (!rect.height) return;
    maxDepth = Math.max(maxDepth, Math.min(100, Math.round(100 * (innerHeight - rect.top) / rect.height)));
  }
  function resume() {
    if (document.hidden) return;
    if (!viewed) { send('pageview'); viewed = true; }
    if (started === null) started = Date.now();
    depth();
  }
  function pause() {
    if (started === null) return;
    elapsed += Math.max(0, Date.now() - started);
    started = null;
    depth();
    send('time_on_page', Math.min(86400, Math.round(elapsed / 1000)));
    send('scroll_depth', maxDepth);
  }
  let pending = false;
  window.addEventListener('scroll', () => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => { pending = false; depth(); });
  }, { passive: true });
  document.addEventListener('visibilitychange', () => document.hidden ? pause() : resume());
  window.addEventListener('pagehide', pause);
  window.addEventListener('pageshow', resume);
  resume();
})();
