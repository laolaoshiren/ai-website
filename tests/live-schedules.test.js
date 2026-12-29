const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const cron = require('node-cron');
const { initTestDb } = require('./helpers/temp-db');
const db = require('../db/database');
const scheduler = require('../scheduler');

let server, origin, initial;
const jobs = [];
const registered = () => jobs.filter(job => !job.removed);
const entry = () => db.getScheduleByType('template_review');
const post = (url, body = {}) => fetch(origin + '/admin' + url, {
  method: 'POST', redirect: 'manual', headers: { cookie: 'admin_session=test' },
  body: new URLSearchParams({ csrf_token: 'fixture', ...body }),
});

test.before(async () => {
  await initTestDb();
  db.setSetting('ai_loop_enabled', '1');
  db.setSetting('_sessions', JSON.stringify({ test: { created: Date.now(), admin: true, csrf: 'fixture', auth_version: 0 } }));
  db.addAIProvider({ name: 'fixture', api_key: 'fixture', model: 'sample', base_url: 'https://example.invalid' });
  initial = structuredClone(db.getDb());
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => { res.locals.currentPath = req.path; next(); });
  app.use('/admin', require('../routes/admin'));
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
});

test.beforeEach(t => {
  Object.assign(db.getDb(), structuredClone(initial));
  jobs.length = 0;
  t.mock.method(cron, 'schedule', (expr, callback, options) => {
    const job = {
      expr, callback, options, removed: false,
      stop() { this.removed = true; },
      destroy() { this.removed = true; },
      getNextRun: () => new Date('2030-01-02T00:00:00Z'),
    };
    jobs.push(job);
    return job;
  });
  t.mock.method(require('../ai/client'), 'ensureVisionProviderCapabilities', async () => {});
  scheduler.syncAutomationRuntime();
});

test.afterEach(() => scheduler.stopScheduler());
test.after(() => { server.close(); server.closeAllConnections(); });

test('turning off a schedule removes only its timer and invalidates even a queued callback', async () => {
  const target = entry();
  const before = registered().length;
  const job = jobs.find(j => j.expr === target.cron_expr);
  const unaffected = jobs.find(j => j !== job);
  const url = '/schedules/' + target.id + '/toggle';
  await post(url, { enabled: '0' });
  assert.equal(registered().length, before - 1);
  assert.equal(unaffected.removed, false);
  assert.equal(scheduler.getAutomationRuntimeStatus().cronJobs, before - 1);
  await post(url, { enabled: '0' });
  assert.equal(target.enabled, 0, 'a repeated submit is idempotent');
  await post(url, { enabled: '1' });
  assert.equal(registered().length, before);
  assert.equal(jobs.length, before + 1);
  await job.callback();
  assert.equal(target.last_run, null);
  assert.equal(db.getDb().agent_logs.length, 0);
  assert.equal(registered().every(j => j.options.noOverlap && j.options.timezone === 'Asia/Shanghai'), true);
});

test('adding, editing and deleting one task takes effect without restarting smart mode', async () => {
  const before = jobs.length;
  const add = await post('/schedules/add', { task_type: 'analyze', cron_expr: '  5  6 * * * ', description: '早间分析' });
  assert.match(add.headers.get('location'), /success=/);
  const custom = db.getSchedules().find(item => item.description === '早间分析');
  assert.equal(custom.cron_expr, '5 6 * * *');
  assert.equal(registered().length, before + 1);
  const old = jobs.at(-1);
  const response = await post('/schedules/' + custom.id + '/edit', { cron_expr: '6 6 * * *', description: '新时间' });
  assert.match(response.headers.get('location'), /success=/);
  assert.equal(old.removed, true);
  assert.equal(jobs.at(-1).expr, '6 6 * * *');
  assert.equal(registered().length, before + 1);
  await post('/schedules/' + custom.id + '/delete');
  assert.equal(registered().length, before);
  assert.ok(jobs.slice(0, before).every(j => !j.removed));
  const html = await (await fetch(origin + '/admin/schedules', { headers: { cookie: 'admin_session=test' } })).text();
  assert.match(html, /2030-01-02 08:00:00/);
  assert.match(html, /北京时间/);
});

test('invalid, duplicate and unknown schedules are rejected without changing active tasks', async () => {
  const before = structuredClone(db.getSchedules());
  for (const params of [
    { task_type: 'bogus', cron_expr: '0 11 * * *' },
    { task_type: 'analyze', cron_expr: 'not a time' },
    { task_type: 'analyze', cron_expr: '30 22 * * *' },
  ]) {
    const response = await post('/schedules/add', params);
    assert.match(response.headers.get('location'), /error=/);
  }
  const badEdit = await post('/schedules/' + entry().id + '/edit', { cron_expr: '87 33 * * *' });
  assert.match(badEdit.headers.get('location'), /error=/);
  assert.deepEqual(db.getSchedules(), before);
  assert.equal(registered().length, before.length);
  assert.match((await post('/trigger/unknown_task')).headers.get('location'), /error=/);
});

