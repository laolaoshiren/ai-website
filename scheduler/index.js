/**
 * 定时任务调度器 v2 - 多 Agent 协同
 */
const cron = require('node-cron');
const { taskInfo } = require('./task-catalog');
const { createCronRegistry } = require('./cron-registry');
const { getSchedules, updateScheduleLastRun, getPlannedPages, getPageById, claimPlannedPages, renewPageClaim, releasePageClaim, retryTimeAfterAttempts, recoverExpiredWritingPages, getStats, logAgent, updateAgentStatus, getAIProviders, setSetting } = require('../db/database');
const { isAIConfigured, getSetting } = require('../config');
const { logArticleOutcome } = require('./article-outcome');
const { withAgentLogContext, withUsageContext } = require('../ai/agent-log-context');
const {
  assertAIAgentEnabled,
  isAIAgentEnabled,
  isAIAgentAutomationEnabled,
  isAIAgentDisabledError,
  runAIAgentOperation,
  getAIAgentRuntimeEpoch,
} = require('../ai/agent-control');

const SCHEDULER_TIMEZONE = 'Asia/Shanghai';
const cronJobs = createCronRegistry({
  cron,
  timezone: SCHEDULER_TIMEZONE,
  onError(id, error) {
    console.error(`定时任务 #${id} 注册或释放失败:`, error.message);
    logAgent('technician', '管理定时任务', 'failed', `任务 #${id} 注册或释放失败`);
  },
});
let schedulerActive = false;
let startupContentTimer = null;
let recoveryCallbackRegistered = false;

function aiMeta(result = {}) {
  return { provider: result.provider || '', model: result.model || '' };
}

function aiErrorMeta(err = {}) {
  return { provider: err.ai_provider || err.provider || '', model: err.ai_model || err.model || '' };
}

function releaseCancelledPageClaim(page) {
  try {
    const current = getPageById(page.id);
    if (!current || current.status !== 'writing') return;
    if (page.claimed_by && current.claimed_by !== page.claimed_by) return;
    releasePageClaim(page.id, { status: 'planned', last_error: '', next_retry_at: null }, page);
  } catch {}
}

// 所有入口共用同一套续约、提交、失败重试和取消规则。
async function writeClaimedPage(page, epoch, reviewerAction = '审核文章') {
  let renewTimer;
  try {
    assertAIAgentEnabled({ epoch });
    if (page.claim_id) {
      if (!renewPageClaim(page)) throw new Error('文章已被重新领取或编辑，跳过过期任务');
      renewTimer = setInterval(() => {
        if (!renewPageClaim(page)) clearInterval(renewTimer);
      }, 10 * 60 * 1000);
      renewTimer.unref();
    }
    const { generateArticle } = require('../ai/writer');
    const logId = logAgent('writer', '撰写文章', 'running', `撰写: ${page.title}`);
    const result = await withAgentLogContext(logId, () =>
      withUsageContext({ articleId: page.id, taskType: 'generate_content' }, () => generateArticle(page)));
    assertAIAgentEnabled({ epoch });
    logArticleOutcome(logAgent, page, result, { reviewerAction });
    return result;
  } catch (err) {
    if (isAIAgentDisabledError(err)) {
      releaseCancelledPageClaim(page);
    } else {
      releasePageClaim(page.id, {
        status: 'planned',
        last_error: err.message,
        next_retry_at: retryTimeAfterAttempts(page.attempt_count),
      }, page);
      logAgent('writer', '撰写文章', 'failed', `失败: ${page.title} - ${err.message}`, aiErrorMeta(err));
    }
    throw err;
  } finally {
    if (renewTimer) clearInterval(renewTimer);
  }
}

