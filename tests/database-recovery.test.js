const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-website-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'db.json');
  return { dir, file, mirror: file + '.recovery' };
}

// 使用新进程验证真正的冷启动和 exit 回调，不复用上次加载的内存数据。
function run(file, action = '') {
  const result = spawnSync(process.execPath, ['-e', `
    const db = require('./db/database');
    db.initDb({ filePath: process.argv[1] }).then(async () => {
      ${action}
    }).catch(err => { console.error(err.message); process.exitCode = 1; });
  `, file], { cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 15000 });
  if (result.error) throw result.error;
  return result;
}

function seed(file) {
  const result = run(file, `
    db.initializeAdminPassword('test-hash');
    db.setSetting('ai_agent_enabled', '0');
    db.insertPage({ slug: 'kept', title: '保留文章', status: 'planned' });
    db.saveDb();
  `);
  assert.equal(result.status, 0, result.stderr);
  return fs.readFileSync(file, 'utf8');
}

test('a truncated database is quarantined and restored without resetting admin or enabling AI', t => {
  const { dir, file, mirror } = sandbox(t);
  const saved = seed(file);
  assert.equal(fs.readFileSync(mirror, 'utf8'), saved);
  const broken = saved.slice(0, 80);
  fs.writeFileSync(file, broken);
  const result = run(file, 'console.log(JSON.stringify(db.getPersistenceStatus()))');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).recovered, true);
  const restored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(restored.admin.setup, true);
  assert.equal(restored.settings.ai_agent_enabled, '0');
  assert.equal(restored.pages[0].slug, 'kept');
  const archived = fs.readdirSync(dir).filter(name => name.startsWith('db.json.corrupt-'));
  assert.equal(archived.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, archived[0]), 'utf8'), broken);
  assert.equal(fs.readFileSync(mirror, 'utf8'), saved);
});

test('missing primary and structurally invalid primary both recover from the latest saved copy', t => {
  const { file, mirror } = sandbox(t);
  const saved = seed(file);
  fs.unlinkSync(file);
  assert.equal(run(file).status, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), saved);
  fs.writeFileSync(file, '{"settings":{},"categories":[],"pages":{}}');
  assert.equal(run(file).status, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), saved);
  assert.equal(fs.readFileSync(mirror, 'utf8'), saved);
});

test('an invalid UTF-8 byte inside a JSON string cannot silently replace the good copy', t => {
  const { file, mirror } = sandbox(t);
  const saved = seed(file);
  const damaged = Buffer.from(saved);
  damaged[damaged.indexOf('test-hash')] = 0xff;
  fs.writeFileSync(file, damaged);
  assert.equal(run(file).status, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), saved);
  assert.equal(fs.readFileSync(mirror, 'utf8'), saved);
});

test('a primary read error stops startup even when a usable recovery file exists', t => {
  const { file, mirror } = sandbox(t);
  const saved = seed(file);
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.equal(run(file).status, 1);
  assert.ok(fs.statSync(file).isDirectory());
  assert.equal(fs.readFileSync(mirror, 'utf8'), saved);
});

