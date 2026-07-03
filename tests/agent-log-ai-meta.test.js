const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');

test('normalizes AI provider and model from structured log meta', () => {
  const { normalizeAgentLogAI } = require('../routes/agent-log-ai');

  const info = normalizeAgentLogAI({
    detail: '完成: demo',
    meta: { provider: 'OpenRouter', model: 'gpt-4.1-mini' },
  });

  assert.deepEqual(info, {
    provider: 'OpenRouter',
    model: 'gpt-4.1-mini',
  });
});

test('normalizes AI provider from legacy log detail', () => {
  const { normalizeAgentLogAI } = require('../routes/agent-log-ai');

  assert.deepEqual(
    normalizeAgentLogAI({ detail: '评分: 87/100 (via SiliconFlow)' }),
    { provider: 'SiliconFlow', model: '' },
  );

  assert.deepEqual(
    normalizeAgentLogAI({ detail: '完成: 某篇文章 (OpenAI)' }),
    { provider: 'OpenAI', model: '' },
  );
});

test('normalizes visible log status for quality holds and hard failures', () => {
  const { normalizeAgentLogDisplay } = require('../routes/agent-log-ai');

  assert.deepEqual(
    normalizeAgentLogDisplay({
      status: 'failed',
      detail: '未达标，保留待写重试: demo (58分)',
    }),
    { label: '待重写', className: 'quality' },
  );

  assert.deepEqual(
    normalizeAgentLogDisplay({
      status: 'failed',
      detail: '失败: demo - 无法从 AI 响应中解析 JSON',
    }),
    { label: '失败', className: 'archived' },
  );
});

test('admin logs view renders AI provider and model columns', async () => {
  const { enrichAgentLogAI } = require('../routes/agent-log-ai');
  const html = await ejs.renderFile(
    path.join(__dirname, '..', 'views', 'admin', 'logs.ejs'),
    {
      title: 'Agent Logs',
      currentPath: '/admin/logs',
      csrfToken: 'token',
      logs: [
        enrichAgentLogAI({
          id: 1,
          agent_role: 'writer',
          action: '撰写文章',
          status: 'success',
          detail: '完成: demo',
          meta: { provider: 'OpenRouter', model: 'gpt-4.1-mini' },
          created_at: '2026-06-27 10:00:00',
        }),
      ],
      agentStatuses: {},
      agentRoles: ['writer'],
      agentRoleNames: { writer: '写手' },
      pagination: {
        totalItems: 1,
        totalPages: 1,
        currentPage: 1,
        startItem: 1,
        endItem: 1,
        items: [],
      },
      total: 1,
    },
    { views: [path.join(__dirname, '..', 'views', 'admin')] },
  );

  assert.match(html, /AI/);
  assert.match(html, /OpenRouter/);
  assert.match(html, /gpt-4\.1-mini/);
});

test('admin logs view renders agent status cards as role filters', async () => {
  const { enrichAgentLogAI } = require('../routes/agent-log-ai');
  const { JSDOM } = require('jsdom');
  const html = await ejs.renderFile(
    path.join(__dirname, '..', 'views', 'admin', 'logs.ejs'),
    {
      title: 'Agent Logs',
      currentPath: '/admin/logs',
      csrfToken: 'token',
      logs: [
        enrichAgentLogAI({
          id: 1,
          agent_role: 'writer',
          action: '搜索资讯',
          status: 'success',
          detail: '找到 5 条相关资讯',
          created_at: '2026-06-27 10:00:00',
        }),
      ],
      agentStatuses: {
        writer: { dotClass: 'dot-green', displayText: '已完成' },
        planner: { dotClass: 'dot-gray', displayText: '空闲' },
      },
      agentRoles: ['writer', 'planner'],
      agentRoleNames: { writer: '写手', planner: '规划师' },
      selectedAgentRoles: ['writer'],
      pagination: {
        totalItems: 1,
        totalPages: 1,
        page: 1,
        startItem: 1,
        endItem: 1,
        items: [],
      },
      total: 1,
    },
    { views: [path.join(__dirname, '..', 'views', 'admin')] },
  );

  const document = new JSDOM(html).window.document;
  assert.ok(document.querySelector('form[data-agent-log-filter-form]'));
  assert.equal(document.querySelectorAll('[data-agent-filter-card]').length, 2);
  assert.equal(document.querySelector('input[value="writer"]').checked, true);
  assert.equal(document.querySelector('input[value="planner"]').checked, false);
  assert.equal(document.querySelector('.agent-role-name').textContent, '写手');
  assert.match(html, /仅显示已勾选 Agent/);
  assert.match(html, /搜索资讯.*搜索\/RSS/);
});