async function runScheduledWriting(workerId, epoch, automatic) {
  let pages = claimPlannedPages(2, workerId, 45);
  if (!pages.length && !getPlannedPages(1).length && (!automatic || require('../ai/autonomy-executor').scheduled('plan_structure'))) {
    const { planStructure } = require('../ai/planner');
    const logId = logAgent('planner', '补充规划', 'running', '待写文章不足，补充规划...');
    const planned = await withAgentLogContext(logId, () => planStructure());
    assertAIAgentEnabled({ epoch });
    logAgent('planner', '补充规划', 'success', `新增 ${planned.articles} 篇计划`, aiMeta(planned));
    pages = claimPlannedPages(2, workerId, 45);
  }
  const results = [];
  for (const [index, page] of pages.entries()) {
    try {
      results.push(await writeClaimedPage(page, epoch));
    } catch (err) {
      if (isAIAgentDisabledError(err)) {
        pages.slice(index + 1).forEach(releaseCancelledPageClaim);
        throw err;
      }
    }
  }
  return pages.length ? results : { skipped: true };
}

async function executeTask(taskType, { automatic = false } = {}) {
  assertAIAgentEnabled();
  const operationEpoch = getAIAgentRuntimeEpoch();
  return runAIAgentOperation(
    () => executeTaskInOperation(taskType, operationEpoch, automatic),
    { epoch: operationEpoch },
  );
}

