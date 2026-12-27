const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');
const { JSDOM } = require('jsdom');

const dbPath = require.resolve('../db/database');
const configPath = require.resolve('../config');
const schedulerPath = require.resolve('../scheduler');
const adminRoutePath = require.resolve('../routes/admin');
const apiRoutePath = require.resolve('../routes/api');
const agentControlPath = path.join(__dirname, '..', 'ai', 'agent-control.js');
const modelIntelligencePath = require.resolve('../ai/model-intelligence');

function replaceCachedModule(modulePath, exports) {
  const previous = require.cache[modulePath];
  require.cache[modulePath] = {
    id: modulePath,
    filename: modulePath,
    loaded: true,
    exports,
  };
  return () => {
    if (previous) require.cache[modulePath] = previous;
    else delete require.cache[modulePath];
  };
}

async function withFakeDatabase(settings, callback) {
  const restoreDb = replaceCachedModule(dbPath, {
    getSetting: key => settings[key] ?? null,
  });
  const previousControl = require.cache[agentControlPath];
  delete require.cache[agentControlPath];

  try {
    const control = require(agentControlPath);
    return await callback(control);
  } finally {
    if (previousControl) require.cache[agentControlPath] = previousControl;
    else delete require.cache[agentControlPath];
    restoreDb();
  }
}

function isDisabledError(err, AIAgentDisabledError) {
  assert.ok(err instanceof AIAgentDisabledError);
  assert.equal(err.code, 'AI_AGENT_DISABLED');
  return true;
}

test('AI Agent master switch defaults to enabled and only explicit 0 disables it', async () => {
  const settings = {};

  await withFakeDatabase(settings, ({ isAIAgentEnabled }) => {
    assert.equal(isAIAgentEnabled(), true, 'legacy databases without the setting must remain enabled');

    settings.ai_agent_enabled = '0';
    assert.equal(isAIAgentEnabled(), false);

    settings.ai_agent_enabled = '1';
    assert.equal(isAIAgentEnabled(), true);

    settings.ai_agent_enabled = 'false';
    assert.equal(isAIAgentEnabled(), true, 'only the persisted value 0 is the off state');
  });
});

test('automatic AI work requires both the master switch and automatic loop', async () => {
  const settings = { ai_loop_enabled: '1' };

  await withFakeDatabase(settings, ({ isAIAgentAutomationEnabled }) => {
    assert.equal(isAIAgentAutomationEnabled(), true);

    settings.ai_agent_enabled = '0';
    assert.equal(isAIAgentAutomationEnabled(), false, 'automatic work must stop when the master switch is off');

    settings.ai_agent_enabled = '1';
    settings.ai_loop_enabled = '0';
    assert.equal(isAIAgentAutomationEnabled(), false, 'the existing automatic-loop switch remains independently effective');

    delete settings.ai_loop_enabled;
    assert.equal(isAIAgentAutomationEnabled(), false, 'automatic work stays opt-in for legacy databases');
  });
});

test('disabled assertions use a stable typed error for every AI entry point', async () => {
  await withFakeDatabase({ ai_agent_enabled: '0' }, control => {
    const {
      assertAIAgentEnabled,
      createAIAgentRequestSignal,
      AIAgentDisabledError,
    } = control;

    assert.throws(
      () => assertAIAgentEnabled(),
      err => isDisabledError(err, AIAgentDisabledError),
    );
    assert.throws(
      () => createAIAgentRequestSignal(),
      err => isDisabledError(err, AIAgentDisabledError),
    );
  });
});

test('stopping the AI runtime aborts existing work and resume creates a fresh signal', async () => {
  await withFakeDatabase({ ai_agent_enabled: '1' }, control => {
    const first = control.createAIAgentRequestSignal();
    const second = control.createAIAgentRequestSignal();

    assert.equal(first.aborted, false);
    assert.equal(second.aborted, false);

    control.stopAIAgentRuntime();
    assert.equal(first.aborted, true, 'requests already in flight must be notified immediately');
    assert.equal(second.aborted, true, 'all callers sharing the active runtime must be stopped');
    assert.equal(first.reason?.code, 'AI_AGENT_DISABLED');

    const startedWhileStopped = control.createAIAgentRequestSignal();
    assert.equal(startedWhileStopped.aborted, true, 'new requests cannot slip in before the persisted switch state is observed');

    control.resumeAIAgentRuntime();
    const resumed = control.createAIAgentRequestSignal();
    assert.equal(resumed.aborted, false);
    assert.notEqual(resumed, first);
  });
});

