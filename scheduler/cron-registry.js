const { normalizeCron, scheduleError } = require('./task-catalog');

// 以任务 ID 区分定时器，不通过整体重启来应用一次后台编辑。
function createCronRegistry({ cron, timezone, onError }) {
  const entries = new Map();
  const errors = new Map();

  function remove(id) {
    const { job } = entries.get(id);
    // 已经进入事件队列的旧回调也要立刻失效。
    entries.delete(id);
    try {
      const result = typeof job.destroy === 'function' ? job.destroy() : job.stop();
      result?.catch(error => onError(id, error));
    } catch (error) {
      onError(id, error);
    }
  }

  function sync(schedules, run) {
    errors.clear();
    const desired = new Map();
    for (const schedule of schedules) {
      if (!schedule.enabled) continue;
      const error = scheduleError(schedule.task_type, schedule.cron_expr);
      if (error) errors.set(schedule.id, error);
      else desired.set(schedule.id, schedule);
    }
    for (const [id, entry] of entries) {
      const item = desired.get(id);
      if (!item || item.task_type !== entry.type || normalizeCron(item.cron_expr) !== entry.expr) remove(id);
    }

    for (const [id, item] of desired) {
      if (entries.has(id)) continue;
      const entry = { type: item.task_type, expr: normalizeCron(item.cron_expr) };
      const current = () => entries.get(id) === entry && item.enabled &&
        item.task_type === entry.type && normalizeCron(item.cron_expr) === entry.expr;
      try {
        entry.job = cron.schedule(entry.expr, async () => {
          if (current()) await run(id, entry.type, current);
        }, { timezone, noOverlap: true });
        entries.set(id, entry);
      } catch (error) {
        errors.set(id, '注册失败，请检查执行时间。');
        onError(id, error);
      }
    }
  }

  function status(item) {
    if (!item.enabled) return { label: '已停用', registered: false };
    const error = errors.get(item.id) || scheduleError(item.task_type, item.cron_expr);
    if (error) return { label: '配置异常', error, registered: false };
    const job = entries.get(item.id)?.job;
    if (!job) return { label: '等待调度', registered: false };
    const next = job.getNextRun?.();
    return {
      label: job.getStatus?.() === 'running' ? '执行中' : '已调度',
      registered: true,
      nextRun: next ? next.toLocaleString('sv-SE', { timeZone: timezone }) : null,
    };
  }

  function clear() {
    for (const id of entries.keys()) remove(id);
    errors.clear();
  }

  return { sync, clear, status, get size() { return entries.size; } };
}

module.exports = { createCronRegistry };
