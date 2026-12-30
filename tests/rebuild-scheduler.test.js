const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../db/database');
const { initTestDb } = require('./helpers/temp-db');
const { coldStart } = require('../scheduler');
const { getPublicationCatalog } = require('../utils/publication');

let original;
test.before(async () => {
  await initTestDb();
  db.setSetting('indexing_push_enabled', '0');
  db.addAIProvider({ name: 'test', api_key: 'sample', base_url: 'https://example.invalid', model: 'test' });
  original = db.insertPage({ title: '旧稿', slug: 'old', status: 'draft' });
});

test.beforeEach(t => {
  t.mock.method(require('../ai/favicon'), 'hasFavicon', () => true);
  t.mock.method(require('../ai/planner'), 'planStructure', async () => {
    const category_id = db.addCategory('新栏目', 'new', '', 1);
    db.insertPage({ title: '新的工程项目测试记录', slug: 'new-article', category_id, status: 'planned' });
    return { categories: 1, articles: 1 };
  });
});

test('a failed first batch never runs search submission or replaces the original website', async t => {
  const seo = t.mock.method(require('../ai/seo-agent'), 'updateSEO', async () => {});
  t.mock.method(require('../ai/writer'), 'generateArticle', async () => { throw new Error('network'); });
  await assert.rejects(coldStart({ replace: true }), /没有通过/);
  assert.equal(seo.mock.callCount(), 0);
  assert.equal(db.getPageById(original).slug, 'old');
  assert.equal(db.getPageBySlug('new-article'), null);
  assert.equal(db.getAgentLogs(1)[0].status, 'failed');
});

test('a successful batch keeps the original visible until commit then submits only approved replacements', async t => {
  let resume;
  const gate = new Promise(resolve => { resume = resolve; });
  let entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const calls = [];
  t.mock.method(require('../ai/writer'), 'generateArticle', async page => {
    assert.equal(db.isStagingContent(), true);
    db.releasePageClaim(page.id, {
      status: 'published', published_at: '2026-12-28 10:30:00',
      summary: '介绍工程测量中的条件变化，包含样本数量、测量方法和测试时长，记录每次调整以后实际发生的差异。',
      content_html: '<p>' + '2026 年记录了 13 次样本，每个样本平均耗时 3 秒。'.repeat(50) + '</p>',
    }, page);
    entered();
    await gate;
    return { title: page.title, published: true };
  });
  t.mock.method(require('../utils/search-engine-submit'), 'queueArticleIndexSubmission', article => {
    calls.push({ slug: article.slug, staging: db.isStagingContent() });
  });
  const seo = t.mock.method(require('../ai/seo-agent'), 'updateSEO', async () => {});
  const build = coldStart({ replace: true });
  await Promise.race([ready, build]);
  assert.equal(db.getPageById(original).slug, 'old');
  assert.equal(getPublicationCatalog().articles.length, 0);
  assert.equal(db.isRebuilding(), true);
  assert.equal(calls.length, 0);
  resume();
  await build;
  assert.equal(db.getPageById(original), null);
  assert.equal(getPublicationCatalog().articles.length, 1);
  assert.equal(db.isRebuilding(), false);
  assert.equal(seo.mock.callCount(), 1);
  assert.deepEqual(calls, [{ slug: 'new-article', staging: false }]);
});
