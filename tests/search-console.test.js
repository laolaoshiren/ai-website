const test = require('node:test');
const assert = require('node:assert/strict');
const { initTestDb } = require('./helpers/temp-db');
const db = require('../db/database');
const { inspectSite, searchConsoleConfig } = require('../utils/search-console');
const origin = 'https://news.example.com';
const config = { site_url: origin };
const env = { GSC_SERVICE_ACCOUNT_FILE: '/run/secrets/test.json', GSC_PROPERTY: 'sc-domain:example.com' };
const articles = [{ slug: '一篇文章', id: 1 }, { slug: 'another-topic', id: 2 }];
test.before(initTestDb);

test('search console access is opt-in, property-scoped and disabled when the master switch is off', async () => {
  assert.equal(searchConsoleConfig(config, {}).enabled, false);
  assert.equal(searchConsoleConfig(config, { ...env, GSC_PROPERTY: 'sc-domain:wrong.com' }).enabled, false);
  assert.equal(searchConsoleConfig(config, { ...env, GSC_PROPERTY: '' }).property, origin + '/');
  const request = async () => assert.fail('must not send');
  assert.equal((await inspectSite({ config, env: {}, request, articles })).skipped, true);
  db.setSetting('ai_agent_enabled', '0');
  try { assert.equal((await inspectSite({ config, env, request, articles })).skipped, true); }
  finally { db.setSetting('ai_agent_enabled', '1'); }
});

test('inspection reports observed Google verdicts, avoids duplicate checks, and omits credentials', async () => {
  const calls = [];
  const request = async ({ url, method, data }) => {
    calls.push({ url, method, data });
    return { data: { inspectionResult: { indexStatusResult: {
      verdict: calls.length === 1 ? 'PASS' : 'NEUTRAL',
      coverageState: 'sample', lastCrawlTime: '2026-09-12T00:00:00Z',
    } } } };
  };
  const result = await inspectSite({ config, env, request, articles });
  assert.equal(result.checked, 2);
  assert.ok(calls.every(c => c.method === 'POST' && c.url.endsWith('/urlInspection/index:inspect')));
  assert.equal(calls[0].data.siteUrl, env.GSC_PROPERTY);
  assert.ok(calls.some(c => c.data.inspectionUrl === origin + '/article/' + encodeURIComponent('一篇文章')));
  const records = db.getDb().search_inspections;
  assert.equal(records.filter(item => item.verdict === 'PASS').length, 1);
  assert.doesNotMatch(JSON.stringify(records), /run\/secrets/);
  await inspectSite({ config, env, request, articles });
  assert.equal(calls.length, 2);
});

test('sitemap submission requires a separate opt-in and an immediate retry does not repeat it', async () => {
  const calls = [];
  const options = { config, env: { ...env, GSC_SUBMIT_SITEMAP: '1' }, articles: [],
    request: async opts => { calls.push(opts); return { data: {} }; } };
  await inspectSite(options);
  await inspectSite(options);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'PUT');
  assert.match(calls[0].url, /sitemaps\/https%3A%2F%2Fnews.example.com%2Fsitemap.xml/);
});