async function executeTaskInOperation(taskType, operationEpoch, automatic) {
  assertAIAgentEnabled({ epoch: operationEpoch });
  const task = taskInfo(taskType);
  if (!task) throw new Error(`未知任务类型: ${taskType}`);
  if (!task.providerOptional && !isAIConfigured()) throw new Error('没有可用的 AI 提供商');
  const recovered = recoverExpiredWritingPages(`before-${taskType}`);
  if (recovered > 0) {
    logAgent('site_manager', '任务自愈', 'success', `恢复 ${recovered} 篇过期写作锁文章`);
  }

  const agentRole = task.role;
  const workerId = `${agentRole}-${taskType}-${Date.now()}`;
  const logId = logAgent(agentRole, taskType, 'running', `开始执行: ${taskType}`);
  updateAgentStatus(agentRole, 'working', taskType);

  try {
    return await withAgentLogContext(logId, async () => {
    let result;
    switch (taskType) {
      case 'news_collector': {
        const { research } = require('../ai/research');
        logAgent('news_collector', '采集资讯', 'running', '正在从多个信息源获取最新资讯...');
        const { items: news, stored, reused } = await research({ news: true, limit: 10, refresh: true });
        assertAIAgentEnabled({ epoch: operationEpoch });
        logAgent('news_collector', '采集资讯', stored ? 'success' : 'failed', `收录 ${stored} 条资料，复用 ${reused} 条`);
        result = { news: news.length, stored, reused };
        break;
      }
      case 'plan_structure': {
        const { planStructure } = require('../ai/planner');
        result = await planStructure();
        assertAIAgentEnabled({ epoch: operationEpoch });
        logAgent('planner', '结构规划', 'success', `完成: ${result.categories} 个栏目, ${result.articles} 篇计划`, aiMeta(result));
        break;
      }
      case 'generate_content':
        result = await runScheduledWriting(workerId, operationEpoch, automatic);
        break;
      case 'heartbeat':
        result = await require('../ai/autonomy-executor').executeAutonomy({
          automatic,
          rewrite: async articleId => {
            const [page] = claimPlannedPages(1, workerId, 45, articleId);
            return page && writeClaimedPage(page, operationEpoch);
          },
        });
        if (result.state === 'idle') logAgent('site_manager', '心跳检查', 'success', '当前没有到期的维护任务');
        break;
      case 'seo_update': {
        const { updateSEO } = require('../ai/seo-agent');
        const seoLogId = logAgent('seo_expert', '收录检查', 'running', '正在核对公开文章和搜索引擎任务...');
        result = await withAgentLogContext(seoLogId, () => updateSEO());
        assertAIAgentEnabled({ epoch: operationEpoch });
        logAgent('seo_expert', '收录检查', 'success', `符合站内标准 ${result.pages} 篇，拦截 ${result.blocked} 篇`, aiMeta(result));
        break;
      }
      case 'analyze': {
        const { analyzeAndAdapt } = require('../ai/analyzer');
        const analyzerLogId = logAgent('analyzer', '数据分析', 'running', '正在分析流量数据...');
        result = await withAgentLogContext(analyzerLogId, () => analyzeAndAdapt());
        assertAIAgentEnabled({ epoch: operationEpoch });
        logAgent('analyzer', '数据分析', 'success', result.skipped ? '暂无公开文章的阅读样本，未调用模型' :
          `完成 ${result.insights} 条洞察，${result.actions.length} 项操作`, aiMeta(result));
        break;
      }
      case 'template_review': {
        const { auditTheme, describeAudit } = require('../routes/theme-audit');
        result = await auditTheme(getSetting('frontend_theme'), () => assertAIAgentEnabled({ epoch: operationEpoch }));
        assertAIAgentEnabled({ epoch: operationEpoch });
        if (result.issues.length) throw new Error(describeAudit(result));
        logAgent('technician', '模板审查', 'success', describeAudit(result));
        break;
      }
      case 'vision_model_scan': {
        const { ensureVisionProviderCapabilities, visionCapableProviderCandidates, parseAIProviderModels } = require('../ai/client');
        const activeProviders = getAIProviders().filter(p => p.enabled);
        await ensureVisionProviderCapabilities(activeProviders);
        assertAIAgentEnabled({ epoch: operationEpoch });
        const totalModels = activeProviders.reduce((sum, provider) => sum + parseAIProviderModels(provider.model).length, 0);
        const visionModels = visionCapableProviderCandidates(activeProviders)
          .reduce((sum, provider) => sum + parseAIProviderModels(provider.model).length, 0);
        logAgent('technician', '视觉模型能力扫描', 'success', `完成: ${visionModels}/${totalModels} 个文字模型可用于图片审核`);
        result = { providers: activeProviders.length, totalModels, visionModels };
        break;
      }
      case 'model_rank_update': {
        const { updateModelRankingsFromOpenRouter } = require('../ai/model-intelligence');
        const rankings = await updateModelRankingsFromOpenRouter();
        assertAIAgentEnabled({ epoch: operationEpoch });
        setSetting('model_intelligence_rankings', JSON.stringify(rankings));
        logAgent('model_ranker', '模型能力排行更新', 'success', `完成: ${rankings.models.length} 个模型，来源 ${rankings.source}`);
        result = { source: rankings.source, models: rankings.models.length, updated_at: rankings.updated_at };
        break;
      }
      case 'seo_expert_audit': {
        const { runSEOExpert } = require('../ai/seo-expert');
        result = await runSEOExpert();
        assertAIAgentEnabled({ epoch: operationEpoch });
        break;
      }
      case 'user_test': {
        const { runUserTester } = require('../ai/user-tester');
        result = await runUserTester();
        assertAIAgentEnabled({ epoch: operationEpoch });
        break;
      }
      default:
        throw new Error(`未知任务类型: ${taskType}`);
    }

    assertAIAgentEnabled({ epoch: operationEpoch });
    updateAgentStatus(agentRole, 'idle', null);
    return result;
    });
  } catch (err) {
    if (isAIAgentDisabledError(err)) {
      try { updateAgentStatus(agentRole, 'idle', null); } catch {}
      throw err;
    }
    logAgent(agentRole, taskType, 'failed', err.message, aiErrorMeta(err));
    updateAgentStatus(agentRole, 'error', err.message);
    throw err;
  }
}

function isAutomationRunnable() {
  try {
    if (!isAIAgentAutomationEnabled()) return false;
    return isAIConfigured();
  } catch {
    return false;
  }
}

function syncCronJobs() {
  const epoch = getAIAgentRuntimeEpoch();
  cronJobs.sync(getSchedules(), async (id, taskType, current) => {
    if (!isAutomationRunnable()) {
      stopScheduler();
      return;
    }
    try {
      await runAIAgentOperation(async () => {
        assertAIAgentEnabled({ epoch });
        await executeTask(taskType, { automatic: true });
        assertAIAgentEnabled({ epoch });
        if (current()) updateScheduleLastRun(id);
      }, { epoch });
    } catch (err) {
      if (!isAIAgentDisabledError(err)) console.error(`定时任务 ${taskType} 失败:`, err.message);
    }
  });
}

