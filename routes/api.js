/**
 * API 路由 - 分析数据接收、健康检查
 */
const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { recordAnalytics, getPageBySlug, getStats, getPersistenceStatus } = require('../db/database');

// 简单限流：每 IP 每分钟最多 30 次
const rateLimitMap = new Map();
const rateLimitCleanupTimer = setInterval(() => rateLimitMap.clear(), 60000);
if (rateLimitCleanupTimer.unref) rateLimitCleanupTimer.unref();
function rateLimit(req, res, next) {
  const ip = req.ip;
  const count = rateLimitMap.get(ip) || 0;
  if (count >= 30) return res.status(429).json({ error: '请求过于频繁' });
  rateLimitMap.set(ip, count + 1);
  next();
}

function normalizePageSlug(pageSlug) {
  let slug = String(pageSlug || '').trim();
  if (slug.startsWith('/article/')) slug = slug.slice('/article/'.length);
  slug = slug.replace(/^\/+/, '');
  try { slug = decodeURIComponent(slug); } catch {}
  return slug;
}

function normalizeAnalyticsPayload(body) {
  let input = body || {};
  if (typeof input === 'string') {
    try { input = JSON.parse(input); } catch { input = {}; }
  }
  const value = input.value === undefined || input.value === null || input.value === ''
    ? null
    : Number(input.value);
  return {
    page_slug: normalizePageSlug(input.page_slug),
    event_type: String(input.event_type || '').trim(),
    value: Number.isFinite(value) ? value : null,
    referrer: input.referrer || null,
  };
}

// 接收分析数据
router.post('/analytics', rateLimit, (req, res) => {
  try {
    const { page_slug, event_type, value, referrer } = normalizeAnalyticsPayload(req.body);
    if (!page_slug || !event_type) {
      return res.status(400).json({ error: '缺少必要参数' });
    }
    const page = getPageBySlug(page_slug);
    const ip_hash = crypto.createHash('md5').update(req.ip || 'unknown').digest('hex').slice(0, 8);

    recordAnalytics({
      page_id: page?.id || null,
      page_slug,
      event_type,
      value,
      referrer: referrer || req.get('referer') || null,
      user_agent: req.get('user-agent') || null,
      ip_hash,
    });
    res.json({ ok: true });
  } catch (err) {
    console.error('分析数据记录失败:', err);
    res.status(500).json({ error: '内部错误' });
  }
});

// 探针只需要计数，不能把整篇文章或新增的内部字段带进公开接口和容器日志。
const HEALTH_COUNTERS = [
  'totalArticles', 'totalDrafts', 'totalPlanned', 'totalCategories', 'totalPageviews',
  'todayPageviews', 'totalProviders', 'activeProviders', 'totalAgentLogs',
];
router.get('/health', (req, res) => {
  const counts = getStats();
  const stats = {};
  for (const key of HEALTH_COUNTERS) {
    if (Number.isFinite(counts[key])) stats[key] = counts[key];
  }
  const storage = getPersistenceStatus();
  const healthy = storage.status === 'ok';
  const { isAIAgentEnabled, isAIAgentAutomationEnabled } = require('../ai/agent-control');
  if (!healthy) res.status(503);
  res.json({
    status: healthy ? 'ok' : 'degraded',
    timestamp: new Date().toISOString(),
    storage,
    stats,
    agent: {
      enabled: isAIAgentEnabled(),
      autoLoopEnabled: isAIAgentAutomationEnabled(),
    },
  });
});

module.exports = router;
module.exports.normalizeAnalyticsPayload = normalizeAnalyticsPayload;
