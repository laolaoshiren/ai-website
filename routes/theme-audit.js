/**
 * 直接渲染目标模板，刻意绕开前台的默认模板兜底，防止损坏的模板被误判为正常。
 * 只检查服务端生成的 HTML，不运行页面脚本，不请求外部资源。
 */
const path = require('node:path');
const fs = require('node:fs');
const ejs = require('ejs');
const { getConfig } = require('../config');
const { getCategories, getActiveFriendLinks } = require('../db/database');
const { getPublicationCatalog } = require('../utils/publication');
const { articlePath, encodeSlug, sourceSignals } = require('../utils/seo');
const { prepareFrontendPage, resolveFrontendTheme } = require('./frontend-theme');
const { buildPagination } = require('./pagination');
const { buildArchivePagination } = require('./archive-pagination');

function auditPages() {
  const config = getConfig();
  const pages = getPublicationCatalog().articles.slice(0, 12);
  const sample = !pages.length;
  const categories = getCategories().slice();
  if (!categories.length) categories.push({ id: 0, name: '示例栏目', slug: 'example' });
  if (sample) {
    const first = categories[0];
    pages.push({
      id: 0, slug: 'theme-check', title: '用于检查前台模板的示例文章', summary: '仅供本地渲染检查。',
      category_id: first.id, category_name: first.name, category_slug: first.slug,
      content_html: '<h2>阅读测试</h2><p>示例正文，不会发布。</p>', published_at: '2026-01-01 12:00:00',
    });
  }
  const article = pages[0];
  const category = categories.find(item => item.id === article.category_id) || categories[0];
  const related = pages.filter(page => page.category_id === category.id);
  const categoryPath = '/category/' + encodeSlug(category.slug);
  const locals = {
    siteTitle: config.site_title, siteDescription: config.site_description, siteLanguage: config.site_language,
    siteUrl: config.site_url, categories, friendLinks: getActiveFriendLinks(),
  };
  const views = [
    ['home', '首页', '/', { latest: pages, featured: pages.filter(p => p.featured) }],
    ['category', '栏目', categoryPath, { category, articles: related, pagination: buildPagination({ totalItems: related.length, basePath: categoryPath }) }],
    ['article', '文章', articlePath(article), {
      article, wordCount: article.content_html?.length || 0, readTime: 1, articleSources: sourceSignals(article).links,
      prevArticle: null, nextArticle: pages[1] || null, relatedArticles: pages.slice(1, 4), topicPath: [],
    }],
    ['archive', '归档', '/archive', buildArchivePagination(pages, 1)],
    ['search', '搜索', '/search', { q: article.title, articles: [article], total: 1, pagination: buildPagination({ totalItems: 1 }), metaRobots: 'noindex, follow' }],
    ['static', '介绍页', '/about', { staticPage: { title: '关于本站', sections: [{ heading: '说明', body: config.site_description }] } }],
    ['404', '未找到页', '/missing', { latest: pages.slice(0, 4) }],
  ];
  return { locals, views, sample };
}

function inspectHtml(html, name, meta, publicDir) {
  const { JSDOM } = require('jsdom');
  const { window } = new JSDOM(html);
  try {
    const doc = window.document;
    if (!doc.title.trim() || doc.querySelectorAll('main h1').length !== 1) return '缺少标题或主标题不唯一';
    const links = doc.querySelectorAll('link[rel="canonical"]');
    if (links.length !== 1 || links[0].getAttribute('href') !== meta.canonicalUrl) return '规范网址不匹配';
    const robots = doc.querySelector('meta[name="robots"]')?.content || '';
    const shouldIndex = name !== '404' && name !== 'search';
    if (shouldIndex ? !/^index\b/i.test(robots) : !/^noindex\b/i.test(robots)) return '索引标记异常';
    if (!doc.querySelector('link[rel="stylesheet"]')) return '缺少样式表';
    for (const tag of doc.querySelectorAll('link[rel="stylesheet"][href],script[src]')) {
      const asset = (tag.getAttribute('src') || tag.getAttribute('href') || '').split(/[?#]/)[0];
      if (!/^\/(css|js)\//.test(asset)) continue;
      const full = path.resolve(publicDir, '.' + asset);
      if (!full.startsWith(path.resolve(publicDir) + path.sep) || !fs.statSync(full, { throwIfNoEntry: false })?.isFile()) {
        return '本地资源缺失';
      }
    }
    if (name === 'article' && !doc.querySelector('[data-article-body]')?.textContent.trim()) return '正文缺失';
    if (name === 'home' && !doc.querySelector('a[href^="/article/"]')) return '没有可抓取的文章链接';
    try {
      const graph = JSON.parse(doc.querySelector('script[type="application/ld+json"]')?.textContent)['@graph'];
      if (!Array.isArray(graph) || !graph.length) return '结构化数据缺失';
      if (name === 'article' && !graph.some(item => item['@type'] === 'Article' && item.mainEntityOfPage === meta.canonicalUrl)) {
        return '文章结构化数据不匹配';
      }
    } catch { return '结构化数据无效'; }
    return null;
  } finally { window.close(); }
}

async function auditTheme(themeId, checkActive = () => {}, { publicDir = path.join(__dirname, '..', 'public') } = {}) {
  const theme = resolveFrontendTheme(themeId);
  const { locals, views, sample } = auditPages();
  const issues = [];
  for (const [name, label, currentPath, data] of views) {
    checkActive();
    const context = { locals: { ...locals, currentPath }, statusCode: name === '404' ? 404 : 200 };
    const { view, payload } = prepareFrontendPage(context, name, { ...data, title: label, frontendThemeId: theme.id });
    try {
      const html = await ejs.renderFile(path.join(__dirname, '..', 'views', view + '.ejs'), { ...context.locals, ...payload });
      const problem = inspectHtml(html, name, payload.seoMeta, publicDir);
      if (problem) issues.push(label + '：' + problem);
    } catch {
      // EJS 异常可能含模板源码或正文，不写入后台日志。
      issues.push(label + '：渲染失败');
    }
  }
  checkActive();
  return { themeId: theme.id, name: theme.name, sample, passed: views.length - issues.length, total: views.length, issues };
}

function describeAudit(report) {
  const note = report.sample ? '（示例稿件）' : '';
  const details = report.issues.length ? ' · ' + report.issues.join('；') : '';
  return `${report.name} · 页面检查 ${report.passed}/${report.total}${note}${details}`;
}

module.exports = { auditTheme, describeAudit };
