const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { initDb } = require('../../db/database');

// 每个测试进程单独持有一份库，避免并行运行时读写开发环境的 data/db.json。
let filePath;
function initTestDb() {
  if (!filePath) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-website-test-'));
    filePath = path.join(dir, 'db.json');
    process.once('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  }
  return initDb({ filePath });
}

module.exports = { initTestDb };
