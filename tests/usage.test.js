const test = require('node:test');
const assert = require('node:assert/strict');
const { initTestDb } = require('./helpers/temp-db');
const db = require('../db/database');
const { recordUsage, usageReport, setRate, priceRows } = require('../ai/usage');
const { withUsageContext } = require('../ai/agent-log-context');
let provider, id;

test.before(async () => {
  await initTestDb();
  db.addAIProvider({ name: 'Demo', api_key: 'secret-fixture', model: 'mini,large', base_url: 'https://fixture.invalid' });
  db.addImageProvider({ name: 'Picture', api_key: 'secret-image', model: 'paint', base_url: 'https://fixture.invalid' });
  provider = db.getAIProviders()[0];
  db.addCategory('计算', 'computing', '', 1);
  id = db.insertPage({ status: 'published', title: '图形计算的内存管理方案', slug: 'memory', content_html: '2026年公司报告。'.repeat(140) });
});
test.beforeEach(() => {
  db.getDb().usage = [];
  db.setSetting('usage_rates', '[]');
});
const textPrice = { kind: 'text', providerId: 1, model: 'mini', input: '2', output: '10', cached: '0.5' };
const usage = { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 400 }, total_tokens: 1200 };

test('pricing distinguishes cached tokens, images, unknown fees and an explicit free price', () => {
  setRate(textPrice);
  setRate({ kind: 'image', providerId: 1, model: 'paint', image: '0.04' });
  recordUsage({ provider, model: 'mini', usage, task: 'generate_content', articleId: id, ok: true });
  recordUsage({ provider: db.getImageProviders()[0], kind: 'image', model: 'paint', images: 2, articleId: id, ok: true });
  recordUsage({ provider, model: 'mini', usage: { total_tokens: 111 }, articleId: id, ok: true });
  recordUsage({ provider, model: 'large', task: 'review', usage, ok: true });
  setRate({ ...textPrice, model: 'large', input: '0', output: '0', cached: '0' });
  recordUsage({ provider, model: 'large', task: 'review', usage, ok: true });
  const result = usageReport();
  assert.equal(result.total.requests, 5);
  assert.equal(result.total.unpriced, 2);
  assert.equal(result.total.images, 2);
  assert.equal(result.total.tokens, 3711);
  assert.equal(result.total.nanoUsd, 83400000);
  assert.equal(result.articles[0].id, id);
  assert.equal(result.articles[0].requests, 3);
  assert.equal(result.models.length, 3);
  assert.equal(result.tasks.find(row => row.label === 'review').requests, 2);
  assert.doesNotMatch(JSON.stringify([result, db.getDb().usage, priceRows()]), /secret-fixture|secret-image|fixture.invalid/);
});

test('provider fallback, HTTP failures and parallel nested calls have isolated article IDs with no prompts', async () => {
  const { callProvider } = require('../ai/client');
  setRate(textPrice);
  const perform = (articleId, model, ok) => withUsageContext({ articleId }, () => callProvider(provider,
    [{ role: 'user', content: 'private-prompt' }], {
      reasoning: false, model, taskType: 'style_review',
      fetchImpl: async () => ok ? { ok: true, json: async () => ({ usage, model, choices: [{ message: { content: 'private-result' } }] }) }
        : { ok: false, status: 429, text: async () => 'rate-limit' },
    }));
  await Promise.all([perform(id, 'mini', true), perform(72, 'large', true), assert.rejects(perform(id, 'mini', false))]);
  const result = usageReport();
  assert.equal(result.total.requests, 3);
  assert.equal(result.total.failures, 1);
  assert.equal(result.articles.find(row => row.id === id).requests, 2);
  assert.equal(result.articles.find(row => row.id === 72).tokens, 1200);
  assert.doesNotMatch(JSON.stringify(db.getDb().usage), /private-|rate-limit|secret-fixture/);
});

test('invalid or incomplete prices cannot silently bill an unknown model and historical charges never change', () => {
  for (const overrides of [{ input: -1 }, { input: 'NaN' }, { providerId: 99 }, { model: 'unknown' }, { output: '' }]) {
    assert.throws(() => setRate({ ...textPrice, ...overrides }));
  }
  setRate(textPrice);
  recordUsage({ provider, model: 'mini', usage, ok: true });
  setRate({ ...textPrice, input: '12' });
  assert.equal(usageReport().total.nanoUsd, 3400000);
  setRate({ ...textPrice, clear: '1' });
  assert.equal(priceRows().find(row => row.model === 'mini').input, undefined);
});

test('editorial reports require authentication, hide keys and accept only valid CSRF-protected rates', async () => {
  const express = require('express');
  const app = express();
  app.set('views', require('node:path').resolve('views'));
  app.set('view engine', 'ejs');
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => { res.locals.currentPath = req.path; next(); });
  app.use('/admin', require('../routes/admin'));
  db.setSetting('_sessions', JSON.stringify({ session: { created: Date.now(), admin: true, auth_version: 0, csrf: 'sample' } }));
  recordUsage({ provider, model: 'mini', task: 'generate_content', articleId: id, usage, ok: true });
  const server = app.listen(0, '127.0.0.1');
  await require('node:events').once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/admin/';
  const headers = { cookie: 'admin_session=session' };
  try {
    assert.equal((await fetch(base + 'usage', { redirect: 'manual' })).status, 302);
    for (const path of ['usage', 'usage?tab=rates', 'usage?tab=models', 'usage?tab=tasks',
      'maintenance', 'maintenance?tab=history', 'maintenance?tab=decisions', 'maintenance?tab=research']) {
      const response = await fetch(base + path, { headers });
      assert.equal(response.status, 200, path);
      const html = await response.text();
      assert.match(html, /用量与成本/);
      assert.doesNotMatch(html, /secret-fixture|secret-image|fixture.invalid/);
      assert.match(response.headers.get('cache-control'), /no-store/);
    }
    const post = csrf_token => fetch(base + 'usage/rates', { headers, redirect: 'manual', method: 'POST',
      body: new URLSearchParams({ ...textPrice, csrf_token }) });
    assert.equal((await post('wrong')).status, 302);
    assert.equal(priceRows()[0].input, undefined);
    assert.equal((await post('sample')).status, 200);
    assert.equal(priceRows()[0].input, 2);
  } finally { server.close(); server.closeAllConnections(); }
});
