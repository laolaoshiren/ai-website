// 调度、手动触发和后台表单共用任务定义。
const TASKS = {
  news_collector: { label: '资讯采集', role: 'news_collector', providerOptional: true },
  plan_structure: { label: '选题规划', role: 'planner' },
  generate_content: { label: '内容生成', role: 'writer' },
  heartbeat: { label: '心跳检查', role: 'site_manager' },
  seo_update: { label: '搜索收录检查', role: 'seo_expert', providerOptional: true },
  seo_expert_audit: { label: 'SEO 深度审计', role: 'seo_expert' },
  analyze: { label: '数据分析', role: 'analyzer' },
  user_test: { label: '用户体验测评', role: 'user_tester' },
  template_review: { label: '模板审查', role: 'technician', providerOptional: true },
  vision_model_scan: { label: '视觉能力扫描', role: 'technician' },
  model_rank_update: { label: '模型排行更新', role: 'model_ranker', providerOptional: true },
};

function taskInfo(type) {
  return typeof type === 'string' && Object.hasOwn(TASKS, type) ? TASKS[type] : null;
}

function normalizeCron(value) {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
}

function scheduleError(type, expression) {
  if (!taskInfo(type)) return '未知任务类型';
  const pattern = normalizeCron(expression);
  try {
    if (pattern && require('node-cron').validate(pattern)) return null;
  } catch {}
  return 'Cron 表达式无效，请检查分、时、日、月、周。';
}

module.exports = { TASKS, taskInfo, normalizeCron, scheduleError };
