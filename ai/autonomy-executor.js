const { randomUUID } = require('node:crypto');
const db = require('../db/database');
const { buildAutonomySnapshot, planAutonomyActions } = require('./autonomy-director');
const { assertAIAgentEnabled, getAIAgentRuntimeEpoch, isAIAgentAutomationEnabled, isAIAgentDisabledError } = require('./agent-control');

const HOUR = 3600000;
const INTERVALS = {
  article_quality: 2, article_refresh: 1, content_supply: 12,
  provider_health: 6, json_reliability: 6, retention: 24,
};
let running = false;

function scheduled(type) {
  return db.getSchedules().some(task => task.task_type === type && task.enabled);
}

function strictJsonMode(now = Date.now()) {
  try {
    return db.getDb().decisions.some(row => row.type === 'json_reliability' && row.state === 'applied' && row.nextAt > now);
  } catch { return false; }
}

function currentPlan(now = Date.now()) {
  const data = db.getDb();
  const snapshot = buildAutonomySnapshot(data, now);
  const history = data.decisions;
  const ready = type => !history.some(row => row.type === type && row.nextAt > now);
  const candidates = planAutonomyActions(snapshot);
  const date = new Date(now).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' });
  const retry = data.pages.find(row => row.status === 'planned' && (!row.next_retry_at || row.next_retry_at <= date) &&
    /style_check_failed|content_quality_repair|publication_gate/.test(row.last_error || ''));
  const refresh = require('./article-maintenance').maintenanceQueue({ now });
  if (refresh.length) {
    const item = refresh[0];
    candidates.push({
      type: 'article_refresh', taskType: 'heartbeat', priority: 78, articleId: item.articleId,
      title: '复核旧文 · ' + item.title, reason: item.reason,
    });
  }
  const actions = candidates.filter(action => {
    if (!Object.hasOwn(INTERVALS, action.type) || !ready(action.type)) return false;
    if (action.taskType !== 'heartbeat' && !scheduled(action.taskType)) return false;
    if (action.type === 'article_quality') {
      if (!retry) return false;
      action.articleId = retry.id;
    }
    if (action.type === 'provider_health') {
      const unhealthy = new Set(snapshot.unhealthyProviders.map(item => item.id));
      const providers = db.getConfiguredAIProviders();
      if (!providers.some(p => !unhealthy.has(p.id) && !(p.cooldown_until_ts > now))) return false;
      action.ids = providers.filter(p => unhealthy.has(p.id) && !(p.cooldown_until_ts > now)).map(p => p.id);
      if (!action.ids.length) return false;
    }
    if (action.type === 'retention' && snapshot.pageviews < 20) return false;
    return true;
  }).sort((a, b) => b.priority - a.priority);
  return { snapshot, actions, history: history.slice(0, 12), pendingReviews: refresh.length, scheduled: scheduled('heartbeat') };
}

// 决策只来自本地规则。每轮最多一项，执行中的租约和冷却时间随站点数据持久化。
async function executeAutonomy({ now = Date.now(), automatic = true, rewrite } = {}) {
  const epoch = getAIAgentRuntimeEpoch();
  const allowed = () => {
    assertAIAgentEnabled({ epoch });
    return !db.isRebuilding() && (!automatic || (isAIAgentAutomationEnabled() && scheduled('heartbeat')));
  };
  if (!allowed()) return { state: 'cancelled' };
  if (running) return { state: 'busy' };
  const task = currentPlan(now).actions[0];
  if (!task) return { state: 'idle' };
  const { type, title, articleId } = task;
  const event = { key: randomUUID(), at: now, type, title, articleId, state: 'running', nextAt: now + HOUR };
  running = true;
  try {
    db.saveRecords('decisions', [event]);
    let state = 'applied', detail = '';
    switch (type) {
      case 'article_quality': {
        if (typeof rewrite !== 'function') throw new Error('缺少写作执行器');
        const result = await rewrite(articleId);
        state = result?.published ? 'applied' : 'deferred';
        detail = result?.published ? '修订稿已发布' : '未发布，等待下次重试';
        break;
      }
      case 'article_refresh': {
        const result = await require('./agent-log-context').withUsageContext({ articleId, taskType: type },
          () => require('./article-maintenance').maintainArticle({ articleId, automatic, now }));
        state = result.state === 'updated' ? 'applied' : result.state;
        detail = result.detail || '未替换原文';
        break;
      }
      case 'content_supply': {
        const result = await require('./planner').planStructure();
        detail = '新增 ' + result.articles + ' 篇计划';
        if (!result.articles) state = 'deferred';
        break;
      }
      case 'retention': {
        const { auditTheme, describeAudit } = require('../routes/theme-audit');
        const report = await auditTheme(db.getSetting('frontend_theme'), () => assertAIAgentEnabled({ epoch }));
        if (report.issues.length) state = 'failed';
        detail = describeAudit(report);
        break;
      }
      case 'provider_health':
        for (const id of task.ids) {
          db.updateAIProvider(id, { cooldown_until_ts: now + HOUR / 2, cooldown_reason: 'high_error_rate',
            cooldown_until: new Date(now + HOUR / 2).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }) });
        }
        detail = task.ids.length + ' 个异常提供商降权 30 分钟，保留故障转移';
        break;
      case 'json_reliability':
        detail = '接下来 6 小时降低结构化输出温度并暂停多模型合成';
        break;
      default: throw new Error('未支持的自主动作');
    }
    if (!allowed()) return { state: 'cancelled' };
    const result = { ...event, state, detail, nextAt: now + INTERVALS[type] * HOUR };
    db.saveRecords('decisions', [result]);
    db.logAgent('site_manager', '自主维护', state === 'failed' ? 'failed' : 'success', title + ' · ' + detail);
    return result;
  } catch (err) {
    if (!isAIAgentDisabledError(err) && allowed()) {
      db.saveRecords('decisions', [{ ...event, state: 'failed', detail: '执行中断，一小时后再评估' }]);
    }
    throw err;
  } finally { running = false; }
}

module.exports = { currentPlan, executeAutonomy, strictJsonMode, scheduled };
