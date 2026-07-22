const crypto = require('crypto');
const {
  normalizeSiteUrl,
  articleUrl,
  evaluateArticleIndexability,
} = require('./seo');
const {
  isAIAgentEnabled,
  assertAIAgentEnabled,
  isAIAgentDisabledError,
  createAIAgentRequestSignal,
  getAIAgentRuntimeEpoch,
} = require('../ai/agent-control');

const INDEXNOW_ENDPOINTS = [
  'https://api.indexnow.org/indexnow',
  'https://www.bing.com/indexnow',
];

function normalizeUrlList(urls = []) {
  const seen = new Set();
  return (Array.isArray(urls) ? urls : [urls])
    .map(url => String(url || '').trim())
    .filter(url => {
      if (!/^https?:\/\//i.test(url) || seen.has(url)) return false;
      seen.add(url);
      return true;
    })
    .slice(0, 10000);
}

function getOrCreateIndexNowKey(db) {
  const existing = String(db.getSetting('indexnow_key') || '').trim();
  if (/^[a-f0-9]{32,64}$/i.test(existing)) return existing;
  const key = crypto.randomBytes(16).toString('hex');
  db.setSetting('indexnow_key', key);
  return key;
}

function getIndexNowKeyLocation(siteUrl, key) {
  return `${normalizeSiteUrl(siteUrl)}/${key}.txt`;
}

function maskSensitiveUrl(url = '') {
  return String(url || '')
    .replace(/([?&](?:token|key|apikey|api_key)=)[^&]+/gi, '$1***')
    .slice(0, 240);
}

async function submitIndexNow(urls, config = {}, options = {}) {
  const operationEpoch = options.epoch ?? getAIAgentRuntimeEpoch();
  assertAIAgentEnabled({ epoch: operationEpoch });
  if (String(config.indexnow_enabled || '1') !== '1') return [];
  const urlList = normalizeUrlList(urls);
  if (urlList.length === 0) return [];
  const fetchImpl = options.fetchImpl || fetch;
  const siteUrl = normalizeSiteUrl(config.site_url);
  const key = options.indexNowKey || config.indexnow_key;
  if (!key) throw new Error('IndexNow key is missing');
  const body = {
    host: new URL(siteUrl).host,
    key,
    keyLocation: getIndexNowKeyLocation(siteUrl, key),
    urlList,
  };

  const endpoints = options.indexNowEndpoints || INDEXNOW_ENDPOINTS;
  const results = [];
  for (const endpoint of endpoints) {
    try {
      assertAIAgentEnabled({ epoch: operationEpoch });
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(body),
        signal: createAIAgentRequestSignal(options.timeoutMs || 30000, { epoch: operationEpoch }),
      });
      assertAIAgentEnabled({ epoch: operationEpoch });
      const text = await response.text().catch(() => '');
      assertAIAgentEnabled({ epoch: operationEpoch });
      results.push({ engine: endpoint.includes('bing.com') ? 'bing-indexnow' : 'indexnow', ok: response.ok, status: response.status, message: text.slice(0, 200) });
    } catch (err) {
      try { assertAIAgentEnabled({ epoch: operationEpoch }); } catch (controlErr) { throw controlErr; }
      results.push({ engine: endpoint.includes('bing.com') ? 'bing-indexnow' : 'indexnow', ok: false, status: 0, message: err.message });
    }
  }
  return results;
}

async function submitBaidu(urls, config = {}, options = {}) {
  const operationEpoch = options.epoch ?? getAIAgentRuntimeEpoch();
  assertAIAgentEnabled({ epoch: operationEpoch });
  if (String(config.baidu_push_enabled || '0') !== '1') return [];
  const endpoint = String(config.baidu_push_endpoint || '').trim();
  const urlList = normalizeUrlList(urls);
  if (!endpoint || urlList.length === 0) return [];
  const fetchImpl = options.fetchImpl || fetch;

  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: urlList.join('\n'),
      signal: createAIAgentRequestSignal(options.timeoutMs || 30000, { epoch: operationEpoch }),
    });
    assertAIAgentEnabled({ epoch: operationEpoch });
    const text = await response.text().catch(() => '');
    assertAIAgentEnabled({ epoch: operationEpoch });
    let parsed = null;
    try { parsed = JSON.parse(text); } catch {}
    return [{
      engine: 'baidu',
      ok: response.ok && !parsed?.error,
      status: response.status,
      message: parsed ? JSON.stringify(parsed).slice(0, 200) : text.slice(0, 200),
      endpoint: maskSensitiveUrl(endpoint),
    }];
  } catch (err) {
    try { assertAIAgentEnabled({ epoch: operationEpoch }); } catch (controlErr) { throw controlErr; }
    return [{ engine: 'baidu', ok: false, status: 0, message: err.message, endpoint: maskSensitiveUrl(endpoint) }];
  }
}

