const crypto = require('crypto');
const {
  normalizeSiteUrl,
  articleUrl,
} = require('./seo');
const {
  isAIAgentEnabled,
  isAIAgentAutomationEnabled,
  assertAIAgentEnabled,
  isAIAgentDisabledError,
  createAIAgentRequestSignal,
  getAIAgentRuntimeEpoch,
} = require('../ai/agent-control');

const INDEXNOW_ENDPOINTS = [
  'https://api.indexnow.org/indexnow',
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
      ok: response.ok && !parsed?.error && Number(parsed?.success) > 0,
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
  if (config.indexnow_enabled !== '0') config.indexnow_key = options.indexNowKey || getOrCreateIndexNowKey(db);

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

// IndexNow 各参与引擎共享通知。每个目的地独立记录，部分失败只补发失败项。
const WAITING = new Set(['pending', 'retrying']);
let timer = null;
let active = false;
let nextRun = Infinity;

function publicOrigin(input) {
  try {
    const url = new URL(input);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') return '';
    if (!url.hostname.includes('.') || /^(?:127\.|10\.|192\.168\.|0\.)/.test(url.hostname)) return '';
    return url.origin;
  } catch { return ''; }
}

function destinations(config) {
  if (config.indexing_push_enabled === '0' || !publicOrigin(config.site_url)) return [];
  const engines = [];
  if (config.indexnow_enabled !== '0') engines.push('indexnow');
  if (config.baidu_push_enabled === '1' && config.baidu_push_endpoint) engines.push('baidu');
  return engines;
}

function stopIndexQueue() {
  if (timer) clearTimeout(timer);
  timer = null;
  nextRun = Infinity;
}

function scheduleDrain(delay, options) {
  if (timer && nextRun <= Date.now() + delay) return;
  stopIndexQueue();
  const epoch = getAIAgentRuntimeEpoch();
  nextRun = Date.now() + delay;
  timer = setTimeout(async () => {
    timer = null;
    nextRun = Infinity;
    try {
      assertAIAgentEnabled({ epoch });
      await drainIndexQueue({ ...options, epoch });
    } catch (err) {
      if (!isAIAgentDisabledError(err)) console.error('搜索推送队列异常', err.code || err.name);
    } finally {
      if (!options.db) resumeIndexQueue();
    }
  }, delay);
  timer.unref?.();
}

function resumeIndexQueue() {
  if (!isAIAgentAutomationEnabled()) return;
  const config = require('../config').getConfig();
  const enabled = destinations(config);
  const jobs = require('../db/database').getIndexJobs().filter(j => WAITING.has(j.state) && enabled.includes(j.engine));
  if (!jobs.length) return;
  const earliest = jobs.reduce((time, j) => Math.min(time, j.nextAt), Infinity);
  scheduleDrain(Math.max(2000, earliest - Date.now()), {});
}

function queueArticleIndexSubmission(article, options = {}) {
  if (!isAIAgentEnabled() || article?.status !== 'published') return false;
  const db = options.db || require('../db/database');
  if (db.isStagingContent?.()) return false;
  const config = options.config || require('../config').getConfig();
  const engines = destinations(config).filter(engine => !options.engine || engine === options.engine);
  if (!engines.length) return false;
  const catalog = options.catalog || require('./publication').getPublicationCatalog();
  if (catalog.bySlug.get(article.slug)?.id !== article.id) return false;
  const now = Date.now();
  const origin = publicOrigin(config.site_url);
  const revision = article.updated_at || article.published_at || '';
  const jobs = db.getIndexJobs().slice();
  for (const engine of engines) {
    const index = jobs.findIndex(j => j.articleId === article.id && j.engine === engine);
    const existing = jobs[index];
    if (existing && existing.origin === origin && existing.slug === article.slug && existing.revision === revision &&
        (!options.force || WAITING.has(existing.state))) continue;
    if (index >= 0) jobs.splice(index, 1);
    jobs.unshift({ articleId: article.id, slug: article.slug, origin, engine, revision,
      state: 'pending', attempts: 0, updatedAt: now, nextAt: now });
  }
  db.setIndexJobs(jobs);
  scheduleDrain(options.delayMs ?? 1500, options);
  return true;
}

async function drainIndexQueue(options = {}) {
  if (active) return;
  const epoch = options.epoch ?? getAIAgentRuntimeEpoch();
  assertAIAgentEnabled({ epoch });
  const db = options.db || require('../db/database');
  const now = options.now ?? Date.now();
  const due = db.getIndexJobs().filter(j => WAITING.has(j.state) && j.nextAt <= now)
    .sort((a, b) => a.nextAt - b.nextAt).slice(0, 12);
  active = true;
  try {
    for (const job of due) {
      assertAIAgentEnabled({ epoch });
      const settings = options.config || require('../config').getConfig();
      const article = (options.catalog || require('./publication').getPublicationCatalog()).bySlug.get(job.slug);
      if (!db.getIndexJobs().includes(job)) continue;
      let state = 'cancelled';
      let status = 0;
      if (article?.id === job.articleId && publicOrigin(settings.site_url) === job.origin && destinations(settings).includes(job.engine)) {
        const config = { ...settings, indexnow_enabled: job.engine === 'indexnow' ? '1' : '0',
          baidu_push_enabled: job.engine === 'baidu' ? '1' : '0' };
        const result = await submitUrlsToSearchEngines([articleUrl(job.origin, article)], { ...options, db, config, epoch });
        assertAIAgentEnabled({ epoch });
        if (!db.getIndexJobs().includes(job)) continue;
        status = result.results[0]?.status || 0;
        const transient = !status || status >= 500 || status === 408 || status === 429;
        job.attempts++;
        if (result.ok) state = status === 202 ? 'verifying' : 'accepted';
        else state = transient && job.attempts < 7 ? 'retrying' : 'failed';
        const label = { verifying: '等待验证密钥', accepted: '引擎已接收网址', retrying: '稍后重试', failed: '提交失败' }[state];
        db.logAgent('seo_expert', '搜索引擎推送', result.ok ? 'success' : 'failed',
          `${article.title} · ${job.engine} · ${label} (${status || '网络错误'})`);
      }
      Object.assign(job, { state, status, updatedAt: now,
        nextAt: state === 'retrying' ? now + Math.min(21600000, 60000 * 3 ** (job.attempts - 1)) : null });
      const jobs = db.getIndexJobs();
      const completed = jobs.filter(j => !WAITING.has(j.state)).sort((a, b) => b.updatedAt - a.updatedAt);
      db.setIndexJobs([...jobs.filter(j => WAITING.has(j.state)), ...completed.slice(0, 300)]);
    }
  } finally {
    active = false;
  }
}

module.exports = {
  publicOrigin,
  destinations,
  resumeIndexQueue,
  stopIndexQueue,
  drainIndexQueue,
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
