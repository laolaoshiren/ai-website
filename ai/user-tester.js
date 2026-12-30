// 服务器渲染和留存事件是可观测证据。模型仅从样本中选择值得进一步复核的文章。
const db = require('../db/database');
const { getUserTesterPrompt } = require('./prompts');
const { getPublicationCatalog } = require('../utils/publication');
const { auditTheme, describeAudit } = require('../routes/theme-audit');
const { withAgentLogContext } = require('./agent-log-context');
const { assertAIAgentEnabled, getAIAgentRuntimeEpoch } = require('./agent-control');

async function runUserTester() {
  const epoch = getAIAgentRuntimeEpoch();
  const check = () => assertAIAgentEnabled({ epoch });
  check();
  const rendered = await auditTheme(db.getSetting('frontend_theme'), check);
  check();
  db.logAgent('user_tester', '页面渲染', rendered.issues.length ? 'failed' : 'success', describeAudit(rendered));
  const { bySlug } = getPublicationCatalog();
  const samples = db.getAnalyticsSummary(30).filter(row =>
    bySlug.has(row.slug) && row.views >= 10 && row.time_samples >= 5 && row.scroll_samples >= 5);
  const candidates = samples.filter(row => row.avg_time < 30 && row.avg_scroll < 45).slice(0, 12);
  const outcome = { rendered: rendered.passed, issues: rendered.issues.length, samples: samples.length, queued: 0 };
  if (!candidates.length) {
    db.logAgent('user_tester', '阅读观察', 'success', samples.length ? '暂无同时满足低停留和低阅读深度的样本' : '有效阅读样本不足，跳过模型分析');
    return outcome;
  }
  const messages = getUserTesterPrompt(candidates.map(row => ({
    ...row, summary: String(bySlug.get(row.slug).summary || '').slice(0, 120),
  })), rendered);
  const id = db.logAgent('user_tester', '阅读观察', 'running', '分析 ' + candidates.length + ' 篇阅读样本');
  const result = await withAgentLogContext(id, () => require('./client').callAIForJSON(messages, {
    taskType: 'user_test', maxTokens: 1800, temperature: 0.2,
  }));
  check();
  const selected = new Set(candidates.map(row => row.slug));
  const rows = Array.isArray(result.data?.review) ? result.data.review.filter(row => selected.has(row?.page_slug)) : [];
  const queued = require('./article-maintenance').suggestUpdates(rows, 'user_tester');
  const { model, tokensUsed, provider } = result;
  db.logAgent('user_tester', '阅读观察', 'success', '评估 ' + candidates.length + ' 篇，加入复核 ' + queued + ' 篇', { model, provider });
  return { ...outcome, queued, model, tokensUsed, provider };
}

module.exports = { runUserTester };
