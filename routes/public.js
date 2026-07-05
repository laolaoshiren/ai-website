/**
 * 前台路由 - 首页、分类、文章、SEO 文件
 */
const express = require('express');
const router = express.Router();
const { getPublishedPages, getPageBySlug, getCategoryBySlug, getCategories } = require('../db/database');
const { getConfig } = require('../config');
const { buildArchivePagination, ARCHIVE_ARTICLES_PER_PAGE } = require('./archive-pagination');
const { buildPagination } = require('./pagination');
const { buildArticleRelations } = require('./article-relations');
const { renderFrontendPage } = require('./frontend-theme');
const { prepareArticleImageForView, prepareArticlesForView } = require('../ai/article-image');
const {
  encodeSlug,
  escapeXml,
  filterIndexableArticles,
  evaluateArticleIndexability,
  buildSitemapIndex,
  buildCategorySitemap,
  buildArticleSitemap,
  buildImageSitemap,
  buildRobotsTxt,
  sourceSignals,
} = require('../utils/seo');

function indexablePublishedPages(limit = 10000, categoryId = null) {
  const config = getConfig();
  const pages = getPublishedPages(limit, 0, categoryId);
  return filterIndexableArticles(pages, { config });
}

// 首页
router.get('/', (req, res) => {
  const candidates = indexablePublishedPages(10000);
  const featured = prepareArticlesForView(candidates.filter(p => p.featured).slice(0, 5));
  const latest = prepareArticlesForView(candidates.slice(0, 12));
  const categories = getCategories();
  renderFrontendPage(res, 'home', {
    title: getConfig().site_title || 'AI 智能网站',
    featured, latest, categories,
    metaDescription: getConfig().site_description,
  });
});

// 首页加载更多（AJAX JSON）
router.get('/api/more-articles', (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 2);
  const limit = 12;
  const articles = prepareArticlesForView(indexablePublishedPages(10000).slice((page - 1) * limit, page * limit));
  const hasMore = articles.length === limit;
  res.json({
    articles: articles.map(a => ({
      id: a.id, title: a.title, slug: a.slug,
      summary: a.summary || '', category_name: a.category_name || '',
      category_slug: a.category_slug || '', view_count: a.view_count || 0,
      published_at: a.published_at || '',
      cover_image: a.cover_image || '',
      cover_thumbnail: a.cover_thumbnail || '',
      card_image: a.card_image || '',
      image_review_status: a.image_review_status || '',
    })),
    hasMore, page,
  });
});

// 分类页
router.get('/category/:slug', (req, res) => {
  const slug = decodeURIComponent(req.params.slug);
  const category = getCategoryBySlug(slug);
  if (!category) return renderFrontendPage(res.status(404), '404', { title: '栏目不存在', latest: [] });
  const limit = 12;
  const allArticles = indexablePublishedPages(10000, category.id);
  const pagination = buildPagination({
    totalItems: allArticles.length,
    requestedPage: req.query.page,
    perPage: limit,
    basePath: `/category/${encodeSlug(category.slug)}`,
  });
  const articles = prepareArticlesForView(allArticles.slice(pagination.offset, pagination.offset + pagination.perPage));
  renderFrontendPage(res, 'category', {
    title: category.name,
    category, articles, pagination,
    metaDescription: category.description,
  });
});

// 搜索
router.get('/search', (req, res) => {
  const q = (req.query.q || '').trim();
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = 12;
  let results = [];
  if (q) {
    const all = indexablePublishedPages(10000);
    const qLower = q.toLowerCase();
    results = all.filter(p =>
      (p.title || '').toLowerCase().includes(qLower) ||
      (p.summary || '').toLowerCase().includes(qLower) ||
      (p.seo_keywords || '').toLowerCase().includes(qLower)
    );
  }
  const total = results.length;
  const pagination = buildPagination({
    totalItems: total,
    requestedPage: page,
    perPage: limit,
    basePath: '/search',
    query: { q },
  });
  const articles = prepareArticlesForView(results.slice(pagination.offset, pagination.offset + pagination.perPage));
  renderFrontendPage(res, 'search', { title: q ? '搜索: ' + q : '搜索', q, articles, pagination, total, metaRobots: 'noindex, follow' });
});

// 归档
router.get('/archive', (req, res) => {
  const all = indexablePublishedPages(10000);
  const pagination = buildArchivePagination(all, req.query.page, {
    perPage: ARCHIVE_ARTICLES_PER_PAGE,
  });
  renderFrontendPage(res, 'archive', { title: '文章归档', ...pagination });
});

