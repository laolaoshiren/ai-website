const { TASKS, taskInfo, normalizeCron, scheduleError } = require('../scheduler/task-catalog');

function registerSchedules(router, { db, requireCsrf, syncRuntime }) {
  function failure(res, message) {
    return res.redirect('/admin/schedules?error=' + encodeURIComponent(message));
  }

  function applied(res, item) {
    const state = syncRuntime();
    if (state?.reason === 'sync-error') return failure(res, '配置已保存，但同步调度器失败。请检查运行日志。');
    if (item?.enabled) {
      const { error } = require('../scheduler').getScheduleRuntime(item);
      if (error) return failure(res, error);
    }
    return res.redirect('/admin/schedules?success=1');
  }

  function validate(type, expr, excludeId) {
    const error = scheduleError(type, expr);
    if (error) return error;
    const duplicate = db.getSchedules().some(item => item.id !== excludeId &&
      item.task_type === type && normalizeCron(item.cron_expr) === expr);
    return duplicate ? '该任务已配置相同时间，请直接编辑或启用原任务。' : null;
  }

  function findSchedule(req) {
    return db.getSchedules().find(item => item.id === Number(req.params.id));
  }

  router.get('/schedules', (req, res) => {
    const { getScheduleRuntime, getAutomationRuntimeStatus } = require('../scheduler');
    const runtime = getAutomationRuntimeStatus();
    const schedules = db.getSchedules().map(item => ({
      ...item,
      label: taskInfo(item.task_type)?.label || item.task_type,
      runtime: getScheduleRuntime(item),
    }));
    res.render('admin/schedules', {
      title: '定时任务', schedules, tasks: TASKS, runtime, csrfToken: req.session?.csrf || '',
      success: req.query.success, error: req.query.error,
    });
  });

  router.post('/schedules/add', requireCsrf, (req, res) => {
    const type = req.body.task_type;
    const expr = normalizeCron(req.body.cron_expr);
    const error = validate(type, expr);
    if (error) return failure(res, error);
    const id = db.addSchedule(type, expr, String(req.body.description || '').trim() || TASKS[type].label);
    return applied(res, db.getSchedules().find(item => item.id === id));
  });

  router.post('/schedules/:id/edit', requireCsrf, (req, res) => {
    const item = findSchedule(req);
    if (!item) return failure(res, '任务不存在');
    const expr = normalizeCron(req.body.cron_expr);
    const error = validate(item.task_type, expr, item.id);
    if (error) return failure(res, error);
    db.updateSchedule(item.id, { cron_expr: expr, description: String(req.body.description || '').trim() || TASKS[item.task_type].label });
    return applied(res, item);
  });

  router.post('/schedules/:id/toggle', requireCsrf, (req, res) => {
    const item = findSchedule(req);
    if (!item) return failure(res, '任务不存在');
    // 兼容已经打开的旧版表单。新版明确提交目标值，重复点击不会反向切换。
    const enabled = req.body.enabled ?? (item.enabled ? '0' : '1');
    if (enabled !== '0' && enabled !== '1') return failure(res, '任务状态无效');
    if (enabled === '1') {
      const error = validate(item.task_type, normalizeCron(item.cron_expr), item.id);
      if (error) return failure(res, error);
    }
    db.updateSchedule(item.id, { enabled: Number(enabled) });
    return applied(res, item);
  });

  router.post('/schedules/:id/delete', requireCsrf, (req, res) => {
    const item = findSchedule(req);
    if (!item) return failure(res, '任务不存在');
    db.deleteSchedule(item.id);
    return applied(res);
  });
}

module.exports = { registerSchedules };