test('nested Agent work keeps its original epoch after a fast disable and re-enable', async () => {
  const settings = { ai_agent_enabled: '1' };

  await withFakeDatabase(settings, async control => {
    let releasePause;
    let markStarted;
    const paused = new Promise(resolve => { releasePause = resolve; });
    const started = new Promise(resolve => { markStarted = resolve; });
    let reachedWrite = false;

    const task = control.runAIAgentOperation(async () => {
      const originalEpoch = control.getAIAgentRuntimeEpoch();
      markStarted();
      await paused;
      assert.equal(
        control.getAIAgentRuntimeEpoch(),
        originalEpoch,
        'nested helpers must inherit the old operation epoch instead of adopting the resumed runtime',
      );
      control.assertAIAgentEnabled({ epoch: control.getAIAgentRuntimeEpoch() });
      reachedWrite = true;
    });

    await started;
    settings.ai_agent_enabled = '0';
    control.stopAIAgentRuntime();
    settings.ai_agent_enabled = '1';
    control.resumeAIAgentRuntime();
    releasePause();

    await assert.rejects(task, err => isDisabledError(err, control.AIAgentDisabledError));
    assert.equal(reachedWrite, false, 'an old task cannot commit after the runtime is re-enabled');
  });
});

test('raw fetch aborts are normalized to master-switch cancellation after a fast resume', async () => {
  const settings = { ai_agent_enabled: '1' };

  await withFakeDatabase(settings, async control => {
    const previousModelIntelligence = require.cache[modelIntelligencePath];
    delete require.cache[modelIntelligencePath];
    let markStarted;
    const started = new Promise(resolve => { markStarted = resolve; });

    try {
      const { updateModelRankingsFromOpenRouter } = require('../ai/model-intelligence');
      const request = updateModelRankingsFromOpenRouter({
        fetchImpl: (_url, options) => new Promise((_resolve, reject) => {
          markStarted();
          options.signal.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        }),
      });

      await started;
      settings.ai_agent_enabled = '0';
      control.stopAIAgentRuntime();
      settings.ai_agent_enabled = '1';
      control.resumeAIAgentRuntime();

      await assert.rejects(request, err => isDisabledError(err, control.AIAgentDisabledError));
    } finally {
      if (previousModelIntelligence) require.cache[modelIntelligencePath] = previousModelIntelligence;
      else delete require.cache[modelIntelligencePath];
    }
  });
});

test('all scheduler entry points are inert while the AI Agent master switch is off', async () => {
  const unexpectedDbCalls = [];
  const fakeDb = new Proxy({
    getSetting: key => key === 'ai_agent_enabled' ? '0' : null,
  }, {
    get(target, property) {
      if (property in target) return target[property];
      return (...args) => {
        unexpectedDbCalls.push({ method: String(property), args });
        throw new Error(`AI work touched database method ${String(property)}`);
      };
    },
  });

  const restoreDb = replaceCachedModule(dbPath, fakeDb);
  const previousConfig = require.cache[configPath];
  const previousControl = require.cache[agentControlPath];
  const previousScheduler = require.cache[schedulerPath];
  delete require.cache[configPath];
  delete require.cache[agentControlPath];
  delete require.cache[schedulerPath];

  const originalLog = console.log;
  const originalError = console.error;
  console.log = () => {};
  console.error = () => {};

  let scheduler;
  try {
    scheduler = require('../scheduler');
    const { AIAgentDisabledError } = require(agentControlPath);

    await assert.rejects(
      scheduler.executeTask('heartbeat'),
      err => isDisabledError(err, AIAgentDisabledError),
    );
    await assert.rejects(
      scheduler.coldStart(),
      err => isDisabledError(err, AIAgentDisabledError),
    );
    assert.equal(scheduler.startScheduler(), false);
    assert.equal(scheduler.startRageMode(10), false);
    assert.equal(scheduler.getRageModeStatus().active, false);
    assert.deepEqual(unexpectedDbCalls, [], 'disabled entry points must not claim pages, log work, or inspect providers');
  } finally {
    try { scheduler?.stopScheduler(); } catch {}
    console.log = originalLog;
    console.error = originalError;
    if (previousScheduler) require.cache[schedulerPath] = previousScheduler;
    else delete require.cache[schedulerPath];
    if (previousControl) require.cache[agentControlPath] = previousControl;
    else delete require.cache[agentControlPath];
    if (previousConfig) require.cache[configPath] = previousConfig;
    else delete require.cache[configPath];
    restoreDb();
  }
});

