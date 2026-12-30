const test = require('node:test');
const assert = require('node:assert/strict');
const { initTestDb } = require('./helpers/temp-db');
const db = require('../db/database');
const { research, normalizeSource, currentLibrary } = require('../ai/research');
const time = Date.parse('2026-11-01T12:00:00Z');
const items = [1, 2, 3].map(n => ({
  title: '火星探测器的样本回收计划进度 ' + n, snippet: '火星探测器完成样本回收试验，数据来自任务公告第 ' + n + ' 期。',
  url: 'https://space.example/report/' + n + '?utm_source=news&id=6#ref', date: '2026-11-01', source: 'rss',
}));

test.before(initTestDb);
test.beforeEach(() => {
  db.getDb().research = [];
  db.setSetting('site_theme', '深空研究');
  db.setSetting('ai_agent_enabled', '1');
});

test('collector records are reused by planning and topically related writing without new searches', async () => {
  let calls = 0;
  const load = async () => { calls++; return items; };
  const first = await research({ news: true, refresh: true, now: time, load });
  assert.equal(first.stored, 3);
  assert.equal(first.items[0].url, 'https://space.example/report/1?id=6');
  assert.equal((await research({ news: true, now: time + 2000, load })).reused, 3);
  const hit = await research({ query: '火星探测器怎样回收样本', now: time + 5000, load });
  assert.equal(hit.reused, 3);
  assert.equal(calls, 1);
  assert.equal(currentLibrary()[0].hits, 2);
  assert.equal(currentLibrary()[0].fetched, time);
  const miss = await research({ query: '日食天气预报', now: time + 8000, load: async () => [] });
  assert.equal(miss.items.length, 0);
  db.setSetting('site_theme', '天文摄影');
  assert.equal(currentLibrary().length, 0);
});

test('dedupe tracking variants, reject dangerous URLs, stale news and future dates, strip markup', async () => {
  assert.equal(normalizeSource({ ...items[0], url: 'javascript:alert(1)' }), null);
  assert.equal(normalizeSource({ ...items[0], url: 'https://user:pass@space.example' }), null);
  assert.equal(normalizeSource({ ...items[0], url: 'https://space.example/?access_token=abc' }), null);
  const result = await research({ news: true, now: time, load: async () => [
    { ...items[0], title: '<b>天体</b>\n观测' },
    { ...items[0], url: 'https://space.example/report/1?id=6&utm_campaign=home' },
    { ...items[1], date: '2023-11-14' },
    { ...items[2], date: '2028-01-01' },
  ] });
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].title, '天体 观测');
  assert.equal(currentLibrary().length, 1);
});

test('failed retrieval may reuse recent material without refreshing its age, expired material is dropped', async () => {
  const query = '火星探测器';
  await research({ query, now: time, load: async () => items });
  const failure = async () => { throw new Error('offline'); };
  const recent = await research({ query, now: time + 86400000, load: failure });
  assert.equal(recent.reused, 3);
  assert.equal(recent.items[0].fetched, time);
  const expired = await research({ query, now: time + 30 * 86400000, load: failure });
  assert.deepEqual(expired.items, []);
});

test('cancellation or a site change while fetching cannot commit results', async () => {
  await assert.rejects(research({ news: true, now: time, load: async () => {
    db.setSetting('ai_agent_enabled', '0');
    return items;
  } }), { code: 'AI_AGENT_DISABLED' });
  assert.equal(db.getDb().research.length, 0);
  db.setSetting('ai_agent_enabled', '1');
  const old = await research({ news: true, now: time, load: async () => {
    db.setSetting('site_theme', '地质勘探');
    return items;
  } });
  assert.deepEqual(old.items, []);
  assert.equal(db.getDb().research.length, 0);
});

test('the scheduled collector feeds the next real planning prompt and keeps existing categories', async t => {
  const search = require('../ai/search');
  const fetchNews = t.mock.method(search, 'getLatestNews', async () =>
    [...items, ...items.slice(0, 2).map(row => ({ ...row, url: row.url + 'b' }))]
      .map((item, index) => ({ ...item, url: 'https://space.example/' + index, date: new Date().toISOString() })));
  const extra = t.mock.method(search, 'searchWeb', async () => []);
  db.addCategory('研究', 'science', '', 1);
  const call = t.mock.method(require('../ai/client'), 'callAIForJSON', async () => ({
    data: { categories: [{ name: '替换', slug: 'science' }],
      content_plan: [{ title: '火星探测器怎样回收样本', category_slug: 'science' }] },
  }));
  const collected = await require('../scheduler').executeTask('news_collector');
  assert.equal(collected.stored, 5);
  const result = await require('../ai/planner').planStructure();
  assert.equal(result.articles, 1);
  assert.match(JSON.stringify(call.mock.calls[0].arguments[0]), /样本回收试验/);
  assert.equal(db.getCategories()[0].name, '研究');
  assert.equal(fetchNews.mock.callCount(), 1);
  assert.equal(extra.mock.callCount(), 0);
});

test('undated search hits do not exhaust a revision query before the dated feed fallback', async () => {
  const search = require('../ai/search');
  const after = Date.parse('2026-09-14T00:00:00Z');
  const hits = await search.collectSearchResults([
    async () => [{ ...items[0], date: '' }, { ...items[1], date: '2023-05-01' }],
    async () => [items[2]],
  ], 1, item => Date.parse(item.date) > after);
  assert.equal(hits[0].url, items[2].url);
  let body;
  const results = await search.searchTavily('public item', 3, {
    apiKeys: 'placeholder', publishedAfter: after, postJSON: async (url, payload) => {
      body = payload;
      return { results: [{ ...items[2], published_date: items[2].date, content: items[2].snippet }] };
    },
  });
  assert.equal(body.include_published_date, true);
  assert.equal(body.filter_by_published_date, true);
  assert.equal(body.start_date, '2026-09-14');
  assert.equal(results[0].date, items[2].date);
});

test('a revision uses a fresh dated library hit and falls through to the network when all hits predate the article', async () => {
  const query = '火星探测器';
  await research({ news: true, load: async () => items, now: time });
  let calls = 0;
  const load = async () => { calls++; return []; };
  const recent = await research({ query, load, publishedAfter: time - 86400000, now: time });
  assert.equal(recent.reused, 3);
  const empty = await research({ query, load, publishedAfter: time - 5000, now: time });
  assert.equal(empty.items.length, 0);
  assert.equal(calls, 1);
});
