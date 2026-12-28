const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const path = require('node:path');
const express = require('express');
const { JSDOM } = require('jsdom');
const { initTestDb } = require('./helpers/temp-db');
const db = require('../db/database');
const { refreshConfig } = require('../config');
const { listFrontendThemes, attachFrontendThemePreview } = require('../routes/frontend-theme');

const site = 'https://demo.example.com';
let server;
let origin;
test.before(async () => {
  await initTestDb();
  db.setSetting('site_url', site);
  db.setSetting('ai_agent_enabled', '0');
  const category = db.addCategory('工程现场', 'engineering', '', 1);
  for (let i = 0; i < 38; i++) {
    db.insertPage({
      slug: i === 4 ? 'p-a73fe' : '技术观察-' + i,
      title: '技术观察和工程样本第 ' + i + ' 期',
      category_id: category,
      summary: '本期探讨近期工程项目的测试方法，在独立的数据集上验证相同技术方案面对不同约束时的表现。',
      content_html: '<p>样本编号 ' + i + '</p><p>' + '记录 2026 年 10 月的测试结果，3 个设备分别执行 20 次，平均耗时 15 秒。'.repeat(30) + '</p>',
      published_at: '2026-10-22 12:00:00',
      status: i === 36 ? 'planned' : i === 37 ? 'draft' : 'published',
    });
  }
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use((req, res, next) => {
    Object.assign(res.locals, { currentPath: req.path, siteUrl: site, siteTitle: '工程观察', siteDescription: '测试', siteLanguage: 'zh-CN', categories: db.getCategories(), friendLinks: [] });
    next();
  });
  app.use(attachFrontendThemePreview, require('../routes/public'));
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => { server.close(); server.closeAllConnections(); });

async function fetchDocument(url, xml = false) {
  assert.equal(new URL(url).origin, site);
  const response = await fetch(url.replace(site, origin), { redirect: 'manual' });
  assert.equal(response.status, 200, url);
  const source = await response.text();
  const dom = new JSDOM(source, { url, contentType: xml ? 'application/xml' : 'text/html' });
  const doc = dom.window.document;
  try {
    if (xml) return [...doc.querySelectorAll('loc')].map(node => node.textContent);
    const canonical = doc.querySelectorAll('link[rel="canonical"]');
    assert.equal(canonical.length, 1, url);
    assert.equal(canonical[0].href, url, url);
    assert.match(doc.querySelector('meta[name="robots"]').content, /^index, follow/);
    assert.equal(doc.querySelectorAll('h1').length, 1, url);
    const graph = JSON.parse(doc.querySelector('script[type="application/ld+json"]').textContent)['@graph'];
    if (new URL(url).pathname.startsWith('/article/')) {
      assert.equal(graph.find(item => item['@type'] === 'Article').mainEntityOfPage, url);
      assert.match(doc.querySelector('[data-article-body]').textContent, /工程|样本编号/);
    }
    return [...doc.querySelectorAll('a[href]')].map(anchor => anchor.href);
  } finally { dom.window.close(); }
}

test('robots, sitemap index and all child maps expose working, self-canonical public HTML only', async () => {
  const robots = await (await fetch(origin + '/robots.txt')).text();
  const index = robots.match(/^Sitemap: (.+)$/m)?.[1];
  assert.equal(index, site + '/sitemap.xml');
  const maps = await fetchDocument(index, true);
  const all = [];
  for (const url of maps) all.push(...await fetchDocument(url, true));
  assert.equal(new Set(all).size, all.length);
  assert.equal(all.filter(url => url.startsWith(site + '/article/')).length, 36);
  for (const url of all) await fetchDocument(url);
});

for (const theme of listFrontendThemes()) {
  test(theme.id + ': archive pagination reaches every public article without client scripts', async () => {
    db.setSetting('frontend_theme', theme.id);
    refreshConfig();
    const links = await fetchDocument(site + '/');
    const archive = links.find(url => url === site + '/archive');
    assert.ok(archive);
    const first = await fetchDocument(archive);
    const next = first.find(url => url === site + '/archive?page=2');
    assert.ok(next, 'must have a crawlable link to page 2');
    const pages = new Set([...first, ...await fetchDocument(next)].filter(url => url.startsWith(site + '/article/')));
    const expected = await fetchDocument(site + '/sitemap-articles.xml', true);
    assert.deepEqual(pages, new Set(expected));
    await fetchDocument(expected[0]);
    await fetchDocument(site + '/category/engineering?page=2');
  });
}