test('health endpoint stays available and exposes only safe Agent switch state', async () => {
  const settings = { ai_agent_enabled: '0', ai_loop_enabled: '1' };
  const restoreDb = replaceCachedModule(dbPath, {
    getSetting: key => settings[key] ?? null,
    getStats: () => ({ totalArticles: 12, lastArticle: { content_md: '不要输出正文' }, internal: 'hidden' }),
    getPersistenceStatus: () => ({ status: 'ok', recovered: false }),
    recordAnalytics: () => {},
    getPageBySlug: () => null,
  });
  const previousControl = require.cache[agentControlPath];
  const previousApiRoute = require.cache[apiRoutePath];
  delete require.cache[agentControlPath];
  delete require.cache[apiRoutePath];

  try {
    const router = require('../routes/api');
    const layer = router.stack.find(item => item.route?.path === '/health' && item.route.methods.get);
    assert.ok(layer);
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;
    let payload;
    handler({}, { json: value => { payload = value; } });

    assert.equal(payload.status, 'ok');
    assert.deepEqual(payload.stats, { totalArticles: 12 });
    assert.deepEqual(payload.storage, { status: 'ok', recovered: false });
    assert.deepEqual(payload.agent, { enabled: false, autoLoopEnabled: false });
    assert.deepEqual(Object.keys(payload.agent).sort(), ['autoLoopEnabled', 'enabled']);
  } finally {
    if (previousApiRoute) require.cache[apiRoutePath] = previousApiRoute;
    else delete require.cache[apiRoutePath];
    if (previousControl) require.cache[agentControlPath] = previousControl;
    else delete require.cache[agentControlPath];
    restoreDb();
  }
});

async function renderDashboard(aiAgentEnabled) {
  const config = {
    ai_agent_enabled: aiAgentEnabled ? '1' : '0',
    ai_loop_enabled: '1',
  };

  return ejs.renderFile(
    path.join(__dirname, '..', 'views', 'admin', 'dashboard.ejs'),
    {
      title: '控制面板',
      currentPath: '/admin',
      csrfToken: 'csrf-token',
      stats: {
        totalArticles: 0,
        totalPlanned: 0,
        totalCategories: 0,
        totalPageviews: 0,
        activeProviders: 1,
        totalProviders: 1,
      },
      activityBrief: { health: [], actions: [], moa: { enabled: false } },
      autonomyPlan: {
        snapshot: {},
        actions: [{ priority: 'P1', title: '测试任务', reason: '测试', taskType: 'heartbeat' }],
      },
      agentLogs: [],
      agentStatuses: {},
      agentRoles: [],
      agentRoleNames: {},
      schedules: [],
      outage: { active: false },
      rageStatus: { active: false, level: 3 },
      workMode: 'smart',
      aiAgentEnabled,
      agentEnabled: aiAgentEnabled,
      getConfig: () => config,
      success: '',
      error: '',
    },
    { views: [path.join(__dirname, '..', 'views', 'admin')] },
  );
}

