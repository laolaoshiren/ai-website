const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const ejs = require('ejs');
const { initTestDb } = require('./helpers/temp-db');
const db = require('../db/database');
const { refreshConfig } = require('../config');
const { listFrontendThemes } = require('../routes/frontend-theme');
const { executeTask } = require('../scheduler');

test.before(async () => {
  await initTestDb();
  db.setSetting('site_url', 'https://example.test');
  db.setSetting('_sessions', JSON.stringify({ fixture: { csrf: 'token', created: Date.now(), admin: true, auth_version: 0 } }));
  refreshConfig();
});

test('scheduled review renders all seven page types without consuming model or search credits', async t => {
  const network = t.mock.method(global, 'fetch', async () => assert.fail('template review must be local'));
  const render = t.mock.method(ejs, 'renderFile');
  const report = await executeTask('template_review');
  assert.equal(report.passed, 7);
  assert.equal(report.total, 7);
  assert.equal(report.sample, true);
  assert.equal(network.mock.callCount(), 0);
  assert.equal(render.mock.callCount(), 7);
  assert.equal(db.getAllPages().length, 0);
  assert.equal(db.getCategories().length, 0);
  assert.match(db.getAgentLogs(1)[0].detail, /7\/7/);
});

test('every built-in theme passes a real published article without touching its data', async () => {
  const { auditTheme } = require('../routes/theme-audit');
  const id = db.insertPage({
    slug: '跨主题测试', title: '模板审查的真实样本标题', status: 'published', published_at: '2026-12-20 12:30:00',
    summary: '对同一篇稿件使用不同模板，比较输出是否保留正文、站内链接、文章标题和正确的规范网址。',
    content_html: '<p>' + '2026 年 8 月进行了 10 次测试，每次持续 15 秒。'.repeat(42) + '</p>',
  });
  const original = db.getPageById(id);
  for (const theme of listFrontendThemes()) {
    const report = await auditTheme(theme.id);
    assert.equal(report.sample, false);
    assert.deepEqual(report.issues, [], theme.id + ': ' + report.issues.join(' / '));
    assert.equal(report.passed, 7);
  }
  assert.deepEqual(db.getPageById(id), original);
});

test('broken views and unexpected noindex do not get a success log or trigger template edits', async t => {
  const render = ejs.renderFile;
  t.mock.method(ejs, 'renderFile', async (file, ...args) => {
    if (file.endsWith('article.ejs')) throw new Error('sensitive template contents');
    const html = await render(file, ...args);
    return file.endsWith('home.ejs') ? html.replace('content="index, follow"', 'content="noindex, follow"') : html;
  });
  const history = db.getDb().template_history.length;
  const n = db.getAgentLogs(5000).length;
  await assert.rejects(executeTask('template_review'), /首页.*文章/);
  const logs = db.getAgentLogs(5000).slice(0, db.getAgentLogs(5000).length - n);
  assert.equal(logs[0].status, 'failed');
  assert.ok(logs.every(log => log.status !== 'success'));
  assert.doesNotMatch(JSON.stringify(logs), /sensitive template/);
  assert.equal(db.getDb().template_history.length, history);
});

test('a bad candidate cannot replace the working template through the admin form', async t => {
  const app = express();
  app.use(express.urlencoded({ extended: true }));
  app.use('/admin', require('../routes/admin'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const original = db.getSetting('frontend_theme');
  const render = ejs.renderFile;
  t.mock.method(ejs, 'renderFile', (file, ...args) => {
    if (file.endsWith(path.join('aurora-press', 'home.ejs'))) throw new Error('sensitive output');
    return render(file, ...args);
  });
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/admin/templates/select';
    const response = await fetch(url, {
      method: 'POST', redirect: 'manual', headers: { cookie: 'admin_session=fixture' },
      body: new URLSearchParams({ csrf_token: 'token', frontend_theme: 'aurora-press' }),
    });
    assert.match(response.headers.get('location'), /error=/);
    assert.doesNotMatch(decodeURIComponent(response.headers.get('location')), /sensitive output/);
    assert.equal(db.getSetting('frontend_theme'), original);
  } finally { server.close(); server.closeAllConnections(); }
});

test('missing local theme assets are reported and an audit stops at the cancellation boundary', async () => {
  const { auditTheme } = require('../routes/theme-audit');
  let visits = 0;
  await assert.rejects(auditTheme('lumen-flow', () => {
    if (++visits === 2) throw new Error('stopped');
  }), /stopped/);
  assert.equal(visits, 2);
  const report = await auditTheme('lumen-flow', () => {}, { publicDir: path.join(__dirname, 'nonexistent-public') });
  assert.equal(report.passed, 0);
  assert.ok(report.issues.every(problem => problem.includes('资源缺失')));
});
