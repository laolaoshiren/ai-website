const test = require('node:test');
const assert = require('node:assert/strict');
const { initTestDb } = require('./helpers/temp-db');
const db = require('../db/database');
const { versionOf, historyFor, restoreRevision } = require('../utils/revisions');
const { getPublicationCatalog } = require('../utils/publication');
let id, original;

test.before(async () => {
  await initTestDb();
  db.setSetting('ai_agent_enabled', '0');
  const category_id = db.addCategory('开发', 'dev', '', 1);
  id = db.insertPage({
    title: '新版编译器如何改善构建流程', slug: 'stable-url', category_id, status: 'published',
    published_at: '2026-01-01 12:10:20',
    summary: '增量编译的收益主要体现在反复调试阶段。选择编译器时还需要考虑依赖变化、兼容性和完整构建的等待时间。',
    content_html: '<p>' + '2026 年编译器实验室与公司公开报告中的例子可以用来比较构建过程的不同阶段。'.repeat(42) + '</p>',
  });
  original = db.getPageById(id);
});

test('revision stores only editorial fields and a restore is undoable without rolling back views, addresses or categories', () => {
  const nextCategory = db.addCategory('应用', 'application', '', 2);
  db.updatePage(id, { title: '另一种构建工具的兼容性分析', slug: 'new-stable-url', category_id: nextCategory });
  const first = historyFor(id)[0];
  assert.equal(first.snapshot.title, original.title);
  assert.equal(first.snapshot.slug, undefined);
  assert.equal(first.snapshot.category_id, undefined);
  assert.equal(first.snapshot.view_count, undefined);
  const current = db.getPageById(id);
  db.recordAnalytics({ event_type: 'pageview', page_id: id });
  assert.throws(() => restoreRevision(id, first.key, versionOf(original)), /已变更/);
  assert.throws(() => restoreRevision(id, 'wrong', versionOf(current)), /不存在/);
  const restored = restoreRevision(id, first.key, versionOf(current));
  assert.equal(restored.title, original.title);
  assert.equal(restored.published_at, original.published_at);
  assert.equal(restored.category_id, nextCategory);
  assert.equal(restored.slug, 'new-stable-url');
  assert.equal(restored.view_count, 1);
  assert.equal(historyFor(id)[0].snapshot.title, current.title);
  assert.equal(getPublicationCatalog().bySlug.get(restored.slug).title, original.title);
  assert.equal(db.getIndexJobs().length, 0);
});

test('restoration requires a matching owner, current version and passing quality checks', () => {
  const record = historyFor(id)[0];
  const current = db.getPageById(id);
  const secondId = db.insertPage({ ...current, title: '另一篇不同标题的研究文章', slug: 'different-url', content_html: current.content_html + '不同内容' });
  assert.throws(() => restoreRevision(secondId, record.key, versionOf(db.getPageById(secondId))), /不存在/);
  db.setSetting('indexing_min_words', 5000);
  require('../config').refreshConfig();
  assert.throws(() => restoreRevision(id, record.key, versionOf(current)), /正文过短/);
  assert.equal(db.getPageById(id).title, current.title);
  db.setSetting('indexing_min_words', 800);
  require('../config').refreshConfig();
  for (let i = 0; i < 6; i++) db.updatePage(id, { title: '新版编译器构建路径研究 ' + i });
  assert.equal(historyFor(id).length, 3);
  db.deletePage(secondId);
});

test('authenticated edit history requires CSRF and rejects a stale browser tab', async () => {
  const express = require('express');
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', require('node:path').join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => { res.locals.currentPath = req.path; next(); });
  app.use('/admin', require('../routes/admin'));
  db.setSetting('_sessions', JSON.stringify({ fixture: { created: Date.now(), admin: true, auth_version: 0, csrf: 'fixture-csrf' } }));
  const server = app.listen(0, '127.0.0.1');
  await require('node:events').once(server, 'listening');
  try {
    const origin = 'http://127.0.0.1:' + server.address().port + '/admin/articles/' + id;
    const headers = { cookie: 'admin_session=fixture' };
    const page = await fetch(origin + '/edit', { headers });
    const html = await page.text();
    const key = historyFor(id)[0].key;
    assert.equal(page.status, 200);
    assert.ok(html.includes(key));
    const base_version = versionOf(db.getPageById(id));
    const post = csrf_token => fetch(origin + '/restore', {
      method: 'POST', headers, redirect: 'manual', body: new URLSearchParams({ csrf_token, base_version, revision: key }),
    });
    const bad = await post('bad');
    assert.equal(bad.headers.get('location'), '/admin/login');
    assert.equal(versionOf(db.getPageById(id)), base_version);
    const expected = historyFor(id)[0].snapshot.title;
    assert.equal((await post('fixture-csrf')).status, 302);
    assert.equal(db.getPageById(id).title, expected);
    assert.match(decodeURIComponent((await post('fixture-csrf')).headers.get('location')), /已变更/);
  } finally { server.close(); server.closeAllConnections(); }
});