test('dashboard master switch posts an explicit state and disables manual AI actions', async () => {
  const disabledHtml = await renderDashboard(false);
  const disabledDocument = new JSDOM(disabledHtml).window.document;
  const enableForm = disabledDocument.querySelector('form[action="/admin/ai-agent-control"]');

  assert.ok(enableForm, 'the dashboard must expose the AI Agent master switch');
  assert.equal(enableForm.querySelector('input[name="enabled"]')?.value, '1');
  assert.equal(enableForm.querySelector('input[name="csrf_token"]')?.value, 'csrf-token');
  assert.match(disabledDocument.body.textContent, /AI\s*Agent\s*总开关/i);
  assert.match(disabledDocument.body.textContent, /自动循环/);
  assert.match(disabledDocument.body.textContent, /(?:仅保留|只读).{0,12}浏览/s);
  assert.equal(disabledDocument.querySelector('form[action="/admin/toggle-loop"] button')?.disabled, true);
  assert.equal(disabledDocument.querySelector('form[action="/admin/cold-start"] button')?.disabled, true);
  assert.equal(disabledDocument.querySelector('form[action="/admin/clear-content"] button')?.disabled, true);
  assert.equal(disabledDocument.querySelector('.autonomy-panel'), null, 'disabled mode must not look like it still has an active decision queue');

  const disabledManualButtons = [...disabledDocument.querySelectorAll('form[action^="/admin/trigger/"] button')];
  assert.ok(disabledManualButtons.length >= 7, 'all existing manual Agent actions should remain visible');
  assert.equal(
    disabledManualButtons.every(button => button.matches(':disabled')),
    true,
    'manual Agent actions cannot remain executable while the master switch is off',
  );

  const enabledHtml = await renderDashboard(true);
  const enabledDocument = new JSDOM(enabledHtml).window.document;
  const disableForm = enabledDocument.querySelector('form[action="/admin/ai-agent-control"]');

  assert.ok(disableForm);
  assert.equal(disableForm.querySelector('input[name="enabled"]')?.value, '0');
  assert.equal(enabledDocument.querySelector('form[action="/admin/toggle-loop"] button')?.disabled, false);
  assert.ok(enabledDocument.querySelector('.autonomy-panel'));
  const enabledManualButtons = [...enabledDocument.querySelectorAll('form[action^="/admin/trigger/"] button')];
  assert.equal(enabledManualButtons.every(button => !button.matches(':disabled')), true);
});

