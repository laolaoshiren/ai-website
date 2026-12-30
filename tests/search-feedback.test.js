const test = require('node:test');
const assert = require('node:assert/strict');
const { initTestDb } = require('./helpers/temp-db');
const db = require('../db/database');
const { collectPerformance, searchFeedback, rankPlans } = require('../utils/search-feedback');

const origin = 'https://news.example.com';
const config = { site_url: origin };
const env = { GSC_SERVICE_ACCOUNT_FILE: '/run/secrets/only-fixture', GSC_PROPERTY: 'sc-domain:example.com' };
const articles = [
  { id: 9, slug: '推理成本', title: '怎样估算小模型的推理成本' },
  { id: 12, slug: 'new-article', title: '如何选择数据存储方案' },
];
const now = Date.parse('2026-10-10T04:00:00Z');
const path = origin + '/article/' + encodeURIComponent(articles[0].slug);
const options = { config, env, articles, now };
const page = { keys: [path], impressions: 200, clicks: 2, position: 6.3 };
const topic = { ...page, keys: [path, '推理成本怎么优化'], impressions: 40, clicks: 0 };
test.before(initTestDb);
test.beforeEach(() => {
  db.getDb().search_performance = {};
  db.setSetting('ai_agent_enabled', '1');
});

test('Google traffic is opt-in, scoped to the current public site and never requested with AI off', async () => {
  const request = async () => assert.fail('must stay offline');
  for (const invalid of [{}, { ...env, GSC_PROPERTY: 'sc-domain:foreign.example' }]) {
    assert.equal((await collectPerformance({ ...options, env: invalid, request })).skipped, true);
  }
  db.setSetting('ai_agent_enabled', '0');
  assert.equal((await collectPerformance({ ...options, request })).skipped, true);
});

test('use finalized page totals and query hints separately, drop foreign and private rows, dedupe refreshes', async () => {
  const requests = [];
  const request = async req => {
    requests.push(req);
    const keys = req.data.dimensions;
    return { data: { rows: keys.length === 1 ? [
      page, { ...page, keys: ['https://other.example/'] },
      { ...page, keys: [origin + '/article/new-article'], clicks: 60 },
      { ...page, keys: [origin + '/article/absent'] },
    ] : [topic, { ...topic, keys: [path, 'private@example.com'] }, { ...topic, keys: [path, '提示内容'], impressions: 1 }] } };
  };
  const result = await collectPerformance({ ...options, request });
  assert.equal(result.pages, 2);
  assert.equal(requests.length, 2);
  assert.match(requests[0].url, /sites\/sc-domain%3Aexample.com\/searchAnalytics\/query$/);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].data.dataState, 'final');
  assert.deepEqual(requests.map(item => item.data.dimensions), [['page'], ['page', 'query']]);
  assert.equal(requests[0].data.endDate, '2026-10-06');
  assert.equal(requests[0].data.startDate, '2026-09-09');
  const report = searchFeedback(options);
  assert.equal(report.impressions, 400);
  assert.equal(report.clicks, 62);
  assert.equal(report.opportunities.length, 1);
  assert.equal(report.opportunities[0].id, 9);
  assert.equal(report.opportunities[0].query, '推理成本怎么优化');
  assert.doesNotMatch(JSON.stringify(db.getDb().search_performance), /other.example|private@|secrets|提示内容/);
  assert.ok((await collectPerformance({ ...options, request })).skipped);
  assert.equal(requests.length, 2);
  assert.equal(searchFeedback({ ...options, now: now + 8 * 86400000 }).opportunities.length, 0);
  assert.equal(searchFeedback({ ...options, articles: [articles[1]] }).impressions, 200);
  assert.equal(searchFeedback({ ...options, config: { site_url: 'https://sub.example.com' } }).available, false);
  const plans = [{ title: '新的传感方法' }, { title: '推理成本怎么优化' }, { title: '推理成本与缓存的取舍' }];
  assert.deepEqual(rankPlans(plans, report.opportunities).map(p => p.title), ['推理成本与缓存的取舍', '新的传感方法']);
  const prompt = require('../ai/prompts').getPlannerPrompt([{ slug: 'ai', name: '研究' }], articles, [], [], report.opportunities);
  assert.match(prompt[1].content, /推理成本怎么优化/);
});

test('a partial refresh or cancellation cannot replace good data and errors never expose tokens', async () => {
  const initial = { data: { rows: [page] } };
  await collectPerformance({ ...options, request: async () => initial });
  const before = structuredClone(db.getDb().search_performance);
  const request = async req => {
    if (req.data.dimensions.length > 1) throw new Error('secret-token');
    return { data: {} };
  };
  const next = { ...options, now: now + 86400000 };
  assert.equal((await collectPerformance({ ...next, request })).failed, true);
  assert.deepEqual(db.getDb().search_performance, before);
  assert.doesNotMatch(JSON.stringify(db.getAgentLogs()), /secret-token/);
  await assert.rejects(collectPerformance({ ...next, request: async () => {
    db.setSetting('ai_agent_enabled', '0');
    return initial;
  } }), { code: 'AI_AGENT_DISABLED' });
  assert.deepEqual(db.getDb().search_performance, before);
});
