const test = require('node:test');
const assert = require('node:assert/strict');
const { initTestDb } = require('./helpers/temp-db');
const db = require('../db/database');
const { executeAutonomy, currentPlan, strictJsonMode } = require('../ai/autonomy-executor');
const { executeTask } = require('../scheduler');

test.before(async () => {
  await initTestDb();
  db.addAIProvider({ name: 'fixture', model: 'fixture', api_key: 'fixture-key', base_url: 'https://fixture.invalid' });
  db.addCategory('应用', 'tech', '', 1);
});
test.beforeEach(() => {
  const data = db.getDb();
  data.pages = [];
  data.agent_logs = [];
  data.decisions = [];
  data.ai_providers = data.ai_providers.slice(0, 1);
  data.schedule.forEach(item => { item.enabled = 1; });
  db.setSetting('ai_loop_enabled', '1');
  db.setSetting('ai_agent_enabled', '1');
});

function plans(count) {
  for (let i = 0; i < count; i++) db.insertPage({ title: '文章' + i, status: 'planned', slug: 'article-' + i });
}

test('healthy heartbeat does not claim ordinary planned posts or call a provider', async t => {
  plans(6);
  const write = t.mock.method(require('../ai/writer'), 'generateArticle', async () => assert.fail('unexpected draft'));
  const response = await executeTask('heartbeat', { automatic: true });
  assert.equal(response.state, 'idle');
  assert.equal(write.mock.callCount(), 0);
  assert.equal(db.getPlannedPages(20).length, 6);
});

test('repair runs once on an eligible failed draft and respects retry time and disabled tasks', async t => {
  plans(6);
  const [first, second] = db.getPlannedPages(6);
  db.updatePage(first.id, { last_error: 'publication_gate:unsupported_claim', next_retry_at: '2099-02-02 00:00:00' });
  db.updatePage(second.id, { last_error: 'style_check_failed' });
  const generate = db.getScheduleByType('generate_content');
  db.updateSchedule(generate.id, { enabled: 0 });
  const writer = t.mock.method(require('../ai/writer'), 'generateArticle', async page => {
    db.releasePageClaim(page.id, { status: 'planned', last_error: 'style_check_failed' }, page);
    return { published: false, title: page.title, publicationIssues: ['文风'] };
  });
  assert.equal((await executeTask('heartbeat', { automatic: true })).state, 'idle');
  db.updateSchedule(generate.id, { enabled: 1 });
  assert.equal((await executeTask('heartbeat', { automatic: true })).type, 'article_quality');
  assert.equal(writer.mock.calls[0].arguments[0].id, second.id);
  assert.equal((await executeTask('heartbeat', { automatic: true })).state, 'idle');
  assert.equal(writer.mock.callCount(), 1);
  assert.equal(db.getPageById(first.id).attempt_count, undefined);
  assert.equal(db.getDb().decisions[0].state, 'deferred');
});

test('the master and loop switches, concurrency guard, persistent cooldown and disabled planning are respected', async t => {
  const planner = t.mock.method(require('../ai/planner'), 'planStructure', async () => {
    assert.equal((await executeAutonomy()).state, 'busy');
    return { articles: 2 };
  });
  db.setSetting('ai_loop_enabled', '0');
  assert.equal((await executeAutonomy()).state, 'cancelled');
  db.setSetting('ai_loop_enabled', '1');
  const schedule = db.getScheduleByType('plan_structure');
  db.updateSchedule(schedule.id, { enabled: 0 });
  assert.equal((await executeAutonomy()).state, 'idle');
  db.updateSchedule(schedule.id, { enabled: 1 });
  assert.equal((await executeAutonomy()).type, 'content_supply');
  assert.equal((await executeAutonomy()).state, 'idle');
  assert.equal(planner.mock.callCount(), 1);
  db.setSetting('ai_agent_enabled', '0');
  await assert.rejects(executeAutonomy(), { code: 'AI_AGENT_DISABLED' });
});

test('stale failures are ignored, recent JSON errors enable a temporary strict profile and unhealthy providers recover', async () => {
  plans(6);
  for (let i = 0; i < 3; i++) db.getDb().agent_logs.push({ created_at: '2021-01-01 00:00:00', status: 'failed', detail: 'JSON' });
  assert.equal(currentPlan().actions.length, 0);
  for (let i = 0; i < 3; i++) db.logAgent('writer', '失败', 'failed', '解析 JSON 失败');
  assert.equal((await executeAutonomy()).type, 'json_reliability');
  assert.equal(strictJsonMode(), true);
  assert.equal(strictJsonMode(Date.now() + 86400000), false);
  db.addAIProvider({ name: 'backup', model: 'backup', api_key: 'fixture-key', base_url: 'https://backup.invalid' });
  const provider = db.getAIProviders()[0];
  db.updateAIProvider(provider.id, { request_count: 12, error_count: 8 });
  const outcome = await executeAutonomy();
  assert.equal(outcome.type, 'provider_health');
  assert.equal(provider.enabled, true);
  assert.ok(provider.cooldown_until_ts > Date.now());
  assert.ok(provider.cooldown_until_ts <= Date.now() + 3600000);
});

test('a pending maintenance suggestion is actually executed, once per tick', async t => {
  plans(6);
  const id = db.insertPage({ title: '编译器的依赖管理如何工作', slug: 'old-compiler', status: 'published', published_at: '2021-01-01 12:00:00',
    content_html: '公司实验室发布研究报告，涉及编译器和依赖图。'.repeat(55), summary: '增量编译中的依赖文件与缓存规则'.repeat(5) });
  const module = require('../ai/article-maintenance');
  const update = t.mock.method(module, 'maintainArticle', async () => ({ state: 'updated' }));
  assert.equal((await executeTask('heartbeat', { automatic: true })).type, 'article_refresh');
  assert.equal(update.mock.calls[0].arguments[0].articleId, id);
  await executeTask('heartbeat', { automatic: true });
  assert.equal(update.mock.callCount(), 1);
});

test('scheduler startup and recovery cannot bypass a disabled generation schedule', async t => {
  plans(3);
  const scheduler = require('../scheduler');
  const job = db.getScheduleByType('generate_content');
  db.updateSchedule(job.id, { enabled: 0 });
  const writer = t.mock.method(require('../ai/writer'), 'generateArticle', async () => assert.fail('disabled'));
  let startup, recovery;
  t.mock.method(require('node-cron'), 'schedule', () => ({ stop() {}, destroy() {} }));
  t.mock.method(require('../ai/client'), 'setRecoveryCallback', callback => { recovery = callback; });
  const time = global.setTimeout;
  t.mock.method(global, 'setTimeout', (cb, delay, ...rest) => {
    if (delay === 5000) { startup = cb; return {}; }
    return time(cb, delay, ...rest);
  });
  try {
    scheduler.startScheduler();
    await startup();
    await recovery();
    assert.equal(writer.mock.callCount(), 0);
    assert.equal(db.getPlannedPages(3).length, 3);
  } finally { scheduler.stopScheduler(); }
});
