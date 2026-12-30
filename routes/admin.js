/**
 * 后台管理路由 v3 — 安全加固版
 * 随机 Session + bcrypt + CSRF + 登录限流 + 安全 Cookie
 */
const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { getConfig, refreshConfig } = require('../config');
const db = require('../db/database');
const { testConnection } = require('../ai/client');
const { buildPagination } = require('./pagination');
const { AGENT_ROLES, AGENT_ROLE_NAMES, buildAgentStatuses } = require('./agent-status');
const { enrichAgentLogsAI } = require('./agent-log-ai');
const { buildActivityBrief, buildWeeklyActivity } = require('./admin-activity-brief');
const { checkPublication, getPublicationCatalog, REASONS } = require('../utils/publication');
const { auditEvidence } = require('../utils/evidence');
const { historyFor, versionOf, restoreRevision } = require('../utils/revisions');
const { validateCategoryInput } = require('../ai/category-policy');
const { listFrontendThemes, resolveFrontendTheme, isValidFrontendTheme } = require('./frontend-theme');
const { BACKUP_SECTIONS, buildBackupZip, inspectBackupInput, normalizeSections, restoreBackup } = require('../utils/admin-backup');
const { parseMultipartForm } = require('../utils/multipart-form');
const selfUpdate = require('../utils/self-update');
const { buildModelRankingRows, buildImageModelRankingRows, normalizeManualRankings } = require('../ai/model-intelligence');
const { withAgentLogContext } = require('../ai/agent-log-context');
const {
  AI_AGENT_DISABLED_MESSAGE,
  isAIAgentEnabled,
  isAIAgentAutomationEnabled,
  assertAIAgentEnabled,
  isAIAgentDisabledError,
  runAIAgentOperation,
  getAIAgentRuntimeEpoch,
  stopAIAgentRuntime,
  resumeAIAgentRuntime,
} = require('../ai/agent-control');
const {
  ADMIN_SETUP_TOKEN_HASH_SETTING,
  ADMIN_SETUP_TOKEN_CREATED_AT_SETTING,
  verifyAdminSetupToken,
} = require('../utils/admin-security');

// ============ 常量 ============
const SESSION_TTL = 24 * 60 * 60 * 1000; // 24 小时
const loginAttempts = new Map(); // ip -> { count, lastAttempt }
const LOGIN_LIMIT = 5;
const AGENT_DISABLED_MESSAGE = AI_AGENT_DISABLED_MESSAGE || 'AI Agent 总开关已关闭，网站当前仅保留浏览功能';

function normalizeSettingValue(value) {
  if (Array.isArray(value)) return value[value.length - 1] ?? '';
  return value;
}

function normalizeMultiLineSecretInput(value) {
  if (Array.isArray(value)) return value.join('\n');
  return value;
}

function normalizeTavilyKeyInput(value) {
  const { parseTavilyKeys } = require('../ai/search');
  return parseTavilyKeys(normalizeMultiLineSecretInput(value)).join('\n');
}

function normalizeImageProviderKeyInput(value) {
  const { parseImageProviderKeys } = require('../ai/article-image');
  return parseImageProviderKeys(normalizeSettingValue(value)).join('\n');
}

function normalizePositiveSetting(value, fallback, min = 0, max = 100000) {
  const num = parseInt(normalizeSettingValue(value), 10);
  if (!Number.isFinite(num)) return String(fallback);
  return String(Math.max(min, Math.min(max, num)));
}

function normalizeIndexNowKey(value) {
  const key = String(normalizeSettingValue(value) || '').trim();
  return /^[a-f0-9]{32,64}$/i.test(key) ? key : '';
}

function normalizeAgentRoleFilter(query = {}, allowedRoles = AGENT_ROLES) {
  const raw = query.roles;
  const values = Array.isArray(raw) ? raw : String(raw || '').split(',');
  const allowed = new Set(allowedRoles || []);
  const seen = new Set();
  return values
    .flatMap(value => String(value || '').split(','))
    .map(value => value.trim())
    .filter(value => {
      if (!value || !allowed.has(value) || seen.has(value)) return false;
      seen.add(value);
      return true;
    });
}

function buildAgentLogPaginationQuery(selectedAgentRoles = []) {
  return selectedAgentRoles.length > 0 ? { roles: selectedAgentRoles.join(',') } : {};
}

function getManualModelRankingsSetting() {
  return normalizeManualRankings(db.getSetting('model_intelligence_manual_rankings') || '[]');
}

function getManualImageModelRankingsSetting() {
  return normalizeManualRankings(db.getSetting('image_model_intelligence_manual_rankings') || '[]');
}

