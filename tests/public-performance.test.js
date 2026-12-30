const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const path = require('node:path');
const { once } = require('node:events');
const db = require('../db/database');
const { initTestDb } = require('./helpers/temp-db');
const { publicCompression, publicAssets } = require('../routes/public-cache');
let origin, server, pageId, count = 0;

test.before(async () => {
  await initTestDb();
  db.setSetting('site_title', '缓存测试');
  db.addCategory('研发', 'development', '', 1);
  pageId = db.insertPage({
    title: '原始版本的文章可以被发现', slug: 'cache-entry', status: 'published', published_at: '2026-02-01 12:00:00',
    content_html: '<p>' + '2026 年实验室测试，20 份独立的样本在服务器上完成了构建测试。'.repeat(50) + '</p>',
    summary: '服务器更新和缓存一致性与请求类型有关，此处使用真实页面验证不同访问路径得到的结果是否相同。',
  });
  const app = express();
  app.enable('view cache');
  app.set('view engine', 'ejs');
  app.set('views', path.resolve('views'));
  app.use(publicCompression);
  app.use(publicAssets);
  app.use((req, res, next) => {
    Object.assign(res.locals, { siteTitle: db.getSetting('site_title'), siteUrl: 'https://example.org', siteLanguage: 'zh-CN',
      currentPath: req.path, siteDescription: '', categories: db.getCategories(), friendLinks: db.getActiveFriendLinks() });
    const render = res.render.bind(res);
    res.render = (...args) => { count++; return render(...args); };
    next();
  });
  app.use(require('../routes/frontend-theme').attachFrontendThemePreview);
  app.use(require('../routes/public'));
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => { server?.close(); server?.closeAllConnections(); });

test('public HTML is reused, while a changed article, visibility, site name or footer invalidates it', async () => {
  const url = origin + '/article/cache-entry';
  const first = await (await fetch(url)).text();
  const rendered = count;
  assert.match(first, /原始版本/);
  const second = await fetch(url, { headers: { 'user-agent': 'bingbot' } });
  assert.equal(await second.text(), first);
  assert.equal(count, rendered);
  assert.equal(db.getDb().crawl_stats[0].article, 1);
  db.updatePage(pageId, { title: '新版本的文章能够及时显示' });
  assert.match(await (await fetch(url)).text(), /新版本的文章/);
  db.setSetting('site_title', '另一个公开站点名称');
  assert.match(await (await fetch(url)).text(), /另一个公开站点名称/);
  db.addFriendLink({ name: '公开链接测试', url: 'https://friend.example', enabled: 1 });
  assert.match(await (await fetch(url)).text(), /公开链接测试/);
  db.updatePage(pageId, { status: 'draft' });
  assert.equal((await fetch(url)).status, 404);
  db.updatePage(pageId, { status: 'published' });
});

test('preview robots and arbitrary queries cannot poison the public cache, validators still work', async () => {
  const publicPage = await fetch(origin);
  const first = await publicPage.text();
  const preview = await (await fetch(origin + '/?preview_theme=lumen-flow')).text();
  assert.match(preview, /noindex, follow/);
  assert.doesNotMatch(first, /noindex, follow/);
  assert.equal(await (await fetch(origin)).text(), first);
  const before = count;
  for (let i = 0; i < 2; i++) await (await fetch(origin + '/search?q=personal')).text();
  assert.ok(count >= before + 2);
  assert.ok(publicPage.headers.get('etag'));
  assert.match(publicPage.headers.get('vary'), /Accept-Encoding/);
  assert.match(publicPage.headers.get('content-encoding'), /br|gzip/);
  assert.equal((await fetch(origin + '/archive?page=invalid')).status, 404);
});

test('fingerprinted CSS can be cached while ordinary static files must revalidate and negotiate encoding', async () => {
  const url = origin + '/css/reader.css';
  const plain = await fetch(url, { headers: { 'accept-encoding': 'identity' } });
  assert.match(plain.headers.get('cache-control'), /max-age=0/);
  assert.equal(plain.headers.get('content-encoding'), null);
  const versioned = await fetch(url + '?v=2026', { headers: { 'accept-encoding': 'br' } });
  assert.equal(versioned.headers.get('content-encoding'), 'br');
  assert.match(versioned.headers.get('cache-control'), /max-age=\d{5,}/);
  assert.equal(await versioned.text(), await plain.text());
});
