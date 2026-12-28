const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const path = require('node:path');
const { once } = require('node:events');
const db = require('../db/database');
const { initTestDb } = require('./helpers/temp-db');

let server, base;
const provider = { name: 'Fixture', base_url: 'https://provider.invalid/v1', api_key: 'private-fixture-credential', model: 'fixture-model' };
const request = (url, payload) => fetch(base + url, {
  redirect: 'manual', headers: { cookie: 'admin_session=test' },
  ...(payload ? { method: 'POST', body: new URLSearchParams({ csrf_token: 'sample', ...payload }) } : {}),
});

test.before(async () => {
  await initTestDb();
  db.setSetting('ai_agent_enabled', '0');
  db.setSetting('_sessions', JSON.stringify({ test: { created: Date.now(), admin: true, csrf: 'sample', auth_version: 0 } }));
  db.setSetting('tavily_api_key', 'private-search-token');
  db.setSetting('baidu_push_endpoint', 'https://data.zz.baidu.com/urls?token=private-baidu-token');
  db.addAIProvider(provider);
  db.addImageProvider(provider);
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => { res.locals.currentPath = req.path; next(); });
  app.use('/admin', require('../routes/admin'));
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port + '/admin';
});

test.after(() => { server.close(); server.closeAllConnections(); });

test('saved API credentials are omitted from editable markup and write responses', async () => {
  for (const route of ['/providers','/settings']) {
    const response = await request(route);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal((await response.text()).includes('private-'), false);
  }
  const saved = await (await request('/settings/tavily/save', { tavily_api_key:'new-search-secret' })).json();
  assert.equal(saved.count, 1);
  assert.equal(JSON.stringify(saved).includes('new-search-secret'), false);
});

for (const type of ['providers', 'image-providers']) {
  test(type + ' preserves a blank key only for the original API address', async () => {
    const current = () => (type === 'providers' ? db.getAIProviders() : db.getImageProviders())[0];
    const route = '/' + type + '/' + current().id + '/edit';
    const change = { name: 'Rename', model: 'new-model', base_url: provider.base_url, api_key: '' };
    const ok = await request(route, change);
    assert.match(ok.headers.get('location'), /success=/);
    assert.equal(current().model, 'new-model');
    assert.equal(current().api_key, provider.api_key);
    const other = 'https://different.invalid/v1';
    const denied = await request(route, { ...change, base_url: other });
    assert.match(denied.headers.get('location'), /error=/);
    assert.equal(current().base_url, provider.base_url);
    await request(route, { ...change, base_url: other, api_key: 'replacement-key' });
    assert.equal(current().api_key, 'replacement-key');
  });
}

test('saving an unrelated setting preserves masked search credentials, explicit removal clears them', async () => {
  const previous = db.getSetting('tavily_api_key');
  await request('/settings', { baidu_push_enabled: '0', baidu_push_endpoint: '', tavily_api_key: '' });
  assert.equal(db.getSetting('tavily_api_key'), previous);
  assert.ok(db.getSetting('baidu_push_endpoint'));
  await request('/settings', { baidu_push_endpoint: '', clear_baidu_endpoint: '1' });
  assert.equal(db.getSetting('baidu_push_endpoint'), '');
  await request('/settings/tavily/save', { clear: '1' });
  assert.equal(db.getSetting('tavily_api_key'), '');
});