function startScheduler() {
  if (!isAutomationRunnable()) {
    if (schedulerActive || cronJobs.size > 0 || rageModeActive || startupContentTimer) stopScheduler();
    return false;
  }
  if (schedulerActive || cronJobs.size > 0 || rageModeActive || startupContentTimer) {
    console.log('调度器已运行，重启中...');
    stopScheduler();
  }

  const schedulerEpoch = getAIAgentRuntimeEpoch();
  assertAIAgentEnabled({ epoch: schedulerEpoch });
  schedulerActive = true;
  syncCronJobs();
  console.log(`⏰ 启动调度器（已注册 ${cronJobs.size} 项任务）`);

  // 注册故障恢复回调：API 恢复后自动补充内容
  try {
    const { setRecoveryCallback } = require('../ai/client');
    setRecoveryCallback(async () => {
      if (!isAutomationRunnable()) {
        stopScheduler();
        return;
      }
      try {
        await runAIAgentOperation(async () => {
          assertAIAgentEnabled({ epoch: schedulerEpoch });
          if (!require('../ai/autonomy-executor').scheduled('generate_content')) return;
          console.log('🔄 故障恢复：自动触发内容生成...');
          logAgent('site_manager', '故障恢复', 'running', 'AI 提供商已恢复，自动补充内容');
          await executeTask('generate_content', { automatic: true });
          assertAIAgentEnabled({ epoch: schedulerEpoch });
          logAgent('site_manager', '故障恢复', 'success', '故障恢复补偿完成');
        }, { epoch: schedulerEpoch });
      } catch (err) {
        if (!isAIAgentDisabledError(err)) {
          logAgent('site_manager', '故障恢复', 'failed', err.message);
        }
      }
    });
    recoveryCallbackRegistered = true;
  } catch {
    recoveryCallbackRegistered = false;
  }

  // 启动后立即执行一次内容生成（如果有待写文章）
  startupContentTimer = setTimeout(async () => {
    startupContentTimer = null;
    if (!isAutomationRunnable()) {
      stopScheduler();
      return;
    }
    try {
      await runAIAgentOperation(async () => {
        assertAIAgentEnabled({ epoch: schedulerEpoch });
        const planned = getPlannedPages(3);
        if (planned.length > 0 && require('../ai/autonomy-executor').scheduled('generate_content')) {
          console.log('\n🚀 启动时自动补充内容...');
          await executeTask('generate_content', { automatic: true });
        }
      }, { epoch: schedulerEpoch });
    } catch (err) {
      if (!isAIAgentDisabledError(err)) {
        console.error('启动时内容生成失败:', err.message);
      }
    }
  }, 5000);

  return true;
}

async function coldStart({ replace = false } = {}) {
  assertAIAgentEnabled();
  const operationEpoch = getAIAgentRuntimeEpoch();
  return runAIAgentOperation(
    () => coldStartInOperation(operationEpoch, replace),
    { epoch: operationEpoch },
  );
}

async function coldStartInOperation(operationEpoch, replace) {
  assertAIAgentEnabled({ epoch: operationEpoch });
  console.log('\n🚀 冷启动...\n');

  const action = replace ? '重新规划' : '冷启动';
  logAgent('site_manager', action, 'running', replace ? '正在生成候选内容，原站保持可用' : '开始初始化网站...');
  let batch;
  try {
    if (replace) {
      const db = require('../db/database');
      if (!db.getActiveAIProvider()) throw new Error('没有可用的文字 AI 提供商');
      batch = await db.replaceContent(
        () => generateInitialBatch(operationEpoch),
        () => assertAIAgentEnabled({ epoch: operationEpoch })
      );
    } else {
      batch = await generateInitialBatch(operationEpoch);
    }
  } catch (err) {
    if (!isAIAgentDisabledError(err)) {
      logAgent('site_manager', action, 'failed', (replace ? '原站内容已保留。' : '') + err.message, aiErrorMeta(err));
    }
    throw err;
  }

  assertAIAgentEnabled({ epoch: operationEpoch });
  if (replace) {
    require('../config').refreshConfig();
    const { queueArticleIndexSubmission } = require('../utils/search-engine-submit');
    for (const article of require('../utils/publication').getPublicationCatalog().articles) {
      try { queueArticleIndexSubmission(article, { reason: 'content_reset' }); }
      catch (err) { logAgent('seo_expert', '搜索引擎推送', 'failed', '重建文章入队失败：' + err.message); }
    }
  }
  return finishColdStart(operationEpoch, action, batch);
}