function getModelRankingSnapshot() {
  try {
    const parsed = JSON.parse(db.getSetting('model_intelligence_rankings') || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function isMasterSwitchCancellation(err) {
  return err?.code === 'AI_AGENT_DISABLED'
    || (typeof isAIAgentDisabledError === 'function' && isAIAgentDisabledError(err));
}

function syncAIAutomationRuntime() {
  const scheduler = require('../scheduler');
  if (typeof scheduler.syncAutomationRuntime === 'function') {
    return scheduler.syncAutomationRuntime();
  }

  // 兼容尚未提供统一同步入口的旧调度器。
  if (typeof scheduler.stopScheduler === 'function') scheduler.stopScheduler();
  if (!isAIAgentAutomationEnabled()) return { active: false, reason: 'disabled' };

  const config = getConfig();
  const mode = config.work_mode === 'rage' ? 'rage' : 'smart';
  const level = Math.max(1, Math.min(10, parseInt(config.rage_level, 10) || 3));
  if (mode === 'rage' && typeof scheduler.startRageMode === 'function') {
    return scheduler.startRageMode(level);
  }
  if (typeof scheduler.startScheduler === 'function') return scheduler.startScheduler();
  return { active: false, reason: 'scheduler_unavailable' };
}

function getAutomationRuntimeStatus() {
  try {
    const scheduler = require('../scheduler');
    if (typeof scheduler.getAutomationRuntimeStatus === 'function') {
      return scheduler.getAutomationRuntimeStatus();
    }
  } catch {}
  return {
    active: false,
    enabled: isAIAgentAutomationEnabled(),
    mode: getConfig().work_mode === 'rage' ? 'rage' : 'smart',
  };
}

function rejectDisabledAIAgentJSON(res) {
  try {
    assertAIAgentEnabled();
    return false;
  } catch (err) {
    if (!isMasterSwitchCancellation(err)) throw err;
    res.status(503).json({ success: false, code: 'AI_AGENT_DISABLED', error: AGENT_DISABLED_MESSAGE });
    return true;
  }
}

function rejectDisabledAIAgentRedirect(res, path = '/admin') {
  try {
    assertAIAgentEnabled();
    return false;
  } catch (err) {
    if (!isMasterSwitchCancellation(err)) throw err;
    const separator = path.includes('?') ? '&' : '?';
    res.redirect(path + separator + 'error=' + encodeURIComponent(AGENT_DISABLED_MESSAGE));
    return true;
  }
}

function queueVisionCapabilityRefresh(providers = null, options = {}) {
  if (!isAIAgentEnabled()) return false;
  const epoch = typeof getAIAgentRuntimeEpoch === 'function' ? getAIAgentRuntimeEpoch() : undefined;
  setTimeout(async () => {
    try {
      assertAIAgentEnabled({ epoch });
      const { ensureVisionProviderCapabilities } = require('../ai/client');
      const targets = providers || db.getAIProviders().filter(p => p.enabled);
      await ensureVisionProviderCapabilities(targets, { timeoutMs: 60 * 1000, ...options });
      assertAIAgentEnabled({ epoch });
    } catch (err) {
      if (isMasterSwitchCancellation(err)) return;
      try { db.logAgent('technician', '视觉模型能力检测', 'failed', err.message); } catch {}
    }
  }, 0);
  return true;
}

const LOGIN_LOCKOUT = 15 * 60 * 1000; // 15 分钟

// ============ 会话管理（持久化到数据库） ============
function createSession(ip) {
  // 清理过期会话
  const now = Date.now();
  const allSettings = db.getAllSettings();
  const sessionsRaw = allSettings._sessions || '{}';
  let sessions;
  try { sessions = JSON.parse(sessionsRaw); } catch { sessions = {}; }
  for (const [id, s] of Object.entries(sessions)) { if (now - s.created > SESSION_TTL) delete sessions[id]; }

  const id = crypto.randomBytes(32).toString('hex');
  const csrf = crypto.randomBytes(32).toString('hex');
  sessions[id] = {
    created: now,
    ip,
    admin: true,
    csrf,
    auth_version: parseInt(db.getAdmin().auth_version, 10) || 0,
  };
  db.setSetting('_sessions', JSON.stringify(sessions));
  return { id, csrf };
}

function getSession(sid) {
  if (!sid) return null;
  const sessionsRaw = db.getSetting('_sessions') || '{}';
  let sessions;
  try { sessions = JSON.parse(sessionsRaw); } catch { return null; }
  const s = sessions[sid];
  if (!s) return null;
  if (Date.now() - s.created > SESSION_TTL) { delete sessions[sid]; db.setSetting('_sessions', JSON.stringify(sessions)); return null; }
  const currentAuthVersion = parseInt(db.getAdmin().auth_version, 10) || 0;
  if (!Number.isInteger(s.auth_version) || s.auth_version !== currentAuthVersion) {
    delete sessions[sid];
    db.setSetting('_sessions', JSON.stringify(sessions));
    return null;
  }
  return s;
}

function deleteSession(sid) {
  if (!sid) return;
  const sessionsRaw = db.getSetting('_sessions') || '{}';
  let sessions;
  try { sessions = JSON.parse(sessionsRaw); } catch { return; }
  delete sessions[sid];
  db.setSetting('_sessions', JSON.stringify(sessions));
}

function getSecureFlag(req) {
  return (req.secure || req.headers['x-forwarded-proto'] === 'https') ? '; Secure' : '';
}

// ============ Cookie 解析 ============
router.use((req, res, next) => {
  req.cookies = {};
  const cookieHeader = req.headers.cookie;
  if (cookieHeader) {
    cookieHeader.split(';').forEach(c => {
      const [key, val] = c.trim().split('=');
      if (key && val) req.cookies[key] = decodeURIComponent(val);
    });
  }
  next();
});

// ============ 会话中间件 ============
router.use((req, res, next) => {
  const sid = req.cookies?.admin_session;
  req.session = getSession(sid);
  req.sessionId = sid || null;
  next();
});

// ============ 登录认证中间件 ============
function requireAuth(req, res, next) {
  const publicMethod = req.method === 'GET' || req.method === 'POST';
  if (publicMethod && (req.path === '/login' || req.path === '/setup')) return next();
  if (req.session && req.session.admin) return next();
  return res.redirect('/admin/login');
}

// ============ CSRF 验证中间件 ============
function requireCsrf(req, res, next) {
  // session 不存在或已过期 → 重新登录
  if (!req.session || !req.session.csrf) {
    return res.redirect('/admin/login');
  }
  const token = req.body?.csrf_token || req.headers['x-csrf-token'];
  if (!token || token !== req.session.csrf) {
    // CSRF 不匹配 → 可能是旧页面，重新登录
    return res.redirect('/admin/login');
  }
  next();
}

// 需要认证的路由
router.use(requireAuth);

// 注入 CSRF token 到所有模板
router.use((req, res, next) => {
  res.locals.csrfToken = req.session?.csrf || '';
  res.set('Cache-Control', 'private, no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.locals.consoleAgentEnabled = isAIAgentEnabled();
  next();
});

require('./admin-indexing').registerIndexing(router, requireCsrf);
require('./admin-editorial').registerEditorial(router, requireCsrf);

// ============ 登录页面 ============
router.get('/login', (req, res) => {
  const admin = db.getAdmin();
  if (!admin.setup) return res.redirect('/admin/setup');
  res.render('admin/login', { title: '登录', error: req.query.error });
});

router.get('/setup', (req, res) => {
  const admin = db.getAdmin();
  if (admin.setup) return res.redirect('/admin/login');
  res.render('admin/setup', { title: '初始化设置', error: req.query.error });
});

router.post('/setup', (req, res) => {
  const admin = db.getAdmin();
  if (admin.setup) return res.status(404).send('Not Found');

  const { setup_token, password, password2 } = req.body;
  const tokenValid = verifyAdminSetupToken(
    setup_token,
    db.getSetting(ADMIN_SETUP_TOKEN_HASH_SETTING),
    db.getSetting(ADMIN_SETUP_TOKEN_CREATED_AT_SETTING),
  );
  if (!tokenValid) {
    return res.status(403).render('admin/setup', { title: '初始化设置', error: '初始化令牌无效或已过期，请重启服务并查看最新启动日志' });
  }
  if (!password || password.length < 12) {
    return res.status(400).render('admin/setup', { title: '初始化设置', error: '密码至少12位' });
  }
  if (password !== password2) {
    return res.status(400).render('admin/setup', { title: '初始化设置', error: '两次密码不一致' });
  }
  const hash = bcrypt.hashSync(password, 12);
  if (!db.initializeAdminPassword(hash)) return res.status(404).send('Not Found');
  db.setSetting(ADMIN_SETUP_TOKEN_HASH_SETTING, '');
  db.setSetting(ADMIN_SETUP_TOKEN_CREATED_AT_SETTING, '');
  db.setSetting('_sessions', '{}');
  const sess = createSession(req.ip);
  res.setHeader('Set-Cookie', `admin_session=${sess.id}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=86400${getSecureFlag(req)}`);
  res.redirect('/admin');
});

// ============ 登录（限流 + bcrypt 兼容 SHA-256）============
router.post('/login', (req, res) => {
  const ip = req.ip;
  const attempt = loginAttempts.get(ip);
  if (attempt && attempt.count >= LOGIN_LIMIT && Date.now() - attempt.lastAttempt < LOGIN_LOCKOUT) {
    return res.redirect('/admin/login?error=' + encodeURIComponent('登录尝试过多，请 15 分钟后重试'));
  }

  const { password } = req.body;
  const admin = db.getAdmin();
  let authenticated = false;

  // 先尝试 bcrypt
  if (admin.password && admin.password.startsWith('$2')) {
    try { authenticated = bcrypt.compareSync(password || '', admin.password); } catch {}
  }

  // 兼容旧的 SHA-256
  if (!authenticated) {
    const sha256 = crypto.createHash('sha256').update(password || '').digest('hex');
    if (sha256 === admin.password) {
      authenticated = true;
      // 自动升级为 bcrypt
      try { db.setAdminPassword(bcrypt.hashSync(password, 12)); } catch {}
    }
  }

  if (authenticated) {
    loginAttempts.delete(ip);
    const sess = createSession(req.ip);
    res.setHeader('Set-Cookie', `admin_session=${sess.id}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=86400${getSecureFlag(req)}`);
    res.redirect('/admin');
  } else {
    const a = loginAttempts.get(ip) || { count: 0 };
    loginAttempts.set(ip, { count: a.count + 1, lastAttempt: Date.now() });
    res.redirect('/admin/login?error=' + encodeURIComponent('密码错误'));
  }
});

// ============ 登出 ============
router.get('/logout', (req, res) => {
  deleteSession(req.sessionId);
  res.setHeader('Set-Cookie', `admin_session=; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=0${getSecureFlag(req)}`);
  res.redirect('/admin/login');
});

// ============ 仪表盘 ============
router.get('/', (req, res) => {
  const config = getConfig();
  const agentEnabled = isAIAgentEnabled();
  const stats = db.getStats();
  const rawAgentLogs = db.getAgentLogs(200);
  const agentLogs = enrichAgentLogsAI(rawAgentLogs.slice(0, 30));
  const agentStatuses = buildAgentStatuses(db.getAgentStatuses(), rawAgentLogs);
  const schedules = db.getSchedules();
  let outage = { active: false };
  try { outage = require('../ai/client').getOutageStatus(); } catch {}
  let rageStatus = { active: false, level: 3 };
  try { rageStatus = require('../scheduler').getRageModeStatus(); } catch {}
  const workMode = config.work_mode || 'smart';
  const activityBrief = buildActivityBrief({ logs: rawAgentLogs, stats, config });
  const autonomyPlan = require('../ai/autonomy-executor').currentPlan();
  const usage = require('../ai/usage').usageReport();
  const materials = require('../ai/research').currentLibrary();
  const search = require('../utils/search-feedback').searchFeedback();
  res.locals.overview = {
    activity: buildWeeklyActivity(db.getDb()),
    storage: db.getPersistenceStatus(),
    rebuilding: db.isRebuilding(),
    catalog: getPublicationCatalog().summary,
    waiting: db.getIndexJobs().filter(job => ['pending', 'retrying'].includes(job.state)).length,
    pendingReviews: autonomyPlan.pendingReviews,
    usage: usage.total,
    research: materials.length,
    reuse: materials.reduce((total, item) => total + item.hits, 0),
    observed: search.available && !search.stale ? { clicks: search.clicks, impressions: search.impressions } : null,
  };
  const automationRuntimeStatus = getAutomationRuntimeStatus();
  res.render('admin/dashboard', { title: '控制面板', stats, agentLogs, agentStatuses, agentRoles: AGENT_ROLES, agentRoleNames: AGENT_ROLE_NAMES, schedules, outage, rageStatus, workMode, activityBrief, autonomyPlan, agentEnabled, aiAgentEnabled: agentEnabled, automationRuntimeStatus, getConfig, csrfToken: req.session?.csrf || '', success: req.query.success, error: req.query.error });
});

// ============ 系统更新 ============
router.get('/update', async (req, res) => {
  const status = await selfUpdate.buildUpdateStatus();
  res.render('admin/update', {
    title: '系统更新',
    status,
    csrfToken: req.session?.csrf || '',
    success: req.query.success,
    error: req.query.error,
  });
});

router.get('/update/check', async (req, res) => {
  try {
    const status = await selfUpdate.buildUpdateStatus();
    res.json({ success: true, status });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

router.post('/update/run', requireCsrf, async (req, res) => {
  try {
    const result = await selfUpdate.requestSelfUpdate();
    const status = await selfUpdate.buildUpdateStatus();
    res.json({ success: true, result, status });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// ============ 系统设置 ============
router.get('/settings', (req, res) => {
  try { require('../utils/search-engine-submit').getOrCreateIndexNowKey(db); refreshConfig(); } catch {}
  const config = getConfig();
  res.render('admin/settings', { title: '系统设置', config, csrfToken: req.session?.csrf || '', success: req.query.success, error: req.query.error });
});

router.post('/settings', requireCsrf, (req, res) => {
  try {
    if (req.body.site_url !== undefined) {
      let url;
      try { url = new URL(String(normalizeSettingValue(req.body.site_url))); } catch {}
      if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
        return res.redirect('/admin/settings?error=' + encodeURIComponent('网站地址需为完整的站点根网址，例如 https://example.com'));
      }
      req.body.site_url = url.origin;
    }
    const fields = [
      'site_title', 'site_description', 'site_theme', 'site_direction', 'site_language', 'site_url',
      'tavily_api_key',
      'indexing_push_enabled', 'indexnow_enabled', 'indexnow_key', 'baidu_push_enabled', 'baidu_push_endpoint',
      'indexing_quality_gate_enabled', 'indexing_min_words', 'indexing_min_fact_anchors', 'indexing_require_sources',
      'moa_enabled', 'image_generation_enabled', 'image_cleanup_keep_days', 'image_cleanup_max_mb',
    ];
    let shouldRefreshVision = false;
    for (const field of fields) {
      if (req.body[field] === undefined) continue;
      let value = normalizeSettingValue(req.body[field]);
      if (field === 'tavily_api_key') value = normalizeTavilyKeyInput(req.body[field]);
      if (field === 'tavily_api_key' && !value) continue;
      if (field === 'baidu_push_endpoint') {
        value = String(value || '').trim();
        if (req.body.clear_baidu_endpoint === '1') value = '';
        else if (!value) continue;
      }
      if (field === 'indexnow_key') value = normalizeIndexNowKey(req.body[field]);
      if (field === 'indexing_min_words') value = normalizePositiveSetting(req.body[field], 800, 200, 5000);
      if (field === 'indexing_min_fact_anchors') value = normalizePositiveSetting(req.body[field], 2, 0, 20);
      if (field === 'image_cleanup_keep_days') value = normalizePositiveSetting(req.body[field], 180, 1, 3650);
      if (field === 'image_cleanup_max_mb') value = normalizePositiveSetting(req.body[field], 2048, 50, 102400);
      if (field === 'image_generation_enabled' && value === '1') shouldRefreshVision = true;
      db.setSetting(field, value);
    }
    if (!db.getSetting('indexnow_key')) require('../utils/search-engine-submit').getOrCreateIndexNowKey(db);
    refreshConfig();
    require('../utils/search-engine-submit').resumeIndexQueue();
    if (shouldRefreshVision) queueVisionCapabilityRefresh();
    res.redirect('/admin/settings?success=1');
  } catch (err) { res.redirect('/admin/settings?error=' + encodeURIComponent(err.message)); }
});

router.post('/settings/tavily/save', requireCsrf, (req, res) => {
  try {
    const keys = req.body.clear === '1' ? '' : normalizeTavilyKeyInput(req.body.tavily_api_key ?? '');
    if (!keys && req.body.clear !== '1') return res.status(400).json({ success: false, error: '请填写新密钥，或选择清空已保存的密钥' });
    db.setSetting('tavily_api_key', keys);
    refreshConfig();
    res.json({
      success: true,
      count: keys ? keys.split('\n').filter(Boolean).length : 0,
    });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

router.post('/settings/tavily/test', requireCsrf, async (req, res) => {
  try {
    if (rejectDisabledAIAgentJSON(res)) return;
    const { testTavilyKeys, maskTavilyKey } = require('../ai/search');
    const keys = normalizeTavilyKeyInput(req.body.tavily_api_key) || db.getSetting('tavily_api_key') || '';
    const results = await testTavilyKeys(keys);
    res.json({
      success: true,
      total: results.length,
      valid: results.filter(item => item.ok).length,
      results: results.map(item => ({ ...item, key: maskTavilyKey(item.key) })),
    });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// ============ 前台模板设置 ============
router.get('/templates', (req, res) => {
  const config = getConfig();
  const currentTheme = resolveFrontendTheme(config.frontend_theme);
  res.render('admin/templates', {
    title: '模板设置',
    themes: listFrontendThemes(),
    currentThemeId: currentTheme.id,
    csrfToken: req.session?.csrf || '',
    success: req.query.success,
    error: req.query.error,
  });
});

router.post('/templates/select', requireCsrf, async (req, res) => {
  try {
    const themeId = normalizeSettingValue(req.body.frontend_theme);
    if (!isValidFrontendTheme(themeId)) {
      return res.redirect('/admin/templates?error=' + encodeURIComponent('模板不存在或不可用'));
    }
    const { auditTheme, describeAudit } = require('./theme-audit');
    const report = await auditTheme(themeId);
    if (report.issues.length) {
      return res.redirect('/admin/templates?error=' + encodeURIComponent('未切换，已保留原模板。' + describeAudit(report)));
    }
    db.setSetting('frontend_theme', themeId);
    refreshConfig();
    const theme = resolveFrontendTheme(themeId);
    res.redirect('/admin/templates?success=' + encodeURIComponent(`已通过 ${report.passed} 项页面检查，当前模板为${theme.name}`));
  } catch (err) {
    res.redirect('/admin/templates?error=' + encodeURIComponent(err.message));
  }
});

// 修改密码
// ============ 备份 / 还原 ============
router.get('/backup', (req, res) => {
  res.render('admin/backup', {
    title: '备份还原',
    sections: BACKUP_SECTIONS,
    csrfToken: req.session?.csrf || '',
    success: req.query.success,
    error: req.query.error,
  });
});

router.post('/backup/export', requireCsrf, (req, res) => {
  try {
    const sections = normalizeSections(req.body.sections);
    const zip = buildBackupZip(sections);
    const filename = `ai-website-backup-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.zip`;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', zip.length);
    res.send(zip);
  } catch (err) {
    res.redirect('/admin/backup?error=' + encodeURIComponent(err.message));
  }
});

router.post('/backup/inspect', async (req, res) => {
  try {
    const form = await parseMultipartForm(req, { limitBytes: 20 * 1024 * 1024 });
    const token = form.fields.csrf_token;
    if (!req.session?.csrf || token !== req.session.csrf) return res.status(401).json({ success: false, error: '登录已过期，请重新登录' });
    const upload = form.files.backup_file;
    if (!upload || !upload.filename || !upload.data.length) throw new Error('请选择要识别的备份文件');
    const sections = inspectBackupInput(upload.filename, upload.data);
    if (sections.length === 0) throw new Error('没有识别到可还原项目');
    res.json({ success: true, sections });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

router.post('/backup/restore', async (req, res) => {
  try {
    const form = await parseMultipartForm(req, { limitBytes: 20 * 1024 * 1024 });
    const token = form.fields.csrf_token;
    if (!req.session?.csrf || token !== req.session.csrf) return res.redirect('/admin/login');
    const upload = form.files.backup_file;
    if (!upload || !upload.filename || !upload.data.length) throw new Error('请选择要导入的备份文件');
    const restored = restoreBackup(upload.filename, upload.data, form.fields.sections);
    refreshConfig();
    if (isAIAgentEnabled()) resumeAIAgentRuntime();
    else stopAIAgentRuntime();
    syncAIAutomationRuntime();
    const labels = restored.map(id => BACKUP_SECTIONS.find(section => section.id === id)?.label || id).join('、');
    res.redirect('/admin/backup?success=' + encodeURIComponent(`已还原：${labels}`));
  } catch (err) {
    res.redirect('/admin/backup?error=' + encodeURIComponent(err.message));
  }
});

router.post('/change-password', requireCsrf, (req, res) => {
  const { old_password, new_password } = req.body;
  const admin = db.getAdmin();
  let oldOk = false;
  if (admin.password && admin.password.startsWith('$2')) {
    try { oldOk = bcrypt.compareSync(old_password || '', admin.password); } catch {}
  }
  if (!oldOk) {
    const sha256 = crypto.createHash('sha256').update(old_password || '').digest('hex');
    oldOk = sha256 === admin.password;
  }
  if (!oldOk) return res.redirect('/admin/settings?error=' + encodeURIComponent('原密码错误'));
  if (!new_password || new_password.length < 12) return res.redirect('/admin/settings?error=' + encodeURIComponent('新密码至少12位'));
  db.setAdminPassword(bcrypt.hashSync(new_password, 12));
  db.setSetting('_sessions', '{}');
  const sess = createSession(req.ip);
  res.setHeader('Set-Cookie', `admin_session=${sess.id}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=86400${getSecureFlag(req)}`);
  res.redirect('/admin/settings?success=' + encodeURIComponent('密码已修改'));
});

// AI Agent 总开关（显式状态，重复提交不会反向切换）
router.post('/ai-agent-control', requireCsrf, (req, res) => {
  const enabled = String(normalizeSettingValue(req.body.enabled) ?? '');
  if (enabled !== '0' && enabled !== '1') {
    return res.redirect('/admin?error=' + encodeURIComponent('无效的 AI Agent 总开关状态'));
  }

  try {
    db.setSetting('ai_agent_enabled', enabled);
    refreshConfig();
    if (enabled === '0') stopAIAgentRuntime();
    else resumeAIAgentRuntime();
    syncAIAutomationRuntime();
    const message = enabled === '1'
      ? 'AI Agent 已开启，自动任务将按原有自动循环与工作模式配置恢复'
      : 'AI Agent 已关闭，网站当前仅保留浏览功能';
    return res.redirect('/admin?success=' + encodeURIComponent(message));
  } catch (err) {
    return res.redirect('/admin?error=' + encodeURIComponent(err.message));
  }
});

// 自动循环只控制自动调度；AI Agent 总开关开启时，关闭循环仍允许手动 AI 操作。
router.post('/toggle-loop', requireCsrf, (req, res) => {
  const enabled = String(normalizeSettingValue(req.body.enabled) ?? '');
  if (enabled !== '0' && enabled !== '1') {
    return res.redirect('/admin?error=' + encodeURIComponent('无效的自动循环状态'));
  }
  try {
    db.setSetting('ai_loop_enabled', enabled);
    refreshConfig();
    syncAIAutomationRuntime();
    const message = enabled === '1'
      ? (isAIAgentEnabled() ? '自动循环已开启' : '自动循环配置已开启，将在 AI Agent 总开关恢复后运行')
      : '自动循环已关闭；手动 AI 操作仍可在总开关开启时使用';
    return res.redirect('/admin?success=' + encodeURIComponent(message));
  } catch (err) {
    return res.redirect('/admin?error=' + encodeURIComponent(err.message));
  }
});

// ============ 工作模式切换 ============
router.post('/work-mode', requireCsrf, (req, res) => {
  const mode = req.body.work_mode === 'rage' ? 'rage' : 'smart';
  const level = Math.max(1, Math.min(10, parseInt(req.body.rage_level) || 3));
  db.setSetting('work_mode', mode);
  db.setSetting('rage_level', String(level));
  refreshConfig();

  // 统一同步入口会同时服从总开关和自动循环，模式保存不能绕过两级开关。
  try {
    syncAIAutomationRuntime();
    let message;
    if (!isAIAgentEnabled()) {
      message = `工作模式已保存为${mode === 'rage' ? `狂暴模式（档位 ${level}）` : '智能模式'}；AI Agent 总开关恢复后生效`;
    } else if (!isAIAgentAutomationEnabled()) {
      message = `工作模式已保存为${mode === 'rage' ? `狂暴模式（档位 ${level}）` : '智能模式'}；开启自动循环后生效`;
    } else {
      message = mode === 'rage' ? `🔥 狂暴模式已启动！档位 ${level}，${level} 路并发` : '🧠 智能模式已恢复';
    }
    res.redirect('/admin/settings?success=' + encodeURIComponent(message));
  } catch (err) {
    res.redirect('/admin/settings?error=' + encodeURIComponent(err.message));
  }
});

// ============ AI 模型排行 ============
router.get('/model-rankings', (req, res) => {
  const manualRankings = getManualModelRankingsSetting();
  const imageManualRankings = getManualImageModelRankingsSetting();
  const rankingSnapshot = getModelRankingSnapshot();
  const rows = buildModelRankingRows(db.getAIProviders(), { manualRankings, rankingSnapshot });
  const imageRows = buildImageModelRankingRows(db.getImageProviders(), { manualRankings: imageManualRankings });
  res.render('admin/model-rankings', {
    title: '模型排行',
    rows,
    imageRows,
    manualRankings,
    imageManualRankings,
    rankingSnapshot,
    csrfToken: req.session?.csrf || '',
    success: req.query.success,
    error: req.query.error,
  });
});

router.post('/model-rankings/save', requireCsrf, (req, res) => {
  const requestedOrder = normalizeManualRankings(req.body.model_order || '');
  const requestedImageOrder = normalizeManualRankings(req.body.image_model_order || '');
  const availableRows = buildModelRankingRows(db.getAIProviders());
  const availableImageRows = buildImageModelRankingRows(db.getImageProviders());
  const availableKeys = new Set(availableRows.map(row => row.key));
  const availableImageKeys = new Set(availableImageRows.map(row => row.key));
  const order = requestedOrder.filter(model => availableKeys.has(model));
  const imageOrder = requestedImageOrder.filter(model => availableImageKeys.has(model));

  if (order.length === 0 && imageOrder.length === 0) {
    return res.redirect('/admin/model-rankings?error=' + encodeURIComponent('没有可保存的模型排序，请先添加并启用文字或生图 AI 提供商'));
  }

  if (order.length > 0) db.setSetting('model_intelligence_manual_rankings', JSON.stringify(order));
  if (imageOrder.length > 0) db.setSetting('image_model_intelligence_manual_rankings', JSON.stringify(imageOrder));
  res.redirect('/admin/model-rankings?success=' + encodeURIComponent('模型人工排序已保存，后续文字审核和文章配图会优先遵守该顺序'));
});

router.post('/model-rankings/reset', requireCsrf, (req, res) => {
  db.setSetting('model_intelligence_manual_rankings', '[]');
  db.setSetting('image_model_intelligence_manual_rankings', '[]');
  res.redirect('/admin/model-rankings?success=' + encodeURIComponent('已恢复自动模型排行'));
});

// ============ AI 提供商管理 ============
function editedProviderKey(current, address, input) {
  if (!current) return null;
  const replacement = String(input || '').trim();
  if (replacement) return replacement;
  // 保留旧凭据时必须锁定同一 API 地址，避免把它发送给新的服务。
  if (!current.api_key || String(address).trim() !== current.base_url) return null;
  return current.api_key;
}

router.get('/providers', (req, res) => {
  const forDisplay = ({ api_key, ...provider }) => ({
    ...provider, keyCount: String(api_key || '').split(/[\n,]/).filter(token => token.trim()).length,
  });
  const providers = db.getAIProviders().map(forDisplay);
  const imageProviders = db.getImageProviders().map(forDisplay);
  res.render('admin/providers', { title: 'AI 提供商', providers, imageProviders, csrfToken: req.session?.csrf || '', success: req.query.success, error: req.query.error });
});

router.post('/providers/add', requireCsrf, async (req, res) => {
  const { name, base_url, api_key, model } = req.body;
  if (!name || !base_url || !api_key || !model) return res.redirect('/admin/providers?error=' + encodeURIComponent('请填写完整信息'));
  const id = db.addAIProvider({ name, base_url, api_key: api_key.trim(), model: model.trim() });
  const provider = db.getAIProviders().find(p => p.id === id);
  if (provider) queueVisionCapabilityRefresh([provider], { forceVisionCheck: true });
  refreshConfig();
  syncAIAutomationRuntime();
  res.redirect('/admin/providers?success=' + encodeURIComponent(`提供商 "${name}" 已添加`));
});

router.post('/providers/:id/edit', requireCsrf, (req, res) => {
  const id = parseInt(req.params.id);
  const { name, base_url, api_key, model } = req.body;
  const key = editedProviderKey(db.getAIProviders().find(p => p.id === id), base_url, api_key);
  if (!key || !name || !base_url || !model) return res.redirect('/admin/providers?error=' + encodeURIComponent('请填写完整信息，修改 API 地址时需要提供新密钥'));
  db.updateAIProvider(id, {
    name,
    base_url: String(base_url).trim(),
    api_key: key,
    model: model.trim(),
    vision_models: '',
    vision_check_results: {},
    vision_checked_at: null,
    reasoning_check_results: {},
    reasoning_checked_at: null,
    last_error: null,
    last_error_type: null,
    cooldown_until: null,
    cooldown_until_ts: null,
    cooldown_reason: null,
  });
  const provider = db.getAIProviders().find(p => p.id === id);
  if (provider) queueVisionCapabilityRefresh([provider], { forceVisionCheck: true });
  refreshConfig();
  syncAIAutomationRuntime();
  res.redirect('/admin/providers?success=' + encodeURIComponent(`提供商 "${name}" 已更新`));
});

router.post('/providers/:id/toggle', requireCsrf, (req, res) => {
  const id = parseInt(req.params.id);
  const provider = db.getAIProviders().find(p => p.id === id);
  if (provider) {
    const enabled = !provider.enabled;
    db.updateAIProvider(id, { enabled, disabled_reason: provider.enabled ? 'manual' : null });
    if (enabled) queueVisionCapabilityRefresh([{ ...provider, enabled: true }]);
    syncAIAutomationRuntime();
  }
  res.redirect('/admin/providers');
});

router.post('/providers/:id/delete', requireCsrf, (req, res) => {
  db.deleteAIProvider(parseInt(req.params.id));
  syncAIAutomationRuntime();
  res.redirect('/admin/providers?success=1');
});

router.post('/providers/:id/test', requireCsrf, async (req, res) => {
  if (rejectDisabledAIAgentJSON(res)) return;
  const provider = db.getAIProviders().find(p => p.id === parseInt(req.params.id));
  if (!provider) return res.json({ success: false, error: '提供商不存在' });
  const result = await testConnection(provider);
  res.json(result);
});

// ============ 生图提供商管理 ============
router.post('/image-providers/add', requireCsrf, (req, res) => {
  const { name, base_url, api_key, model } = req.body;
  if (!name || !base_url || !api_key || !model) return res.redirect('/admin/providers?error=' + encodeURIComponent('请填写完整的生图提供商信息'));
  db.addImageProvider({ name, base_url, api_key: normalizeImageProviderKeyInput(api_key), model: model.trim() });
  refreshConfig();
  res.redirect('/admin/providers?success=' + encodeURIComponent(`生图提供商 "${name}" 已添加`));
});

router.post('/image-providers/:id/edit', requireCsrf, (req, res) => {
  const id = parseInt(req.params.id);
  const { name, base_url, api_key, model } = req.body;
  const key = editedProviderKey(db.getImageProviders().find(p => p.id === id), base_url, normalizeImageProviderKeyInput(api_key));
  if (!key || !name || !base_url || !model) return res.redirect('/admin/providers?error=' + encodeURIComponent('请填写完整信息，修改 API 地址时需要提供新密钥'));
  db.updateImageProvider(id, {
    name,
    base_url: String(base_url).trim(),
    api_key: key,
    model: model.trim(),
    last_error: null,
    last_error_type: null,
    cooldown_until: null,
    cooldown_until_ts: null,
    cooldown_reason: null,
  });
  refreshConfig();
  res.redirect('/admin/providers?success=' + encodeURIComponent(`生图提供商 "${name}" 已更新`));
});

router.post('/image-providers/:id/toggle', requireCsrf, (req, res) => {
  const id = parseInt(req.params.id);
  const provider = db.getImageProviders().find(p => p.id === id);
  if (provider) {
    const enabled = !provider.enabled;
    db.updateImageProvider(id, { enabled, disabled_reason: provider.enabled ? 'manual' : null });
  }
  res.redirect('/admin/providers');
});

router.post('/image-providers/:id/delete', requireCsrf, (req, res) => {
  db.deleteImageProvider(parseInt(req.params.id));
  res.redirect('/admin/providers?success=1');
});

router.post('/image-providers/:id/test', requireCsrf, async (req, res) => {
  if (rejectDisabledAIAgentJSON(res)) return;
  const provider = db.getImageProviders().find(p => p.id === parseInt(req.params.id));
  if (!provider) return res.json({ success: false, error: '生图提供商不存在' });
  const { testImageProvider } = require('../ai/article-image');
  const result = await testImageProvider(provider);
  res.json(result);
});

// ============ 分类 CRUD ============
router.get('/categories', (req, res) => {
  const categories = db.getCategories().map(c => ({ ...c }));
  const allPages = db.getAllPages();
  // 统计每个栏目的文章数
  const countMap = {};
  allPages.forEach(p => { if (p.category_id) countMap[p.category_id] = (countMap[p.category_id] || 0) + 1; });
  categories.forEach(c => { c.article_count = countMap[c.id] || 0; });
  res.render('admin/categories', { title: '栏目管理', categories, csrfToken: req.session?.csrf || '', success: req.query.success, error: req.query.error });
});

router.post('/categories/add', requireCsrf, (req, res) => {
  try {
    const category = validateCategoryInput(req.body, { existingCategories: db.getCategories() });
    db.addCategory(category.name, category.slug, category.description, category.sort_order);
    res.redirect('/admin/categories?success=1');
  } catch (err) {
    res.redirect('/admin/categories?error=' + encodeURIComponent(err.message));
  }
});

router.post('/categories/:id/edit', requireCsrf, (req, res) => {
  const id = parseInt(req.params.id);
  if (!db.getCategoryById(id)) {
    return res.redirect('/admin/categories?error=' + encodeURIComponent('栏目不存在'));
  }
  try {
    const category = validateCategoryInput(req.body, { existingCategories: db.getCategories(), currentId: id });
    db.updateCategory(id, category);
    res.redirect('/admin/categories?success=1');
  } catch (err) {
    res.redirect('/admin/categories?error=' + encodeURIComponent(err.message));
  }
});

router.post('/categories/:id/delete', requireCsrf, (req, res) => {
  db.deleteCategory(parseInt(req.params.id));
  res.redirect('/admin/categories?success=1');
});

// ============ 文章 CRUD ============
function publicationError(article) {
  const reasons = checkPublication(article);
  return reasons.length ? '未通过发布检查：' + reasons.map(reason => REASONS[reason] || reason).join('、') : '';
}

router.get('/articles', (req, res) => {
  const status = ['draft', 'planned', 'writing', 'published', 'archived', 'blocked'].includes(req.query.status) ? req.query.status : null;
  const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 150) : '';
  const sort = req.query.sort || 'newest';
  const cat = req.query.cat || '';
  const limit = 20;

  const catalog = getPublicationCatalog();
  let allPages = db.getAllPages(status === 'blocked' ? 'published' : status);
  if (status === 'blocked') allPages = allPages.filter(p => !catalog.byId.get(p.id)?.indexable);

  // 栏目筛选
  if (cat) {
    const catId = parseInt(cat);
    if (catId) allPages = allPages.filter(p => p.category_id === catId);
  }

  // 关键词搜索
  if (q) {
    const qLower = q.toLowerCase();
    allPages = allPages.filter(p =>
      (p.title || '').toLowerCase().includes(qLower) ||
      (p.summary || '').toLowerCase().includes(qLower) ||
      (p.seo_keywords || '').toLowerCase().includes(qLower)
    );
  }

  // 排序
  if (sort === 'views') {
    allPages.sort((a, b) => (b.view_count || 0) - (a.view_count || 0));
  } else if (sort === 'oldest') {
    allPages.sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
  } else {
    allPages.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
  }

  const total = allPages.length;
  const pagination = buildPagination({
    totalItems: total,
    requestedPage: req.query.page,
    perPage: limit,
    basePath: '/admin/articles',
    query: { q, status, sort, cat },
  });
  const pages = allPages.slice(pagination.offset, pagination.offset + pagination.perPage).map(page => ({
    ...page,
    blockedReasons: (catalog.byId.get(page.id)?.reasons || []).map(reason => REASONS[reason] || reason),
  }));
  const categories = db.getCategories();
  res.render('admin/articles', { title: '文章管理', pages, status, q, sort, cat, pagination, total, categories, csrfToken: req.session?.csrf || '', success: req.query.success, error: req.query.error });
});

router.get('/articles/new', (req, res) => {
  const categories = db.getCategories();
  res.render('admin/article-edit', { title: '新建文章', article: null, categories, csrfToken: req.session?.csrf || '', success: req.query.success, error: req.query.error });
});

router.get('/articles/:id/edit', (req, res) => {
  const article = db.getPageById(parseInt(req.params.id));
  if (!article) return res.redirect('/admin/articles?error=' + encodeURIComponent('文章不存在'));
  const categories = db.getCategories();
  res.render('admin/article-edit', { title: '编辑文章', article, categories, history: historyFor(article.id),
    baseVersion: versionOf(article), csrfToken: req.session?.csrf || '', success: req.query.success, error: req.query.error });
});

router.post('/articles/:id/restore', requireCsrf, (req, res) => {
  const id = Number(req.params.id);
  try {
    restoreRevision(id, req.body.revision, req.body.base_version);
    res.redirect('/admin/articles/' + id + '/edit?success=' + encodeURIComponent('已恢复版本，原稿已存入历史'));
  } catch (error) {
    res.redirect('/admin/articles/' + id + '/edit?error=' + encodeURIComponent(error.message));
  }
});

router.post('/articles/save', requireCsrf, (req, res) => {
  const { id, title, slug, category_id, summary, content_md, status, seo_title, seo_description, seo_keywords, featured } = req.body;
  if (status && !['draft', 'planned', 'published', 'archived'].includes(status)) {
    return res.redirect('/admin/articles?error=' + encodeURIComponent('文章状态无效'));
  }
  if (!title || !title.trim()) return res.redirect('/admin/articles?error=' + encodeURIComponent('标题不能为空'));
  const finalSlug = slug?.trim() || require('../ai/utils').slugify(title.trim());
  if (!finalSlug) return res.redirect('/admin/articles?error=' + encodeURIComponent('URL标识不能为空'));
  const existing = db.getPageBySlug(finalSlug);
  if (existing && (!id || existing.id !== parseInt(id))) {
    return res.redirect('/admin/articles?error=' + encodeURIComponent('URL标识已存在: ' + finalSlug));
  }
  const { marked } = require('marked');
  const raw_html = marked(content_md || '');
  const { createDOMPurify } = require('../ai/utils');
  const DOMPurify = createDOMPurify();
  const content_html = DOMPurify.sanitize(raw_html);
  const now = () => new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).replace('T', ' ');
  let published_at = null;
  if (status === 'published') {
    if (id) {
      const existingArticle = db.getPageById(parseInt(id));
      published_at = (existingArticle && existingArticle.published_at) ? existingArticle.published_at : now();
    } else {
      published_at = now();
    }
  }
  const pageData = { title: title.trim(), slug: finalSlug, category_id: category_id ? parseInt(category_id) : null, summary: summary?.trim(), content_md: content_md || '', content_html, status: status || 'draft', seo_title: seo_title?.trim(), seo_description: seo_description?.trim(), seo_keywords: seo_keywords?.trim(), featured: featured === 'on' ? 1 : 0, published_at };
  let pageId = id ? parseInt(id) : null;
  const before = id ? db.getPageById(pageId) : null;
  if (id && !before) return res.redirect('/admin/articles?error=' + encodeURIComponent('文章不存在'));
  if (before && req.body.base_version && req.body.base_version !== versionOf(before)) {
    const error = '文章已变更，未覆盖新版本。请先保留下方编辑内容，再重新打开文章。';
    if (req.get('accept') === 'application/json') return res.status(409).json({ error });
    return res.status(409).render('admin/article-edit', {
      title: '编辑文章', article: { ...before, ...pageData }, categories: db.getCategories(), success: null,
      baseVersion: req.body.base_version, error, csrfToken: req.session.csrf,
    });
  }
  if (before?.fact_check || before?.ai_model) pageData.fact_check = auditEvidence({ ...before, ...pageData });
  if (status === 'published') {
    const candidate = { ...before, ...pageData };
    if (candidate.style_status === 'blocked' && before.content_md !== content_md) {
      const audit = require('../ai/style-guardian').auditArticleStyle(candidate);
      if (audit.status === 'pass') {
        candidate.style_status = pageData.style_status = 'passed';
        pageData.style_score = audit.humanScore;
        pageData.style_issues = '[]';
      }
    }
    const error = publicationError(candidate);
    if (error) {
      if (req.get('accept') === 'application/json') return res.status(422).json({ error });
      return res.status(422).render('admin/article-edit', {
        title: id ? '编辑文章' : '新建文章', article: candidate, categories: db.getCategories(),
        success: null, error, baseVersion: before && versionOf(before), csrfToken: req.session.csrf,
      });
    }
  }
  if (id) { db.updatePage(pageId, pageData); } else { pageId = db.insertPage(pageData); }
  if (status === 'published' && pageId) {
    try { require('../utils/search-engine-submit').queueArticleIndexSubmission(db.getPageById(pageId), { reason: 'admin_publish' }); } catch {}
  }
  res.redirect('/admin/articles?success=1');
});

router.post('/articles/:id/delete', requireCsrf, (req, res) => {
  db.deletePage(parseInt(req.params.id));
  res.redirect('/admin/articles?success=1');
});

router.post('/articles/:id/status', requireCsrf, (req, res) => {
  const { status } = req.body;
  const article = db.getPageById(parseInt(req.params.id));
  if (!article || !['draft', 'planned', 'published', 'archived'].includes(status)) {
    return res.redirect('/admin/articles?error=' + encodeURIComponent('文章或状态无效'));
  }
  const updates = { status, published_at: null };
  if (status === 'published') {
    if (article.fact_check || article.ai_model) updates.fact_check = auditEvidence(article);
    const error = publicationError(article);
    if (error) return res.redirect('/admin/articles?error=' + encodeURIComponent(error));
    updates.published_at = article.published_at || new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).replace('T', ' ');
  }
  db.updatePage(parseInt(req.params.id), updates);
  if (status === 'published') {
    try { require('../utils/search-engine-submit').queueArticleIndexSubmission(db.getPageById(parseInt(req.params.id)), { reason: 'admin_status_publish' }); } catch {}
  }
  res.redirect('/admin/articles?success=1');
});

// AI 润色文章
router.post('/articles/:id/polish', requireCsrf, async (req, res) => {
  if (rejectDisabledAIAgentRedirect(res, '/admin/articles')) return;
  let article = null;
  let polishStarted = false;
  try {
    await runAIAgentOperation(async () => {
      assertAIAgentEnabled();
      article = db.getPageById(parseInt(req.params.id));
      if (!article) throw new Error('文章不存在');
      const { callAIForJSON } = require('../ai/client');
      const polishLogId = db.logAgent('polisher', '润色文章', 'running', `润色: ${article.title}`);
      polishStarted = true;
      const { data } = await withAgentLogContext(polishLogId, () => callAIForJSON([
        { role: 'system', content: '你是专业的内容编辑。请润色以下文章，使其更专业、更有深度、更易读。保持原文结构和核心观点，但提升文字质量和信息密度。以 JSON 格式返回。' },
        { role: 'user', content: `请润色以下文章（当前日期：${new Date().toLocaleDateString('zh-CN')}）：\n\n标题：${article.title}\n\n${article.content_md}\n\n返回 JSON: {"title":"润色后标题","summary":"润色后摘要","content_md":"润色后全文","seo_title":"SEO标题","seo_description":"SEO描述"}` }
      ], { maxTokens: 8192, taskType: 'polish', articleId: article.id }));
      assertAIAgentEnabled();
      const { marked } = require('marked');
      const { createDOMPurify } = require('../ai/utils');
      const DOMPurify = createDOMPurify();
      const current = db.getPageById(article.id);
      if (!current || current.status === 'writing' || current.updated_at !== article.updated_at ||
          current.content_md !== article.content_md || current.status !== article.status) {
        throw new Error('文章已变更，保留当前版本');
      }
      const changes = { title: data.title || article.title, summary: data.summary || article.summary, content_md: data.content_md || article.content_md, content_html: DOMPurify.sanitize(marked(data.content_md || article.content_md)), seo_title: data.seo_title || article.seo_title, seo_description: data.seo_description || article.seo_description };
      changes.fact_check = auditEvidence({ ...article, ...changes });
      if (article.status === 'published') {
        const error = publicationError({ ...article, ...changes });
        if (error) throw new Error(error);
      }
      db.updatePage(article.id, changes, { reason: 'AI 润色' });
      if (article.status === 'published') require('../utils/search-engine-submit').queueArticleIndexSubmission(db.getPageById(article.id));
      db.logAgent('polisher', '润色文章', 'success', `完成: ${article.title}`);
    });
    res.redirect('/admin/articles/' + article.id + '/edit?success=' + encodeURIComponent('润色完成'));
  } catch (err) {
    const cancelled = isMasterSwitchCancellation(err);
    if (polishStarted && !cancelled) db.logAgent('polisher', '润色文章', 'failed', err.message);
    const message = cancelled ? AGENT_DISABLED_MESSAGE : '润色失败: ' + err.message;
    res.redirect('/admin/articles?error=' + encodeURIComponent(message));
  }
});

// ============ 定时任务管理 ============
require('./admin-schedules').registerSchedules(router, { db, requireCsrf, syncRuntime: syncAIAutomationRuntime });

// ============ Agent 日志 ============
router.get('/logs', (req, res) => {
  const limit = 30;
  const allLogs = db.getAgentLogs(9999);
  const selectedAgentRoles = normalizeAgentRoleFilter(req.query, AGENT_ROLES);
  const filteredLogs = selectedAgentRoles.length > 0
    ? allLogs.filter(log => selectedAgentRoles.includes(log.agent_role))
    : allLogs;
  const total = filteredLogs.length;
  const pagination = buildPagination({
    totalItems: total,
    requestedPage: req.query.page,
    perPage: limit,
    basePath: '/admin/logs',
    query: buildAgentLogPaginationQuery(selectedAgentRoles),
  });
  const logs = enrichAgentLogsAI(filteredLogs.slice(pagination.offset, pagination.offset + pagination.perPage));
  const agentStatuses = buildAgentStatuses(db.getAgentStatuses(), allLogs);
  res.render('admin/logs', { title: 'Agent 日志', logs, agentStatuses, agentRoles: AGENT_ROLES, agentRoleNames: AGENT_ROLE_NAMES, selectedAgentRoles, pagination, total, csrfToken: req.session?.csrf || '' });
});

// ============ 手动触发 ============
router.post('/trigger/:taskType', requireCsrf, async (req, res) => {
  const { taskType } = req.params;
  try {
    if (rejectDisabledAIAgentRedirect(res)) return;
    const task = require('../scheduler/task-catalog').taskInfo(taskType);
    if (!task) return res.redirect('/admin?error=' + encodeURIComponent('未知任务类型'));
    if (!task.providerOptional && !db.getActiveAIProvider()) {
      return res.redirect('/admin?error=' + encodeURIComponent('请先添加 AI 提供商'));
    }
    const { executeTask } = require('../scheduler');
    executeTask(taskType).catch(err => {
      if (!isMasterSwitchCancellation(err)) console.error(`任务 ${taskType} 失败:`, err);
    });
    res.redirect('/admin?success=' + encodeURIComponent(`任务 ${taskType} 已触发`));
  } catch (err) { res.redirect('/admin?error=' + encodeURIComponent(err.message)); }
});

// ============ 冷启动 / 清除 ============
router.post('/cold-start', requireCsrf, async (req, res) => {
  if (rejectDisabledAIAgentRedirect(res)) return;
  if (!db.getActiveAIProvider()) return res.redirect('/admin?error=' + encodeURIComponent('请先添加 AI 提供商'));
  try {
    const { coldStart } = require('../scheduler');
    coldStart().catch(err => { if (!isMasterSwitchCancellation(err)) console.error('冷启动失败:', err); });
    res.redirect('/admin?success=' + encodeURIComponent('冷启动已触发，正在生成初始内容...'));
  } catch (err) { res.redirect('/admin?error=' + encodeURIComponent(err.message)); }
});

router.post('/clear-content', requireCsrf, async (req, res) => {
  try {
    if (rejectDisabledAIAgentRedirect(res)) return;
    assertAIAgentEnabled();
    if (!db.getActiveAIProvider()) return res.redirect('/admin?error=' + encodeURIComponent('缺少可用的文字 AI 提供商，原站内容已保留'));
    if (db.isRebuilding()) return res.redirect('/admin?error=' + encodeURIComponent('正在重新规划内容，请勿重复提交'));
    const { coldStart } = require('../scheduler');
    coldStart({ replace: true }).catch(err => {
      if (!isMasterSwitchCancellation(err)) console.error('重新生成失败:', err.message);
    });
    res.redirect('/admin?success=' + encodeURIComponent('已启动重新规划。新内容通过检查并保存后才会替换原站。'));
  } catch (err) { res.redirect('/admin?error=' + encodeURIComponent(err.message)); }
});

// ============ 广告管理 ============
router.get('/ads', (req, res) => {
  const ads = db.getAds();
  res.render('admin/ads', { title: '广告管理', ads, csrfToken: req.session?.csrf || '', success: req.query.success, error: req.query.error });
});

router.post('/ads/add', requireCsrf, (req, res) => {
  const { title, content, image_url, link_url, position, sort_order } = req.body;
  if (!title) return res.redirect('/admin/ads?error=' + encodeURIComponent('请输入广告标题'));
  db.addAd({ title, content, image_url, link_url, position, sort_order: parseInt(sort_order) || 0 });
  res.redirect('/admin/ads?success=1');
});

router.post('/ads/:id/edit', requireCsrf, (req, res) => {
  const id = parseInt(req.params.id);
  const { title, content, image_url, link_url, position, sort_order, enabled } = req.body;
  db.updateAd(id, { title, content, image_url, link_url, position, sort_order: parseInt(sort_order) || 0, enabled: enabled === 'on' });
  res.redirect('/admin/ads?success=1');
});

router.post('/ads/:id/toggle', requireCsrf, (req, res) => {
  const id = parseInt(req.params.id);
  const ad = db.getAds().find(a => a.id === id);
  if (ad) db.updateAd(id, { enabled: !ad.enabled });
  res.redirect('/admin/ads');
});

router.post('/ads/:id/delete', requireCsrf, (req, res) => {
  db.deleteAd(parseInt(req.params.id));
  res.redirect('/admin/ads?success=1');
});

// ============ 友情链接管理 ============
router.get('/friend-links', (req, res) => {
  const links = db.getFriendLinks();
  res.render('admin/friend-links', { title: '友情链接', links, csrfToken: req.session?.csrf || '', success: req.query.success, error: req.query.error });
});

router.post('/friend-links/add', requireCsrf, (req, res) => {
  const { name, url, logo_url, description, sort_order } = req.body;
  if (!name || !url) return res.redirect('/admin/friend-links?error=' + encodeURIComponent('请输入名称和链接'));
  db.addFriendLink({ name, url, logo_url, description, sort_order: parseInt(sort_order) || 0 });
  res.redirect('/admin/friend-links?success=1');
});

router.post('/friend-links/:id/edit', requireCsrf, (req, res) => {
  const id = parseInt(req.params.id);
  const { name, url, logo_url, description, sort_order, enabled } = req.body;
  db.updateFriendLink(id, { name, url, logo_url, description, sort_order: parseInt(sort_order) || 0, enabled: enabled === 'on' });
  res.redirect('/admin/friend-links?success=1');
});

router.post('/friend-links/:id/toggle', requireCsrf, (req, res) => {
  const id = parseInt(req.params.id);
  const link = db.getFriendLinks().find(l => l.id === id);
  if (link) db.updateFriendLink(id, { enabled: !link.enabled });
  res.redirect('/admin/friend-links');
});

router.post('/friend-links/:id/delete', requireCsrf, (req, res) => {
  db.deleteFriendLink(parseInt(req.params.id));
  res.redirect('/admin/friend-links?success=1');
});

module.exports = router;
module.exports.normalizeSettingValue = normalizeSettingValue;
module.exports.normalizeTavilyKeyInput = normalizeTavilyKeyInput;
module.exports.normalizeImageProviderKeyInput = normalizeImageProviderKeyInput;
module.exports.normalizeIndexNowKey = normalizeIndexNowKey;
module.exports.normalizeAgentRoleFilter = normalizeAgentRoleFilter;
module.exports.buildAgentLogPaginationQuery = buildAgentLogPaginationQuery;
module.exports.getSession = getSession;