test('schedule changes respect the master switch, loop pause and rage mode', async () => {
  for (const key of ['ai_agent_enabled', 'ai_loop_enabled']) {
    db.setSetting(key, '0');
    scheduler.syncAutomationRuntime();
    await post('/schedules/' + entry().id + '/toggle');
    assert.equal(registered().length, 0);
    assert.equal(scheduler.getAutomationRuntimeStatus().active, false);
    db.setSetting(key, '1');
  }
  db.setSetting('work_mode', 'rage');
  scheduler.syncAutomationRuntime();
  await post('/schedules/' + entry().id + '/toggle');
  assert.equal(registered().length, 0);
  assert.equal(scheduler.getAutomationRuntimeStatus().rageActive, true);
});

test('a single broken registration does not silence the remaining schedules', () => {
  const first = registered()[0];
  db.addSchedule('analyze', '17 2 * * *', '无法注册');
  db.addSchedule('analyze', '18 2 * * *', '仍可注册');
  const schedule = cron.schedule;
  cron.schedule = (expr, callback, options) => {
    if (expr === '17 2 * * *') throw new Error('registration failed');
    return schedule(expr, callback, options);
  };
  try {
    scheduler.syncAutomationRuntime();
    assert.equal(first.removed, false);
    assert.ok(registered().some(job => job.expr === '18 2 * * *'));
    assert.equal(scheduler.getAutomationRuntimeStatus().cronJobs, initial.schedule.length + 1);
  } finally { cron.schedule = schedule; }
});

test('inline edits keep other unsaved forms intact and show validation errors in place', async () => {
  const { JSDOM } = require('jsdom');
  const fs = require('node:fs');
  const pageUrl = origin + '/admin/schedules';
  const headers = { cookie: 'admin_session=test' };
  const html = await (await fetch(pageUrl, { headers })).text();
  const { window } = new JSDOM(html, { url: pageUrl, runScripts: 'outside-only' });
  try {
    window.matchMedia = () => ({ matches: false, addEventListener() {} });
    window.fetch = async (url, opts) => fetch(url, {
      ...opts, headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: opts.body.toString(),
    });
    const { document } = window;
    const message = () => new Promise(resolve => {
      const notice = document.querySelector('.console-notice');
      const obs = new window.MutationObserver(() => {
        obs.disconnect();
        resolve(notice.textContent);
      });
      obs.observe(notice, { childList: true });
    });
    window.eval(fs.readFileSync(path.join(__dirname, '../public/js/admin.js'), 'utf8'));
    const focusId = 'edit-schedule-' + entry().id;
    const edit = () => document.getElementById(focusId);
    const add = () => document.getElementById('new-schedule');
    document.querySelector('[aria-controls="new-schedule"]').click();
    add().elements.description.value = '尚未保存的内容';
    document.querySelector('[aria-controls="' + focusId + '"]').click();
    assert.equal(edit().hidden, false);
    edit().elements.cron_expr.value = 'invalid';
    let done = message();
    edit().requestSubmit();
    assert.match(await done, /表达式无效/);
    assert.equal(edit().elements.cron_expr.value, 'invalid');
    edit().elements.cron_expr.value = '17 9 * * *';
    done = message();
    edit().requestSubmit();
    assert.match(await done, /已保存/);
    assert.equal(edit().hidden, true);
    assert.equal(edit().elements.cron_expr.value, '17 9 * * *');
    assert.equal(add().elements.description.value, '尚未保存的内容');
    assert.equal(add().hidden, false);
    add().querySelector('[data-cancel-schedule]').click();
    assert.equal(add().hidden, true);
    assert.equal(add().elements.description.value, '');
  } finally { window.close(); }
});

test('the real cron registry does not accumulate inactive handles during repeated edits', t => {
  scheduler.stopScheduler();
  t.mock.restoreAll();
  const { createCronRegistry } = require('../scheduler/cron-registry');
  const registry = createCronRegistry({ cron, timezone: 'Asia/Shanghai', onError: (_, error) => assert.fail(error) });
  const baseline = cron.getTasks().size;
  try {
    for (let minute = 1; minute <= 25; minute++) {
      const item = { id: 1, enabled: true, task_type: 'analyze', cron_expr: minute + ' 10 15 * *' };
      registry.sync([item], () => {});
      assert.equal(cron.getTasks().size, baseline + 1);
      assert.equal(registry.size, 1);
      assert.match(registry.status(item).nextRun, /^\d{4}-\d{2}-15 10:\d{2}:00$/);
    }
    registry.sync([], () => {});
    assert.equal(cron.getTasks().size, baseline);
  } finally {
    registry.clear();
  }
});
