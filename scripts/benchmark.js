// 只用一次性的合成数据，走真实 EJS、前台路由和存储路径，不启动任何 AI 任务。
process.env.NODE_ENV = 'production';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const db = require('../db/database');
const { getPublicationCatalog } = require('../utils/publication');

function seed(data) {
  Object.assign(data.settings, {
    site_url: 'https://example.invalid', frontend_theme: 'lumen-flow',
    ai_agent_enabled: '0', ai_loop_enabled: '0',
  });
  const date = '2026-07-20 12:00:00';
  for (let id = 1; id <= 8; id++) {
    data.categories.push({ id, name: '研究栏目' + id, slug: 'category-' + id, sort_order: id });
  }
  for (let id = 1; id <= 2114; id++) {
    const content = ('在 2026 年的第 ' + id + ' 组评测中，样本总数为 120 个。研究人员分别记录了设备的内存开销、磁盘写入和页面加载时间。').repeat(56);
    data.pages.push({
      id, slug: 'performance-' + id, title: '如何比较芯片在不同工作负载下的表现 ' + id, category_id: id % 8 + 1,
      summary: content.slice(0, 98), content_md: content, content_html: '<p>' + content + '</p>',
      seo_keywords: '计算机,设备' + (id % 97) + ',芯片' + (id % 16), view_count: id % 55,
      created_at: date, published_at: date, updated_at: date, status: 'published',
    });
  }
  for (let id = 1; id <= 5000; id++) {
    data.agent_logs.push({ id, agent_role: 'writer', action: '写作', status: 'success', detail: '已完成'.repeat(18), created_at: date });
  }
  Object.assign(data._counters, { pages: 2114, agent_logs: 5000, categories: 8 });
  db.saveDb();
}

const ms = value => Math.round(value * 100) / 100;
async function measure(url) {
  const times = [];
  let bytes;
  for (let i = 0; i < 34; i++) {
    const start = performance.now();
    const response = await fetch(url);
    assert.equal(response.status, 200);
    bytes = (await response.arrayBuffer()).byteLength;
    if (i >= 4) times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return { p50: ms(times[14]), p95: ms(times[28]), bytes };
}

async function run() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-site-benchmark-'));
  const filePath = path.join(dir, 'benchmark.json');
  const data = await db.initDb({ filePath });
  process.once('exit', () => {
    for (const file of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, file));
    fs.rmdirSync(dir);
  });
  seed(data);
  const app = express();
  app.set('views', path.join(__dirname, '..', 'views'));
  app.set('view engine', 'ejs');
  app.use((req, res, next) => {
    Object.assign(res.locals, {
      currentPath: req.path, siteTitle: '性能样本', siteUrl: data.settings.site_url,
      siteDescription: '合成数据测试', siteLanguage: 'zh-CN', categories: db.getCategories(), friendLinks: [],
    });
    next();
  });
  app.use(require('../routes/public'));
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  try {
    const start = performance.now();
    assert.equal(getPublicationCatalog().articles.length, 2114);
    const result = { node: process.version, jsonBytes: fs.statSync(filePath).size, coldCatalogMs: ms(performance.now() - start) };
    const origin = 'http://127.0.0.1:' + server.address().port;
    for (const route of ['/', '/article/performance-734', '/search?q=327', '/archive?page=4']) {
      result[route] = await measure(origin + route);
    }
    const stamp = fs.statSync(filePath).mtimeMs;
    let last = performance.now(), maxGap = 0;
    const timer = setInterval(() => {
      const time = performance.now();
      maxGap = Math.max(maxGap, time - last);
      last = time;
    }, 10);
    db.logAgent('writer', '写作', 'success', '已完成');
    db.recordAnalytics({ page_id: 1, page_slug: 'performance-1', event_type: 'pageview' });
    await new Promise(resolve => setTimeout(resolve, 2200));
    clearInterval(timer);
    result.eventBatch = {
      maxTimerGapMs: ms(maxGap),
      snapshotFilesBytesReplaced: stamp === fs.statSync(filePath).mtimeMs ? 0 :
        fs.statSync(filePath).size + fs.statSync(filePath + '.recovery').size,
      sidecarFileBytes: fs.readdirSync(dir).filter(name => !['benchmark.json', 'benchmark.json.recovery'].includes(name))
        .reduce((n, name) => n + fs.statSync(path.join(dir, name)).size, 0),
    };
    console.log(JSON.stringify(result));
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
