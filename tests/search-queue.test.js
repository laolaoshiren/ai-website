const test = require('node:test');
const assert = require('node:assert/strict');
const { initTestDb } = require('./helpers/temp-db');
const db = require('../db/database');
const { queueArticleIndexSubmission, drainIndexQueue, stopIndexQueue } = require('../utils/search-engine-submit');
const { buildSitemapIndex } = require('../utils/seo');

const site = 'https://example.test';
const config = { site_url: site, indexing_push_enabled: '1', indexnow_enabled: '1',
  baidu_push_enabled: '1', baidu_push_endpoint: 'https://data.zz.baidu.com/urls?token=test-key' };
let article;

test.before(async () => {
  await initTestDb();
  const id = db.insertPage({
    title: '测试搜索引擎推送和重试流程', slug: 'submission-test', status: 'published',
    seo_title: '推送测试', seo_description: '推送测试说明', summary: '验证队列及重试规则。'.repeat(6),
    content_html: '<p>' + '测试时记录了 2026 年 8 月的 12 个样本，每条记录保留 3 天。'.repeat(40) + '</p>',
  });
  article = db.getPageById(id);
});

test.afterEach(() => { stopIndexQueue(); db.setIndexJobs([]); });

test('submission deduplicates per engine, retries only failed destinations and never claims confirmed inclusion', async () => {
  const calls = [];
  const options = { db, config, delayMs: 10000, fetchImpl: async url => {
    calls.push(url);
    if (url.includes('baidu')) return { ok: true, status: 200, text: async () => '{"success":1}' };
    if (calls.filter(call => call.includes('indexnow')).length === 1) return { ok: false, status: 429, text: async () => '' };
    return { ok: true, status: 202, text: async () => '' };
  } };
  queueArticleIndexSubmission(article, options);
  queueArticleIndexSubmission(article, options);
  assert.equal(db.getIndexJobs().length, 2);
  stopIndexQueue();
  await drainIndexQueue(options);
  const jobs = db.getIndexJobs();
  assert.equal(jobs.find(j => j.engine === 'indexnow').state, 'retrying');
  assert.equal(jobs.find(j => j.engine === 'baidu').state, 'accepted');
  assert.equal(calls.length, 2);
  assert.doesNotMatch(JSON.stringify(jobs), /test-key/);
  await drainIndexQueue(options);
  assert.equal(calls.length, 2);
  // 模拟下次启动，仅读取磁盘中保存的任务。
  db.setIndexJobs(JSON.parse(JSON.stringify(jobs)));
  await drainIndexQueue({ ...options, now: Date.now() + 3600000 });
  assert.equal(calls.length, 3);
  assert.equal(db.getIndexJobs().find(j => j.engine === 'indexnow').state, 'verifying');
  assert.equal(calls.filter(url => url.includes('baidu')).length, 1);
});

test('queued work cannot submit a withdrawn article or bypass disabled submission settings', async () => {
  const options = { db, config, delayMs: 10000, fetchImpl: async () => assert.fail('unexpected network call') };
  assert.equal(queueArticleIndexSubmission(article, { ...options, config: { ...config, indexing_push_enabled: '0' } }), false);
  assert.equal(queueArticleIndexSubmission(article, { ...options, config: { ...config, site_url: 'http://localhost:3000' } }), false);
  queueArticleIndexSubmission(article, options);
  stopIndexQueue();
  db.updatePage(article.id, { status: 'draft' });
  await drainIndexQueue(options);
  assert.ok(db.getIndexJobs().every(j => j.state === 'cancelled'));
});

test('sitemap index partitions large collections and omits empty image maps', () => {
  const index = buildSitemapIndex({ siteUrl: site, articleCount: 10001, imageCount: 0 });
  assert.match(index, /sitemap-articles-3\.xml/);
  assert.doesNotMatch(index, /sitemap-images|sitemap-articles-4/);
});
