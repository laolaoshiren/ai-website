// 一个站点、一个写进程。JSON 主副本是完整检查点，SQLite 只存之后有序的增量批次。
// 只有两份快照都已替换成功，才允许清理它们覆盖的批次。
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');

const REPLACE = new Set(['agent_status', 'crawl_stats', 'search_inspections', 'index_jobs', 'schedule', 'search_performance']);
const ROWS = new Set(['pages', 'agent_logs', 'analytics']);
const COLLECTIONS = { research: 1200, revisions: 300, maintenance: 5000, decisions: 100, usage: 30000 };

// 新记录排在前面。仅将本次新增或更新的条目写入增量日志。
function mergeRecords(data, table, rows) {
  if (!Object.hasOwn(COLLECTIONS, table) || !Array.isArray(rows) ||
      rows.some(row => typeof row?.key !== 'string' || !row.key)) throw new Error('运营数据记录无效');
  const incoming = new Map(rows.map(row => [row.key, row]));
  data[table] = [...incoming.values(), ...data[table].filter(row => !incoming.has(row.key))].slice(0, COLLECTIONS[table]);
  if (table === 'revisions') {
    const counts = new Map();
    data.revisions = data.revisions.filter(row => {
      const n = (counts.get(row.articleId) || 0) + 1;
      counts.set(row.articleId, n);
      return n <= 3;
    });
  }
}
const PROVIDER_STATE = new Set([
  'last_success_at', 'last_error_type', 'last_error', 'last_error_at', 'last_model',
  'cooldown_until', 'cooldown_until_ts', 'cooldown_reason', 'disabled_reason', 'request_count', 'error_count',
  'reasoning_check_results', 'reasoning_checked_at', 'vision_models', 'vision_check_results', 'vision_checked_at',
]);

function isProviderState(fields) {
  return Object.keys(fields).every(key => PROVIDER_STATE.has(key));
}

function apply(data, change) {
  const { table, value } = change;
  if (Object.hasOwn(COLLECTIONS, table)) return mergeRecords(data, table, value);
  if (table === 'ai_providers' || table === 'image_providers') {
    if (!isProviderState(value.fields)) throw new Error('增量记录不能更新提供商配置');
    const provider = data[table].find(row => row.id === value.id);
    if (provider) Object.assign(provider, value.fields);
    return;
  }
  if (REPLACE.has(table)) {
    if (['agent_status', 'search_performance'].includes(table) ? !value || typeof value !== 'object' || Array.isArray(value)
      : !Array.isArray(value) || value.some(row => !row || typeof row !== 'object')) {
      throw new Error('增量记录结构异常');
    }
    data[table] = value;
    return;
  }
  if (!ROWS.has(table) || !Number.isSafeInteger(value?.id) || value.id <= 0) throw new Error('无效的增量记录');
  const rows = data[table];
  // 新事件顺序追加。只有更新旧日志元数据、文章内容时需要查找旧行。
  const index = value.id > (rows.at(-1)?.id || 0) && table !== 'pages' ? -1 : rows.findIndex(row => row.id === value.id);
  if (index < 0) rows.push(value);
  else rows[index] = value;
  data._counters[table] = Math.max(data._counters[table] || 0, value.id);
  if (change.keep && rows.length > change.keep) rows.splice(0, rows.length - change.keep);
  if (table === 'analytics' && change.views !== undefined) {
    const page = data.pages.find(row => row.id === value.page_id);
    if (page) page.view_count = change.views;
  }
}

function createDeltaStore(filePath, data, { checkpoint, failed }) {
  const file = filePath + '.delta.sqlite';
  const created = !data._journal;
  const state = data._journal ||= { id: randomUUID(), cursor: 0 };
  if (typeof state.id !== 'string' || !state.id || !Number.isSafeInteger(state.cursor) || state.cursor < 0) {
    throw new Error('数据库增量检查点无效');
  }
  let connection, insert, timer;
  let pending = [];
  let saved = state.cursor;
  let bytes = 0;

  function open() {
    if (connection) return;
    const { DatabaseSync } = require('node:sqlite');
    if (!fs.existsSync(file)) fs.closeSync(fs.openSync(file, 'wx', 0o600));
    const sql = new DatabaseSync(file);
    try {
      sql.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS batches (
          site TEXT NOT NULL, seq INTEGER NOT NULL, payload TEXT NOT NULL,
          PRIMARY KEY (site, seq)
        ) WITHOUT ROWID;
      `);
      insert = sql.prepare('INSERT INTO batches(site, seq, payload) VALUES (?, ?, ?)');
      connection = sql;
    } catch (err) {
      sql.close();
      throw err;
    }
  }

  function restore() {
    if (!fs.existsSync(file)) return created;
    open();
    const rows = connection.prepare('SELECT seq, payload FROM batches WHERE site = ? AND seq > ? ORDER BY seq');
    for (const row of rows.iterate(state.id, state.cursor)) {
      if (row.seq !== state.cursor + 1) throw new Error('数据库增量批次不连续，已停止启动');
      const changes = JSON.parse(row.payload);
      if (!Array.isArray(changes)) throw new Error('数据库增量批次无法解析');
      for (const change of changes) apply(data, change);
      state.cursor = row.seq;
      bytes += Buffer.byteLength(row.payload);
    }
    return created || saved !== state.cursor;
  }

  function flush() {
    clearTimeout(timer);
    timer = null;
    if (!pending.length) return;
    open();
    const payload = JSON.stringify(pending);
    insert.run(state.id, state.cursor + 1, payload);
    pending = [];
    state.cursor++;
    bytes += Buffer.byteLength(payload);
    if (state.cursor - saved >= 1000 || bytes >= 4 * 1024 * 1024) checkpoint();
  }

  function queue(table, value, extra) {
    pending.push({ table, value, ...extra });
    if (!timer) timer = setTimeout(() => {
      try { flush(); } catch (error) { failed(error); }
    }, 75);
  }

  function resetPending() {
    clearTimeout(timer);
    timer = null;
    pending = [];
  }

  function committed(cursor, sync = false) {
    if (sync) resetPending();
    saved = cursor;
    if (cursor === state.cursor) bytes = 0;
    if (connection) {
      // 清理失败只会留下已提交的行，恢复时仍按检查点过滤。
      try { connection.prepare('DELETE FROM batches WHERE site = ? AND seq <= ?').run(state.id, cursor); }
      catch (err) { console.warn('增量批次清理失败', err.code); }
    }
  }

  function close() {
    clearTimeout(timer);
    connection?.close();
    connection = null;
  }
  return { restore, queue, flush, resetPending, committed, close, get dirty() { return pending.length > 0 || state.cursor !== saved; } };
}

module.exports = { createDeltaStore, isProviderState, mergeRecords };