async function generateInitialBatch(operationEpoch) {
  // 1. 规划
  const plannerLogId = logAgent('planner', '结构规划', 'running', '规划网站结构和内容计划...');
  const { planStructure } = require('../ai/planner');
  const planResult = await withAgentLogContext(plannerLogId, () => planStructure());
  assertAIAgentEnabled({ epoch: operationEpoch });
  logAgent('planner', '结构规划', 'success', `创建了 ${planResult.categories} 个栏目, ${planResult.articles} 篇计划`, aiMeta(planResult));

  // 2. 批量生成文章（8篇，并发3路加速）
  const planned = claimPlannedPages(8, `cold-start-${Date.now()}`, 60);
  const CONCURRENCY = 3;
  let generated = 0;
  let failed = 0;

  for (let i = 0; i < planned.length; i += CONCURRENCY) {
    const batch = planned.slice(i, i + CONCURRENCY);
    const results = await Promise.allSettled(
      batch.map(page => writeClaimedPage(page, operationEpoch, '审核发布'))
    );
    const cancellation = results.find(result => (
      result.status === 'rejected' && isAIAgentDisabledError(result.reason)
    ));
    if (cancellation) {
      planned.slice(i + CONCURRENCY).forEach(releaseCancelledPageClaim);
      throw cancellation.reason;
    }
    generated += results.filter(r => r.status === 'fulfilled' && r.value?.published).length;
    failed += results.filter(r => r.status === 'rejected').length;
  }
  return { generated, failed };
}

async function finishColdStart(operationEpoch, action, { generated, failed }) {
  // 3. SEO
  try {
    const { updateSEO } = require('../ai/seo-agent');
    const seoInitLogId = logAgent('seo_expert', 'SEO初始化', 'running', '正在检查公开页面和推送任务...');
    await withAgentLogContext(seoInitLogId, () => updateSEO());
    assertAIAgentEnabled({ epoch: operationEpoch });
    logAgent('seo_expert', 'SEO初始化', 'success', '公开文章清单已检查');
  } catch (err) {
    if (isAIAgentDisabledError(err)) throw err;
  }

  // 4. 生成站标
  try {
    const { hasFavicon, generateFavicon } = require('../ai/favicon');
    if (!hasFavicon()) {
      const faviconLogId = logAgent('technician', '生成站标', 'running', 'AI 正在生成网站站标...');
      await withAgentLogContext(faviconLogId, () => generateFavicon());
      assertAIAgentEnabled({ epoch: operationEpoch });
      logAgent('technician', '生成站标', 'success', '站标已生成');
    }
  } catch (err) {
    if (isAIAgentDisabledError(err)) throw err;
    logAgent('technician', '生成站标', 'failed', err.message);
  }

  assertAIAgentEnabled({ epoch: operationEpoch });
  logAgent('site_manager', action, 'success', `初始化完成: ${generated} 篇成功, ${failed} 篇失败`);
  const stats = getStats();
  console.log(`\n🎉 冷启动完成！已发布 ${stats.totalArticles} 篇文章, ${stats.totalCategories} 个栏目`);
  return stats;
}

// ============ 狂暴模式 ============
let rageModeActive = false;
let rageModeTimer = null;
let rageModeLevel = null;
let rageCycleRunning = false;

