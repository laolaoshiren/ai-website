const { createHash, randomUUID } = require('node:crypto');

const ARTICLE_FIELDS = [
  'title', 'summary', 'content_md', 'content_html', 'seo_title', 'seo_description', 'seo_keywords',
  'schema_json', 'source_urls', 'fact_check', 'ai_mode', 'ai_model', 'ai_provider', 'ai_tokens_used',
  'ai_moa_candidates', 'ai_moa_failed_candidates', 'ai_moa_error', 'style_score', 'style_status',
  'style_issues', 'style_metrics', 'style_rewrite_attempts', 'style_checked_at',
  'reviewer_provider', 'reviewer_model', 'reviewer_reason', 'reviewer_creator_score', 'reviewer_score',
  'revised_at', 'revision_note',
];

function editorialFields(page) {
  return Object.fromEntries(ARTICLE_FIELDS.map(key => [key, page[key] ?? null]));
}

function versionOf(page) {
  return createHash('sha256').update(JSON.stringify([
    page.id, page.slug, page.category_id, page.status, page.updated_at, page.featured, page.published_at,
    editorialFields(page),
  ])).digest('hex');
}

function captureRevision(page, updates, reason = '编辑保存') {
  if (page.status !== 'published' || !ARTICLE_FIELDS.some(key => key in updates && (page[key] ?? null) !== (updates[key] ?? null))) return false;
  const snapshot = structuredClone(editorialFields(page));
  require('../db/database').saveRecords('revisions', [{
    key: randomUUID(), articleId: page.id, at: Date.now(), reason, snapshot,
  }]);
  return true;
}

function historyFor(id) {
  return require('../db/database').getDb().revisions.filter(row => row.articleId === id);
}

function restoreRevision(id, key, version) {
  const db = require('../db/database');
  const current = db.getPageById(id);
  if (!current || current.status !== 'published' || !db.getCategoryById(current.category_id)) throw new Error('原文章或栏目不存在，或文章已下线');
  if (versionOf(current) !== version) throw new Error('文章已变更，请重新查看版本');
  const record = historyFor(id).find(row => row.key === key);
  if (!record) throw new Error('该版本不存在或已过期');
  const changes = structuredClone(editorialFields(record.snapshot));
  const candidate = { ...current, ...changes };
  const { checkPublication, REASONS } = require('./publication');
  const reasons = checkPublication(candidate);
  if (reasons.length) throw new Error('当前标准未通过，已保留现稿。' + reasons.map(code => REASONS[code] || code).join('、'));
  if (candidate.fact_check) changes.fact_check = require('./evidence').auditEvidence(candidate);
  changes.revised_at = new Date().toISOString();
  changes.revision_note = '恢复历史版本';
  db.updatePage(id, changes, { reason: '恢复前自动保存' });
  const restored = db.getPageById(id);
  db.logAgent('editor', '恢复历史版本', 'success', restored.title);
  try { require('./search-engine-submit').queueArticleIndexSubmission(restored, { reason: 'restore_revision', force: true }); }
  catch { db.logAgent('seo_expert', '搜索引擎推送', 'failed', '已恢复文章，重新通知暂未入队'); }
  return restored;
}

module.exports = { versionOf, captureRevision, historyFor, restoreRevision };
