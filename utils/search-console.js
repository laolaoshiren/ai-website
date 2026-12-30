const { articleUrl } = require('./seo');
const { publicOrigin } = require('./search-engine-submit');
const {
  assertAIAgentEnabled, isAIAgentEnabled, createAIAgentRequestSignal, getAIAgentRuntimeEpoch,
} = require('../ai/agent-control');

function searchConsoleConfig(config, env = process.env) {
  const origin = publicOrigin(config.site_url);
  const property = String(env.GSC_PROPERTY || (origin ? origin + '/' : '')).trim();
  const domain = property.startsWith('sc-domain:') ? property.slice(10).toLowerCase() : '';
  const hostname = origin ? new URL(origin).hostname : '';
  const matches = domain ? hostname === domain || hostname.endsWith('.' + domain) : property === origin + '/';
  const configured = !!env.GSC_SERVICE_ACCOUNT_FILE;
  return { origin, property, configured, enabled: configured && !!origin && matches, submit: env.GSC_SUBMIT_SITEMAP === '1' };
}

function createClient(env, submit) {
  const { JWT } = require('google-auth-library');
  const client = new JWT({
    keyFile: env.GSC_SERVICE_ACCOUNT_FILE,
    scopes: ['https://www.googleapis.com/auth/webmasters' + (submit ? '' : '.readonly')],
  });
  return options => client.request(options);
}

let checking = false;
async function inspectSite(options = {}) {
  const config = options.config || require('../config').getConfig();
  const env = options.env || process.env;
  const { origin, property, enabled, submit } = searchConsoleConfig(config, env);
  if (!enabled || !isAIAgentEnabled() || checking) return { skipped: true };
  const db = require('../db/database');
  const epoch = getAIAgentRuntimeEpoch();
  const request = options.request || createClient(env, submit);
  const now = Date.now();
  const articles = options.articles || require('./publication').getPublicationCatalog().articles;
  const sitemap = origin + '/sitemap.xml';
  const propertyKey = property + ' ' + sitemap;
  let checked = 0;
  checking = true;
  try {
    if (submit && config.indexing_push_enabled !== '0' && db.getSetting('_submitted_sitemap') !== propertyKey) {
      await request({
        method: 'PUT', signal: createAIAgentRequestSignal(30000, { epoch }),
        url: 'https://www.googleapis.com/webmasters/v3/sites/' + encodeURIComponent(property) + '/sitemaps/' + encodeURIComponent(sitemap),
      });
      assertAIAgentEnabled({ epoch });
      db.setSetting('_submitted_sitemap', propertyKey);
      db.logAgent('seo_expert', 'Google 站点地图', 'success', '已向 Search Console 提交站点地图');
    }

    // 每轮覆盖近期和历史文章，避免只盯着最新几篇。站内检查不冒充 Google 返回的结果。
    const records = db.getDb().search_inspections;
    const recent = new Set(records.filter(row => row.origin === origin && now - row.checkedAt < 7 * 86400000).map(row => row.slug));
    const cursor = (Math.floor(now / 86400000) * 7) % Math.max(1, articles.length);
    const sample = [...articles.slice(0, 3), ...articles.slice(cursor), ...articles.slice(0, cursor)];
    for (const article of sample) {
      if (checked >= 10) break;
      if (recent.has(article.slug)) continue;
      const inspectionUrl = articleUrl(origin, article);
      const response = await request({
        method: 'POST', url: 'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect',
        signal: createAIAgentRequestSignal(30000, { epoch }),
        data: { inspectionUrl, siteUrl: property, languageCode: 'zh-CN' },
      });
      assertAIAgentEnabled({ epoch });
      const status = response.data?.inspectionResult?.indexStatusResult;
      if (!status) throw new Error('Google 未返回索引状态');
      const record = {
        origin, slug: article.slug, checkedAt: now, verdict: status.verdict || 'UNKNOWN',
        coverage: String(status.coverageState || '').slice(0, 180),
        lastCrawlTime: status.lastCrawlTime || null, canonical: status.googleCanonical || null,
      };
      db.setSearchInspections([record, ...db.getDb().search_inspections.filter(r => r.origin !== origin || r.slug !== article.slug)]);
      recent.add(article.slug);
      checked++;
    }
    return { checked };
  } catch (error) {
    assertAIAgentEnabled({ epoch });
    // Google 客户端错误可能包含请求头和凭据，只记录状态码。
    const status = Number(error.response?.status) || 0;
    db.logAgent('seo_expert', 'Google 索引检查', 'failed', '无法完成网址检查，请核对授权和配额' + (status ? ' HTTP ' + status : ''));
    return { checked, failed: true, status };
  } finally {
    checking = false;
  }
}

module.exports = { inspectSite, searchConsoleConfig, createClient };