function stopScheduler() {
  require('../utils/search-engine-submit').stopIndexQueue();
  const wasActive = schedulerActive
    || cronJobs.size > 0
    || rageModeActive
    || !!rageModeTimer
    || !!startupContentTimer
    || recoveryCallbackRegistered;

  cronJobs.clear();
  schedulerActive = false;

  if (startupContentTimer) {
    clearTimeout(startupContentTimer);
    startupContentTimer = null;
  }

  if (rageModeTimer) {
    clearInterval(rageModeTimer);
    rageModeTimer = null;
  }
  rageModeActive = false;
  rageModeLevel = null;

  try {
    const { setRecoveryCallback, stopRecovery } = require('../ai/client');
    setRecoveryCallback(null);
    stopRecovery();
  } catch {}
  recoveryCallbackRegistered = false;

  if (wasActive) console.log('⏰ 调度器已停止');
  return wasActive;
}

/**
 * 启动狂暴模式：AI 无休止持续工作
 * @param {number} level - 并发档位 1-10
 */
function startRageMode(level = 3) {
  if (!isAutomationRunnable()) {
    if (schedulerActive || cronJobs.size > 0 || rageModeActive || startupContentTimer) stopScheduler();
    return false;
  }
  const concurrency = Math.max(1, Math.min(10, Number.parseInt(level, 10) || 3));
  if (rageModeActive && rageModeLevel === concurrency) {
    console.log('狂暴模式已在运行');
    return true;
  }
  if (schedulerActive || cronJobs.size > 0 || rageModeActive || startupContentTimer) {
    stopScheduler();
  }

  const rageEpoch = getAIAgentRuntimeEpoch();
  assertAIAgentEnabled({ epoch: rageEpoch });
  rageModeActive = true;
  rageModeLevel = concurrency;
  const CYCLE_INTERVAL = 10000; // 每批次间隔 10 秒

  console.log(`\n🔥 狂暴模式启动！档位 ${concurrency}，${concurrency} 路并发\n`);
  logAgent('site_manager', '狂暴模式', 'running', `档位 ${concurrency}，${concurrency} 路并发`);

  let cycleCount = 0;

  const timer = setInterval(async () => {
    if (!rageModeActive || timer !== rageModeTimer || rageCycleRunning) return;
    if (!isAutomationRunnable()) {
      stopScheduler();
      return;
    }

    rageCycleRunning = true;
    try {
      await runAIAgentOperation(async () => {
        assertAIAgentEnabled({ epoch: rageEpoch });
        cycleCount++;
        const workerId = `rage-${cycleCount}-${Date.now()}`;
        let planned = claimPlannedPages(concurrency, workerId, 45);

        // 如果计划不足，先规划
        if (planned.length < concurrency) {
          try {
            const { planStructure } = require('../ai/planner');
            const plannerLogId = logAgent('planner', '狂暴规划', 'running', `第 ${cycleCount} 轮：补充规划...`);
            await withAgentLogContext(plannerLogId, () => planStructure());
            assertAIAgentEnabled({ epoch: rageEpoch });
            if (timer !== rageModeTimer) {
              planned.forEach(releaseCancelledPageClaim);
              return;
            }
            const additional = claimPlannedPages(concurrency - planned.length, workerId, 45);
            planned = [...planned, ...additional];
          } catch (err) {
            if (isAIAgentDisabledError(err)) {
              planned.forEach(releaseCancelledPageClaim);
              throw err;
            }
            logAgent('planner', '狂暴规划', 'failed', err.message, aiErrorMeta(err));
          }
        }

        if (planned.length === 0) {
          logAgent('site_manager', '狂暴模式', 'success', `第 ${cycleCount} 轮：无待写文章，等待...`);
          return;
        }

        // 并发写文章
        logAgent('site_manager', '狂暴模式', 'running', `第 ${cycleCount} 轮：${planned.length} 路并发写作`);
        const results = await Promise.allSettled(
          planned.map(page => writeClaimedPage(page, rageEpoch, '审核'))
        );

        const cancellation = results.find(result => (
          result.status === 'rejected' && isAIAgentDisabledError(result.reason)
        ));
        if (cancellation) throw cancellation.reason;

        assertAIAgentEnabled({ epoch: rageEpoch });
        const success = results.filter(r => r.status === 'fulfilled' && r.value?.published).length;
        const failed = results.filter(r => r.status === 'rejected').length;
        const stats = getStats();
        console.log(`🔥 第 ${cycleCount} 轮完成: ${success} 成功, ${failed} 失败 | 总计 ${stats.totalArticles} 篇`);
        logAgent('site_manager', '狂暴模式', 'success', `第 ${cycleCount} 轮: +${success} 篇 | 总计 ${stats.totalArticles} 篇`);
      }, { epoch: rageEpoch });
    } catch (err) {
      if (!isAIAgentDisabledError(err)) {
        console.error(`狂暴模式第 ${cycleCount} 轮失败:`, err.message);
      }
    } finally {
      rageCycleRunning = false;
    }
  }, CYCLE_INTERVAL);
  rageModeTimer = timer;

  return true;
}

