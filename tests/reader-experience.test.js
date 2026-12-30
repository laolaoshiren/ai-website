const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');
const { JSDOM } = require('jsdom');
const { getFrontendThemeView } = require('../routes/frontend-theme');
const categories = Array.from({ length: 8 }, (_, i) => ({ name: '栏目' + i, slug: 'cat-' + i }));
const articles = Array.from({ length: 12 }, (_, i) => ({
  id: i + 1, slug: 'topic-' + i, title: '文章标题' + i, summary: '适合阅读的文章摘要',
  category_name: '栏目0', category_slug: 'cat-0', published_at: '2026-10-22 04:10:16',
  cover_image: '/missing.jpg', image_review_status: 'blocked', content_html: '<p>正文</p><h2>第一节</h2>',
}));
async function render(theme, page, extra = {}) {
  const view = getFrontendThemeView(theme, page);
  const html = await ejs.renderFile(path.join(__dirname, '..', 'views', view + '.ejs'), {
    siteTitle: 'AI 纪元', siteDescription: 'AI 内容站', siteLanguage: 'zh-CN', currentPath: '/', title: '内容站',
    siteUrl: 'https://example.com', categories, latest: articles, featured: articles.slice(0, 2),
    article: articles[0], prevArticle: null, nextArticle: null, topicPath: [], relatedArticles: [],
    readTime: 3, wordCount: 1111, ...extra,
  });
  return new JSDOM(html).window.document;
}
for (const theme of ['builtin-default', 'lumen-flow']) {
  test(theme + ' offers all categories, a keyboard-accessible reading list and unique lead stories', async () => {
    const document = await render(theme, 'home');
    assert.equal(document.querySelectorAll('main h1').length, 1);
    for (const cat of categories) assert.ok(document.querySelector('header a[href="/category/' + cat.slug + '"]'));
    assert.ok(document.querySelector('[data-open-saved]'));
    assert.ok(document.querySelector('dialog[data-saved-list]'));
    assert.ok(document.querySelector('header input[type=search][aria-label]'));
    assert.ok(document.querySelector('a[href="#main-content"]'));
    assert.equal(document.querySelectorAll('main img[src="/missing.jpg"]').length, 0);
    const titles = Array.from(document.querySelectorAll('main h1, main h3')).map(el => el.textContent.trim());
    assert.equal(new Set(titles).size, titles.length);
    assert.ok(document.querySelector('main a[href="/archive"]'));
  });

  test(theme + ' exposes real source names and preserves body access without a cover', async () => {
    const document = await render(theme, 'article', { articleSources: ['https://www.example.org/news'] });
    assert.match(document.querySelector('article').textContent, /正文/);
    assert.equal(document.querySelectorAll('article img[src="/missing.jpg"]').length, 0);
    assert.ok(document.querySelector('[data-reader-tools]'));
    assert.match(document.querySelector('a[href="https://www.example.org/news"]').textContent, /example.org/);
    assert.equal(document.querySelectorAll('script[src="/js/analytics.js"]').length, 1);
  });
}

test('readers can choose a denser feed, focus on an article and return to an unobstructed directory', async () => {
  const script = require('node:fs').readFileSync(path.resolve('public/js/theme.js'), 'utf8');
  for (const page of ['home', 'article']) {
    const doc = await render('lumen-flow', page, { article: { ...articles[0], content_html: '<h2>实例</h2><pre><code>const a = 2;</code></pre>' } });
    const dom = new JSDOM(doc.documentElement.outerHTML, { runScripts: 'outside-only', url: 'https://example.org/' + page, pretendToBeVisual: true });
    const { document } = dom.window;
    dom.window.eval(script);
    if (page === 'home') {
      const list = document.querySelector('[data-density="list"]');
      list.click();
      assert.equal(list.getAttribute('aria-pressed'), 'true');
      assert.equal(document.querySelector('[data-feed]').dataset.layout, 'list');
      assert.equal(dom.window.localStorage.getItem('reader-layout'), 'list');
      document.querySelector('[data-density="grid"]').click();
      assert.equal(list.getAttribute('aria-pressed'), 'false');
      assert.equal(document.querySelectorAll('[data-feed] article').length, 11);
    } else {
      const focus = document.querySelector('[data-focus-reading]');
      focus.click();
      assert.equal(focus.getAttribute('aria-pressed'), 'true');
      assert.ok(document.body.classList.contains('focus-reading'));
      document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
      assert.equal(focus.getAttribute('aria-pressed'), 'false');
      assert.ok(document.querySelector('[data-copy-code]'));
      assert.equal(document.querySelector('[data-article-body] code').textContent, 'const a = 2;');
      assert.equal(document.querySelectorAll('[data-toc-compact] a').length, 1);
    }
    dom.window.close();
  }
});
