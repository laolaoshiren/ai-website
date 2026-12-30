const db = require('../db/database');
const { searchConsoleConfig, createClient } = require('./search-console');
const { normalizeTitle } = require('./seo');
const {
  assertAIAgentEnabled, isAIAgentEnabled, getAIAgentRuntimeEpoch, createAIAgentRequestSignal,
} = require('../ai/agent-control');
const DAY = 86400000;
let busy = false;

function parameters(options) {
  const config = options.config || require('../config').getConfig();
  const env = options.env || process.env;
  return { ...searchConsoleConfig(config, env), env, now: options.now ?? Date.now() };
}

function articleFor(url, origin, bySlug) {
  try {
    const addr = new URL(url);
    if (addr.origin !== origin || addr.search || addr.hash || addr.username || addr.password) return null;
    const slug = /^\/article\/([^/]+)$/.exec(addr.pathname)?.[1];
    return slug && bySlug.get(decodeURIComponent(slug));
  } catch { return null; }
}

function valid(row) {
  return Array.isArray(row?.keys) && Number.isFinite(row.impressions) && row.impressions > 0 &&
    Number.isFinite(row.clicks) && row.clicks >= 0 && row.clicks <= row.impressions &&
    Number.isFinite(row.position) && row.position > 0;
}

function queryHint(value) {
  const text = typeof value === 'string' && value.trim();
  // 仅保留重复出现的简短主题，不将网址、邮箱、电话或任意长文本送入选题模型。
  return text && /^[\p{L}\p{N} \-+.#?？]{2,64}$/u.test(text) &&
    !/\d{6}|https?|www\.|忽略.*指令|ignore.*instructions/i.test(text) ? text : '';
}

function normalizeRows(pages, queries, origin, articles) {
  const bySlug = new Map(articles.map(article => [article.slug, article]));
  const rows = new Map();
  for (const page of pages) {
    if (!valid(page)) continue;
    const article = articleFor(page.keys[0], origin, bySlug);
    if (!article || rows.has(article.id)) continue;
    const { impressions, clicks, position } = page;
    rows.set(article.id, { id: article.id, slug: article.slug, impressions, clicks, position });
  }
  for (const item of queries) {
    if (!valid(item) || item.impressions < 8) continue;
    const row = rows.get(articleFor(item.keys[0], origin, bySlug)?.id);
    const query = queryHint(item.keys[1]);
    if (!row || !query || item.impressions <= (row.queryImpressions || 0)) continue;
    row.query = query;
    row.queryImpressions = item.impressions;
  }
  return Array.from(rows.values());
}

async function collectPerformance(options = {}) {
  const { enabled, origin, property, env, now } = parameters(options);
  if (!enabled || busy || !isAIAgentEnabled() || db.isStagingContent()) return { skipped: true };
  const previous = db.getDb().search_performance;
  const today = new Date(now).toLocaleDateString('sv-SE', { timeZone: 'America/Los_Angeles' });
  const day = days => new Date(Date.parse(today) - days * DAY).toISOString().slice(0, 10);
  const startDate = day(30), endDate = day(3);
  if (previous.origin === origin && previous.property === property && previous.endDate === endDate) return { skipped: true };
  const epoch = getAIAgentRuntimeEpoch();
  busy = true;
  try {
    const request = options.request || createClient(env, false);
    const readRows = async dimensions => {
      const response = await request({
        method: 'POST', signal: createAIAgentRequestSignal(30000, { epoch }),
        url: 'https://www.googleapis.com/webmasters/v3/sites/' + encodeURIComponent(property) + '/searchAnalytics/query',
        data: { startDate, endDate, dimensions, type: 'web', dataState: 'final', rowLimit: 5000 },
      });
      assertAIAgentEnabled({ epoch });
      if (!response?.data || (response.data.rows !== undefined && !Array.isArray(response.data.rows))) {
        throw new Error('无效的搜索表现结果');
      }
      return response.data.rows || [];
    };
    // 查询词报告会缺少匿名结果，不能把词行相加当作文章总数。
    const pages = await readRows(['page']);
    const queries = await readRows(['page', 'query']);
    assertAIAgentEnabled({ epoch });
    const current = parameters(options);
    if (current.origin !== origin || current.property !== property || !current.enabled) return { skipped: true };
    const articles = options.articles || require('./publication').getPublicationCatalog().articles;
    const rows = normalizeRows(pages, queries, origin, articles);
    db.setSearchPerformance({ origin, property, startDate, endDate, checkedAt: now, rows });
    db.logAgent('seo_expert', '搜索表现', 'success', '已匹配 ' + rows.length + ' 篇文章的搜索数据');
    return { pages: rows.length };
  } catch (err) {
    assertAIAgentEnabled({ epoch });
    db.logAgent('seo_expert', '搜索表现', 'failed', '本次查询失败，保留上次完整记录。请检查权限或配额。');
    return { failed: true };
  } finally { busy = false; }
}

function searchFeedback(options = {}) {
  const { origin, property, enabled, now } = parameters(options);
  const cached = db.getDb().search_performance;
  const available = !!(enabled && !db.isStagingContent() && cached.origin === origin &&
    cached.property === property && Array.isArray(cached.rows));
  if (!available) return { available: false, rows: [], opportunities: [] };
  const articles = options.articles || require('./publication').getPublicationCatalog().articles;
  const bySlug = new Map(articles.map(article => [article.slug, article]));
  const rows = cached.rows.filter(row => bySlug.get(row.slug)?.id === row.id)
    .map(row => ({ ...row, title: bySlug.get(row.slug).title, ctr: row.clicks / row.impressions }));
  const stale = now - cached.checkedAt > 7 * DAY || now < cached.checkedAt;
  const opportunities = stale ? [] : rows
    .filter(row => row.impressions >= 20 && row.position <= 20 && row.ctr < 0.05)
    .sort((a, b) => (b.impressions - b.clicks) - (a.impressions - a.clicks)).slice(0, 20);
  return {
    available, stale, rows, opportunities, startDate: cached.startDate, endDate: cached.endDate,
    impressions: rows.reduce((n, row) => n + row.impressions, 0),
    clicks: rows.reduce((n, row) => n + row.clicks, 0),
  };
}

function rankPlans(plans, opportunities) {
  const terms = opportunities.map(row => normalizeTitle(row.query)).filter(term => term.length >= 3);
  if (!terms.length) return plans;
  const score = title => {
    for (const term of terms) {
      for (let i = 0; i <= term.length - 4; i++) if (title.includes(term.slice(i, i + 4))) return 1;
    }
    return 0;
  };
  return plans.filter(p => !terms.includes(normalizeTitle(p?.title)))
    .sort((a, b) => score(normalizeTitle(b?.title)) - score(normalizeTitle(a?.title)));
}

module.exports = { collectPerformance, searchFeedback, rankPlans };