test('admin master-switch endpoint persists the submitted state instead of toggling stale state', async () => {
  const settings = {
    ai_agent_enabled: '1',
    ai_loop_enabled: '1',
    work_mode: 'smart',
  };
  const runtimeCalls = [];
  const schedulerCalls = [];
  let clearContentCalls = 0;
  const fakeDb = new Proxy({
    getSetting: key => settings[key] ?? null,
    getAllSettings: () => ({ ...settings }),
    setSetting: (key, value) => { settings[key] = String(value); },
    clearAllContent: () => { clearContentCalls += 1; },
  }, {
    get(target, property) {
      if (property in target) return target[property];
      return () => [];
    },
  });
  const fakeConfig = {
    getConfig: () => ({ ...settings }),
    refreshConfig: () => ({ ...settings }),
  };
  const fakeControl = {
    isAIAgentEnabled: () => settings.ai_agent_enabled !== '0',
    isAIAgentAutomationEnabled: () => settings.ai_agent_enabled !== '0' && settings.ai_loop_enabled === '1',
    assertAIAgentEnabled: () => {
      if (settings.ai_agent_enabled === '0') {
        const err = new Error('AI Agent disabled');
        err.code = 'AI_AGENT_DISABLED';
        throw err;
      }
      return true;
    },
    stopAIAgentRuntime: () => runtimeCalls.push('stop'),
    resumeAIAgentRuntime: () => runtimeCalls.push('resume'),
  };
  const fakeScheduler = {
    stopScheduler: () => schedulerCalls.push('stop'),
    startScheduler: () => schedulerCalls.push('start'),
    startRageMode: () => schedulerCalls.push('rage'),
  };

  const restoreDb = replaceCachedModule(dbPath, fakeDb);
  const restoreConfig = replaceCachedModule(configPath, fakeConfig);
  const restoreControl = replaceCachedModule(agentControlPath, fakeControl);
  const restoreScheduler = replaceCachedModule(schedulerPath, fakeScheduler);
  const previousAdminRoute = require.cache[adminRoutePath];
  delete require.cache[adminRoutePath];

  try {
    const router = require('../routes/admin');
    const route = router.stack.find(layer => (
      layer.route?.path === '/ai-agent-control' && layer.route.methods.post
    ));
    assert.ok(route, 'the dashboard form needs a matching POST route');

    const handler = route.route.stack[route.route.stack.length - 1].handle;
    const redirects = [];
    const res = { redirect: location => redirects.push(location) };

    await handler({ body: { enabled: '0' } }, res);
    await handler({ body: { enabled: '0' } }, res);
    assert.equal(settings.ai_agent_enabled, '0', 'repeating an explicit disable request must remain disabled');
    assert.ok(runtimeCalls.includes('stop'));
    assert.ok(schedulerCalls.includes('stop'));

    await handler({ body: { enabled: '1' } }, res);
    await handler({ body: { enabled: '1' } }, res);
    assert.equal(settings.ai_agent_enabled, '1', 'repeating an explicit enable request must remain enabled');
    assert.ok(runtimeCalls.includes('resume'));
    assert.equal(redirects.length, 4);
    assert.equal(redirects.every(location => location.startsWith('/admin?')), true);

    const findHandler = routePath => {
      const layer = router.stack.find(item => item.route?.path === routePath && item.route.methods.post);
      assert.ok(layer, `missing POST route ${routePath}`);
      return layer.route.stack[layer.route.stack.length - 1].handle;
    };

    const loopHandler = findHandler('/toggle-loop');
    const loopRedirects = [];
    const loopRes = { redirect: location => loopRedirects.push(location) };
    await loopHandler({ body: { enabled: '0' } }, loopRes);
    await loopHandler({ body: { enabled: '0' } }, loopRes);
    assert.equal(settings.ai_loop_enabled, '0', 'automatic-loop disable must also be idempotent');
    await loopHandler({ body: { enabled: '1' } }, loopRes);
    await loopHandler({ body: { enabled: '1' } }, loopRes);
    assert.equal(settings.ai_loop_enabled, '1', 'automatic-loop enable must also be idempotent');
    assert.equal(loopRedirects.length, 4);

    settings.ai_agent_enabled = '0';
    const blockedRedirects = [];
    const redirectRes = { redirect: location => blockedRedirects.push(location) };
    await findHandler('/trigger/:taskType')({ params: { taskType: 'generate_content' } }, redirectRes);
    await findHandler('/cold-start')({ body: {} }, redirectRes);
    await findHandler('/clear-content')({ body: {} }, redirectRes);
    await findHandler('/articles/:id/polish')({ params: { id: '1' } }, redirectRes);
    assert.equal(clearContentCalls, 0, 'clear-content must be rejected before destructive database work');
    assert.equal(blockedRedirects.length, 4);
    assert.equal(blockedRedirects.every(location => /AI%20Agent/.test(location)), true);

    const blockedJson = [];
    const jsonRes = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(payload) { blockedJson.push({ status: this.statusCode, payload }); return this; },
    };
    await findHandler('/settings/tavily/test')({ body: {} }, jsonRes);
    await findHandler('/providers/:id/test')({ params: { id: '1' } }, jsonRes);
    await findHandler('/image-providers/:id/test')({ params: { id: '1' } }, jsonRes);
    assert.equal(blockedJson.length, 3);
    assert.equal(blockedJson.every(item => item.status === 503 && item.payload.code === 'AI_AGENT_DISABLED'), true);
  } finally {
    if (previousAdminRoute) require.cache[adminRoutePath] = previousAdminRoute;
    else delete require.cache[adminRoutePath];
    restoreScheduler();
    restoreControl();
    restoreConfig();
    restoreDb();
  }
});
