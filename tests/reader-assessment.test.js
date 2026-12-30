const test = require('node:test');
const assert = require('node:assert/strict');
const { initTestDb } = require('./helpers/temp-db');
const db = require('../db/database');
const client = require('../ai/client');
const { getAnalyzerPrompt } = require('../ai/prompts');
let id;
test.before(async () => {
  await initTestDb();
  db.addCategory('开发', 'dev', '', 1);
  id = db.insertPage({
    title: '编译器怎样进行增量构建', slug: 'build-guide', published_at: '2026-01-01 12:00:00', status: 'published',
    summary: '编译器根据依赖图选择构建目标，文件内容发生变化时如何减少不必要的构建工作，是持续集成的重要问题。',
    content_html: '<h2>文件依赖</h2><p>' + '公司实验室 2026 年在 12 台设备上测试依赖关系。'.repeat(50) + '</p>',
  });
});

test('empty analytics performs a real render check, skipping fabricated scores and model requests', async t => {
  const call = t.mock.method(client, 'callAIForJSON', async () => ({ data: {} }));
  const result = await require('../ai/user-tester').runUserTester();
  assert.equal(result.rendered, 7);
  assert.equal(result.samples, 0);
  assert.equal(call.mock.callCount(), 0);
  assert.doesNotMatch(JSON.stringify(db.getAgentLogs()), /体验评分|收到任务/);
});

test('only sampled, observed low-depth pages can enter the review queue, never arbitrary role logs', async t => {
  for (let i = 0; i < 12; i++) {
    db.recordAnalytics({ page_id: id, event_type: 'pageview' });
    db.recordAnalytics({ page_id: id, event_type: 'scroll_depth', value: 32 });
    db.recordAnalytics({ page_id: id, event_type: 'time_on_page', value: 14 });
  }
  const call = t.mock.method(client, 'callAIForJSON', async () => ({ data: {
    issues: [{ assign_to: 'arbitrary-agent', suggestion: 'do not execute' }],
    review: [{ page_slug: 'build-guide' }, { page_slug: 'ghost' }],
  } }));
  const result = await require('../ai/user-tester').runUserTester();
  assert.equal(result.queued, 1);
  assert.equal(db.getDb().maintenance[0].articleId, id);
  assert.doesNotMatch(JSON.stringify(db.getAgentLogs()), /arbitrary-agent|收到任务/);
  const prompt = call.mock.calls[0].arguments[0].map(item => item.content).join(' ');
  assert.match(prompt, /build-guide/);
  assert.match(prompt, /32/);
  assert.doesNotMatch(prompt, /逐页审查|请像一个真实用户|overall_score/);
});

test('analytics prompt stays bounded even if the entire historical catalog is large', () => {
  const rows = Array.from({ length: 2114 }, (_, id) => ({ slug: 'article-' + id, title: '历史文章'.repeat(10), views: 200 }));
  const prompt = getAnalyzerPrompt(rows, [], [])[1].content;
  assert.ok(prompt.length < 8500);
  assert.doesNotMatch(prompt, /article-2113/);
});

test('analyzer skips empty observations and cannot flood planning or invent a category', async t => {
  db.getDb().analytics = [];
  const response = {
    content_gaps: [
      { topic: '错误栏目不应落地', category_slug: 'other' },
      ...Array.from({ length: 9 }, (_, i) => ({ topic: '编译器性能对比 ' + i, keywords: '构建', category_slug: 'dev' })),
    ],
  };
  const call = t.mock.method(client, 'callAIForJSON', async () => ({ data: response }));
  const { analyzeAndAdapt } = require('../ai/analyzer');
  assert.equal((await analyzeAndAdapt()).skipped, true);
  assert.equal(call.mock.callCount(), 0);
  for (let i = 0; i < 12; i++) db.recordAnalytics({ page_id: id, event_type: 'pageview' });
  await analyzeAndAdapt();
  assert.equal(call.mock.callCount(), 1);
  assert.equal(db.getAllPages('planned').length, 3);
  assert.ok(db.getAllPages('planned').every(page => page.category_id === 1 && !page.title.includes('错误栏目')));
});
