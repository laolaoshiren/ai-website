const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function run(file, code) {
  const child = spawnSync(process.execPath, ['-e', `
    const db = require('./db/database');
    db.initDb({ filePath: process.argv[1] }).then(async () => {
      ${code}
    }).catch(err => { console.error(err); process.exitCode = 1; });
  `, file], { cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 20000 });
  if (child.error) throw child.error;
  return child;
}

function execute(file, code) {
  const result = run(file, code);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'incremental-site-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'db.json');
  execute(file, `
    db.addCategory('资讯', 'news', '', 1);
    db.insertPage({ title: '旧稿', slug: 'old', status: 'planned' });
    db.addAIProvider({ name: 'test', model: 'example', api_key: 'do-not-copy-this-field' });
    db.setSetting('ai_agent_enabled', '0');
    db.saveDb();
  `);
  return file;
}

// 模拟在增量批次提交后，进程还未来得及写退出快照就中断。
const interrupt = "await new Promise(r => setTimeout(r, 1400)); process.removeAllListeners('exit');";

test('reads, status, logs and article claims survive unclean shutdown without replacing the whole site', t => {
  const file = fixture(t);
  const before = fs.readFileSync(file);
  execute(file, `
    const id = db.logAgent('writer', 'writing', 'running', 'draft');
    db.updateAgentLogMeta(id, { model: 'fixture' });
    db.updateAgentStatus('writer', 'working', 'draft');
    db.incrementProviderUsage(1, false);
    db.updateAIProvider(1, { last_error_type: 'network' });
    db.recordCrawl('bingbot', 'article', 200);
    db.recordAnalytics({ page_id: 1, event_type: 'pageview' });
    db.recordAnalytics({ page_id: 1, event_type: 'scroll_depth', value: 0 });
    const [claim] = db.claimPlannedPages(1);
    db.releasePageClaim(1, { title: '已改', status: 'draft' }, claim);
    db.insertPage({ title: '新稿', slug: 'new', status: 'planned', category_id: 1 });
    ${interrupt}
  `);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(fs.readFileSync(file + '.recovery'), before);
  for (const suffix of ['', '-wal']) {
    const path = file + '.delta.sqlite' + suffix;
    if (fs.existsSync(path)) assert.equal(fs.readFileSync(path).includes('do-not-copy-this-field'), false);
  }
  const read = `console.log(JSON.stringify(db.getDb()));`;
  const check = data => {
    assert.equal(data.agent_logs.length, 1);
    assert.equal(data.agent_logs[0].meta.model, 'fixture');
    assert.equal(data.agent_status.writer.current_task, 'draft');
    assert.equal(data.ai_providers[0].last_error_type, 'network');
    assert.equal(data.ai_providers[0].request_count, 1);
    assert.equal(data.crawl_stats[0].total, 1);
    assert.equal(data.analytics.length, 2);
    assert.equal(data.analytics[1].value, 0);
    assert.equal(data.pages[0].view_count, 1);
    assert.equal(data.pages[0].title, '已改');
    assert.equal(data.pages[0].claim_id, null);
    assert.equal(data.pages[1].slug, 'new');
    assert.equal(data._counters.pages, 2);
    assert.equal(data._counters.analytics, 2);
    assert.equal(data.settings.ai_agent_enabled, '0');
  };
  check(JSON.parse(execute(file, read)));
  check(JSON.parse(execute(file, read)));
  check(JSON.parse(fs.readFileSync(file)));
  assert.deepEqual(fs.readFileSync(file), fs.readFileSync(file + '.recovery'));
});

test('an analytics event during an async checkpoint is replayed exactly once', t => {
  const file = fixture(t);
  execute(file, `
    const fs = require('node:fs');
    const open = fs.promises.open;
    fs.promises.open = async (...args) => {
      fs.promises.open = open;
      db.recordAnalytics({ page_id: 1, event_type: 'pageview' });
      await new Promise(r => setTimeout(r, 150));
      return open(...args);
    };
    db.setSetting('site_title', 'checkpoint');
    ${interrupt}
  `);
  const data = JSON.parse(execute(file, 'console.log(JSON.stringify(db.getDb()))'));
  assert.equal(data.settings.site_title, 'checkpoint');
  assert.equal(data.analytics.length, 1);
  assert.equal(data.pages[0].view_count, 1);
});

test('a malformed delta store stops recovery and never overwrites the last good snapshot', t => {
  const file = fixture(t);
  const before = fs.readFileSync(file);
  fs.writeFileSync(file + '.delta.sqlite', 'broken database'.repeat(80));
  assert.notEqual(run(file, '').status, 0);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('a remaining delta never bootstraps a blank installation and lost primaries use the mirror', t => {
  const file = fixture(t);
  execute(file, "db.logAgent('writer', 'new', 'success');" + interrupt);
  fs.unlinkSync(file);
  const data = JSON.parse(execute(file, 'console.log(JSON.stringify(db.getDb()))'));
  assert.equal(data.agent_logs[0].action, 'new');
  fs.unlinkSync(file);
  fs.unlinkSync(file + '.recovery');
  assert.notEqual(run(file, '').status, 0);
  assert.equal(fs.existsSync(file), false);
});

test('a delta write failure falls back to a complete checkpoint with the latest events', t => {
  const file = fixture(t);
  execute(file, `
    const fs = require('node:fs');
    const sidecar = process.argv[1] + '.delta.sqlite';
    fs.mkdirSync(sidecar);
    db.recordAnalytics({ page_id: 1, event_type: 'pageview' });
    await new Promise(r => setTimeout(r, 200));
    if (db.getPersistenceStatus().status !== 'retrying') throw new Error('expected retry');
    db.recordAnalytics({ page_id: 1, event_type: 'pageview' });
    fs.rmdirSync(sidecar);
    await new Promise(r => setTimeout(r, 2500));
    if (db.getPersistenceStatus().status !== 'ok') throw new Error('expected recovery');
    process.removeAllListeners('exit');
  `);
  const data = JSON.parse(fs.readFileSync(file));
  assert.equal(data.analytics.length, 2);
  assert.equal(data.pages[0].view_count, 2);
});
