/**
 * 数据库封装 - JSON 双快照与 SQLite 增量日志
 * 支持多 Agent 系统、多 AI 提供商、管理日志
 *
 * 优化:
 *   - A) 单进程内同步修改
 *   - B) 合并异步保存、原子替换、失败退避与启动恢复
 *   - C) getCategories / getStats 缓存层 (TTL)
 *   - D) getAnalyticsSummary Map 索引优化
 *   - E) analytics 数据归档 (上限 10000, 保留最近 5000)
 *   - F) event_type 白名单校验
 */
const path = require('path');
const { randomUUID } = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { createJsonStore } = require('./json-store');
const { createDeltaStore, isProviderState, mergeRecords } = require('./delta-store');
const { allocateArticleSlug, repairMissingArticleSlugs } = require('../utils/article-slug');

const DB_PATH = path.join(__dirname, '..', 'data', 'db.json');
let data = null;
let store = null;
let delta = null;
let saveTimer = null;
let activeSave = null;
let dirty = false;
let saveFailures = 0;
let contentRevision = 0;
const replacement = new AsyncLocalStorage();
let rebuilding = false;

// 只有重建任务及其异步子任务读写候选文章和栏目。配置、账号、日志仍使用原库。
function contentDb() {
  return replacement.getStore() || getDb();
}

function contentChanged(page) {
  const draft = replacement.getStore();
  if (draft) {
    draft.revision = randomUUID();
    return;
  }
  contentRevision++;
  if (page) saveChange('pages', page);
  else scheduleSave();
}

function saveChange(table, value, extra) {
  _invalidateCache();
  if (!dirty) delta.queue(table, value, extra);
}

function saveRecords(table, rows) {
  if (!rows.length || (table !== 'usage' && replacement.getStore())) return;
  mergeRecords(getDb(), table, rows);
  saveChange(table, rows);
}

// ============ A) 同步修改，回调内不跨 await ============
function withLock(fn) {
  return fn();
}

// ============ C) 缓存层 ============
const _cache = {
  categories: { data: null, ts: 0 },
  stats: { data: null, ts: 0 },
};
const CATEGORIES_TTL = 5000;  // 5 秒
const STATS_TTL = 10000;      // 10 秒
const FALLBACK_CATEGORY = {
  slug: 'general',
  name: '综合',
  description: '自动兜底栏目，确保文章始终归属到有效栏目。',
  sort_order: 999,
};
const MIN_PUBLISHED_TEXT_LENGTH = 800;

function _invalidateCache() {
  _cache.categories.ts = 0;
  _cache.stats.ts = 0;
}

// ============ E+F) Analytics 常量 ============
const ANALYTICS_MAX = 10000;
const ANALYTICS_KEEP = 5000;
const AGENT_LOG_RETENTION_LIMIT = 5000;
const ALLOWED_EVENT_TYPES = new Set(['pageview', 'time_on_page', 'scroll_depth']);

const DEFAULT_DATA = {
  // 管理员账户
  admin: { password: '', setup: false, auth_version: 0 },

  // AI 提供商列表（支持多个、备用、负载均衡）
  ai_providers: [],

  // 生图提供商列表（独立于文字 AI 提供商）
  image_providers: [],

  // 网站设置
  settings: {
    site_title: 'AI 智能网站',
    site_description: '由 AI 全自动维护的高质量内容网站',
    site_theme: '',
    site_direction: '',
    site_language: 'zh-CN',
    site_url: 'http://localhost:3000',
    ai_agent_enabled: '1',
    ai_loop_enabled: '0',
    moa_enabled: '0',
    image_generation_enabled: '0',
    frontend_theme: 'builtin-default',
    image_cleanup_keep_days: '180',
    image_cleanup_max_mb: '2048',
    indexing_push_enabled: '1',
    indexnow_enabled: '1',
    indexnow_key: '',
    baidu_push_enabled: '0',
    baidu_push_endpoint: '',
    indexing_quality_gate_enabled: '1',
    indexing_min_words: '800',
    indexing_min_fact_anchors: '2',
    indexing_require_sources: '0',
    content_plan: '',
    last_strategy_notes: '',
  },

  // 分类
  categories: [],

  // 文章/页面
  pages: [],

  // AI Agent 执行日志（详细记录每个 Agent 的工作）
  agent_logs: [],

  // 定时任务
  removed_default_schedules: {},
  schedule: [
    { id: 1, task_type: 'news_collector', cron_expr: '0 7,12,18 * * *', description: '每天 7/12/18 点采集资讯', enabled: 1, last_run: null },
    { id: 2, task_type: 'plan_structure', cron_expr: '0 7 1,15 * *', description: '每月1/15日 7:00 结构规划', enabled: 1, last_run: null },
    { id: 3, task_type: 'generate_content', cron_expr: '0 8,11,14,17,20,23 * * *', description: '每天 8/11/14/17/20/23 点生成文章', enabled: 1, last_run: null },
    { id: 4, task_type: 'heartbeat', cron_expr: '*/30 * * * *', description: '每30分钟检查运营状态并执行一项维护', enabled: 1, last_run: null },
    { id: 5, task_type: 'seo_update', cron_expr: '0 2 * * *', description: '每天 2:00 SEO 更新', enabled: 1, last_run: null },
    { id: 6, task_type: 'seo_expert_audit', cron_expr: '0 3 * * 1', description: '每周一 3:00 SEO 深度审计', enabled: 1, last_run: null },
    { id: 7, task_type: 'analyze', cron_expr: '30 22 * * *', description: '每天 22:30 数据分析', enabled: 1, last_run: null },
    { id: 8, task_type: 'user_test', cron_expr: '0 4 * * 3', description: '每周三 4:00 用户体验测评', enabled: 1, last_run: null },
    { id: 9, task_type: 'template_review', cron_expr: '0 4 * * 0', description: '每周日 4:00 模板审查', enabled: 1, last_run: null },
    { id: 10, task_type: 'vision_model_scan', cron_expr: '0 */6 * * *', description: '每6小时静默检测文字 AI 多模态能力', enabled: 1, last_run: null },
    { id: 11, task_type: 'model_rank_update', cron_expr: '0 5 * * 0', description: '每周日 5:00 更新模型能力排行', enabled: 1, last_run: null },
  ],

  // 分析数据
  analytics: [],
  research: [],
  revisions: [],
  maintenance: [],
  decisions: [],
  usage: [],
  index_jobs: [],
  crawl_stats: [],
  search_inspections: [],
  search_performance: {},

  // 模板历史
  template_history: [],

  // 当前运行状态
  agent_status: {},

  // 广告管理
  ads: [],

  // 友情链接
  friend_links: [],

  // ID 计数器
  _counters: { categories: 0, pages: 0, agent_logs: 0, analytics: 0, template_history: 0, ai_providers: 0, image_providers: 0, ads: 0, friend_links: 0 },
};

