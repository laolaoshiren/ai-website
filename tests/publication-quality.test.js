const test = require('node:test');
const assert = require('node:assert/strict');
const { initTestDb } = require('./helpers/temp-db');
const db = require('../db/database');
const { checkPublication, collectArticleSources } = require('../utils/publication');
const { slugify } = require('../ai/utils');
const draft = {
  title: '电子书阅读器的显示原理', slug: 'reader-guide', status: 'planned',
  summary: '本文记录屏幕的刷新过程，解释电子墨水和液晶屏在静态画面方面的区别，并分析实际阅读中的限制。',
  content_html: '<p>' + '2026 年的样本在 10 秒内完成 3 次刷新。'.repeat(50) + '</p>',
};
test.before(initTestDb);

test('Chinese article slugs are readable and the planner preserves existing URLs', () => {
  assert.equal(slugify('新一代芯片如何降低内存开销？'), '新一代芯片如何降低内存开销');
  assert.equal(slugify('AI 模型   2026'), 'ai-模型-2026');
});

test('source collection discards malformed and duplicated entries and preserves dates', () => {
  const result = collectArticleSources([
    { url: 'https://example.com/a#section', title: '原文', date: '2026-01-01' },
    { url: 'https://example.com/a', title: '重复' },
    { url: 'not a link' }, { url: 'https://user:secret@example.com/' },
  ]);
  assert.deepEqual(result, [{ url: 'https://example.com/a', title: '原文', date: '2026-01-01', source: '' }]);
});

test('time-sensitive generated claims need collected references even when the model added a link', () => {
  const news = { ...draft, title: '今天发布的新款设备降价 20%', content_html: draft.content_html + '<a href="https://unverified.invalid">link</a>' };
  assert.ok(checkPublication(news, { generated: true, sources: [] }).includes('missing_news_source'));
  assert.ok(checkPublication(news, { generated: true, sources: [{ url: 'https://example.com' }] }).includes('unsupported_claim'));
  assert.deepEqual(checkPublication(draft), []);
  assert.ok(checkPublication({ ...draft, summary: '太短' }).includes('weak_summary'));
});

test('a title change cannot republish identical body content and editing the same article is allowed', () => {
  const id = db.insertPage({ ...draft, status: 'published' });
  assert.deepEqual(checkPublication({ ...draft, id }), []);
  assert.ok(checkPublication({ ...draft, slug: 'duplicate-entry', title: '另一款设备的实测记录' }).includes('duplicate_body'));
  assert.ok(checkPublication({ ...draft, id, style_status: 'blocked' }).includes('style_blocked'));
});

test('admin publishing via save and status both reject weak drafts without losing entered text', async () => {
  const express = require('express');
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', require('node:path').join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => { res.locals.currentPath = req.path; next(); });
  app.use('/admin', require('../routes/admin'));
  db.setSetting('_sessions', JSON.stringify({ fixture: { created: Date.now(), admin: true, auth_version: 0, csrf: 'test-csrf' } }));
  const id = db.insertPage({ title: '未完成的稿件不能直接发布', slug: 'short-draft', status: 'draft', content_md: '草稿' });
  const server = app.listen(0, '127.0.0.1');
  await require('node:events').once(server, 'listening');
  try {
    const post = async path => fetch(`http://127.0.0.1:${server.address().port}/admin/articles/` + path, {
      method: 'POST', redirect: 'manual', headers: { cookie: 'admin_session=fixture' },
      body: new URLSearchParams({ csrf_token: 'test-csrf', status: 'published', id: String(id),
        title: '未完成的稿件不能直接发布', slug: 'short-draft', content_md: '刚刚撰写的内容' }),
    });
    const save = await post('save');
    assert.equal(save.status, 422);
    assert.match(await save.text(), /刚刚撰写的内容/);
    const change = await post(id + '/status');
    assert.match(decodeURIComponent(change.headers.get('location')), /正文过短/);
    assert.equal(db.getPageById(id).status, 'draft');
    assert.equal(db.getPageById(id).content_md, '草稿');
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('new articles cannot retain a blank address or lose a stable URL during a partial edit', () => {
  const id = db.insertPage({ title: '未来的算力网络如何建设', slug: ' ', status: 'planned' });
  const saved = db.getPageById(id);
  assert.equal(saved.slug, '未来的算力网络如何建设');
  const second = db.insertPage({ title: saved.title, status: 'planned' });
  assert.notEqual(db.getPageById(second).slug, saved.slug);
  db.updatePage(id, { title: '变更标题后保留旧的网址', slug: '' });
  assert.equal(db.getPageById(id).slug, saved.slug);
});
