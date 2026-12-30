const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../db/database');
const { initTestDb } = require('./helpers/temp-db');
const { historyFor } = require('../utils/revisions');
const { suggestUpdates, maintenanceQueue, maintainArticle } = require('../ai/article-maintenance');
const time = Date.parse('2026-12-10T12:00:00Z');
const original = {
  title: '北辰系统的编译器如何处理增量构建', slug: 'compiler-basics', status: 'published', category_id: 1,
  summary: '北辰系统将大型工程的构建拆为多个目标，分别缓存依赖树，哪些文件会重新编译取决于依赖图中具体发生变化的节点。',
  content_md: '北辰系统的编译器实验室在 2025 年的公开报告中给出了具体示例，构建时按文件依赖关系判断是否需要重新编译。'.repeat(24),
  published_at: '2025-05-01 00:00:00',
};
const source = { title: '北辰系统的编译器有了新的缓存规则', date: '2026-12-02',
  url: 'https://compiler.example/docs', snippet: '北辰系统编译器构建延迟下降20%。新增的依赖缓存把文件时间戳和内容哈希分开处理，允许在不同工作区复用同一份构建结果。' };
let id;
const draft = {
  title: '北辰系统编译器的增量构建为什么变快', summary: original.summary,
  content_md: '北辰系统编译器构建延迟下降20%。\n\n' + original.content_md.replace('具体示例', '可复现的构建过程'),
};
const args = {
  now: time,
  load: async () => [source],
  generate: async () => ({ data: draft, model: 'test', tokensUsed: 123 }),
  prepare: async data => ({ publishable: true, article: data, meta: { style_status: 'passed', style_score: 94 } }),
};

test.before(initTestDb);
test.beforeEach(() => {
  const data = db.getDb();
  Object.assign(data, { pages: [], categories: [], research: [], revisions: [], maintenance: [] });
  data._counters.categories = 0;
  db.setSetting('ai_agent_enabled', '1');
  db.setSetting('ai_loop_enabled', '1');
  db.addCategory('开发者', 'dev', '', 1);
  id = db.insertPage({ ...original, content_html: '<p>' + original.content_md + '</p>' });
});

test('prioritize observed search gaps and targeted advice, skipping recently edited records and arbitrary actions', () => {
  const other = db.insertPage({ ...original, title: '另一种编译器原理与依赖结构', slug: 'peer', content_md: original.content_md + '补充' });
  db.insertPage({ ...original, title: '昨天的报道不能自动重写', slug: 'today', published_at: '2026-12-09 10:00:00' });
  const feedback = { opportunities: [{ id: other, query: '如何加速构建' }] };
  assert.equal(maintenanceQueue({ now: time, feedback })[0].articleId, other);
  assert.equal(maintenanceQueue({ now: time, feedback }).length, 2);
  assert.equal(suggestUpdates([{ page_slug: 'missing', action: 'remove' }, { page_slug: 'peer', reason: 'raw commands' }], 'analyzer', time), 1);
  assert.equal(db.getDb().maintenance[0].articleId, other);
  assert.doesNotMatch(JSON.stringify(db.getDb().maintenance), /remove|raw commands/);
});

test('an eligible maintenance pass creates a reversible revision and publishes once with a stable URL', async t => {
  const before = db.getPageById(id);
  const push = t.mock.method(require('../utils/search-engine-submit'), 'queueArticleIndexSubmission', () => true);
  const result = await maintainArticle({ ...args, articleId: id });
  assert.equal(result.state, 'updated', JSON.stringify(result));
  const current = db.getPageById(id);
  for (const field of ['slug', 'category_id', 'published_at', 'view_count', 'status']) assert.equal(current[field], before[field]);
  assert.equal(current.title, draft.title);
  assert.equal(current.fact_check.status, 'matched');
  assert.equal(historyFor(id)[0].snapshot.content_md, before.content_md);
  assert.equal(push.mock.callCount(), 1);
  assert.equal(maintenanceQueue({ now: time + 60000 }).length, 0);
});

test('no new dated supporting material means no model call or date change', async () => {
  const before = db.getPageById(id);
  const result = await maintainArticle({ ...args, articleId: id,
    load: async () => [{ ...source, date: '2023-01-01' }, { ...source, url: 'https://compiler.example/no-date', date: '' },
      { ...source, url: 'https://sports.example/1', title: '世界杯赛程', snippet: '体育比赛的最新报道与赛事结果。'.repeat(4) }],
    generate: async () => assert.fail('should not generate') });
  assert.equal(result.state, 'deferred');
  assert.deepEqual(db.getPageById(id), before);
  assert.equal(historyFor(id).length, 0);
  assert.equal(maintenanceQueue({ now: time + 60000 }).length, 0);
});

test('failure, topic drift, stale edits and unsupported claims cannot replace the currently published copy', async () => {
  for (const change of [
    { content_md: draft.content_md.replace('20%', '90%') },
    { title: '足球赛事的比分预测和投注情况' },
    { content_md: original.content_md },
    { content_md: '北辰系统编译器构建延迟下降20%。' },
  ]) {
    db.getDb().maintenance = [];
    const result = await maintainArticle({ ...args, articleId: id, generate: async () => ({ data: { ...draft, ...change } }) });
    assert.equal(result.state, 'deferred');
    assert.equal(db.getPageById(id).content_md, original.content_md);
  }
  db.getDb().maintenance = [];
  const conflict = await maintainArticle({ ...args, articleId: id, generate: async () => {
    db.updatePage(id, { title: '编辑已保存的标题不应被覆盖' });
    return args.generate();
  } });
  assert.equal(conflict.state, 'conflict');
  assert.equal(db.getPageById(id).title, '编辑已保存的标题不应被覆盖');
});

test('concurrent requests and disabling the loop during preparation block the automatic write', async () => {
  const result = await maintainArticle({ ...args, articleId: id, automatic: true, generate: async () => {
    assert.equal((await maintainArticle({ ...args, articleId: id })).state, 'busy');
    db.setSetting('ai_loop_enabled', '0');
    return args.generate();
  } });
  assert.equal(result.state, 'cancelled');
  assert.equal(db.getPageById(id).content_md, original.content_md);
  assert.equal(historyFor(id).length, 0);
});
