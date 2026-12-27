const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const { once } = require('node:events');
const { initTestDb } = require('./helpers/temp-db');
const db = require('../db/database');
const { articleUrl, evaluateArticleIndexability } = require('../utils/seo');

let server, origin, categoryId, blockedId;
const site = 'https://news.example';
const article = {
  status: 'published',
  title: '数据中心供电改造的实际成本',
  summary: '数据中心升级供电系统时需要核对冗余回路、机架功耗和散热能力，这份记录整理了实测过程和适用条件。',
  content_html: '<p>' + '2026 年记录的 GB300 测试样本包含 18 个机架，平均功耗为 100KW。'.repeat(27) + '</p>',
  seo_title: '数据中心供电改造',
  seo_description: '测试样本及限制',
  published_at: '2026-06-02 12:00:00',
};

test.before(async () => {
  await initTestDb();
  db.setSetting('site_url', site);
  db.setSetting('ai_agent_enabled', '0');
  db.setSetting('site_title', '测试站');
  require('../config').refreshConfig();
  categoryId = db.addCategory('研究', 'research', '', 1);
  for (let i = 0; i < 36; i++) {
    db.insertPage({ ...article, category_id: categoryId, title: article.title + i, slug: '数据中心-' + i });
  }
  blockedId = db.insertPage({ ...article, title: '不能公开的未完成内容', category_id: categoryId, slug: 'blocked-entry', content_html: '<p>太短</p>' });
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use((req, res, next) => {
    Object.assign(res.locals, { siteUrl: site, siteTitle: '测试站', siteLanguage: 'zh-CN', siteDescription: '', currentPath: req.path, categories: db.getCategories(), friendLinks: [] });
    next();
  });
  app.use(require('../routes/frontend-theme').attachFrontendThemePreview);
  app.use(require('../routes/public'));
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
});

test.after(() => {
  server?.close();
  server?.closeAllConnections();
});

async function read(url, status = 200) {
  const response = await fetch(origin + url);
  const html = await response.text();
  assert.equal(response.status, status, url);
  return html;
}

test('archive and category pages have distinct canonical links and invalid pages return 404', async () => {
  for (const path of ['/archive', '/category/research']) {
    const page = await read(path + '?page=2&utm_source=test');
    assert.ok(page.includes('rel="canonical" href="' + site + path + '?page=2"'));
    assert.ok((await read(path + '?page=1')).includes('rel="canonical" href="' + site + path + '"'));
    await read(path + '?page=99', 404);
    await read(path + '?page=2ignore', 404);
  }
});

test('all public surfaces share one gate, including direct access and theme previews', async () => {
  await read('/article/blocked-entry', 404);
  for (const url of ['/archive', '/category/research', '/sitemap-articles.xml', '/rss.xml']) {
    assert.doesNotMatch(await read(url), /blocked-entry/);
  }
  const url = articleUrl(site, { slug: '数据中心-0' });
  const html = await read(url.slice(site.length));
  assert.ok(html.includes('rel="canonical" href="' + url + '"'));
  assert.match(html, /2026-06-02T12:00:00\+08:00/);
  assert.match(await read('/?preview_theme=lumen-flow'), /name="robots" content="noindex, follow"/);
  assert.match(await read('/search?q=test'), /name="robots" content="noindex, follow"/);
  const rss = await read('/rss.xml');
  assert.match(rss, /Tue, 02 Jun 2026 04:00:00 GMT/);
  assert.match(rss, /<guid isPermaLink="true">/);
  assert.doesNotMatch(await read('/sitemap.xml'), /<lastmod>/);
  assert.ok((await read('/sitemap-articles.xml')).includes(url));
});

test('a valid historical short URL remains discoverable, weak content does not', () => {
  const legacy = { ...article, slug: 'p-a73fe', seo_title: '', seo_description: '' };
  assert.equal(evaluateArticleIndexability(legacy).indexable, true);
  assert.equal(evaluateArticleIndexability({ ...legacy, content_html: '' }).indexable, false);
  assert.equal(evaluateArticleIndexability({ ...legacy, slug: 'normal-slug', style_status: 'blocked' }).indexable, false);
});

test('incremental cards correspond to the JSON feed and the last full batch ends pagination', async () => {
  const first = JSON.parse(await read('/api/more-articles?page=2'));
  const next = JSON.parse(await read('/api/more-articles?page=2&format=cards'));
  assert.equal(next.page, 2);
  assert.equal(next.hasMore, true);
  assert.equal((next.cards.match(/data-save-slug=/g) || []).length, 12);
  for (const article of first.articles) assert.ok(next.cards.includes(encodeURIComponent(article.slug)));
  const end = JSON.parse(await read('/api/more-articles?page=3&format=cards'));
  assert.equal(end.hasMore, false);
  assert.equal((end.cards.match(/data-save-slug=/g) || []).length, 12);
});

test('crawler observations are aggregated without raw headers or URLs and verification stays on the homepage', async () => {
  db.setSetting('verify_google', 'demo-code');
  require('../config').refreshConfig();
  const home = await read('/');
  assert.match(home, /name="google-site-verification" content="demo-code"/);
  assert.doesNotMatch(await read('/archive'), /demo-code/);
  const response = await fetch(origin + '/robots.txt?private-query=1', { headers: { 'User-Agent': 'Googlebot/2.1 private-agent' } });
  assert.match(await response.text(), /Sitemap: https:\/\/news.example\/sitemap.xml/);
  const data = db.getDb().crawl_stats;
  assert.equal(data[0].robots, 1);
  assert.doesNotMatch(JSON.stringify(data), /private/);
  const report = require('../routes/admin-indexing').indexingReport();
  assert.equal(report.crawlerHits, 1);
  assert.equal(report.inspected, 0);
  assert.equal(report.enabled, false);
  const html = await require('ejs').renderFile(path.join(__dirname, '..', 'views/admin/indexing.ejs'), {
    title: '搜索与收录', currentPath: '/admin/indexing', report, csrfToken: 'fixture-csrf',
  });
  assert.match(html, /未核验/);
  assert.match(html, /googlebot/);
  assert.match(html, /fixture-csrf/);
});

test('publication catalog is reused across analytics and logs and refreshed on article or category edits', async () => {
  const { getPublicationCatalog } = require('../utils/publication');
  const first = getPublicationCatalog();
  assert.equal(first.articles.length, 36);
  db.logAgent('writer', '测试', 'success', '测试');
  db.recordAnalytics({ event_type: 'pageview', page_slug: '数据中心-0' });
  assert.equal(getPublicationCatalog(), first);
  db.updatePage(blockedId, { content_html: article.content_html });
  assert.equal(getPublicationCatalog().articles.length, 37);
  assert.match(await read('/sitemap-articles.xml'), /blocked-entry/);
  db.updateCategory(categoryId, { name: '科学研究' });
  assert.equal(getPublicationCatalog().articles[0].category_name, '科学研究');
  db.updatePage(blockedId, { status: 'draft' });
  await read('/article/blocked-entry', 404);
});