test('admin agent filter cards keep role names horizontal', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'admin.css'), 'utf8');

  assert.match(css, /\.agent-card\s*\{[^}]*grid-template-columns:\s*20px 8px max-content minmax\(0, 1fr\)/s);
  assert.match(css, /\.agent-role-name\s*\{[^}]*white-space:\s*nowrap/s);
  assert.match(css, /\.agent-task\s*\{[^}]*-webkit-line-clamp:\s*2/s);
});

test('admin log role filter helper keeps valid roles and pagination query', () => {
  const { normalizeAgentRoleFilter, buildAgentLogPaginationQuery } = require('../routes/admin');

  assert.deepEqual(
    normalizeAgentRoleFilter({ roles: 'writer,unknown,planner' }, ['writer', 'planner']),
    ['writer', 'planner'],
  );
  assert.deepEqual(
    normalizeAgentRoleFilter({ roles: ['writer', 'planner'] }, ['writer', 'planner']),
    ['writer', 'planner'],
  );
  assert.deepEqual(
    buildAgentLogPaginationQuery(['writer', 'planner']),
    { roles: 'writer,planner' },
  );
  assert.deepEqual(buildAgentLogPaginationQuery([]), {});
});

test('admin dashboard recent logs render AI provider and model columns', async () => {
  const { enrichAgentLogAI } = require('../routes/agent-log-ai');
  const html = await ejs.renderFile(
    path.join(__dirname, '..', 'views', 'admin', 'dashboard.ejs'),
    {
      title: 'Dashboard',
      currentPath: '/admin',
      csrfToken: 'token',
      stats: {
        totalArticles: 1,
        totalPlanned: 0,
        totalCategories: 1,
        totalPageviews: 0,
        activeProviders: 1,
        totalProviders: 1,
      },
      agentLogs: [
        enrichAgentLogAI({
          agent_role: 'writer',
          action: '撰写文章',
          status: 'success',
          detail: '完成: demo',
          meta: { provider: 'OpenRouter', model: 'gpt-4.1-mini' },
          created_at: '2026-06-27 10:00:00',
        }),
      ],
      agentStatuses: {},
      agentRoles: ['writer'],
      agentRoleNames: { writer: '写手' },
      schedules: [],
      outage: { active: false },
      rageStatus: { active: false, level: 3 },
      workMode: 'smart',
      getConfig: () => ({ ai_loop_enabled: '0' }),
      success: '',
      error: '',
    },
    { views: [path.join(__dirname, '..', 'views', 'admin')] },
  );

  assert.match(html, /AI/);
  assert.match(html, /OpenRouter/);
  assert.match(html, /gpt-4\.1-mini/);
});

test('admin agent status views render image agents with Chinese names', async () => {
  const { AGENT_ROLES, AGENT_ROLE_NAMES, buildAgentStatuses } = require('../routes/agent-status');
  const agentStatuses = buildAgentStatuses({}, []);

  const commonLocals = {
    currentPath: '/admin',
    csrfToken: 'token',
    agentLogs: [],
    agentStatuses,
    agentRoles: AGENT_ROLES,
    agentRoleNames: AGENT_ROLE_NAMES,
    pagination: {
      totalItems: 0,
      totalPages: 1,
      currentPage: 1,
      startItem: 0,
      endItem: 0,
      items: [],
    },
    total: 0,
  };

  const dashboardHtml = await ejs.renderFile(
    path.join(__dirname, '..', 'views', 'admin', 'dashboard.ejs'),
    {
      ...commonLocals,
      title: 'Dashboard',
      stats: {
        totalArticles: 0,
        totalPlanned: 0,
        totalCategories: 0,
        totalPageviews: 0,
        activeProviders: 1,
        totalProviders: 1,
      },
      schedules: [],
      outage: { active: false },
      rageStatus: { active: false, level: 3 },
      workMode: 'smart',
      getConfig: () => ({ ai_loop_enabled: '0' }),
      success: '',
      error: '',
    },
    { views: [path.join(__dirname, '..', 'views', 'admin')] },
  );

  const logsHtml = await ejs.renderFile(
    path.join(__dirname, '..', 'views', 'admin', 'logs.ejs'),
    {
      ...commonLocals,
      title: 'Agent 日志',
      logs: [],
    },
    { views: [path.join(__dirname, '..', 'views', 'admin')] },
  );

  assert.match(dashboardHtml, /配图设计师/);
  assert.match(dashboardHtml, /配图审核员/);
  assert.match(logsHtml, /配图设计师/);
  assert.match(logsHtml, /配图审核员/);
});