async function submitUrlsToSearchEngines(urls, options = {}) {
  const operationEpoch = options.epoch ?? getAIAgentRuntimeEpoch();
  assertAIAgentEnabled({ epoch: operationEpoch });
  const db = options.db || require('../db/database');
  const config = { ...(options.config || require('../config').getConfig()) };
  if (String(config.indexing_push_enabled || '1') !== '1') return { skipped: true, reason: 'disabled', results: [] };
  config.site_url = normalizeSiteUrl(config.site_url);
  config.indexnow_key = options.indexNowKey || getOrCreateIndexNowKey(db);

  const urlList = normalizeUrlList(urls);
  if (urlList.length === 0) return { skipped: true, reason: 'empty_urls', results: [] };

  const results = [
    ...(await submitIndexNow(urlList, config, { ...options, epoch: operationEpoch })),
    ...(await submitBaidu(urlList, config, { ...options, epoch: operationEpoch })),
  ];
  assertAIAgentEnabled({ epoch: operationEpoch });
  return {
    skipped: results.length === 0,
    reason: results.length === 0 ? 'no_engine_enabled' : null,
    urls: urlList,
    results,
    ok: results.length > 0 && results.some(item => item.ok),
  };
}

function queueArticleIndexSubmission(article, options = {}) {
  if (!isAIAgentEnabled()) return false;
  const operationEpoch = options.epoch ?? getAIAgentRuntimeEpoch();
  if (!article || article.status !== 'published') return;
  const db = options.db || require('../db/database');
  const config = options.config || require('../config').getConfig();
  const evaluation = evaluateArticleIndexability(article, { config, allArticles: db.getPublishedPages(10000) });
  if (!evaluation.indexable) {
    try {
      db.logAgent('seo_expert', '搜索引擎推送', 'success', `跳过未达收录门槛: ${article.title} (${evaluation.reasons.join(', ')})`);
    } catch {}
    return;
  }

  const url = articleUrl(config.site_url, article);
  setTimeout(async () => {
    try {
      assertAIAgentEnabled({ epoch: operationEpoch });
      const result = await submitUrlsToSearchEngines([url], { db, config, ...options, epoch: operationEpoch });
      assertAIAgentEnabled({ epoch: operationEpoch });
      const ok = result.results?.filter(item => item.ok).map(item => item.engine).join(', ') || '';
      const failed = result.results?.filter(item => !item.ok).map(item => `${item.engine}:${item.status || item.message}`).join('; ') || '';
      const detail = result.skipped
        ? `跳过: ${article.title} (${result.reason})`
        : `提交: ${article.title}；成功: ${ok || '无'}${failed ? `；失败: ${failed}` : ''}`;
      db.logAgent('seo_expert', '搜索引擎推送', result.ok || result.skipped ? 'success' : 'failed', detail);
    } catch (err) {
      if (isAIAgentDisabledError(err)) return;
      try { db.logAgent('seo_expert', '搜索引擎推送', 'failed', `${article.title}: ${err.message}`); } catch {}
    }
  }, Number(options.delayMs ?? 0));
  return true;
}

module.exports = {
  INDEXNOW_ENDPOINTS,
  normalizeUrlList,
  getOrCreateIndexNowKey,
  getIndexNowKeyLocation,
  maskSensitiveUrl,
  submitIndexNow,
  submitBaidu,
  submitUrlsToSearchEngines,
  queueArticleIndexSubmission,
};