function ensureDefaultSchedules() {
  if (!data) return 0;
  if (!Array.isArray(data.schedule)) data.schedule = [];
  let added = 0;
  for (const schedule of DEFAULT_DATA.schedule) {
    if (data.removed_default_schedules[schedule.task_type] || data.schedule.some(item => item.task_type === schedule.task_type)) continue;
    const maxId = Math.max(data._counters.schedule || 0, ...data.schedule.map(item => Number(item.id || 0)));
    data.schedule.push({ ...schedule, id: Math.max(schedule.id, maxId + 1), last_run: null });
    added++;
  }
  if (added > 0) scheduleSave();
  return added;
}

function ensureDefaultSettings() {
  if (!data) return 0;
  if (!data.settings || typeof data.settings !== 'object') data.settings = {};
  let added = 0;
  for (const [key, value] of Object.entries(DEFAULT_DATA.settings)) {
    if (data.settings[key] !== undefined) continue;
    data.settings[key] = value;
    added++;
  }
  return added;
}

function repairProviderAutoDisables() {
  if (!data) return 0;
  let repaired = 0;
  const restore = (provider) => {
    if (!provider || provider.enabled !== false || provider.disabled_reason !== 'auth_error') return;
    provider.enabled = true;
    provider.disabled_reason = null;
    provider.cooldown_reason = provider.last_error_type || 'auth';
    provider.cooldown_until = timeAfterMinutes(60);
    provider.cooldown_until_ts = Date.now() + 60 * 60 * 1000;
    repaired++;
  };

  (data.ai_providers || []).forEach(restore);
  (data.image_providers || []).forEach(restore);
  return repaired;
}

async function initDb({ filePath = DB_PATH } = {}) {
  // 重复初始化时复用同一份内存数据，避免覆盖待保存的修改。
  if (data) return data;
  store = createJsonStore(filePath, DEFAULT_DATA);
  const loaded = store.load();
  data = loaded.data;
  try {
    delta = createDeltaStore(filePath, data, { checkpoint: scheduleSave, failed: recordSaveFailure });
    const restored = delta.restore();
    const repaired = repairDatabase();
    if (loaded.needsSave || repaired || restored) saveDb();
    return data;
  } catch (err) {
    // 初始化未成功，不能让定时器或退出回调提交一半的迁移。
    clearTimeout(saveTimer);
    saveTimer = null;
    delta?.close();
    delta = null;
    data = null;
    dirty = false;
    throw err;
  }
}

function repairDatabase() {
  // 补充缺失字段
  let migrated = false;
  for (const key of Object.keys(DEFAULT_DATA)) {
    if (key in data) continue;
    data[key] = structuredClone(DEFAULT_DATA[key]);
    migrated = true;
  }
  for (const key of Object.keys(DEFAULT_DATA._counters)) {
    if (key in data._counters) continue;
    data._counters[key] = DEFAULT_DATA._counters[key];
    migrated = true;
  }
  if (!Number.isInteger(data.admin.auth_version)) {
    data.admin.auth_version = 0;
    migrated = true;
  }
  // 初始化所有 Agent 状态（确保面板显示完整）
  const ALL_AGENTS = ['site_manager', 'planner', 'news_collector', 'writer', 'reviewer', 'editor', 'image_designer', 'image_reviewer', 'seo_expert', 'user_tester', 'analyzer', 'technician', 'model_ranker', 'polisher'];
  for (const role of ALL_AGENTS) {
    if (!data.agent_status[role]) {
      data.agent_status[role] = { status: 'idle', current_task: null, updated_at: null };
      migrated = true;
    }
  }

  const repairedSettings = ensureDefaultSettings();
  for (const task of data.schedule) {
    if (task.task_type === 'heartbeat' && task.description === '每30分钟检查补充内容') {
      task.description = '检查运营状态并执行一项维护';
      migrated = true;
    }
  }
  const repairedSchedules = ensureDefaultSchedules();
  const repairedProviders = repairProviderAutoDisables();
  const repairedCategories = repairExistingPageCategories();
  const repairedSlugs = repairMissingArticleSlugs(data.pages);
  const recoveredWriting = recoverExpiredWritingPages('startup');
  const repairedContent = repairPublishedContentQuality('startup');
  return migrated || repairedSettings + repairedSchedules + repairedProviders + repairedCategories + repairedSlugs + recoveredWriting + repairedContent > 0;
}

