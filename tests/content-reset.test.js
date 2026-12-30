const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const db = require('../db/database');
const { getPublicationCatalog } = require('../utils/publication');
const { queueArticleIndexSubmission, stopIndexQueue } = require('../utils/search-engine-submit');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-website-reset-'));
const file = path.join(dir, 'db.json');
process.once('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const read = (name = file) => JSON.parse(fs.readFileSync(name, 'utf8'));
function article(slug, title) {
  return {
    slug, title, status: 'published', published_at: '2026-12-01 10:00:00',
    summary: '这篇文章记录数据中心供电测试的步骤和结果，说明工程测量的环境、样本差异和工程师需要核对的条件。',
    content_html: '<p>' + title + '2026 年记录两组对照测试，12 台机器共用 3 个配电柜。'.repeat(45) + '</p>',
  };
}
let server, original;
test.before(async () => {
  await db.initDb({ filePath: file });
  db.setSetting('site_url', 'https://fixture.example');
  db.setSetting('_sessions', JSON.stringify({ test: { admin: true, auth_version: 0, csrf: 'test', created: Date.now() } }));
  db.addCategory('原栏目', 'original', '', 1);
  original = db.insertPage(article('old-article', '原来网站中的正式文章'));
  db.recordAnalytics({ page_id: original, event_type: 'pageview', page_slug: 'old-article' });
  db.setSetting('last_strategy_notes', 'original');
  db.saveDb();
  const app = express();
  app.use(express.urlencoded({ extended: true }));
  app.use('/admin', require('../routes/admin'));
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
});
test.after(() => { stopIndexQueue(); server.close(); server.closeAllConnections(); });

function resetRequest() {
  return fetch('http://127.0.0.1:' + server.address().port + '/admin/clear-content', {
    method: 'POST', redirect: 'manual', headers: { cookie: 'admin_session=test' },
    body: new URLSearchParams({ csrf_token: 'test' }),
  });
}
function addCandidate() {
  db.addCategory('新栏目', 'candidate', '', 1);
  db.setSetting('last_strategy_notes', 'candidate');
  const id = db.insertPage(article('new-article', '新版本中的供电实测文章'));
  return db.getPageById(id);
}
function assertOriginal() {
  assert.equal(db.getPageById(original)?.slug, 'old-article');
  assert.equal(db.getCategories()[0].slug, 'original');
  assert.equal(getPublicationCatalog().articles[0].slug, 'old-article');
  assert.equal(db.getStats().totalPageviews, 1);
  assert.equal(db.getSetting('last_strategy_notes'), 'original');
  assert.equal(read().pages[0].slug, 'old-article');
}

test('a reset request with no configured provider is rejected before touching the original content', async t => {
  const scheduler = require('../scheduler');
  const cold = t.mock.method(scheduler, 'coldStart', async () => {});
  const response = await resetRequest();
  assert.match(response.headers.get('location'), /error=/);
  assert.equal(cold.mock.callCount(), 0);
  assertOriginal();
});

test('rebuild exceptions, rejected articles and a cancellation at commit leave the site untouched', async () => {
  await assert.rejects(db.replaceContent(async () => { addCandidate(); throw new Error('no model'); }), /no model/);
  await assert.rejects(db.replaceContent(async () => db.insertPage({ ...article('bad', '不合格的候选文章'), content_html: '太短' })), /没有通过/);
  await assert.rejects(db.replaceContent(async () => addCandidate(), () => { throw new Error('cancelled'); }), /cancelled/);
  assertOriginal();
});

test('a concurrent edit invalidates the replacement and a second reset cannot overlap', async () => {
  let finish;
  const gate = new Promise(resolve => { finish = resolve; });
  const task = db.replaceContent(async () => { addCandidate(); await gate; });
  await assert.rejects(db.replaceContent(async () => addCandidate()), /正在/);
  db.updatePage(original, { title: '运营期间编辑过的文章' });
  finish();
  await assert.rejects(task, /变更/);
  assert.equal(db.getPageById(original).title, '运营期间编辑过的文章');
  db.saveDb();
  assertOriginal();
});

test('a disk failure while saving the new site never exposes an empty or partially saved version', async t => {
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file + '.recovery') throw Object.assign(new Error('disk error'), { code: 'ENOSPC' });
    return rename(from, to);
  });
  await assert.rejects(db.replaceContent(async () => addCandidate()), /disk error/);
  assertOriginal();
  assert.equal(read(file + '.recovery').pages[0].slug, 'old-article');
  assert.equal(read(file + '.before-reset').pages[0].slug, 'old-article');
});

test('only approved replacements switch over, while readers, backups, and search jobs stay isolated', async () => {
  db.saveDb();
  assertOriginal();
  let finish;
  const gate = new Promise(resolve => { finish = resolve; });
  const task = db.replaceContent(async () => {
    assert.equal(db.getCategories().length, 0);
    const page = addCandidate();
    assert.deepEqual(getPublicationCatalog().articles.map(item => item.slug), ['new-article']);
    assert.equal(db.getStats().totalPageviews, 0);
    assert.equal(queueArticleIndexSubmission(page), false);
    await gate;
    return 'built';
  });
  db.saveDb();
  assertOriginal();
  assert.equal(db.getIndexJobs().length, 0);
  finish();
  assert.equal(await task, 'built');
  assert.equal(db.getCategories()[0].slug, 'candidate');
  assert.equal(db.getPageById(original), null);
  assert.equal(db.getStats().totalPageviews, 0);
  assert.equal(db.getSetting('last_strategy_notes'), 'candidate');
  assert.deepEqual(getPublicationCatalog().articles.map(item => item.slug), ['new-article']);
  assert.equal(read().pages[0].slug, 'new-article');
  assert.equal(read(file + '.recovery').pages[0].slug, 'new-article');
  assert.equal(read(file + '.before-reset').pages[0].slug, 'old-article');
});
