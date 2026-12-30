/**
 * 对同一批文章只做一次全文质量判断。日志、访问事件不改变收录资格。
 * 所有入口共享全站去重结果，避免栏目局部判断与文章页、站点地图不一致。
 */
const { createHash } = require('node:crypto');
const { evaluateArticleIndexability, normalizeTitle, articleText, sourceSignals, factAnchorCount } = require('./seo');
const { auditEvidence, savedSources, evidenceSignature } = require('./evidence');
const { normalizeSource } = require('../ai/research');

const REASONS = {
  weak_slug: '网址格式异常', weak_title: '标题信息不足', thin_content: '正文过短',
  weak_summary: '摘要不足', missing_fact_anchors: '缺少具体事实', missing_sources: '缺少来源',
  duplicate_title: '与其他文章重名', duplicate_slug: '网址重复', invalid_category: '栏目无效',
  style_blocked: '写作质检未通过', duplicate_body: '正文与已发布文章重复',
  missing_news_source: '时效性报道缺少可核对的资料',
  unsupported_claim: '关键陈述缺少对应的来源片段',
  evidence_changed: '正文或资料已变更，需要重新核对',
  unknown_reference: '正文引用了采集清单外的资料',
};

function bodyFingerprint(page, text = articleText(page)) {
  return createHash('sha256').update(text.replace(/\s+/g, '')).digest('hex');
}

// 日志、浏览量或单篇文章更新后，未改动的正文无需重新去标签、统计事实和计算指纹。
function bodyMetrics(page, previous) {
  const body = page.content_html || page.content_md || '';
  if (previous?.body === body) return previous;
  const text = articleText(page);
  return { body, length: text.length, anchors: factAnchorCount(page, text), fingerprint: bodyFingerprint(page, text) };
}

function collectArticleSources(items = []) {
  const sources = new Map();
  for (const item of items) {
    const source = normalizeSource(item);
    if (!source || sources.has(source.url)) continue;
    if (!source.snippet) delete source.snippet;
    if (Number.isFinite(item.fetched)) source.fetched = item.fetched;
    sources.set(source.url, source);
    if (sources.size === 8) break;
  }
  return [...sources.values()];
}

function checkPublication(page, { generated = false, sources = savedSources(page) } = {}) {
  const catalog = getPublicationCatalog();
  const config = require('../config').getConfig();
  const { reasons } = evaluateArticleIndexability({ ...page, status: 'published' }, {
    config, duplicateTitleMap: catalog.titleOwners,
  });
  const owner = catalog.bodyOwners.get(bodyFingerprint(page));
  if (owner && owner !== page.id) reasons.push('duplicate_body');
  const timeSensitive = /今日|今天|昨日|刚刚|本周|本月|最新|宣布|发布|上线|降价|涨价|融资|财报|收购|\d+\s*(?:[%％]|亿元|万美元)/;
  if (generated || page.fact_check || page.ai_model) {
    const known = new Set(sources.map(item => normalizeSource(item)?.url).filter(Boolean));
    const foreign = sourceSignals({ content_html: page.content_html }).links.some(url => {
      try { if (new URL(url).origin === new URL(config.site_url).origin) return false; } catch {}
      return !known.has(normalizeSource({ url, title: 'link' })?.url);
    });
    if (foreign) reasons.push('unknown_reference');
    if (!sources.some(item => normalizeSource(item)?.snippet) && timeSensitive.test([page.title, page.summary, articleText(page)].join(' '))) {
      reasons.push('missing_news_source');
    }
    if (auditEvidence(page, sources).status === 'unsupported') reasons.push('unsupported_claim');
  }
  return reasons;
}

let cached = null;

function buildPublicationCatalog(pages, config, priorMetrics) {
  const articles = [];
  const images = [];
  const bySlug = new Map();
  const byCategory = new Map();
  const byId = new Map();
  const titleOwners = new Map();
  const bodyOwners = new Map();
  const measurements = new Map();
  const positions = new Map();
  const searchIndex = [];
  const blocked = [];
  const counts = {};
  let withoutSources = 0;
  let metadataFallbacks = 0;
  let legacySlugs = 0;

  // 按发布时间倒序遍历。只有先通过质量检查的文章才有权占用标题。
  for (const page of pages) {
    const metrics = bodyMetrics(page, priorMetrics?.get(page.id));
    measurements.set(page.id, metrics);
    const assessment = evaluateArticleIndexability(page, { config, duplicateTitleMap: titleOwners, metrics });
    if (page.fact_check?.status === 'unsupported') assessment.reasons.push('unsupported_claim');
    else if (page.fact_check && page.fact_check.signature !== evidenceSignature(page)) assessment.reasons.push('evidence_changed');
    if (bySlug.has(page.slug)) assessment.reasons.push('duplicate_slug');
    if (!page.category_id || !page.category_slug) assessment.reasons.push('invalid_category');
    assessment.indexable = assessment.reasons.length === 0;
    byId.set(page.id, assessment);
    if (!assessment.indexable) {
      for (const reason of assessment.reasons) counts[reason] = (counts[reason] || 0) + 1;
      blocked.push({ id: page.id, title: page.title, reasons: assessment.reasons });
      continue;
    }

    if (!assessment.sourceCount) withoutSources++;
    if (assessment.warnings.includes('short_slug')) legacySlugs++;
    if (assessment.warnings.includes('metadata_from_content')) metadataFallbacks++;
    titleOwners.set(normalizeTitle(page.title), page.id || page.slug);
    bodyOwners.set(metrics.fingerprint, page.id);
    positions.set(page.id, articles.length);
    searchIndex.push([page.title, page.summary, page.seo_keywords, page.category_name].join('\n').normalize('NFKC').toLowerCase());
    bySlug.set(page.slug, page);
    if (!byCategory.has(page.category_id)) byCategory.set(page.category_id, []);
    byCategory.get(page.category_id).push(page);
    articles.push(page);
    if (page.image_review_status === 'pass' && (page.cover_image || page.cover_thumbnail)) images.push(page);
  }
  const summary = {
    published: pages.length, eligible: articles.length, blocked: blocked.length,
    images: images.length, counts, withoutSources, metadataFallbacks, legacySlugs,
  };
  return { articles, images, bySlug, byCategory, byId, titleOwners, bodyOwners, blocked, summary, positions, measurements, searchIndex };
}

function getPublicationCatalog() {
  const db = require('../db/database');
  const config = require('../config').getConfig();
  const key = JSON.stringify([
    db.getContentRevision(), config.indexing_quality_gate_enabled, config.indexing_min_words,
    config.indexing_min_fact_anchors, config.indexing_require_sources,
  ]);
  if (!cached || cached.key !== key || Date.now() >= cached.expires) {
    const catalog = buildPublicationCatalog(db.getPublishedPages(Infinity), config, cached?.catalog.measurements);
    cached = { key, catalog, expires: Date.now() + 60000 };
  }
  return cached.catalog;
}

module.exports = { getPublicationCatalog, buildPublicationCatalog, checkPublication, collectArticleSources, REASONS };