/**
 * 获取狂暴模式状态
 */
function getRageModeStatus() {
  let configuredLevel = 3;
  try { configuredLevel = Number.parseInt(getSetting('rage_level'), 10) || 3; } catch {}
  return { active: rageModeActive, level: rageModeLevel || configuredLevel };
}

function getAutomationRuntimeStatus() {
  let agentEnabled = false;
  let loopEnabled = false;
  let providerConfigured = false;
  let configuredMode = 'smart';
  let level = 3;

  try { agentEnabled = isAIAgentEnabled(); } catch {}
  try { loopEnabled = String(getSetting('ai_loop_enabled') ?? '0') === '1'; } catch {}
  try {
    configuredMode = getSetting('work_mode') === 'rage' ? 'rage' : 'smart';
    level = Math.max(1, Math.min(10, Number.parseInt(getSetting('rage_level'), 10) || 3));
  } catch {}
  if (agentEnabled && loopEnabled) {
    try { providerConfigured = isAIConfigured(); } catch {}
  }

  const active = schedulerActive || rageModeActive;
  const mode = rageModeActive ? 'rage' : (schedulerActive ? 'smart' : configuredMode);
  let reason = 'stopped';
  if (!agentEnabled) reason = 'agent-disabled';
  else if (!loopEnabled) reason = 'loop-disabled';
  else if (!providerConfigured) reason = 'provider-unavailable';
  else if (active) reason = 'running';

  return {
    active,
    started: active,
    mode,
    level: rageModeActive ? (rageModeLevel || level) : level,
    reason,
    agentEnabled,
    loopEnabled,
    automationEnabled: agentEnabled && loopEnabled,
    providerConfigured,
    schedulerActive,
    cronJobs: cronJobs.size,
    rageActive: rageModeActive,
    startupPending: !!startupContentTimer,
    recoveryRegistered: recoveryCallbackRegistered,
  };
}

function syncAutomationRuntime() {
  try {
    if (!isAIAgentAutomationEnabled()) {
      stopScheduler();
      return getAutomationRuntimeStatus();
    }
    if (!isAIConfigured()) {
      stopScheduler();
      // 已发布文章的推送重试不使用文字模型，两个自动化开关仍须开启。
      require('../utils/search-engine-submit').resumeIndexQueue();
      return getAutomationRuntimeStatus();
    }

    const mode = getSetting('work_mode') === 'rage' ? 'rage' : 'smart';
    const level = Math.max(1, Math.min(10, Number.parseInt(getSetting('rage_level'), 10) || 3));
    if (mode === 'rage') {
      if (!rageModeActive || rageModeLevel !== level || schedulerActive) {
        stopScheduler();
        startRageMode(level);
      }
    } else if (!schedulerActive || rageModeActive) {
      stopScheduler();
      startScheduler();
    } else {
      syncCronJobs();
    }
    require('../utils/search-engine-submit').resumeIndexQueue();
    return getAutomationRuntimeStatus();
  } catch (err) {
    try { stopScheduler(); } catch {}
    return {
      ...getAutomationRuntimeStatus(),
      active: false,
      started: false,
      reason: 'sync-error',
    };
  }
}

module.exports = {
  startScheduler,
  stopScheduler,
  executeTask,
  coldStart,
  startRageMode,
  getRageModeStatus,
  syncAutomationRuntime,
  getAutomationRuntimeStatus,
  getScheduleRuntime: cronJobs.status,
};