router.get('/about', (req, res) => {
  const config = getConfig();
  renderFrontendPage(res, 'static', {
    title: '关于本站',
    pageType: 'about',
    metaDescription: `${config.site_title || '本站'} 是由 AI Agent 自动维护的内容站，聚焦${config.site_theme || '站点主题'}。`,
    staticPage: {
      kicker: 'About',
      title: '关于本站',
      sections: [
        { heading: '站点定位', body: config.site_description || '本站由 AI Agent 自动维护，持续完成选题、采集、写作、审核、发布和 SEO 更新。' },
        { heading: '内容生成方式', body: '文章由 AI Agent 基于公开信息生成，并经过自动质量检测、风格检查、栏目归属检查和发布门槛判断。页面会明确标注 AI 生成属性。' },
        { heading: '持续改进', body: '系统会根据搜索、阅读和质量日志不断调整选题与内容结构，目标是在尽量少人工干预的情况下维持稳定更新。' },
      ],
    },
  });
});

router.get('/editorial-policy', (req, res) => {
  renderFrontendPage(res, 'static', {
    title: '编辑政策',
    pageType: 'editorial_policy',
    metaDescription: '本站 AI 内容生成、审核、收录和更正原则。',
    staticPage: {
      kicker: 'Editorial Policy',
      title: '编辑政策',
      sections: [
        { heading: '选题原则', body: '优先选择与站点主题一致、具有明确事实锚点和可读价值的话题，避免批量堆砌低信息密度内容。' },
        { heading: '质量门槛', body: '文章发布前需通过基础完整性、栏目归属、正文长度、SEO 摘要和风格自然度检查；未达标内容不会进入 sitemap。' },
        { heading: 'AI 生成说明', body: '本站内容由 AI 生成或辅助生成，可能存在遗漏或滞后。涉及投资、医疗、法律等高风险决策时，请以权威机构和官方信息为准。' },
        { heading: '更正机制', body: '系统会在后续 SEO 审计、用户体验检测和内容质量检查中识别问题文章，并安排重写、修订或从索引候选中移除。' },
      ],
    },
  });
});

router.get('/author/ai-editorial-team', (req, res) => {
  const config = getConfig();
  renderFrontendPage(res, 'static', {
    title: `${config.site_title || '本站'} AI 编辑部`,
    pageType: 'author',
    metaDescription: `${config.site_title || '本站'} AI 编辑部负责自动选题、写作、审核和持续优化。`,
    staticPage: {
      kicker: 'Author',
      title: `${config.site_title || '本站'} AI 编辑部`,
      sections: [
        { heading: '职责', body: 'AI 编辑部由站点规划、资讯采集、写作、内容审核、配图、SEO 和数据分析等 Agent 组成，负责站点的日常自治运营。' },
        { heading: '审核流程', body: '每篇文章会经过内容完整性、栏目有效性、风格自然度和索引质量门槛检查；需要配图时还会进行图片技术和语义审核。' },
        { heading: '署名说明', body: '该署名代表本站自动化编辑系统，不代表单一自然人观点。' },
      ],
    },
  });
});

router.get(['/indexnow-key.txt', '/:key.txt'], (req, res, next) => {
  const db = require('../db/database');
  const { getOrCreateIndexNowKey } = require('../utils/search-engine-submit');
  const key = getOrCreateIndexNowKey(db);
  const requestedKey = req.params.key || key;
  if (requestedKey !== key) return next();
  res.set('Content-Type', 'text/plain');
  res.send(key);
});

