const db = require('../db/database');
const { getConfig, refreshConfig } = require('../config');
const { getPublicationCatalog } = require('../utils/publication');
const { destinations, publicOrigin, queueArticleIndexSubmission } = require('../utils/search-engine-submit');
const { searchConsoleConfig, inspectSite } = require('../utils/search-console');
const { isAIAgentEnabled, isAIAgentAutomationEnabled } = require('../ai/agent-control');

const REASONS = {
  weak_slug: '网址格式异常', weak_title: '标题信息不足', thin_content: '正文过短',
  weak_summary: '摘要不足', missing_fact_anchors: '缺少具体事实', missing_sources: '缺少来源',
  duplicate_title: '与其他文章重名', duplicate_slug: '网址重复', invalid_category: '栏目无效',
  style_blocked: '写作质检未通过',
};
const STATE_LABELS = {
  pending: '等待提交', retrying: '等待重试', accepted: '网址已接收',
  verifying: '密钥待验证', failed: '提交失败', cancelled: '已取消',
};

function indexingReport() {
  const config = getConfig();
  const catalog = getPublicationCatalog();
  const origin = publicOrigin(config.site_url);
  const google = searchConsoleConfig(config);
  const jobs = db.getIndexJobs().filter(job => job.origin === origin).sort((a, b) => b.updatedAt - a.updatedAt);
  const inspections = db.getDb().search_inspections.filter(row => row.origin === origin && catalog.bySlug.has(row.slug));
  const cutoff = new Date(Date.now() - 30 * 86400000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
  const crawls = new Map();
  for (const row of db.getDb().crawl_stats) {
    if (row.day <= cutoff) continue;
    const totals = crawls.get(row.engine) || { engine: row.engine, last_seen: '' };
    for (const key of ['total', 'article', 'sitemap', 'robots', 'errors']) totals[key] = (totals[key] || 0) + row[key];
    if (row.last_seen > totals.last_seen) totals.last_seen = row.last_seen;
    crawls.set(row.engine, totals);
  }
  const describe = code => REASONS[code] || code;
  return {
    ...catalog.summary, origin, google, engines: destinations(config),
    enabled: isAIAgentEnabled(), automatic: isAIAgentAutomationEnabled(),
    rejected: catalog.blocked.slice(0, 30).map(row => ({ ...row, reasons: row.reasons.map(describe) })),
    reasons: Object.entries(catalog.summary.counts).map(([code, count]) => ({ label: describe(code), count })),
    pending: jobs.filter(j => j.state === 'pending' || j.state === 'retrying').length,
    failed: jobs.filter(j => j.state === 'failed').length,
    submissions: jobs.slice(0, 25).map(job => ({ ...job, label: STATE_LABELS[job.state], title: catalog.bySlug.get(job.slug)?.title || job.slug })),
    inspected: inspections.length, indexed: inspections.filter(i => i.verdict === 'PASS').length,
    inspections: inspections.slice(0, 20).map(row => ({ ...row, title: catalog.bySlug.get(row.slug).title })),
    crawls: [...crawls.values()],
    crawlerHits: [...crawls.values()].reduce((sum, row) => sum + row.total, 0),
    verification: { google: config.verify_google, bing: config.verify_bing, baidu: config.verify_baidu },
  };
}

function registerIndexing(router, requireCsrf) {
  router.get('/indexing', (req, res) => {
    res.render('admin/indexing', { title: '搜索与收录', report: indexingReport() });
  });

  router.post('/indexing/verification', requireCsrf, (req, res) => {
    const values = ['google', 'bing', 'baidu'].map(name => [name, String(req.body[name] || '').trim()]);
    if (values.some(([, value]) => !/^[a-zA-Z0-9_.=-]{0,256}$/.test(value))) {
      return res.status(400).json({ error: '只需填写验证标签的 content 值。' });
    }
    for (const [name, value] of values) db.setSetting('verify_' + name, value);
    refreshConfig();
    res.json({ message: '已更新首页验证标签。' });
  });

  router.post('/indexing/inspect', requireCsrf, async (req, res) => {
    if (!isAIAgentEnabled()) return res.status(409).json({ error: 'AI 总开关已关闭。' });
    try {
      const result = await inspectSite();
      if (result.skipped) return res.status(409).json({ error: '请检查 Search Console 授权或稍后重试。' });
      if (result.failed) return res.status(502).json({ error: '检查失败，请核对站点资源、授权与配额。' });
      res.json({ message: result.checked ? `已检查 ${result.checked} 个网址，刷新页面可查看回执。` : '暂无需要复查的网址。' });
    } catch {
      res.status(503).json({ error: '检查已中止。' });
    }
  });

  router.post('/indexing/retry', requireCsrf, (req, res) => {
    if (!isAIAgentEnabled()) return res.status(409).json({ error: 'AI 总开关已关闭。' });
    const { bySlug } = getPublicationCatalog();
    const config = getConfig();
    let count = 0;
    for (const job of db.getIndexJobs().filter(row => row.state === 'failed').slice(0, 20)) {
      const page = bySlug.get(job.slug);
      if (job.origin === publicOrigin(config.site_url) && page?.id === job.articleId &&
          queueArticleIndexSubmission(page, { force: true, engine: job.engine })) count++;
    }
    res.json({ message: `已重新排队 ${count} 条失败的通知。` });
  });
}

module.exports = { registerIndexing, indexingReport };
