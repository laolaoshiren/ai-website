const DEFAULT_INDEXING_MIN_WORDS = 800;
const DEFAULT_INDEXING_MIN_FACT_ANCHORS = 2;
const PLACEHOLDER_SLUG_RE = /^p-[a-z0-9]{4,}$/i;

function normalizeSiteUrl(siteUrl = '') {
  const value = String(siteUrl || '').trim().replace(/\/+$/, '');
  return value || 'http://localhost:3000';
}

function encodeSlug(slug) {
  return String(slug || '').split('/').map(part => {
    if (/[^\x00-\x7F]/.test(part)) return encodeURIComponent(part);
    return encodeURIComponent(part).replace(/%2D/gi, '-');
  }).join('/');
}

function absoluteUrl(siteUrl, pathname = '') {
  const base = normalizeSiteUrl(siteUrl);
  const path = String(pathname || '/');
  if (/^https?:\/\//i.test(path)) return path;
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

function articlePath(article = {}) {
  return `/article/${encodeSlug(article.slug || '')}`;
}

function articleUrl(siteUrl, article = {}) {
  return absoluteUrl(siteUrl, articlePath(article));
}

function categoryPath(category = {}) {
  return `/category/${encodeSlug(category.slug || '')}`;
}

function categoryUrl(siteUrl, category = {}) {
  return absoluteUrl(siteUrl, categoryPath(category));
}

function escapeXml(value = '') {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function stripHtml(value = '') {
  return String(value || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[`*_>#|~-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function articleText(article = {}) {
  return stripHtml(article.content_html || article.content_md || '');
}

function normalizeTitle(title = '') {
  return String(title || '')
    .toLowerCase()
    .replace(/[\s\-_—:：,，.。!！?？'"“”‘’()[\]【】<>《》/\\|]+/g, '')
    .trim();
}

function parsePositiveInt(value, fallback, min = 0, max = 100000) {
  const num = parseInt(value, 10);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function sourceSignals(article = {}) {
  const links = new Set();
  const add = value => {
    const text = String(value || '').trim();
    if (/^https?:\/\//i.test(text)) links.add(text);
  };

  ['source_url', 'source', 'reference_url'].forEach(key => add(article[key]));
  ['source_urls', 'reference_urls', 'references', 'citations'].forEach(key => {
    const raw = article[key];
    if (!raw) return;
    if (Array.isArray(raw)) raw.forEach(item => add(typeof item === 'string' ? item : item?.url));
    else if (typeof raw === 'string' && raw.trim().startsWith('[')) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) parsed.forEach(item => add(typeof item === 'string' ? item : item?.url));
      } catch {}
    } else {
      String(raw).split(/[\n,]+/).forEach(add);
    }
  });

  const html = String(article.content_html || '');
  for (const match of html.matchAll(/<a\b[^>]*href=["']([^"']+)["']/gi)) add(match[1]);
  return { count: links.size, links: Array.from(links) };
}

function factAnchorCount(article = {}, text = articleText(article)) {
  const patterns = [
    /(?:19|20)\d{2}(?:[-./年]\d{1,2})?(?:[-./月]\d{1,2}日?)?/g,
    /\d+(?:\.\d+)?\s*(?:%|％|GB|TB|PB|P|W|KW|MW|GW|ms|秒|分钟|小时|天|年|月|日|个|家|款|次|倍|万|亿|元|美元|人民币)/gi,
    /\b[A-Z][A-Za-z0-9.+-]{2,}\b/g,
    /(?:法案|报告|白皮书|财报|大会|发布会|实验室|委员会|研究院|工信部|欧盟|央视|大学|公司)/g,
  ];
  const anchors = new Set();
  patterns.forEach(pattern => {
    for (const match of text.match(pattern) || []) anchors.add(match);
  });
  return anchors.size;
}

function buildDuplicateTitleMap(articles = []) {
  const map = new Map();
  articles
    .slice()
    .sort((a, b) => String(b.published_at || b.created_at || '').localeCompare(String(a.published_at || a.created_at || '')))
    .forEach(article => {
      const key = normalizeTitle(article.title);
      if (!key) return;
      if (!map.has(key)) map.set(key, article.id || article.slug);
    });
  return map;
}

function evaluateArticleIndexability(article = {}, options = {}) {
  const config = options.config || {};
  const qualityGateEnabled = String(config.indexing_quality_gate_enabled ?? '1') !== '0';
  const minWords = parsePositiveInt(config.indexing_min_words, DEFAULT_INDEXING_MIN_WORDS, 200, 5000);
  const minFactAnchors = parsePositiveInt(config.indexing_min_fact_anchors, DEFAULT_INDEXING_MIN_FACT_ANCHORS, 0, 20);
  const requireSources = String(config.indexing_require_sources || '0') === '1';
  const duplicateTitleMap = options.duplicateTitleMap || buildDuplicateTitleMap(options.allArticles || []);
  const reasons = [];
  const warnings = [];
  const text = options.metrics ? null : articleText(article);
  const wordCount = options.metrics?.length ?? text.length;
  const source = sourceSignals(article);
  const anchors = options.metrics?.anchors ?? factAnchorCount(article, text);
  const titleKey = normalizeTitle(article.title);
  const canonicalTitleOwner = titleKey ? duplicateTitleMap.get(titleKey) : null;

  if (article.status !== 'published') reasons.push('not_published');
  if (!article.slug || /[/?#\s]/.test(article.slug) || /^(\.|\.\.)$/.test(article.slug)) reasons.push('weak_slug');
  else if (PLACEHOLDER_SLUG_RE.test(article.slug) || String(article.slug).length < 8) warnings.push('short_slug');
  if (article.style_status === 'blocked') reasons.push('style_blocked');
  if (!article.title || String(article.title).trim().length < 8) reasons.push('weak_title');
  if (qualityGateEnabled) {
    if (wordCount < minWords) reasons.push('thin_content');
    if (!article.seo_title || !article.seo_description) warnings.push('metadata_from_content');
    if (!article.summary || String(article.summary).trim().length < 40) reasons.push('weak_summary');
    if (anchors < minFactAnchors) reasons.push('missing_fact_anchors');
    if (canonicalTitleOwner && canonicalTitleOwner !== (article.id || article.slug)) reasons.push('duplicate_title');
    if (source.count === 0) {
      if (requireSources) reasons.push('missing_sources');
      else warnings.push('missing_sources');
    }
  }

  return {
    indexable: reasons.length === 0,
    reasons,
    warnings,
    wordCount,
    factAnchors: anchors,
    sourceCount: source.count,
    score: Math.max(0, 100 - reasons.length * 18 - warnings.length * 4),
  };
}

function filterIndexableArticles(articles = [], options = {}) {
  const duplicateTitleMap = buildDuplicateTitleMap(articles);
  return articles.filter(article => evaluateArticleIndexability(article, { ...options, duplicateTitleMap }).indexable);
}

function localDate(value = '') {
  return String(value || '').split(' ')[0] || '';
}

const SITEMAP_PAGE_SIZE = 5000;

function buildSitemapIndex({ siteUrl, articleCount = 1, imageCount = 1 }) {
  const base = normalizeSiteUrl(siteUrl);
  const sitemaps = ['sitemap-categories.xml'];
  for (const [kind, count] of [['articles', articleCount], ['images', imageCount]]) {
    for (let i = 0; i < count; i += SITEMAP_PAGE_SIZE) {
      sitemaps.push(`sitemap-${kind}${i ? '-' + (1 + i / SITEMAP_PAGE_SIZE) : ''}.xml`);
    }
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...sitemaps.map(name => `  <sitemap><loc>${escapeXml(`${base}/${name}`)}</loc></sitemap>`),
    '</sitemapindex>',
  ].join('\n');
}

function buildCategorySitemap({ siteUrl, categories = [] }) {
  const base = normalizeSiteUrl(siteUrl);
  const rows = [
    `  <url><loc>${escapeXml(`${base}/`)}</loc><changefreq>daily</changefreq><priority>1.0</priority></url>`,
    `  <url><loc>${escapeXml(`${base}/archive`)}</loc><changefreq>daily</changefreq><priority>0.7</priority></url>`,
    `  <url><loc>${escapeXml(`${base}/about`)}</loc><changefreq>monthly</changefreq><priority>0.5</priority></url>`,
    `  <url><loc>${escapeXml(`${base}/editorial-policy`)}</loc><changefreq>monthly</changefreq><priority>0.5</priority></url>`,
    `  <url><loc>${escapeXml(`${base}/author/ai-editorial-team`)}</loc><changefreq>monthly</changefreq><priority>0.5</priority></url>`,
    ...categories.map(cat => `  <url><loc>${escapeXml(categoryUrl(base, cat))}</loc><changefreq>daily</changefreq><priority>0.8</priority></url>`),
  ];
  return ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">', ...rows, '</urlset>'].join('\n');
}

function buildArticleSitemap({ siteUrl, articles = [], config = {}, eligible }) {
  const rows = (eligible || filterIndexableArticles(articles, { config })).map(article => {
    const lastmod = localDate(article.updated_at || article.published_at);
    return `  <url><loc>${escapeXml(articleUrl(siteUrl, article))}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}<changefreq>weekly</changefreq><priority>${article.featured ? '0.9' : '0.6'}</priority></url>`;
  });
  return ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">', ...rows, '</urlset>'].join('\n');
}

function buildImageSitemap({ siteUrl, articles = [], config = {}, eligible }) {
  const rows = (eligible || filterIndexableArticles(articles, { config }))
    .filter(article => article.image_review_status === 'pass' && (article.cover_image || article.cover_thumbnail))
    .map(article => {
      const image = absoluteUrl(siteUrl, article.cover_image || article.cover_thumbnail);
      return [
        '  <url>',
        `    <loc>${escapeXml(articleUrl(siteUrl, article))}</loc>`,
        '    <image:image>',
        `      <image:loc>${escapeXml(image)}</image:loc>`,
        '    </image:image>',
        '  </url>',
      ].join('\n');
    });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">',
    ...rows,
    '</urlset>',
  ].join('\n');
}

function buildRobotsTxt({ siteUrl }) {
  const base = normalizeSiteUrl(siteUrl);
  return `User-agent: *\nAllow: /\nDisallow: /admin/\nDisallow: /api/\n\nSitemap: ${base}/sitemap.xml\n`;
}

function imageForArticle(siteUrl, article = {}) {
  if (article.image_review_status === 'pass' && (article.cover_image || article.cover_thumbnail)) {
    return absoluteUrl(siteUrl, article.cover_image || article.cover_thumbnail);
  }
  return absoluteUrl(siteUrl, '/favicon.svg');
}

function buildBreadcrumbItems({ siteUrl, pageType, article, category, title, canonicalUrl }) {
  const items = [{ '@type': 'ListItem', position: 1, name: '首页', item: absoluteUrl(siteUrl, '/') }];
  if (pageType === 'article' && article) {
    if (article.category_name && article.category_slug) {
      items.push({ '@type': 'ListItem', position: items.length + 1, name: article.category_name, item: absoluteUrl(siteUrl, `/category/${encodeSlug(article.category_slug)}`) });
    }
    items.push({ '@type': 'ListItem', position: items.length + 1, name: article.title || title, item: articleUrl(siteUrl, article) });
  } else if (pageType === 'category' && category) {
    items.push({ '@type': 'ListItem', position: 2, name: category.name, item: categoryUrl(siteUrl, category) });
  } else if (title) {
    items.push({ '@type': 'ListItem', position: 2, name: title, item: canonicalUrl || absoluteUrl(siteUrl, '') });
  }
  return items;
}

function publicationTime(value) {
  if (!value) return undefined;
  const time = String(value).trim().replace(' ', 'T');
  return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(time) ? time + '+08:00' : time;
}

function buildJsonLd({ siteUrl, siteTitle, siteDescription, pageType = 'webpage', title, description, article, category, canonicalUrl }) {
  const base = normalizeSiteUrl(siteUrl);
  const graph = [
    {
      '@type': 'Organization',
      '@id': `${base}/#organization`,
      name: siteTitle,
      url: base,
      logo: absoluteUrl(base, '/favicon.svg'),
    },
    {
      '@type': 'WebSite',
      '@id': `${base}/#website`,
      url: base,
      name: siteTitle,
      description: siteDescription || '',
      publisher: { '@id': `${base}/#organization` },
      potentialAction: {
        '@type': 'SearchAction',
        target: `${base}/search?q={search_term_string}`,
        'query-input': 'required name=search_term_string',
      },
    },
    {
      '@type': 'BreadcrumbList',
      '@id': `${canonicalUrl}#breadcrumb`,
      itemListElement: buildBreadcrumbItems({ siteUrl: base, pageType, article, category, title, canonicalUrl }),
    },
  ];

  if (pageType === 'article' && article) {
    graph.push({
      '@type': 'Article',
      '@id': `${canonicalUrl}#article`,
      headline: article.seo_title || article.title || title,
      description: article.seo_description || article.summary || description || '',
      image: article.image_review_status === 'pass' && (article.cover_image || article.cover_thumbnail)
        ? [imageForArticle(base, article)] : undefined,
      datePublished: publicationTime(article.published_at),
      dateModified: publicationTime(article.updated_at),
      author: { '@type': 'Organization', name: `${siteTitle} AI 编辑部`, url: absoluteUrl(base, '/author/ai-editorial-team') },
      publisher: { '@id': `${base}/#organization` },
      mainEntityOfPage: canonicalUrl,
      keywords: article.seo_keywords || undefined,
      articleSection: article.category_name || undefined,
      wordCount: articleText(article).length || undefined,
    });
  } else {
    graph.push({
      '@type': 'WebPage',
      '@id': `${canonicalUrl}#webpage`,
      url: canonicalUrl,
      name: title || siteTitle,
      description: description || siteDescription || '',
      isPartOf: { '@id': `${base}/#website` },
      breadcrumb: { '@id': `${canonicalUrl}#breadcrumb` },
    });
  }

  return JSON.stringify(
    { '@context': 'https://schema.org', '@graph': graph },
    (key, value) => value === undefined ? undefined : value,
  ).replace(/[<>&\u2028\u2029]/g, character => ({
    '<': '\\u003c',
    '>': '\\u003e',
    '&': '\\u0026',
    '\u2028': '\\u2028',
    '\u2029': '\\u2029',
  })[character]);
}

function buildSeoMeta(input = {}) {
  const siteUrl = normalizeSiteUrl(input.siteUrl);
  const siteTitle = input.siteTitle || 'AI 智能网站';
  const title = input.title || siteTitle;
  const description = input.description || input.siteDescription || '';
  const canonicalUrl = input.canonicalUrl || absoluteUrl(siteUrl, input.currentPath || '/');
  const pageType = input.pageType || (input.article ? 'article' : 'webpage');
  const image = input.ogImage || (input.article ? imageForArticle(siteUrl, input.article) : absoluteUrl(siteUrl, '/favicon.svg'));
  const robots = input.robots || 'index, follow';

  return {
    title: title && title !== siteTitle ? `${title} · ${siteTitle}` : siteTitle,
    rawTitle: title,
    description,
    keywords: input.keywords || '',
    robots,
    canonicalUrl,
    ogType: pageType === 'article' ? 'article' : 'website',
    ogTitle: title,
    ogDescription: description,
    ogImage: image,
    jsonLd: buildJsonLd({
      siteUrl,
      siteTitle,
      siteDescription: input.siteDescription || '',
      pageType,
      title,
      description,
      article: input.article,
      category: input.category,
      canonicalUrl,
    }),
  };
}

module.exports = {
  SITEMAP_PAGE_SIZE,
  publicationTime,
  buildDuplicateTitleMap,
  normalizeTitle,
  normalizeSiteUrl,
  encodeSlug,
  absoluteUrl,
  articlePath,
  articleUrl,
  categoryUrl,
  escapeXml,
  stripHtml,
  articleText,
  sourceSignals,
  factAnchorCount,
  evaluateArticleIndexability,
  filterIndexableArticles,
  buildSitemapIndex,
  buildCategorySitemap,
  buildArticleSitemap,
  buildImageSitemap,
  buildRobotsTxt,
  buildSeoMeta,
};
