/**
 * 分析 Agent - 流量分析 + 策略调整
 */
const { callAIForJSON } = require('./client');
const { getAnalyzerPrompt } = require('./prompts');
const { getAnalyticsSummary, getCategories, getAllPages, getPageBySlug, getCategoryBySlug, insertPage } = require('../db/database');
const { slugify } = require('./utils');
const { normalizeKeywords } = require('./category-policy');
const { getPublicationCatalog } = require('../utils/publication');
const { assertAIAgentEnabled, getAIAgentRuntimeEpoch } = require('./agent-control');

async function analyzeAndAdapt() {
  const operationEpoch = getAIAgentRuntimeEpoch();
  assertAIAgentEnabled({ epoch: operationEpoch });
  const catalog = getPublicationCatalog();
  const analyticsSummary = getAnalyticsSummary(30).filter(row => row.views && catalog.bySlug.has(row.slug));
  if (!analyticsSummary.length) return { skipped: true, insights: 0, actions: [] };
  const categories = getCategories();
  const recentArticles = catalog.articles.slice(0, 20);

  const messages = getAnalyzerPrompt(analyticsSummary, categories, recentArticles);
  const { data, model, tokensUsed, provider } = await callAIForJSON(messages, {
    taskType: 'analyze',
    maxTokens: 4096,
  });
  assertAIAgentEnabled({ epoch: operationEpoch });

  const actions = [];

  // 执行内容空白填补
  const available = Math.min(3, 10 - getAllPages('planned').length);
  if (Array.isArray(data.content_gaps)) {
    for (const gap of data.content_gaps) {
      if (actions.length >= available) break;
      if (typeof gap?.topic !== 'string' || !gap.topic.trim()) continue;
      const slug = slugify(gap.topic);
      const existing = getPageBySlug(slug);
      if (existing) continue;

      const category = getCategoryBySlug(gap.category_slug);
      if (!category) continue;

      assertAIAgentEnabled({ epoch: operationEpoch });
      insertPage({
        slug,
        title: gap.topic,
        category_id: category.id,
        summary: gap.reason || '',
        status: 'planned',
        seo_keywords: normalizeKeywords(gap.keywords),
      });
      actions.push(`添加新计划: ${gap.topic}`);
    }
  }

  const queued = require('./article-maintenance').suggestUpdates(data.optimization_suggestions, 'analyzer');
  if (queued) actions.push(`已安排复核 ${queued} 篇旧文`);

  return { insights: data.insights?.length || 0, actions, model, tokensUsed, provider };
}

module.exports = { analyzeAndAdapt };
