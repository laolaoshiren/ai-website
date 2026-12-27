const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');
const { JSDOM } = require('jsdom');

const {
  buildSeoMeta,
  buildSitemapIndex,
  buildArticleSitemap,
  buildImageSitemap,
  evaluateArticleIndexability,
} = require('../utils/seo');
const {
  submitUrlsToSearchEngines,
  getIndexNowKeyLocation,
  maskSensitiveUrl,
} = require('../utils/search-engine-submit');

const siteUrl = 'https://aiweb.bt199.com';

function article(overrides = {}) {
  return {
    id: 1,
    status: 'published',
    title: '2026 年 AI 数据中心液冷供电实测报告',
    slug: 'ai-datacenter-liquid-cooling-2026',
    summary: '2026 年 AI 算力进入单柜百千瓦时代，液冷、供电和 PUE 成为数据中心建设的核心约束。',
    seo_title: '2026 年 AI 数据中心液冷供电实测报告',
    seo_description: '分析 2026 年 AI 数据中心液冷、供电和 PUE 的工程约束。',
    seo_keywords: 'AI 数据中心,液冷,PUE',
    content_html: `<p>${'2026 年，GB300 服务器单柜功耗达到 100KW，PUE 从 1.3 降到 1.15 成为建设目标。液冷管路、供配电冗余、机柜密度和运维响应都需要重新设计。'.repeat(18)}</p><p>参考 <a href="https://example.com/report">行业报告</a>。</p>`,
    published_at: '2026-07-05 09:10:11',
    updated_at: '2026-07-05 09:10:11',
    image_review_status: 'pass',
    cover_image: '/generated-images/articles/cover.png',
    image_alt: '数据中心液冷管线',
    ...overrides,
  };
}

test('article indexability blocks weak generated pages and keeps strong articles', () => {
  const good = article();
  const weak = article({ id: 2, slug: 'p-ab12cd', title: '短稿', content_html: '<p>空泛内容</p>', seo_description: '' });
  const duplicate = article({ id: 3, slug: 'duplicate-ai-datacenter-liquid-cooling-2026' });
  const allArticles = [good, weak, duplicate];

  assert.equal(evaluateArticleIndexability(good, { allArticles }).indexable, true);
  const weakResult = evaluateArticleIndexability(weak, { allArticles });
  assert.equal(weakResult.indexable, false);
  assert.ok(weakResult.warnings.includes('short_slug'));
  assert.ok(evaluateArticleIndexability(article({ slug: 'bad/path' })).reasons.includes('weak_slug'));
  assert.ok(weakResult.reasons.includes('thin_content'));

  const duplicateResult = evaluateArticleIndexability(duplicate, { allArticles });
  assert.equal(duplicateResult.indexable, false);
  assert.ok(duplicateResult.reasons.includes('duplicate_title'));
});

test('split sitemaps expose only indexable articles and reviewed images', () => {
  const good = article();
  const weak = article({ id: 2, slug: 'p-xyzz99', title: '短稿', content_html: '<p>空泛内容</p>', seo_description: '' });
  const index = buildSitemapIndex({ siteUrl });
  const articles = buildArticleSitemap({ siteUrl, articles: [good, weak], config: {} });
  const images = buildImageSitemap({ siteUrl, articles: [good, weak], config: {} });

  assert.match(index, /<sitemapindex/);
  assert.match(index, /sitemap-articles\.xml/);
  assert.match(articles, /ai-datacenter-liquid-cooling-2026/);
  assert.doesNotMatch(articles, /p-xyzz99/);
  assert.match(images, /xmlns:image/);
  assert.match(images, /cover\.png/);
});

test('search engine submission sends IndexNow, Bing IndexNow, and Baidu payloads', async () => {
  const calls = [];
  const db = {
    getSetting: key => key === 'indexnow_key' ? '0123456789abcdef0123456789abcdef' : '',
    setSetting: () => {},
  };
  const result = await submitUrlsToSearchEngines(
    [`${siteUrl}/article/demo`],
    {
      db,
      config: {
        site_url: siteUrl,
        indexing_push_enabled: '1',
        indexnow_enabled: '1',
        baidu_push_enabled: '1',
        baidu_push_endpoint: 'https://data.zz.baidu.com/urls?site=https://aiweb.bt199.com&token=secret-token',
      },
      indexNowEndpoints: ['https://api.indexnow.org/indexnow', 'https://www.bing.com/indexnow'],
      fetchImpl: async (url, init) => {
        calls.push({ url, body: init.body, headers: init.headers });
        return { ok: true, status: 200, text: async () => '{"success":1}' };
      },
    },
  );

  assert.equal(result.ok, true);
  assert.equal(calls.length, 3);
  assert.deepEqual(JSON.parse(calls[0].body).urlList, [`${siteUrl}/article/demo`]);
  assert.equal(calls[2].body, `${siteUrl}/article/demo`);
  assert.equal(
    getIndexNowKeyLocation(siteUrl, '0123456789abcdef0123456789abcdef'),
    `${siteUrl}/0123456789abcdef0123456789abcdef.txt`,
  );
  assert.equal(maskSensitiveUrl(calls[2].url).includes('secret-token'), false);
});

