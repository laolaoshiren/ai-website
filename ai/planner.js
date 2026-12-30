/**
 * 规划 Agent - 网站结构规划（集成联网搜索）
 */
const { callAIForJSON } = require('./client');
const { getPlannerPrompt } = require('./prompts');
const { getCategories, getAllPages, upsertCategory, insertPage, getAnalyticsSummary, getSetting, getPageBySlug, getCategoryBySlug } = require('../db/database');
const { slugify } = require('./utils');
const { research } = require('./research');
const { searchFeedback, rankPlans } = require('../utils/search-feedback');
const { selectCategoriesForPlanning, normalizeKeywords } = require('./category-policy');
const { assertAIAgentEnabled, isAIAgentDisabledError, getAIAgentRuntimeEpoch } = require('./agent-control');

async function planStructure() {
  const operationEpoch = getAIAgentRuntimeEpoch();
  assertAIAgentEnabled({ epoch: operationEpoch });
  const existingCategories = getCategories();
  const existingArticles = getAllPages('published');
  const analyticsSummary = getAnalyticsSummary(30).filter(row => row.views > 0);
  const site = require('../config').getSiteConfig();
  const isColdStart = existingCategories.length === 0 && existingArticles.length === 0;

  // 🔍 获取最新热点新闻用于规划参考
  let latestNews = [];
  try {
    console.log('  🔍 获取最新热点资讯...');
    latestNews = (await research({ news: true, limit: 8 })).items;
    if (site.theme && latestNews.length < 5) {
      const topicNews = await research({ query: site.theme, limit: 3 });
      const seen = new Set(latestNews.map(item => item.url));
      latestNews.push(...topicNews.items.filter(item => !seen.has(item.url)));
    }
    assertAIAgentEnabled({ epoch: operationEpoch });
    console.log(`  ✅ 获取到 ${latestNews.length} 条最新资讯`);
  } catch (err) {
    if (isAIAgentDisabledError(err)) throw err;
    console.log('  ⚠️ 获取资讯跳过:', err.message);
  }

  assertAIAgentEnabled({ epoch: operationEpoch });
  const { opportunities } = searchFeedback();
  const messages = getPlannerPrompt(existingCategories, existingArticles, analyticsSummary, latestNews, opportunities);
  const { data, model, tokensUsed, provider } = await callAIForJSON(messages, {
    taskType: 'plan_structure',
    maxTokens: 4096,
  });
  assertAIAgentEnabled({ epoch: operationEpoch });

  const acceptedCategories = selectCategoriesForPlanning(existingCategories, data.categories, { isColdStart });
  for (const cat of acceptedCategories) {
    assertAIAgentEnabled({ epoch: operationEpoch });
    upsertCategory(cat.slug, cat.name, cat.description, cat.sort_order || 0, null);
  }

  // 创建内容计划（存储为 planned 状态的文章）
  let created = 0;
  if (Array.isArray(data.content_plan)) {
    // 构建已有标题前缀索引（用于去重）
    const existingTitlePrefixes = new Set();
    getAllPages().forEach(a => {
      const prefix = (a.title || '').replace(/[\s\-—：:，,。.!！?？]/g, '').slice(0, 12).toLowerCase();
      if (prefix) existingTitlePrefixes.add(prefix);
    });

    for (const plan of rankPlans(data.content_plan, opportunities)) {
      if (created >= 5) break; // 每次规划最多 5 篇
      if (typeof plan?.title !== 'string' || !plan.title.trim()) continue;

      const slug = slugify(plan.title);
      const existing = getPageBySlug(slug);
      if (existing) continue;

      // 标题相似度去重：检查前12字是否重复
      const titlePrefix = (plan.title || '').replace(/[\s\-—：:，,。.!！?？]/g, '').slice(0, 12).toLowerCase();
      if (existingTitlePrefixes.has(titlePrefix)) continue;

      const categories = getCategories();
      const category = getCategoryBySlug(plan.category_slug) || (categories.length === 1 && categories[0]);
      if (!category) continue;

      assertAIAgentEnabled({ epoch: operationEpoch });
      insertPage({
        slug,
        title: plan.title,
        category_id: category.id,
        summary: plan.summary || '',
        content_md: '',
        content_html: '',
        status: 'planned',
        seo_keywords: normalizeKeywords(plan.keywords),
      });
      existingTitlePrefixes.add(titlePrefix);
      created++;
    }
  }

  require('./article-maintenance').suggestUpdates(data.update_suggestions, 'planner');

  // 保存策略说明
  if (data.strategy_notes) {
    assertAIAgentEnabled({ epoch: operationEpoch });
    const { setSetting } = require('../db/database');
    setSetting('last_strategy_notes', data.strategy_notes);
  }

  return { categories: acceptedCategories.length, articles: created, model, tokensUsed, provider };
}

module.exports = { planStructure };