test('an unreadable or invalid installation never turns into a fresh database on exit', t => {
  const { file, mirror } = sandbox(t);
  fs.writeFileSync(file, '{"secret":"must-not-leak",');
  const first = run(file);
  assert.equal(first.status, 1);
  assert.doesNotMatch(first.stderr, /must-not-leak/);
  assert.equal(fs.existsSync(mirror), false);
  fs.writeFileSync(mirror, '{}');
  const second = run(file);
  assert.equal(second.status, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"secret":"must-not-leak",');
  assert.equal(fs.readFileSync(mirror, 'utf8'), '{}');
  fs.unlinkSync(file);
  assert.equal(run(file).status, 1);
  assert.equal(fs.existsSync(file), false);
});

test('legacy data gets a recovery copy, and the valid primary wins over a damaged mirror', t => {
  const { file, mirror } = sandbox(t);
  fs.writeFileSync(file, JSON.stringify({
    admin: { setup: true, password: 'legacy-hash' },
    settings: { site_title: '老站' },
    categories: [], pages: [],
  }));
  const first = run(file);
  assert.equal(first.status, 0, first.stderr);
  const saved = fs.readFileSync(file, 'utf8');
  assert.equal(JSON.parse(saved).settings.site_title, '老站');
  assert.equal(fs.readFileSync(mirror, 'utf8'), saved);
  fs.writeFileSync(mirror, 'broken');
  assert.equal(run(file).status, 0);
  assert.equal(fs.readFileSync(mirror, 'utf8'), saved);
});

test('a failed final rename preserves the previous snapshot, including during exit', t => {
  const { dir, file, mirror } = sandbox(t);
  const before = seed(file);
  const result = run(file, `
    const fs = require('node:fs');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === process.argv[1]) throw Object.assign(new Error('simulated disk failure'), { code: 'EIO' });
      return rename(from, to);
    };
    db.setSetting('site_title', 'unsaved');
    db.saveDb();
  `);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(fs.readFileSync(mirror, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['db.json', 'db.json.recovery']);
});

test('a restart after interruption between the two renames keeps the newer primary', t => {
  const { file, mirror } = sandbox(t);
  const before = seed(file);
  const result = run(file, `
    const fs = require('node:fs');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === process.argv[1] + '.recovery') throw new Error('interrupted');
      return rename(from, to);
    };
    db.setSetting('site_title', 'newer');
    db.saveDb();
  `);
  assert.equal(result.status, 1);
  assert.equal(fs.readFileSync(mirror, 'utf8'), before);
  assert.equal(JSON.parse(fs.readFileSync(file)).settings.site_title, 'newer');
  assert.equal(run(file).status, 0);
  assert.equal(JSON.parse(fs.readFileSync(mirror)).settings.site_title, 'newer');
});

test('exit flushes the latest pending settings without waiting for the batch timer', t => {
  const { file, mirror } = sandbox(t);
  const result = run(file, "db.setSetting('ai_agent_enabled', '0'); process.exit(0);");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(fs.readFileSync(file)).settings.ai_agent_enabled, '0');
  assert.deepEqual(fs.readFileSync(file), fs.readFileSync(mirror));
});

test('a process exit during a content rebuild never publishes staged pages', t => {
  const { file } = sandbox(t);
  const before = JSON.parse(seed(file));
  const crash = run(file, `
    await db.replaceContent(async () => {
      db.addCategory('临时栏目', 'new', '', 1);
      db.insertPage({ title: '临时文章', slug: 'uncommitted', status: 'draft' });
      db.setSetting('last_strategy_notes', 'uncommitted');
      db.logAgent('site_manager', '测试', 'running', 'running');
      process.exit(19);
    });
  `);
  assert.equal(crash.status, 19);
  assert.equal(run(file).status, 0);
  const after = JSON.parse(fs.readFileSync(file));
  assert.deepEqual(after.categories, before.categories);
  assert.deepEqual(after.pages, before.pages);
  assert.equal(after.settings.last_strategy_notes, before.settings.last_strategy_notes);
  assert.equal(after._counters.pages, before._counters.pages);
  assert.equal(after.agent_logs.length, before.agent_logs.length + 1);
});

test('explicitly removed built-in tasks stay removed across restarts while legacy missing tasks are restored', t => {
  const { file } = sandbox(t);
  seed(file);
  const remove = run(file, `
    db.deleteSchedule(db.getScheduleByType('heartbeat').id);
    db.getDb().schedule = db.getSchedules().filter(task => task.task_type !== 'model_rank_update');
    db.saveDb();
  `);
  assert.equal(remove.status, 0, remove.stderr);
  assert.equal(run(file).status, 0);
  const { schedule } = JSON.parse(fs.readFileSync(file));
  assert.equal(schedule.some(task => task.task_type === 'heartbeat'), false);
  assert.equal(schedule.filter(task => task.task_type === 'model_rank_update').length, 1);
});

test('service bootstrap imports site settings once and keeps the recovery visible', t => {
  const { file } = sandbox(t);
  seed(file);
  fs.writeFileSync(file, '{');
  const boot = url => run(file, `
    process.env.SITE_URL = '${url}';
    process.env.SITE_TITLE = 'Fixture title';
    process.env.SITE_DESCRIPTION = 'Fixture description';
    process.env.AI_API_KEY = 'fixture-only';
    await require('./db/bootstrap').bootstrap();
    console.log('recovered=' + db.getPersistenceStatus().recovered);
  `);
  const first = boot('https://first.invalid');
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /recovered=true/);
  const second = boot('https://second.invalid');
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /recovered=false/);
  const data = JSON.parse(fs.readFileSync(file));
  assert.equal(data.settings.site_url, 'https://first.invalid');
  assert.equal(data.settings.site_title, 'Fixture title');
  assert.equal(data.settings.site_description, 'Fixture description');
  assert.equal(data.settings.ai_agent_enabled, '0');
  assert.equal(data.ai_providers.length, 1);
});

test('a missing historical URL is repaired once without changing existing addresses, status or dates', t => {
  const { file, mirror } = sandbox(t);
  const existing = JSON.parse(seed(file));
  const date = '2026-07-15 14:17:05';
  const title = '一篇没有网址的旧文章';
  const legacy = { ...existing.pages[0], title, slug: '', id: 25, content_html: '<p>' + '2026 年发布记录，3 个独立样本。'.repeat(80) + '</p>', published_at: date, updated_at: date, status: 'published' };
  existing.pages.push(legacy, { ...legacy, id: 26, slug: title, status: 'draft' }, { ...legacy, id: 27, slug: null, status: 'planned' });
  existing._counters.pages = 27;
  fs.writeFileSync(file, JSON.stringify(existing));
  const first = run(file);
  assert.equal(first.status, 0, first.stderr);
  const after = JSON.parse(fs.readFileSync(file));
  const page = after.pages.find(p => p.id === legacy.id);
  assert.ok(page.slug);
  assert.equal(after.pages.find(p => p.id === 26).slug, title);
  assert.equal(after.pages[0].slug, 'kept');
  assert.equal(page.status, 'published');
  assert.equal(page.updated_at, date);
  assert.equal(page.published_at, date);
  assert.equal(new Set(after.pages.map(p => p.slug)).size, after.pages.length);
  assert.equal(run(file).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), after);
  assert.deepEqual(fs.readFileSync(file), fs.readFileSync(mirror));
});
