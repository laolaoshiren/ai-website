const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../db/database');
const { initTestDb } = require('./helpers/temp-db');
const { getPublicationCatalog } = require('../utils/publication');

test('a reviewed but unsupported draft stays private until a grounded rewrite succeeds', async t => {
  await initTestDb();
  const material = { title: '季度财报', snippet: '甲公司营收同比增长3%，全年利润没有明显变化。', url: 'https://company.example/quarter' };
  t.mock.method(require('../ai/search'), 'searchWeb', async () => [material]);
  const push = t.mock.method(require('../utils/search-engine-submit'), 'queueArticleIndexSubmission', () => {});
  const client = require('../ai/client');
  let wrong = true;
  t.mock.method(client, 'callAIForJSON', async () => ({
    model: 'fixture', provider: 'fixture',
    data: { title: '甲公司营收变化与产能利用率的关系',
      summary: '研究产能与收入的关系时，还需要对照利润、产线改造和客户结构的变化，才能了解企业的实际经营状况。',
      content_md: '甲公司营收同比增长' + (wrong ? 33 : 3) + '%。\n\n' +
        '公司财报和实验室的公开报告给出了对照分析。营业收入和利润的关系需要结合企业的实际经营状况理解。'.repeat(26) },
  }));
  t.mock.method(require('../ai/humanized-writing'), 'humanizeArticleDraft', async draft => ({
    draft, status: 'passed', audit: { status: 'pass', humanScore: 90, issues: [] },
  }));
  const writer = require('../ai/writer');
  const id = db.insertPage({ title: '甲公司经营现状研究', slug: 'market-report', status: 'planned' });
  assert.equal((await writer.generateArticle(db.claimPlannedPages(1)[0])).published, false);
  const retry = db.getPageById(id);
  assert.equal(retry.status, 'planned');
  assert.match(retry.last_error, /unsupported_claim/);
  assert.equal(getPublicationCatalog().articles.length, 0);
  assert.equal(push.mock.callCount(), 0);
  assert.ok(retry.next_retry_at);
  db.updatePage(id, { next_retry_at: null });
  wrong = false;
  const result = await writer.generateArticle(db.claimPlannedPages(1)[0]);
  assert.equal(result.published, true, JSON.stringify(result.publicationIssues));
  const published = getPublicationCatalog().bySlug.get('market-report');
  assert.equal(published.fact_check.supported, 1);
  assert.equal(published.fact_check.matches[0].url, material.url);
  assert.equal(push.mock.callCount(), 1);
  db.updatePage(id, { content_html: published.content_html.replace('3%', '33%') });
  assert.equal(getPublicationCatalog().articles.length, 0);
});