function getDb() { if (!data) throw new Error('数据库未初始化'); return data; }

// ============ B) 同一时间仅有一次后台写入，期间的修改合并到下一批 ============
function scheduleSave() {
  dirty = true;
  _invalidateCache();
  if (saveTimer || activeSave) return;
  const delay = Math.min(60000, 1000 * 2 ** Math.min(saveFailures, 6));
  saveTimer = setTimeout(saveDbAsync, delay);
  if (saveFailures) saveTimer.unref();
}

function recordSaveFailure(err) {
  saveFailures++;
  console.error('数据库保存失败，将自动重试', err.code || err.name);
  scheduleSave();
}

async function saveDbAsync() {
  saveTimer = null;
  // 尚未排入 SQLite 的更改随本次完整快照提交。新事件继续排入下一批。
  try { delta.flush(); } catch (err) {
    // 增量介质不可用时，完整快照仍可保存所有内存数据。
    console.warn('增量写入失败，切换到完整快照', err.code);
    delta.resetPending();
  }
  clearTimeout(saveTimer);
  saveTimer = null;
  const cursor = data._journal.cursor;
  dirty = false;
  const task = store.save(data);
  activeSave = task;
  try {
    await task;
    if (activeSave === task) {
      delta.committed(cursor);
      saveFailures = 0;
    }
  } catch (err) {
    if (activeSave === task) recordSaveFailure(err);
  } finally {
    if (activeSave === task) {
      activeSave = null;
      if (dirty) scheduleSave();
    }
  }
}

/** 显式保存和进程退出必须同步提交，失败时让调用方知道。 */
function saveDb() {
  persistNow(data);
}

function persistNow(snapshot) {
  if (!data) return;
  clearTimeout(saveTimer);
  saveTimer = null;
  activeSave = null;
  _invalidateCache();
  try {
    store.saveSync(snapshot);
    delta.committed(snapshot._journal.cursor, true);
    dirty = false;
    saveFailures = 0;
  } catch (err) {
    recordSaveFailure(err);
    throw err;
  }
}

function getPersistenceStatus() {
  return { status: saveFailures ? 'retrying' : 'ok', recovered: !!store?.recovered };
}

function nextId(counter) {
  const counters = (counter === 'pages' || counter === 'categories' ? contentDb() : data)._counters;
  counters[counter] = (counters[counter] || 0) + 1;
  return counters[counter];
}
function now() {
  return new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).replace('T', ' ');
}

function timeAfterMinutes(minutes) {
  return new Date(Date.now() + minutes * 60000).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).replace('T', ' ');
}

function retryTimeAfterAttempts(attemptCount) {
  const attempts = Math.max(1, parseInt(attemptCount, 10) || 1);
  return timeAfterMinutes(Math.min(360, attempts * 15));
}

