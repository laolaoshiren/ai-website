const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { once } = require('node:events');
const path = require('node:path');
const { initTestDb } = require('./helpers/temp-db');
const db = require('../db/database');
const { versionOf } = require('../utils/revisions');
let server, origin;
const headers = { cookie: 'admin_session=fixture', accept: 'application/json' };
const post = body => fetch(origin + '/admin/articles/save', {
  method: 'POST', redirect: 'manual', headers, body: new URLSearchParams({ csrf_token: 'test', ...body }),
});

test.before(async () => {
  await initTestDb();
  db.setSetting('ai_agent_enabled', '0');
  db.setSetting('_sessions', JSON.stringify({ fixture: { created: Date.now(), admin: true, auth_version: 0, csrf: 'test' } }));
  db.addCategory('新闻', 'news', '', 1);
  const app = express();
  app.set('views', path.resolve('views'));
  app.set('view engine', 'ejs');
  app.use(express.urlencoded({ extended: true }));
  app.use('/admin', require('../routes/admin'));
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => { server.close(); server.closeAllConnections(); });

test('save in place preserves older HTML-only content, rejects stale tabs and returns a fresh base version', async () => {
  const id = db.insertPage({ title: '旧稿件', slug: 'old-record', category_id: 1, content_html: '<p>旧稿正文</p>', status: 'draft' });
  const params = { id, base_version: versionOf(db.getPageById(id)), status: 'draft', title: '旧稿新标题', content_md: '' };
  const response = await post(params);
  assert.equal(response.status, 200);
  const result = await response.json();
  const saved = db.getPageById(id);
  assert.equal(result.version, versionOf(saved));
  assert.equal(saved.slug, 'old-record');
  assert.equal(saved.content_html, '<p>旧稿正文</p>');
  assert.equal((await post(params)).status, 409);
  assert.equal((await post({ ...params, title: ' ', base_version: result.version })).status, 422);
});

test('new drafts get an edit link and a failed AI check lists the unsupported number without exposing source metadata', async () => {
  const result = await post({ title: '数字核对演练', status: 'draft', content_md: '原始内容' });
  assert.equal(result.status, 200);
  const { id, editUrl } = await result.json();
  assert.equal(editUrl, '/admin/articles/' + id + '/edit');
  db.updatePage(id, {
    ai_model: 'fixture', source_urls: JSON.stringify([{ title: '材料', url: 'https://news.example/docs', snippet: 'internal-sample' }]),
    fact_check: { status: 'unsupported', total: 1, supported: 0, missing: [{ claim: '58%', context: '样本公司利润增长 58%' }] },
  });
  const html = await (await fetch(origin + editUrl, { headers })).text();
  assert.match(html, /58%/);
  assert.match(html, /资料对照/);
  assert.doesNotMatch(html, /internal-sample/);
  const response = await post({ id, status: 'published', title: '样本公司利润变化情况', content_md: '样本公司利润增长58%' });
  assert.equal(response.status, 422);
  assert.match((await response.json()).error, /来源片段/);
  assert.equal(db.getPageById(id).status, 'draft');
});

test('editing while a polish request is in flight preserves the editor change and reports a real polisher failure', async t => {
  db.setSetting('ai_agent_enabled', '1');
  const id = db.insertPage({ title: '原稿标题', slug: 'inflight', status: 'draft', content_md: '原稿' });
  t.mock.method(require('../ai/client'), 'callAIForJSON', async () => {
    db.updatePage(id, { title: '并行编辑的新标题' });
    return { data: { title: '迟到的模型标题', content_md: '迟到的修改' } };
  });
  try {
    const response = await fetch(origin + '/admin/articles/' + id + '/polish', {
      method: 'POST', redirect: 'manual', headers, body: new URLSearchParams({ csrf_token: 'test' }),
    });
    assert.match(decodeURIComponent(response.headers.get('location')), /已变更/);
    assert.equal(db.getPageById(id).title, '并行编辑的新标题');
    const latest = db.getAgentLogs(1)[0];
    assert.equal(latest.agent_role, 'polisher');
    assert.equal(latest.status, 'failed');
  } finally { db.setSetting('ai_agent_enabled', '0'); }
});
