const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { initTestDb } = require('./helpers/temp-db');
const db = require('../db/database');

test('pagehide and backgrounding count one visit, duration excludes hidden time, and previews send nothing', async () => {
  const script = fs.readFileSync(path.resolve('public/js/analytics.js'), 'utf8');
  const run = search => {
    const dom = new JSDOM('<main data-article-body>示例</main>', { url: 'https://site.example/article/a' + search, runScripts: 'outside-only', pretendToBeVisual: true });
    const { window } = dom;
    const reports = [];
    let now = 2000, hidden = false;
    Object.defineProperty(window.document, 'hidden', { get: () => hidden });
    window.Date.now = () => now;
    window.navigator.sendBeacon = () => false;
    window.fetch = async (path, input) => { reports.push(JSON.parse(input.body)); };
    const toggle = value => { hidden = value; window.document.dispatchEvent(new window.Event('visibilitychange')); };
    window.eval(script);
    now += 5000;
    toggle(true);
    window.dispatchEvent(new window.Event('pagehide'));
    now += 100000;
    toggle(false);
    now += 6000;
    window.dispatchEvent(new window.Event('pagehide'));
    dom.window.close();
    return reports;
  };
  assert.equal(run('?preview_theme=lumen-flow').length, 0);
  const reports = run('');
  assert.equal(reports.filter(e => e.event_type === 'pageview').length, 1);
  assert.deepEqual(reports.filter(e => e.event_type === 'time_on_page').map(e => e.value), [5, 11]);
  assert.equal(new Set(reports.map(e => e.visit_id)).size, 1);
  assert.ok(reports[0].visit_id);
});

test('duplicate or delayed reports cannot double count or decrease a visit, and only public articles count', async () => {
  await initTestDb();
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/api', require('../routes/api'));
  const id = db.insertPage({ title: '服务器的数据采集测试示例', slug: 'test-event', status: 'published',
    summary: '这是一则访问统计示例，足够长的文本用于建立公开的目录，目的是验证后台记录与真实访问的一致性。',
    content_html: '报告记录了 2026 年的 20 个采集事件。'.repeat(64) });
  const server = app.listen(0, '127.0.0.1');
  await require('node:events').once(server, 'listening');
  try {
    const post = (event_type, value) => fetch('http://127.0.0.1:' + server.address().port + '/api/analytics', {
      method: 'POST', headers: { 'Content-Type': 'application/json', referer: 'https://site.example/?q=private-data' },
      body: JSON.stringify({ page_slug: 'test-event', visit_id: 'a2345678-bcde-1234-1234-123456789012', event_type, value }),
    });
    await post('pageview'); await post('pageview');
    await post('time_on_page', 19); await post('time_on_page', 3);
    await post('scroll_depth', 0);
    assert.equal((await post('scroll_depth', 123)).status, 400);
    assert.equal((await post('time_on_page', -120)).status, 400);
    const events = db.getDb().analytics;
    assert.equal(events.length, 3);
    assert.equal(db.getPageById(id).view_count, 1);
    assert.equal(db.getAnalyticsSummary()[0].avg_time, 19);
    assert.equal(events[2].value, 0);
    assert.doesNotMatch(JSON.stringify(events), /private-data|undici/);
    db.updatePage(id, { status: 'draft' });
    assert.equal((await post('pageview')).status, 404);
  } finally { server.close(); server.closeAllConnections(); }
});
