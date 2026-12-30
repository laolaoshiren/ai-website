const { createHash } = require('node:crypto');
const db = require('../db/database');
const { assertAIAgentEnabled, isAIAgentDisabledError, getAIAgentRuntimeEpoch } = require('./agent-control');

const HOUR = 3600000;
const DAY = 24 * HOUR;

function scopeId() {
  const fields = ['site_url', 'site_theme', 'site_direction', 'site_language', 'site_title'];
  return createHash('sha256').update(JSON.stringify(fields.map(db.getSetting))).digest('hex').slice(0, 24);
}

function currentLibrary(scope = scopeId()) {
  if (db.isStagingContent()) return [];
  return db.getDb().research.filter(item => item.scope === scope);
}

function plain(text, size) {
  return String(text || '').replace(/<[^>]*>/g, '').replace(/[\s\u0000-\u001f]+/g, ' ').trim().slice(0, size);
}

function normalizeSource(item) {
  if (!item?.url || String(item.url).length > 2048) return null;
  let url;
  try { url = new URL(item.url); } catch { return null; }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password ||
      !url.hostname.includes('.') || /(?:\.localhost|\.local|\.internal|\.\d+)$/.test(url.hostname)) return null;
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) {
    if (/^(?:api_?key|key|auth|access_token|token|signature|x-amz-signature|password)$/i.test(key)) return null;
    if (/^(?:utm_.*|fbclid|gclid|msclkid|_hsenc|spm)$/i.test(key)) url.searchParams.delete(key);
  }
  const title = plain(item.title, 240);
  const snippet = plain(item.snippet, 800);
  if (!title && !snippet) return null;
  const date = plain(item.date || item.published_date, 80);
  return {
    url: url.href, title: title || url.hostname, snippet,
    source: plain(item.source, 48), date: Number.isFinite(Date.parse(date)) ? date : '',
  };
}

function relevantDate(item, now, news) {
  if (!item.date) return true;
  const published = Date.parse(item.date);
  return published <= now + HOUR && (!news || now - published <= 14 * DAY);
}

function terms(text) {
  const parts = text.toLowerCase().match(/[a-z][a-z\d.-]{2,}|[\p{Script=Han}]{2,}/gu) || [];
  const words = new Set();
  for (const word of parts) {
    if (/^[a-z]/.test(word)) words.add(word);
    else for (let i = 1; i < word.length; i++) words.add(word.slice(i - 1, i + 1));
  }
  return words;
}

function score(item, query, news, words) {
  if (news) return item.news ? 1 : 0;
  if (!item.snippet || !query) return 0;
  if (item.query === query) return 10;
  const text = (item.title + ' ' + item.snippet).toLowerCase();
  if (query.length >= 3 && text.includes(query)) return 8;
  let matches = 0;
  for (const word of words) if (text.includes(word)) matches++;
  return matches >= 3 && matches >= words.size * 0.35 ? matches / words.size : 0;
}

// 采集和规划共享新闻窗口，写作按主题检索。复用不延长原始采集时效。
async function research({ query = '', news = false, limit = 5, refresh = false,
  publishedAfter, qualify, load, now = Date.now() } = {}) {
  const epoch = getAIAgentRuntimeEpoch();
  assertAIAgentEnabled({ epoch });
  const scope = scopeId();
  const normalized = plain(query, 240).toLowerCase();
  const words = terms(normalized);
  const dated = Number.isFinite(publishedAfter);
  function usable(item) {
    return !!item && relevantDate(item, now, news) &&
      (!dated || (Date.parse(item.date) > publishedAfter && Date.parse(item.date) <= now)) &&
      (!qualify || qualify(item));
  }
  const candidates = currentLibrary(scope)
    .filter(row => row.fetched <= now && now - row.fetched <= (news ? DAY : 7 * DAY) && usable(row))
    .map(item => ({ item, score: score(item, normalized, news, words) }))
    .filter(hit => hit.score > 0)
    .sort((a, b) => b.score - a.score || b.item.fetched - a.item.fetched)
    .map(hit => hit.item);
  const fresh = candidates.filter(row => now - row.fetched < 6 * HOUR);
  const retrieve = refresh || fresh.length < Math.min(2, limit);
  let fetched = [];
  let failed = false;
  if (retrieve) {
    try {
      const search = require('./search');
      const accept = item => usable(normalizeSource(item));
      fetched = await (load ? load() : news ? search.getLatestNews(limit, { accept }) :
        search.searchWeb(query, limit, { publishedAfter, accept }));
    } catch (err) {
      if (isAIAgentDisabledError(err)) throw err;
      failed = true;
    }
    assertAIAgentEnabled({ epoch });
  }
  if (scope !== scopeId()) return { items: [], stored: 0, reused: 0, changed: true };
  const existing = new Map(currentLibrary(scope).map(item => [item.url, item]));
  const results = new Map();
  for (const raw of fetched || []) {
    const item = normalizeSource(raw);
    if (!usable(item) || results.has(item.url)) continue;
    const prior = existing.get(item.url);
    results.set(item.url, {
      ...item, scope, key: scope + ':' + item.url, fetched: now, hits: prior?.hits || 0,
      first_seen: prior?.first_seen || now, news, query: normalized,
    });
    if (results.size >= limit) break;
  }
  const stored = results.size;
  for (const row of retrieve ? candidates : fresh) {
    if (results.size >= limit) break;
    if (results.has(row.url)) continue;
    const current = existing.get(row.url);
    if (current) results.set(row.url, { ...current, hits: current.hits + 1 });
  }
  const items = [...results.values()];
  db.saveRecords('research', items);
  return { items, stored, reused: items.length - stored, failed };
}

module.exports = { research, normalizeSource, currentLibrary, terms };