// 文章详情
router.get('/article/:slug', (req, res) => {
  let slug;
  try { slug = decodeURIComponent(req.params.slug); } catch { return renderFrontendPage(res.status(404), '404', { title: '页面未找到', latest: [] }); }
  const article = getPageBySlug(slug);
  if (!article || article.status !== 'published') {
    return renderFrontendPage(res.status(404), '404', { title: '文章不存在', latest: [] });
  }
  const safeArticle = prepareArticleImageForView(article);
  const config = getConfig();
  const allArticles = getPublishedPages(10000);
  const indexability = evaluateArticleIndexability(safeArticle, { config, allArticles });

  // 获取所有已发布文章，计算上下篇和相关推荐
  const indexableArticles = filterIndexableArticles(allArticles, { config });
  const currentIndex = indexableArticles.findIndex(a => a.id === safeArticle.id);
  const prevArticle = currentIndex > 0 ? prepareArticleImageForView(indexableArticles[currentIndex - 1]) : null;
  const nextArticle = currentIndex >= 0 && currentIndex < indexableArticles.length - 1 ? prepareArticleImageForView(indexableArticles[currentIndex + 1]) : null;

  // 相关文章与同主题阅读路径：同栏目、关键词重合和阅读量综合排序
  const relations = buildArticleRelations(safeArticle, indexableArticles, {
    relatedLimit: 3,
    pathLimit: 4,
  });
  const relatedArticles = prepareArticlesForView(relations.relatedArticles);
  const topicPath = prepareArticlesForView(relations.topicPath);

  // 字数统计与阅读时间
  const plainText = (safeArticle.content_html || safeArticle.content_md || '').replace(/<[^>]*>/g, '');
  const wordCount = plainText.length;
  const readTime = Math.max(1, Math.round(wordCount / 500));

  renderFrontendPage(res, 'article', {
    title: safeArticle.seo_title || safeArticle.title,
    article: safeArticle,
    siteUrl: config.site_url || 'http://localhost:3000',
    metaDescription: safeArticle.seo_description || safeArticle.summary,
    metaKeywords: safeArticle.seo_keywords,
    metaRobots: indexability.indexable ? 'index, follow' : 'noindex, follow',
    prevArticle, nextArticle, relatedArticles, topicPath, wordCount, readTime,
    articleSources: sourceSignals(safeArticle).links,
  });
});

// Sitemap index
router.get('/sitemap.xml', (req, res) => {
  const config = getConfig();
  const xml = buildSitemapIndex({ siteUrl: config.site_url || 'http://localhost:3000' });
  res.set('Content-Type', 'application/xml');
  res.send(xml);
});

router.get('/sitemap-index.xml', (req, res) => {
  const config = getConfig();
  const xml = buildSitemapIndex({ siteUrl: config.site_url || 'http://localhost:3000' });
  res.set('Content-Type', 'application/xml');
  res.send(xml);
});

router.get('/sitemap-categories.xml', (req, res) => {
  const config = getConfig();
  const xml = buildCategorySitemap({ siteUrl: config.site_url || 'http://localhost:3000', categories: getCategories() });
  res.set('Content-Type', 'application/xml');
  res.send(xml);
});

router.get('/sitemap-articles.xml', (req, res) => {
  const config = getConfig();
  const xml = buildArticleSitemap({ siteUrl: config.site_url || 'http://localhost:3000', articles: getPublishedPages(10000), config });
  res.set('Content-Type', 'application/xml');
  res.send(xml);
});

router.get('/sitemap-images.xml', (req, res) => {
  const config = getConfig();
  const xml = buildImageSitemap({ siteUrl: config.site_url || 'http://localhost:3000', articles: getPublishedPages(10000), config });
  res.set('Content-Type', 'application/xml');
  res.send(xml);
});

// Robots.txt
router.get('/robots.txt', (req, res) => {
  const config = getConfig();
  const txt = buildRobotsTxt({ siteUrl: config.site_url || 'http://localhost:3000' });
  res.set('Content-Type', 'text/plain');
  res.send(txt);
});

// RSS
router.get('/rss.xml', (req, res) => {
  const config = getConfig();
  const siteUrl = config.site_url || 'http://localhost:3000';
  const pages = indexablePublishedPages(10000).slice(0, 20);

  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<rss version="2.0"><channel>\n';
  xml += `  <title>${escapeXml(config.site_title || 'AI 智能网站')}</title>\n`;
  xml += `  <link>${escapeXml(siteUrl)}</link>\n`;
  xml += `  <description>${escapeXml(config.site_description || '')}</description>\n`;
  xml += `  <language>${config.site_language || 'zh-CN'}</language>\n`;
  for (const page of pages) {
    xml += '  <item>\n';
    xml += `    <title>${escapeXml(page.title)}</title>\n`;
    xml += `    <link>${siteUrl}/article/${encodeSlug(page.slug)}</link>\n`;
    xml += `    <description>${escapeXml(page.summary || '')}</description>\n`;
    xml += `    <pubDate>${page.published_at ? new Date(page.published_at).toUTCString() : ''}</pubDate>\n`;
    xml += '  </item>\n';
  }
  xml += '</channel></rss>';

  res.set('Content-Type', 'application/rss+xml');
  res.send(xml);
});

module.exports = router;
