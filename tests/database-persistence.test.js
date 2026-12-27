const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');
const db = require('../db/database');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-website-writes-'));
const file = path.join(dir, 'db.json');
process.once('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
test.before(() => db.initDb({ filePath: file }));

function savedTitle(source = file) {
  return JSON.parse(fs.readFileSync(source, 'utf8')).settings.site_title;
}

async function waitUntil(condition) {
  const deadline = Date.now() + 10000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail('timed out waiting for a database write');
    await delay(25);
  }
}

test('a transient background failure keeps the previous file, reports 503, and retries without new traffic', async () => {
  const app = express();
  app.use('/api', require('../routes/api'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/api/health`;
  const before = savedTitle();
  const rename = fs.renameSync;
  let attempts = 0;
  try {
    fs.renameSync = (from, to) => {
      if (to === file && ++attempts === 1) {
        throw Object.assign(new Error('private-path-or-token'), { code: 'ENOSPC' });
      }
      return rename(from, to);
    };
    db.setSetting('site_title', 'retry-me');
    await waitUntil(() => db.getPersistenceStatus().status === 'retrying');
    assert.equal(savedTitle(), before);
    assert.equal(savedTitle(file + '.recovery'), before);
    const failed = await fetch(url);
    assert.equal(failed.status, 503);
    const report = await failed.json();
    assert.equal(report.status, 'degraded');
    assert.deepEqual(report.storage, { status: 'retrying', recovered: false });
    assert.doesNotMatch(JSON.stringify(report), /private-path-or-token|ENOSPC|lastArticle/);
    await waitUntil(() => savedTitle() === 'retry-me');
    assert.equal(savedTitle(file + '.recovery'), 'retry-me');
    const healthy = await fetch(url);
    assert.equal(healthy.status, 200);
    assert.equal((await healthy.json()).storage.status, 'ok');
    assert.equal(attempts, 2);
  } finally {
    fs.renameSync = rename;
    server.close();
    server.closeAllConnections();
  }
});

test('changes made while a write is in progress are saved as the next batch', async () => {
  const open = fs.promises.open;
  let changed = false;
  try {
    fs.promises.open = async (...args) => {
      if (!changed) {
        changed = true;
        db.setSetting('site_title', 'next-batch');
      }
      return open(...args);
    };
    db.setSetting('site_title', 'first-batch');
    await waitUntil(() => savedTitle() === 'next-batch');
    assert.equal(savedTitle(file + '.recovery'), 'next-batch');
  } finally {
    fs.promises.open = open;
  }
});

test('a synchronous save during a slow write cannot be overwritten by that older write', async () => {
  const open = fs.promises.open;
  let interrupted = false;
  try {
    fs.promises.open = async (...args) => {
      const handle = await open(...args);
      if (!interrupted) {
        interrupted = true;
        db.setSetting('site_title', 'sync-newest');
        db.saveDb();
      }
      return handle;
    };
    db.setSetting('site_title', 'async-older');
    await waitUntil(() => interrupted && !fs.readdirSync(dir).some(name => name.includes('.pending-')));
    assert.equal(savedTitle(), 'sync-newest');
    assert.equal(savedTitle(file + '.recovery'), 'sync-newest');
  } finally {
    fs.promises.open = open;
  }
});
