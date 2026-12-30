const db = require('../db/database');
const { usageReport, priceRows, setRate } = require('../ai/usage');
const { currentLibrary } = require('../ai/research');
const { maintenanceQueue } = require('../ai/article-maintenance');
const { getPublicationCatalog } = require('../utils/publication');
const { searchFeedback } = require('../utils/search-feedback');
const { buildPagination } = require('./pagination');

function paginated(req, rows, basePath, query) {
  const pagination = buildPagination({ totalItems: rows.length, perPage: 20, requestedPage: req.query.page, basePath, query });
  return { rows: rows.slice(pagination.offset, pagination.endItem), pagination };
}

function registerEditorial(router, csrf) {
  router.get('/usage', (req, res) => {
    const tabs = { articles: '按文章', models: '按模型', tasks: '按任务', rates: '计价设置' };
    const tab = typeof req.query.tab === 'string' && Object.hasOwn(tabs, req.query.tab) ? req.query.tab : 'articles';
    const report = usageReport();
    const feedback = searchFeedback();
    const clicks = new Map(feedback.rows.map(row => [row.id, row.clicks]));
    const rows = tab === 'rates' ? priceRows() : report[tab];
    res.render('admin/usage', { title: '用量与成本', tabs, tab, report, feedback, clicks,
      ...paginated(req, rows, '/admin/usage', { tab }) });
  });
  router.post('/usage/rates', csrf, (req, res) => {
    try {
      setRate(req.body);
      res.json({ message: req.body.clear === '1' ? '已清除，后续调用将标记为未计价' : '已保存，从下一次调用开始计价' });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/maintenance', (req, res) => {
    const tabs = { queue: '待复核', history: '维护记录', research: '采集资料', decisions: '决策记录' };
    const tab = typeof req.query.tab === 'string' && Object.hasOwn(tabs, req.query.tab) ? req.query.tab : 'queue';
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 80) : '';
    const library = currentLibrary();
    const candidates = maintenanceQueue();
    const data = db.getDb();
    const names = new Map(data.pages.map(item => [item.id, item.title]));
    const records = data.maintenance.filter(row => row.state !== 'suggested')
      .map(row => ({ ...row, title: names.get(row.articleId) }));
    const all = { queue: candidates, history: records, research: library, decisions: data.decisions }[tab];
    const rows = !q ? all : all.filter(row => [row.title, row.detail, row.source, row.url, row.snippet, row.reason]
      .some(value => String(value || '').toLowerCase().includes(q.toLowerCase())));
    res.render('admin/maintenance', {
      title: '内容维护', tab, tabs, q, ...paginated(req, rows, '/admin/maintenance', { tab, q }),
      pending: candidates.length, collected: library.length, hits: library.reduce((n, item) => n + item.hits, 0),
      matched: getPublicationCatalog().articles.filter(row => row.fact_check?.status === 'matched').length,
      revisions: data.revisions.length, now: Date.now(),
    });
  });
}

module.exports = { registerEditorial };