test('frontend theme head renders canonical, robots, open graph image, and JSON-LD', async () => {
  const root = path.join(__dirname, '..');
  const themeDir = path.join(root, 'views', 'themes', 'lumen-flow');
  const sample = article();
  const seoMeta = buildSeoMeta({
    siteUrl,
    siteTitle: 'AI 纪元',
    siteDescription: '追踪人工智能最新进展',
    currentPath: `/article/${sample.slug}`,
    title: sample.title,
    description: sample.seo_description,
    keywords: sample.seo_keywords,
    article: sample,
    pageType: 'article',
  });

  const html = await ejs.renderFile(path.join(themeDir, 'article.ejs'), {
    siteLanguage: 'zh-CN',
    siteTitle: 'AI 纪元',
    siteDescription: '追踪人工智能最新进展',
    siteUrl,
    currentPath: `/article/${sample.slug}`,
    categories: [],
    friendLinks: [],
    title: sample.title,
    article: sample,
    articleSources: ['https://example.com/report'],
    prevArticle: null,
    nextArticle: null,
    relatedArticles: [],
    topicPath: [],
    wordCount: 1200,
    readTime: 3,
    seoMeta,
  }, { views: [themeDir, path.join(themeDir, 'partials'), path.join(root, 'views')] });

  assert.match(html, /rel="canonical" href="https:\/\/aiweb\.bt199\.com\/article\/ai-datacenter-liquid-cooling-2026"/);
  assert.match(html, /<meta name="robots" content="index, follow">/);
  assert.match(html, /property="og:image" content="https:\/\/aiweb\.bt199\.com\/generated-images\/articles\/cover\.png"/);
  assert.match(html, /"@type":"Article"/);
  assert.match(html, /参考来源/);
});

test('JSON-LD safely escapes script-closing sequences from search titles', async () => {
  const maliciousTitle = '</ScRiPt><script id="xss">globalThis.__xss = true</script>&\u2028\u2029';
  const seoMeta = buildSeoMeta({
    siteUrl,
    siteTitle: 'AI 纪元',
    siteDescription: '追踪人工智能最新进展',
    currentPath: '/search',
    title: `搜索: ${maliciousTitle}`,
    pageType: 'search',
  });

  assert.doesNotMatch(seoMeta.jsonLd, /<\/script/i);
  assert.doesNotMatch(seoMeta.jsonLd, /[<>&\u2028\u2029]/u);
  assert.match(seoMeta.jsonLd, /\\u003c/);
  assert.match(seoMeta.jsonLd, /\\u0026/);
  assert.match(seoMeta.jsonLd, /\\u2028/);
  assert.match(seoMeta.jsonLd, /\\u2029/);

  const parsed = JSON.parse(seoMeta.jsonLd);
  const webPage = parsed['@graph'].find(item => item['@type'] === 'WebPage');
  assert.equal(webPage.name, `搜索: ${maliciousTitle}`);

  const html = await ejs.renderFile(path.join(__dirname, '..', 'views', 'partials', 'seo-meta.ejs'), {
    seoMeta,
    siteTitle: 'AI 纪元',
    siteDescription: '追踪人工智能最新进展',
    siteUrl,
    currentPath: '/search',
    title: `搜索: ${maliciousTitle}`,
  });
  const dom = new JSDOM(`<html><head>${html}</head><body></body></html>`);
  const scripts = dom.window.document.querySelectorAll('script[type="application/ld+json"]');
  assert.equal(dom.window.document.scripts.length, 1);
  assert.equal(scripts.length, 1);
  assert.equal(dom.window.document.querySelector('#xss'), null);
  assert.deepEqual(JSON.parse(scripts[0].textContent), parsed);
});