function plainContentText(page = {}) {
  return String(page.content_html || page.content_md || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[`*_>#|~-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function publishedContentQualityIssue(page = {}) {
  if (page.status !== 'published') return null;
  const text = plainContentText(page);
  if (!text) return 'empty_body';
  if (text.length < MIN_PUBLISHED_TEXT_LENGTH) return 'thin_body';
  return null;
}

function sortedCategories(excludeId = null) {
  return contentDb().categories
    .filter(c => c.id !== excludeId)
    .slice()
    .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0) || (a.id || 0) - (b.id || 0));
}

function ensureFallbackCategory(excludeId = null) {
  const existing = sortedCategories(excludeId)[0];
  if (existing) return existing.id;

  const fallback = {
    id: nextId('categories'),
    slug: FALLBACK_CATEGORY.slug,
    name: FALLBACK_CATEGORY.name,
    description: FALLBACK_CATEGORY.description,
    sort_order: FALLBACK_CATEGORY.sort_order,
    parent_id: null,
    created_at: now(),
    updated_at: now(),
  };
  contentDb().categories.push(fallback);
  if (!replacement.getStore()) scheduleSave();
  _invalidateCache();
  return fallback.id;
}

function resolveRequiredCategoryId(categoryId, excludeId = null) {
  const id = parseInt(categoryId, 10);
  if (Number.isFinite(id) && contentDb().categories.some(c => c.id === id && c.id !== excludeId)) return id;
  return ensureFallbackCategory(excludeId);
}

function repairExistingPageCategories() {
  return withLock(() => {
    const validIds = new Set(contentDb().categories.map(c => c.id));
    let repaired = 0;

    for (const page of contentDb().pages) {
      if (!page.category_id || !validIds.has(page.category_id)) {
        page.category_id = resolveRequiredCategoryId(page.category_id);
        validIds.add(page.category_id);
        page.updated_at = now();
        repaired++;
      }
    }

    if (repaired > 0) contentChanged();
    return repaired;
  });
}

function recoverExpiredWritingPages(reason = 'maintenance') {
  return withLock(() => {
    const nowStr = now();
    let recovered = 0;

    for (const page of contentDb().pages) {
      if (page.status !== 'writing') continue;
      if (page.lock_expires_at && page.lock_expires_at > nowStr) continue;
      page.status = 'planned';
      clearPageClaim(page);
      page.next_retry_at = null;
      page.last_error = `expired_writing_lock:${reason}`;
      page.updated_at = nowStr;
      recovered++;
    }

    if (recovered > 0) scheduleSave();
    return recovered;
  });
}

function repairPublishedContentQuality(reason = 'maintenance') {
  return withLock(() => {
    const nowStr = now();
    let repaired = 0;

    for (const page of contentDb().pages) {
      const issue = publishedContentQualityIssue(page);
      if (!issue) continue;
      page.status = 'planned';
      page.published_at = null;
      page.featured = 0;
      page.claimed_by = null;
      page.claimed_at = null;
      page.lock_expires_at = null;
      page.next_retry_at = null;
      page.last_error = `content_quality_repair:${issue}:${reason}`;
      page.updated_at = nowStr;
      repaired++;
    }

    if (repaired > 0) contentChanged();
    return repaired;
  });
}

// ============ 管理员 ============
function getAdmin() { return getDb().admin; }
function initializeAdminPassword(password) {
  return withLock(() => {
    const current = getDb().admin || { password: '', setup: false, auth_version: 0 };
    if (current.setup) return false;
    getDb().admin = {
      password,
      setup: true,
      auth_version: (parseInt(current.auth_version, 10) || 0) + 1,
    };
    scheduleSave();
    return true;
  });
}
function setAdminPassword(password) {
  return withLock(() => {
    const current = getDb().admin || { auth_version: 0 };
    getDb().admin = {
      password,
      setup: true,
      auth_version: (parseInt(current.auth_version, 10) || 0) + 1,
    };
    scheduleSave();
  });
}

// ============ AI 提供商 ============
function getAIProviders() { return getDb().ai_providers; }
function getConfiguredAIProviders() {
  // 旧库或导入的数据可能标为启用但缺字段，不能因此掩盖其他可用配置。
  return getAIProviders().filter(provider => provider.enabled &&
    [provider.base_url, provider.api_key, provider.model].every(value =>
      typeof value === 'string' && /[^,\s]/.test(value)));
}
function getActiveAIProvider() {
  const providers = getConfiguredAIProviders();
  if (providers.length === 0) return null;
  // 轮询负载均衡：选择最少使用的
  providers.sort((a, b) => (a.request_count || 0) - (b.request_count || 0));
  return providers[0];
}
function addAIProvider(provider) {
  return withLock(() => {
    const id = nextId('ai_providers');
    getDb().ai_providers.push({
      id,
      name: provider.name,
      base_url: provider.base_url,
      api_key: provider.api_key,
      model: provider.model,
      enabled: true,
      request_count: 0,
      error_count: 0,
      vision_models: provider.vision_models || '',
      vision_check_results: provider.vision_check_results || {},
      vision_checked_at: provider.vision_checked_at || null,
      reasoning_check_results: provider.reasoning_check_results || {},
      reasoning_checked_at: provider.reasoning_checked_at || null,
      disabled_reason: null,
      last_error: null,
      last_error_type: null,
      cooldown_until: null,
      cooldown_until_ts: null,
      cooldown_reason: null,
      created_at: now(),
    });
    scheduleSave();
    return id;
  });
}
function saveProviderState(table, id, fields) {
  if (isProviderState(fields)) saveChange(table, { id, fields });
  else scheduleSave();
}
function updateAIProvider(id, updates) {
  return withLock(() => {
    const p = getDb().ai_providers.find(p => p.id === id);
    if (p) { Object.assign(p, updates); saveProviderState('ai_providers', id, updates); }
  });
}
function deleteAIProvider(id) {
  return withLock(() => {
    getDb().ai_providers = getDb().ai_providers.filter(p => p.id !== id);
    scheduleSave();
  });
}
function incrementProviderUsage(id, success) {
  const p = getDb().ai_providers.find(p => p.id === id);
  if (p) {
    p.request_count = (p.request_count || 0) + 1;
    if (!success) p.error_count = (p.error_count || 0) + 1;
    saveProviderState('ai_providers', id, { request_count: p.request_count, error_count: p.error_count });
  }
}

// ============ 生图提供商 ============
function getImageProviders() { return getDb().image_providers || []; }
function addImageProvider(provider) {
  return withLock(() => {
    const id = nextId('image_providers');
    getDb().image_providers.push({
      id,
      name: provider.name,
      base_url: provider.base_url,
      api_key: provider.api_key,
      model: provider.model,
      enabled: true,
      request_count: 0,
      error_count: 0,
      disabled_reason: null,
      last_error: null,
      last_error_type: null,
      cooldown_until: null,
      cooldown_until_ts: null,
      cooldown_reason: null,
      created_at: now(),
    });
    scheduleSave();
    return id;
  });
}
function updateImageProvider(id, updates) {
  return withLock(() => {
    const p = getImageProviders().find(p => p.id === id);
    if (p) { Object.assign(p, updates); saveProviderState('image_providers', id, updates); }
  });
}
function deleteImageProvider(id) {
  return withLock(() => {
    getDb().image_providers = getImageProviders().filter(p => p.id !== id);
    scheduleSave();
  });
}
function incrementImageProviderUsage(id, success) {
  const p = getImageProviders().find(p => p.id === id);
  if (p) {
    p.request_count = (p.request_count || 0) + 1;
    if (!success) p.error_count = (p.error_count || 0) + 1;
    saveProviderState('image_providers', id, { request_count: p.request_count, error_count: p.error_count });
  }
}

// ============ 设置 ============
function getSetting(key) {
  if (key === 'last_strategy_notes' && replacement.getStore()) return replacement.getStore().strategy;
  return getDb().settings[key] ?? null;
}
function setSetting(key, value) {
  if (key === 'last_strategy_notes' && replacement.getStore()) {
    replacement.getStore().strategy = String(value);
    return;
  }
  return withLock(() => { getDb().settings[key] = String(value); scheduleSave(); });
}
function getAllSettings() { return { ...getDb().settings }; }

// ============ Agent 日志 ============
function logAgent(agentRole, action, status, detail, meta) {
  return withLock(() => {
    const log = { id: nextId('agent_logs'), agent_role: agentRole, action, status, detail: detail || '', meta: meta || null, created_at: now() };
    getDb().agent_logs.push(log);
    if (getDb().agent_logs.length > AGENT_LOG_RETENTION_LIMIT) {
      getDb().agent_logs = getDb().agent_logs.slice(-AGENT_LOG_RETENTION_LIMIT);
    }
    saveChange('agent_logs', log, { keep: AGENT_LOG_RETENTION_LIMIT });
    return log.id;
  });
}
function updateAgentLogMeta(id, meta = {}) {
  return withLock(() => {
    const log = getDb().agent_logs.find(item => item.id === parseInt(id, 10));
    if (!log) return null;
    const currentMeta = log.meta && typeof log.meta === 'object' ? log.meta : {};
    log.meta = { ...currentMeta, ...meta };
    saveChange('agent_logs', log, { keep: AGENT_LOG_RETENTION_LIMIT });
    return log;
  });
}
function updateAgentStatus(agentRole, status, currentTask) {
  return withLock(() => {
    getDb().agent_status[agentRole] = { status, current_task: currentTask, updated_at: now() };
    saveChange('agent_status', getDb().agent_status);
  });
}
function getAgentLogs(limit = 50) { return getDb().agent_logs.slice(-limit).reverse(); }
function getAgentStatuses() { return getDb().agent_status; }

// 搜索引擎任务和抓取记录不会改变正文更新时间或使文章清单失效。
function getIndexJobs() { return getDb().index_jobs; }
function setIndexJobs(jobs) {
  getDb().index_jobs = jobs;
  saveChange('index_jobs', jobs);
}
function setSearchInspections(results) {
  getDb().search_inspections = results.slice(0, 300);
  saveChange('search_inspections', getDb().search_inspections);
}
function setSearchPerformance(report) {
  getDb().search_performance = report;
  saveChange('search_performance', report);
}
function recordCrawl(engine, section, status) {
  const timestamp = now();
  const day = timestamp.slice(0, 10);
  const stats = getDb().crawl_stats;
  let entry = stats.find(row => row.day === day && row.engine === engine);
  if (!entry) {
    entry = { day, engine, total: 0, errors: 0, article: 0, sitemap: 0, robots: 0, other: 0 };
    stats.unshift(entry);
    if (stats.length > 150) stats.length = 150;
  }
  entry.total++;
  entry[section]++;
  if (status >= 400) entry.errors++;
  entry.last_seen = timestamp;
  saveChange('crawl_stats', stats);
}

// ============ 分类 ============
function getCategories() {
  const nowTs = Date.now();
  if (!replacement.getStore() && _cache.categories.data && (nowTs - _cache.categories.ts) < CATEGORIES_TTL) {
    return _cache.categories.data;
  }
  const result = contentDb().categories.slice().sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
  if (!replacement.getStore()) _cache.categories = { data: result, ts: nowTs };
  return result;
}
function getCategoryBySlug(slug) { return contentDb().categories.find(c => c.slug === slug) || null; }
function getCategoryById(id) { return contentDb().categories.find(c => c.id === id) || null; }
function upsertCategory(slug, name, description, sortOrder, parentId) {
  return withLock(() => {
    const db = contentDb();
    const existing = db.categories.find(c => c.slug === slug);
    if (existing) {
      existing.name = name; existing.description = description || ''; existing.sort_order = sortOrder || 0; existing.parent_id = parentId || null; existing.updated_at = now();
    } else {
      db.categories.push({ id: nextId('categories'), slug, name, description: description || '', sort_order: sortOrder || 0, parent_id: parentId || null, created_at: now(), updated_at: now() });
    }
    contentChanged();
  });
}
function addCategory(name, slug, description, sortOrder) {
  return withLock(() => {
    const id = nextId('categories');
    contentDb().categories.push({ id, slug: slug || name.toLowerCase().replace(/\s+/g, '-'), name, description: description || '', sort_order: sortOrder || 0, parent_id: null, created_at: now(), updated_at: now() });
    contentChanged();
    return id;
  });
}
function updateCategory(id, updates) {
  return withLock(() => {
    const cat = contentDb().categories.find(c => c.id === id);
    if (cat) { Object.assign(cat, updates); cat.updated_at = now(); contentChanged(); }
  });
}
function deleteCategory(id) {
  return withLock(() => {
    contentDb().categories = contentDb().categories.filter(c => c.id !== id);
    // 栏目删除后，文章必须重新归属到仍然有效的栏目。
    const fallbackId = ensureFallbackCategory(id);
    contentDb().pages.filter(p => p.category_id === id).forEach(p => { p.category_id = fallbackId; p.updated_at = now(); });
    contentChanged();
  });
}

// ============ 文章/页面 ============
function enrichPage(page) {
  const cats = contentDb().categories;
  const cat = page.category_id ? cats.find(c => c.id === page.category_id) : null;
  return { ...page, category_name: cat?.name || null, category_slug: cat?.slug || null };
}

function getPublishedPages(limit = 50, offset = 0, categoryId = null) {
  let pages = contentDb().pages.filter(p => p.status === 'published');
  if (categoryId) pages = pages.filter(p => p.category_id === categoryId);
  pages.sort((a, b) => (b.published_at || '').localeCompare(a.published_at || ''));
  return pages.slice(offset, offset + limit).map(enrichPage);
}

function getPageBySlug(slug) { const page = contentDb().pages.find(p => p.slug === slug); return page ? enrichPage(page) : null; }
function getPageById(id) { const page = contentDb().pages.find(p => p.id === id); return page ? enrichPage(page) : null; }

function getAllPages(status) {
  let pages = contentDb().pages.slice();
  if (status) pages = pages.filter(p => p.status === status);
  pages.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
  return pages.map(enrichPage);
}

function getPlannedPages(limit = 5) { return contentDb().pages.filter(p => p.status === 'planned').sort((a, b) => (a.created_at || '').localeCompare(b.created_at || '')).slice(0, limit); }

function claimPlannedPages(limit = 5, workerId = 'agent', lockMinutes = 30, articleId = null) {
  return withLock(() => {
    const nowStr = now();
    const expiresAt = timeAfterMinutes(lockMinutes);
    const candidates = contentDb().pages
      .filter(p => articleId === null || p.id === articleId)
      .filter(p =>
        p.status === 'planned' ||
        (p.status === 'writing' && (!p.lock_expires_at || p.lock_expires_at <= nowStr))
      )
      .filter(p => !p.next_retry_at || p.next_retry_at <= nowStr)
      .sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''))
      .slice(0, limit);

    for (const page of candidates) {
      page.status = 'writing';
      page.claim_id = randomUUID();
      page.claimed_by = workerId;
      page.claimed_at = nowStr;
      page.lock_expires_at = expiresAt;
      page.attempt_count = (parseInt(page.attempt_count, 10) || 0) + 1;
      page.updated_at = nowStr;
    }
    if (!replacement.getStore()) for (const page of candidates) saveChange('pages', page);
    return candidates.map(enrichPage);
  });
}

function clearPageClaim(page) {
  page.claim_id = null;
  page.claimed_by = null;
  page.claimed_at = null;
  page.lock_expires_at = null;
}

// 同一写手可以多次领取同一篇文章，必须核对每次领取的唯一标识。
function currentPageClaim(claim) {
  if (!claim?.claim_id) return null;
  const page = contentDb().pages.find(p => p.id === claim.id);
  return page?.status === 'writing' && page.claim_id === claim.claim_id &&
    page.claimed_by === claim.claimed_by && page.lock_expires_at > now() ? page : null;
}

function renewPageClaim(claim, minutes = 45) {
  const page = currentPageClaim(claim);
  if (!page) return false;
  page.lock_expires_at = timeAfterMinutes(minutes);
  if (!replacement.getStore()) saveChange('pages', page);
  return true;
}

function releasePageClaim(id, updates = {}, claim) {
  return withLock(() => {
    const page = currentPageClaim(claim);
    if (!page || page.id !== id) return null;
    Object.assign(page, updates);
    clearPageClaim(page);
    page.updated_at = now();
    contentChanged(page);
    return enrichPage(page);
  });
}

function insertPage(page) {
  return withLock(() => {
    const id = nextId('pages');
    const nowStr = now();
    const categoryId = resolveRequiredCategoryId(page.category_id);
    const slug = String(page.slug || '').trim() ||
      allocateArticleSlug(page.title, id, new Set(contentDb().pages.map(item => item.slug)));
    contentDb().pages.push({
      id, slug, title: page.title, category_id: categoryId,
      template: page.template || 'article', summary: page.summary || '',
      content_md: page.content_md || '', content_html: page.content_html || '',
      cover_image: page.cover_image || null,
      cover_thumbnail: page.cover_thumbnail || null,
      image_alt: page.image_alt || null,
      image_prompt: page.image_prompt || null,
      image_review_status: page.image_review_status || null,
      image_review_reason: page.image_review_reason || null,
      image_provider: page.image_provider || null,
      image_model: page.image_model || null,
      image_generated_at: page.image_generated_at || null,
      status: page.status || 'draft',
      featured: page.featured || 0, view_count: 0,
      seo_title: page.seo_title || null, seo_description: page.seo_description || null,
      seo_keywords: page.seo_keywords || null, schema_json: page.schema_json || null,
      source_urls: page.source_urls || null, fact_check: page.fact_check || null,
      published_at: page.published_at || null, created_at: nowStr, updated_at: nowStr,
    });
    contentChanged(contentDb().pages.at(-1));
    return id;
  });
}

function updatePage(id, updates, { reason } = {}) {
  return withLock(() => {
    const page = contentDb().pages.find(p => p.id === id);
    if (page) {
      if (!replacement.getStore() && require('../utils/revisions').captureRevision(page, updates, reason) && !updates.revised_at) {
        updates = { ...updates, revised_at: new Date().toISOString(), revision_note: reason || '编辑修订' };
      }
      if (page.status === 'writing' && updates.status && updates.status !== 'writing') clearPageClaim(page);
      if ('slug' in updates && !String(updates.slug || '').trim()) updates = { ...updates, slug: page.slug };
      Object.assign(page, updates);
      page.category_id = resolveRequiredCategoryId(page.category_id);
      page.updated_at = now();
      contentChanged(page);
    }
  });
}

function deletePage(id) {
  return withLock(() => {
    contentDb().pages = contentDb().pages.filter(p => p.id !== id);
    if (!replacement.getStore()) data.revisions = data.revisions.filter(row => row.articleId !== id);
    if (!replacement.getStore()) data.maintenance = data.maintenance.filter(row => row.articleId !== id);
    contentChanged();
  });
}

function getStats() {
  const nowTs = Date.now();
  if (!replacement.getStore() && _cache.stats.data && (nowTs - _cache.stats.ts) < STATS_TTL) {
    return _cache.stats.data;
  }
  const db = contentDb();
  const nowStr = now().split(' ')[0];
  const result = {
    totalArticles: db.pages.filter(p => p.status === 'published').length,
    totalDrafts: db.pages.filter(p => p.status === 'draft').length,
    totalPlanned: db.pages.filter(p => p.status === 'planned').length,
    totalCategories: db.categories.length,
    totalPageviews: db.analytics.filter(a => a.event_type === 'pageview').length,
    todayPageviews: db.analytics.filter(a => a.event_type === 'pageview' && a.created_at > nowStr).length,
    totalProviders: db.ai_providers.length,
    activeProviders: db.ai_providers.filter(p => p.enabled).length,
    totalAgentLogs: db.agent_logs.length,
    lastArticle: [...db.pages].reverse().find(p => p.status === 'published') || null,
  };
  if (!replacement.getStore()) _cache.stats = { data: result, ts: nowTs };
  return result;
}

// ============ 分析数据 ============
function recordAnalytics(input) {
  // F) event_type 白名单
  if (!ALLOWED_EVENT_TYPES.has(input.event_type)) return;

  return withLock(() => {
    const db = getDb();

    if (input.visit_id) {
      const previous = db.analytics.findLast(row => row.visit_id === input.visit_id &&
        row.page_id === input.page_id && row.event_type === input.event_type);
      if (previous) {
        if (input.event_type !== 'pageview' && input.value > previous.value) {
          previous.value = input.value;
          saveChange('analytics', previous, { keep: db.analytics.length });
        }
        return;
      }
    }
    // E) 数据归档：超过上限时保留最近 N 条
    if (db.analytics.length >= ANALYTICS_MAX) {
      db.analytics = db.analytics.slice(-ANALYTICS_KEEP);
    }

    const event = { id: nextId('analytics'), page_id: input.page_id || null, page_slug: input.page_slug,
      event_type: input.event_type, visit_id: input.visit_id, value: input.value ?? null, created_at: now() };
    db.analytics.push(event);
    const page = input.event_type === 'pageview' && input.page_id ? db.pages.find(p => p.id === input.page_id) : null;
    if (page) page.view_count = (page.view_count || 0) + 1;
    saveChange('analytics', event, { keep: db.analytics.length, views: page?.view_count });
  });
}

// D) getAnalyticsSummary — 用 Map 索引优化 O(N×M) → O(N+M)
function getAnalyticsSummary(days = 30) {
  const db = contentDb();
  const cutoff = timeAfterMinutes(-days * 1440);

  // 一次性构建 page_id -> analytics[] 索引
  const analyticsByPage = new Map();
  for (const a of db.analytics) {
    if (a.created_at > cutoff && a.page_id != null) {
      let arr = analyticsByPage.get(a.page_id);
      if (!arr) { arr = []; analyticsByPage.set(a.page_id, arr); }
      arr.push(a);
    }
  }

  return db.pages.filter(p => p.status === 'published').map(page => {
    const events = analyticsByPage.get(page.id) || [];
    const views = events.filter(a => a.event_type === 'pageview').length;
    const timeValues = events.filter(a => a.event_type === 'time_on_page' && Number.isFinite(a.value)).map(a => a.value);
    const scrollValues = events.filter(a => a.event_type === 'scroll_depth' && Number.isFinite(a.value)).map(a => a.value);
    return { slug: page.slug, title: page.title, category_id: page.category_id, status: page.status, views, avg_time: timeValues.length ? Math.round(timeValues.reduce((a, b) => a + b, 0) / timeValues.length * 10) / 10 : 0, avg_scroll: scrollValues.length ? Math.round(scrollValues.reduce((a, b) => a + b, 0) / scrollValues.length * 10) / 10 : 0, };
  }).sort((a, b) => b.views - a.views);
}

// ============ 调度 ============
function getSchedules() { return getDb().schedule; }
function updateScheduleLastRun(id) {
  return withLock(() => {
    const s = getDb().schedule.find(s => s.id === id);
    if (s) { s.last_run = now(); saveChange('schedule', getDb().schedule); }
  });
}
function getScheduleByType(taskType) { return getDb().schedule.find(s => s.task_type === taskType) || null; }
function addSchedule(taskType, cronExpr, description) {
  return withLock(() => {
    const db = getDb();
    const id = Math.max(db._counters.schedule || 0, ...db.schedule.map(s => s.id)) + 1;
    db._counters.schedule = id;
    delete db.removed_default_schedules[taskType];
    db.schedule.push({ id, task_type: taskType, cron_expr: cronExpr, description, enabled: 1, last_run: null });
    scheduleSave();
    return id;
  });
}
function updateSchedule(id, updates) {
  return withLock(() => {
    const s = getDb().schedule.find(s => s.id === id);
    if (s) { Object.assign(s, updates); scheduleSave(); }
  });
}
function deleteSchedule(id) {
  return withLock(() => {
    const db = getDb();
    const removed = db.schedule.find(s => s.id === id);
    if (!removed) return;
    db.schedule = db.schedule.filter(s => s.id !== id);
    db._counters.schedule = Math.max(db._counters.schedule || 0, id);
    // 只记住管理员明确删除的最后一条内置任务。升级时仍补齐旧库缺少的新任务。
    if (DEFAULT_DATA.schedule.some(s => s.task_type === removed.task_type) &&
        !db.schedule.some(s => s.task_type === removed.task_type)) {
      db.removed_default_schedules[removed.task_type] = true;
    }
    scheduleSave();
  });
}

// ============ 模板历史 ============
function saveTemplateHistory(filePath, content, changeNote) {
  return withLock(() => {
    getDb().template_history.push({ id: nextId('template_history'), file_path: filePath, content, change_note: changeNote, created_at: now() });
    scheduleSave();
  });
}
function getLatestTemplateHistory(filePath) { const items = getDb().template_history.filter(h => h.file_path === filePath); return items.length > 0 ? items[items.length - 1] : null; }

// 仅在候选内容通过检查并且磁盘保存成功后替换原站。中途退出无需恢复半成品。
async function replaceContent(build, beforeCommit = () => {}) {
  if (rebuilding) throw new Error('正在重新规划内容，请勿重复提交');
  const live = getDb();
  const revision = contentRevision;
  const draft = {
    pages: [], categories: [], analytics: [],
    _counters: { ...live._counters },
    ai_providers: live.ai_providers, agent_logs: live.agent_logs,
    strategy: '', revision: randomUUID(),
  };
  rebuilding = true;
  try {
    const result = await replacement.run(draft, async () => {
      const outcome = await build();
      const catalog = require('../utils/publication').getPublicationCatalog();
      if (!catalog.articles.length) throw new Error('没有通过发布检查的候选文章');
      return outcome;
    });
    beforeCommit();
    if (revision !== contentRevision || live.pages.some(page => page.status === 'writing')) {
      throw new Error('原站内容已变更或正在写作，已放弃本次替换');
    }
    const snapshot = {
      ...live,
      pages: structuredClone(draft.pages), categories: structuredClone(draft.categories),
      analytics: [], research: [], revisions: [], maintenance: [], decisions: [], template_history: [], index_jobs: [], crawl_stats: [], search_inspections: [], search_performance: {},
      settings: { ...live.settings, last_strategy_notes: draft.strategy },
      _counters: { ...live._counters, categories: draft._counters.categories, pages: draft._counters.pages,
        analytics: 0, template_history: 0 },
    };
    store.backupBeforeReset(live);
    try {
      persistNow(snapshot);
    } catch (error) {
      // 主文件可能已替换而副本写入失败。立即回写原库，失败时仍由正常保存队列继续重试。
      try { saveDb(); } catch {}
      throw error;
    }
    Object.assign(live, snapshot);
    contentRevision++;
    _invalidateCache();
    return result;
  } finally {
    rebuilding = false;
  }
}

process.on('exit', () => {
  try { if (dirty || activeSave || delta?.dirty) saveDb(); }
  catch { process.exitCode = 1; }
  finally { delta?.close(); }
});

// ============ 广告管理 ============
function getAds() { return getDb().ads || []; }
function getActiveAds(position) {
  let ads = getAds().filter(a => a.enabled);
  if (position) ads = ads.filter(a => a.position === position);
  return ads.sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
}
function addAd(ad) {
  const id = nextId('ads');
  getDb().ads.push({ id, title: ad.title || '', content: ad.content || '', image_url: ad.image_url || '', link_url: ad.link_url || '', position: ad.position || 'sidebar', enabled: true, sort_order: ad.sort_order || 0, created_at: now() });
  scheduleSave();
  return id;
}
function updateAd(id, updates) {
  const ad = getDb().ads.find(a => a.id === id);
  if (ad) { Object.assign(ad, updates); scheduleSave(); }
}
function deleteAd(id) {
  getDb().ads = getDb().ads.filter(a => a.id !== id);
  scheduleSave();
}

// ============ 友情链接 ============
function getFriendLinks() { return getDb().friend_links || []; }
function getActiveFriendLinks() { return getFriendLinks().filter(l => l.enabled).sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0)); }
function addFriendLink(link) {
  const id = nextId('friend_links');
  getDb().friend_links.push({ id, name: link.name || '', url: link.url || '', logo_url: link.logo_url || '', description: link.description || '', enabled: true, sort_order: link.sort_order || 0, created_at: now() });
  scheduleSave();
  return id;
}
function updateFriendLink(id, updates) {
  const link = getDb().friend_links.find(l => l.id === id);
  if (link) { Object.assign(link, updates); scheduleSave(); }
}
function deleteFriendLink(id) {
  getDb().friend_links = getDb().friend_links.filter(l => l.id !== id);
  scheduleSave();
}

module.exports = {
  initDb, getDb, saveDb, getPersistenceStatus, ensureDefaultSchedules, ensureDefaultSettings, repairProviderAutoDisables,
  getAdmin, initializeAdminPassword, setAdminPassword,
  getAIProviders, getConfiguredAIProviders, getActiveAIProvider, addAIProvider, updateAIProvider, deleteAIProvider, incrementProviderUsage,
  getImageProviders, addImageProvider, updateImageProvider, deleteImageProvider, incrementImageProviderUsage,
  getSetting, setSetting, getAllSettings,
  logAgent, updateAgentLogMeta, updateAgentStatus, getAgentLogs, getAgentStatuses,
  getCategories, getCategoryBySlug, getCategoryById, upsertCategory, addCategory, updateCategory, deleteCategory,
  getContentRevision: () => replacement.getStore()?.revision ?? contentRevision,
  isStagingContent: () => !!replacement.getStore(),
  isRebuilding: () => rebuilding,
  getIndexJobs, setIndexJobs, setSearchInspections, setSearchPerformance, recordCrawl,
  getPublishedPages, getPageBySlug, getPageById, getAllPages, getPlannedPages, claimPlannedPages, renewPageClaim, releasePageClaim, retryTimeAfterAttempts, repairExistingPageCategories, recoverExpiredWritingPages, repairPublishedContentQuality, insertPage, updatePage, deletePage,
  enrichPage, getStats,
  recordAnalytics, getAnalyticsSummary, saveRecords,
  getSchedules, updateScheduleLastRun, getScheduleByType, addSchedule, updateSchedule, deleteSchedule,
  saveTemplateHistory, getLatestTemplateHistory, replaceContent,
  getAds, getActiveAds, addAd, updateAd, deleteAd,
  getFriendLinks, getActiveFriendLinks, addFriendLink, updateFriendLink, deleteFriendLink,
  AGENT_LOG_RETENTION_LIMIT
};
