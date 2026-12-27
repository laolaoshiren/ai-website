/**
 * 对同一批文章只做一次全文质量判断。日志、访问事件不改变收录资格。
 * 所有入口共享全站去重结果，避免栏目局部判断与文章页、站点地图不一致。
 */
const { evaluateArticleIndexability, normalizeTitle } = require('./seo');

let cached = null;

function buildPublicationCatalog(pages, config) {
  const articles = [];
  const images = [];
  const bySlug = new Map();
  const byCategory = new Map();
  const byId = new Map();
  const titleOwners = new Map();
  const blocked = [];
  const counts = {};
  let withoutSources = 0;
  let metadataFallbacks = 0;
  let legacySlugs = 0;

  // 按发布时间倒序遍历。只有先通过质量检查的文章才有权占用标题。
  for (const page of pages) {
    const assessment = evaluateArticleIndexability(page, { config, duplicateTitleMap: titleOwners });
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
  return { articles, images, bySlug, byCategory, byId, titleOwners, blocked, summary };
}

function getPublicationCatalog() {
  const db = require('../db/database');
  const config = require('../config').getConfig();
  const key = JSON.stringify([
    db.getContentRevision(), config.indexing_quality_gate_enabled, config.indexing_min_words,
    config.indexing_min_fact_anchors, config.indexing_require_sources,
  ]);
  if (!cached || cached.key !== key || Date.now() >= cached.expires) {
    const catalog = buildPublicationCatalog(db.getPublishedPages(Infinity), config);
    cached = { key, catalog, expires: Date.now() + 60000 };
  }
  return cached.catalog;
}

module.exports = { getPublicationCatalog, buildPublicationCatalog };
