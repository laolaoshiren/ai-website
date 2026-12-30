// 只保存按日汇总的调用计数与当时的计价结果。没有足够用量或价格时，金额保持未知。
const db = require('../db/database');
const { getAgentLogContext } = require('./agent-log-context');
const { taskInfo } = require('../scheduler/task-catalog');
const NANO = 1e9;
const FIELDS = ['requests', 'failures', 'tokens', 'input', 'cached', 'output', 'images', 'unpriced', 'unknownUsage', 'nanoUsd'];
const empty = () => Object.fromEntries(FIELDS.map(key => [key, 0]));
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const keyOf = ({ kind, providerId, model }) => JSON.stringify([kind, providerId, model]);
const dayOf = time => new Date(time).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });

function rates() {
  try {
    const list = JSON.parse(db.getSetting('usage_rates') || '[]');
    return Array.isArray(list) ? list.filter(row => row && row.model) : [];
  } catch { return []; }
}

function priceRows() {
  const saved = new Map(rates().map(row => [keyOf(row), row]));
  const rows = [];
  for (const [kind, providers] of [['text', db.getAIProviders()], ['image', db.getImageProviders()]]) {
    for (const provider of providers) {
      for (const model of new Set(String(provider.model || '').split(/[\n,]+/).map(s => s.trim()).filter(Boolean))) {
        const row = { kind, providerId: provider.id, provider: provider.name, model };
        const item = saved.get(keyOf(row));
        if (item) for (const key of ['input', 'output', 'image', 'cached']) row[key] = item[key];
        rows.push(row);
      }
    }
  }
  return rows;
}

function setRate(input) {
  const row = { providerId: Number(input.providerId), kind: input.kind, model: input.model };
  const key = keyOf(row);
  if (!priceRows().some(item => keyOf(item) === key)) throw new Error('该提供商或模型已不在配置中');
  const list = rates().filter(item => keyOf(item) !== key);
  if (input.clear !== '1') {
    for (const field of row.kind === 'image' ? ['image'] : ['input', 'output', 'cached']) {
      const value = String(input[field] ?? '').trim();
      if (field === 'cached' && !value) continue;
      if (!/^\d{1,5}(?:\.\d{1,8})?$/.test(value)) throw new Error('请填写非负美元单价，最多 8 位小数');
      row[field] = Number(value);
    }
    list.push(row);
  }
  db.setSetting('usage_rates', JSON.stringify(list));
}

function cost(rate, { kind, input, output, cached, images }) {
  if (!rate) return null;
  if (kind === 'image') return images > 0 && Number.isFinite(rate.image) ? Math.round(rate.image * images * NANO) : null;
  if (input === null || output === null || cached > input) return null;
  if (![rate.input, rate.output].every(Number.isFinite) || (cached && !Number.isFinite(rate.cached))) return null;
  return Math.round(((input - cached) * rate.input + output * rate.output + cached * (rate.cached || 0)) * 1000);
}

function recordUsage({ provider, model, task, articleId, usage, images = 0, ok, kind = 'text', now = Date.now() }) {
  // 探测工具和单元测试也可能在应用启动之前独立运行。
  let data;
  try { data = db.getDb(); } catch { return; }
  if (!Array.isArray(data.usage)) return;
  const context = getAgentLogContext();
  const day = dayOf(now);
  const label = String(task || context.taskType || (kind === 'image' ? 'image_generation' : 'other')).slice(0, 64);
  const id = db.isStagingContent() ? null : count(articleId ?? context.articleId);
  const entry = {
    kind, day, providerId: provider?.id || null, provider: String(provider?.name || '未命名').slice(0, 100),
    model: String(model || '').slice(0, 180), articleId: id, task: label,
  };
  const key = JSON.stringify([day, kind, entry.providerId, entry.provider, entry.model, label, id]);
  const previous = data.usage.find(row => row.key === key);
  const record = { ...empty(), ...previous, ...entry, key };
  const input = count(usage?.prompt_tokens ?? usage?.input_tokens);
  const output = count(usage?.completion_tokens ?? usage?.output_tokens);
  const cached = count(usage?.prompt_tokens_details?.cached_tokens ?? usage?.input_tokens_details?.cached_tokens) || 0;
  const tokens = count(usage?.total_tokens) ?? (input !== null && output !== null ? input + output : null);
  const rate = rates().find(row => keyOf(entry) === keyOf(row));
  const amount = cost(rate, { kind, input, output, cached, images });
  record.requests++;
  if (!ok) record.failures++;
  record.input += input || 0;
  record.output += output || 0;
  record.cached += cached;
  record.tokens += tokens || 0;
  record.images += images;
  if (kind === 'text' ? tokens === null : !images) record.unknownUsage++;
  if (Number.isSafeInteger(amount) && amount >= 0) record.nanoUsd += amount;
  else record.unpriced++;
  db.saveRecords('usage', [record]);
}

function addTotals(group, row) {
  for (const key of FIELDS) group[key] += row[key] || 0;
}

function groupBy(records, identify) {
  const groups = new Map();
  for (const row of records) {
    const info = identify(row);
    if (!info) continue;
    if (!groups.has(info.id)) groups.set(info.id, { ...empty(), ...info });
    addTotals(groups.get(info.id), row);
  }
  return [...groups.values()].sort((a, b) => b.nanoUsd - a.nanoUsd || b.requests - a.requests);
}

const taskNames = {
  article_refresh: '旧文修订', image_generation: '生成配图', style_review: '风格审校',
  image_planning: '配图规划', image_review: '图片审核', polish: '文章润色',
  provider_check: '连接测试', provider_recovery: '恢复探测', generate_favicon: '站标', other: '其他',
};

function usageReport({ now = Date.now(), days = 30 } = {}) {
  const start = dayOf(now - (days - 1) * 86400000), end = dayOf(now);
  const data = db.getDb();
  const records = data.usage.filter(row => row.day >= start && row.day <= end);
  const total = empty();
  for (const row of records) addTotals(total, row);
  const pages = new Map(data.pages.map(page => [page.id, page]));
  const views = new Map();
  for (const event of data.analytics) {
    if (event.event_type !== 'pageview' || !event.page_id || event.created_at < start || event.created_at.slice(0, 10) > end) continue;
    views.set(event.page_id, (views.get(event.page_id) || 0) + 1);
  }
  const models = groupBy(records, row => ({ id: keyOf(row), label: row.model, provider: row.provider, kind: row.kind }));
  const tasks = groupBy(records, row => ({ id: row.task, label: taskInfo(row.task)?.label || taskNames[row.task] || row.task }));
  const articles = groupBy(records, row => row.articleId && ({
    id: row.articleId, label: pages.get(row.articleId)?.title || '已移除的文章 #' + row.articleId,
    exists: pages.has(row.articleId), views: views.get(row.articleId) || 0,
  }));
  return { start, end, total, models, tasks, articles, truncated: data.usage.length >= 30000 };
}

module.exports = { recordUsage, usageReport, priceRows, setRate };
