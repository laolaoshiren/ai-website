const test = require('node:test');
const assert = require('node:assert/strict');

const dbPath = require.resolve('../db/database');
const configPath = require.resolve('../config');
const schedulerPath = require.resolve('../scheduler');
const plannerPath = require.resolve('../ai/planner');
const writerPath = require.resolve('../ai/writer');
const clientPath = require.resolve('../ai/client');
const userTesterPath = require.resolve('../ai/user-tester');
const agentControlPath = require.resolve('../ai/agent-control');
const searchEngineSubmitPath = require.resolve('../utils/search-engine-submit');
const cronPath = require.resolve('node-cron');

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

function loadFreshModule(modulePath) {
  const previous = require.cache[modulePath];
  delete require.cache[modulePath];
  const loaded = require(modulePath);
  return {
    loaded,
    restore() {
      if (previous) require.cache[modulePath] = previous;
      else delete require.cache[modulePath];
    },
  };
}

function isMasterSwitchCancellation(err) {
  assert.equal(err?.code, 'AI_AGENT_DISABLED');
  return true;
}

async function withFreshAgentControl(settings, callback) {
  const restoreDb = replaceCachedModule(dbPath, {
    getSetting: key => settings[key] ?? null,
  });
  const freshControl = loadFreshModule(agentControlPath);

  try {
    return await callback(freshControl.loaded);
  } finally {
    freshControl.restore();
    restoreDb();
  }
}

function createSchedulerDatabase(settings, pages, overrides = {}) {
  let nextLogId = 1;
  const released = [];
  const pageState = new Map(pages.map(page => [page.id, { ...page }]));

  const db = {
    getSetting: key => settings[key] ?? null,
    getSchedules: () => [],
    getIndexJobs: () => [],
    updateScheduleLastRun: () => {},
    getPlannedPages: () => [],
    getPageById: id => pageState.get(id) || null,
    claimPlannedPages: () => [],
    releasePageClaim: (id, updates = {}) => {
      released.push(id);
      const page = pageState.get(id);
      if (!page) return;
      Object.assign(page, updates, {
        claimed_by: null,
        claimed_at: null,
        lock_expires_at: null,
      });
    },
    retryTimeAfterAttempts: () => '2099-01-01 00:00:00',
    recoverExpiredWritingPages: () => 0,
    getStats: () => ({ totalArticles: 0, totalCategories: 0 }),
    logAgent: () => nextLogId++,
    updateAgentStatus: () => {},
    getAIProviders: () => [{ id: 1, enabled: true }],
    setSetting: (key, value) => { settings[key] = String(value); },
    ...overrides,
  };

  return { db, released, pageState };
}

function claimPages(pageState, ids, workerId) {
  return ids.map(id => {
    const page = pageState.get(id);
    Object.assign(page, {
      status: 'writing',
      claimed_by: workerId,
      claimed_at: '2026-07-22 12:00:00',
      lock_expires_at: '2026-07-22 13:00:00',
    });
    return { ...page };
  });
}

test('a fast disable and re-enable still rejects old nested requests and writes', async () => {
  const settings = { ai_agent_enabled: '1' };

  await withFreshAgentControl(settings, async control => {
    let unblock;
    let markStarted;
    const blocked = new Promise(resolve => { unblock = resolve; });
    const started = new Promise(resolve => { markStarted = resolve; });
    let requestCount = 0;
    let writeCount = 0;

    const oldOperation = control.runAIAgentOperation(async () => {
      const originalSignal = control.createAIAgentRequestSignal();
      markStarted();
      await blocked;

      assert.equal(originalSignal.aborted, true, 'the request signal owned by the old runtime must remain aborted');
      assert.throws(
        () => {
          control.createAIAgentRequestSignal();
          requestCount += 1;
        },
        isMasterSwitchCancellation,
      );

      await control.runAIAgentOperation(async () => {
        writeCount += 1;
      });
    });

    await started;
    settings.ai_agent_enabled = '0';
    control.stopAIAgentRuntime();
    settings.ai_agent_enabled = '1';
    control.resumeAIAgentRuntime();
    unblock();

    await assert.rejects(oldOperation, isMasterSwitchCancellation);
    assert.equal(requestCount, 0, 'old work must not open a request in the resumed runtime');
    assert.equal(writeCount, 0, 'old nested work must not commit after the switch is re-enabled');
  });
});

test('cold-start cancellation releases claimed pages that never began writing', async () => {
  const settings = { ai_agent_enabled: '1', ai_loop_enabled: '1' };
  const pages = Array.from({ length: 8 }, (_, index) => ({
    id: index + 1,
    title: `Cold start article ${index + 1}`,
    status: 'planned',
    attempt_count: 1,
  }));
  const harness = createSchedulerDatabase(settings, pages);
  const claimCalls = [];
  harness.db.claimPlannedPages = (limit, workerId) => {
    claimCalls.push({ limit, workerId });
    return claimPages(harness.pageState, pages.slice(0, limit).map(page => page.id), workerId);
  };

  const restoreDb = replaceCachedModule(dbPath, harness.db);
  const restoreConfig = replaceCachedModule(configPath, {
    isAIConfigured: () => true,
    getSetting: key => settings[key] ?? null,
  });
  const restorePlanner = replaceCachedModule(plannerPath, {
    planStructure: async () => ({ categories: 1, articles: 8 }),
  });
  const restoreClient = replaceCachedModule(clientPath, {
    setRecoveryCallback: () => {},
    stopRecovery: () => {},
  });
  const freshControl = loadFreshModule(agentControlPath);
  const control = freshControl.loaded;
  const startedIds = [];
  let markFirstBatchStarted;
  const firstBatchStarted = new Promise(resolve => { markFirstBatchStarted = resolve; });
  const restoreWriter = replaceCachedModule(writerPath, {
    generateArticle: page => {
      startedIds.push(page.id);
      if (startedIds.length === 3) markFirstBatchStarted();
      const signal = control.createAIAgentRequestSignal();
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
  });
  const freshScheduler = loadFreshModule(schedulerPath);

  const originalLog = console.log;
  console.log = () => {};
  try {
    const coldStart = freshScheduler.loaded.coldStart();
    await firstBatchStarted;

    settings.ai_agent_enabled = '0';
    control.stopAIAgentRuntime();
    settings.ai_agent_enabled = '1';
    control.resumeAIAgentRuntime();

    await assert.rejects(coldStart, isMasterSwitchCancellation);
    assert.deepEqual(startedIds, [1, 2, 3], 'only the first concurrency batch should have started');
    assert.equal(claimCalls.length, 1);
    assert.equal(claimCalls[0].limit, 8);
    assert.deepEqual(
      [...new Set(harness.released)].sort((a, b) => a - b),
      pages.map(page => page.id),
      'both active and not-yet-started claims must be returned to planned state',
    );
    for (const page of pages) {
      const current = harness.pageState.get(page.id);
      assert.equal(current.status, 'planned');
      assert.equal(current.claimed_by, null);
    }
  } finally {
    console.log = originalLog;
    freshScheduler.restore();
    restoreWriter();
    freshControl.restore();
    restoreClient();
    restorePlanner();
    restoreConfig();
    restoreDb();
  }
});

test('rage replenishment keeps the first claims and releases every claim on cancellation', async () => {
  const settings = { ai_agent_enabled: '1', ai_loop_enabled: '1' };
  const pages = Array.from({ length: 3 }, (_, index) => ({
    id: index + 1,
    title: `Rage article ${index + 1}`,
    status: 'planned',
    attempt_count: 1,
  }));
  const harness = createSchedulerDatabase(settings, pages);
  const claimLimits = [];
  harness.db.claimPlannedPages = (limit, workerId) => {
    claimLimits.push(limit);
    if (claimLimits.length === 1) return claimPages(harness.pageState, [1], workerId);
    if (claimLimits.length === 2) return claimPages(harness.pageState, [2, 3], workerId);
    return [];
  };

  const restoreDb = replaceCachedModule(dbPath, harness.db);
  const restoreConfig = replaceCachedModule(configPath, {
    isAIConfigured: () => true,
    getSetting: key => settings[key] ?? null,
  });
  const restorePlanner = replaceCachedModule(plannerPath, {
    planStructure: async () => ({ categories: 0, articles: 2 }),
  });
  const restoreClient = replaceCachedModule(clientPath, {
    setRecoveryCallback: () => {},
    stopRecovery: () => {},
  });
  const freshControl = loadFreshModule(agentControlPath);
  const control = freshControl.loaded;
  const startedIds = [];
  const restoreWriter = replaceCachedModule(writerPath, {
    generateArticle: page => {
      startedIds.push(page.id);
      const signal = control.createAIAgentRequestSignal();
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
  });

  const originalSetInterval = global.setInterval;
  const originalClearInterval = global.clearInterval;
  const originalLog = console.log;
  let rageCycle = null;
  const intervalHandle = {};
  global.setInterval = (callback, delay) => {
    assert.equal(delay, 10000);
    rageCycle = callback;
    return intervalHandle;
  };
  global.clearInterval = handle => {
    assert.equal(handle, intervalHandle);
  };
  console.log = () => {};
  const freshScheduler = loadFreshModule(schedulerPath);

  try {
    assert.equal(freshScheduler.loaded.startRageMode(3), true);
    assert.equal(typeof rageCycle, 'function');

    const cycle = rageCycle();
    await new Promise(resolve => setImmediate(resolve));
    const idsBeforeCancellation = startedIds.slice();
    // 第二个计时器触发时第一批仍在等待模型，不能再领一批或重复补充规划。
    const overlap = rageCycle();
    await new Promise(resolve => setImmediate(resolve));

    settings.ai_agent_enabled = '0';
    control.stopAIAgentRuntime();
    settings.ai_agent_enabled = '1';
    control.resumeAIAgentRuntime();
    await Promise.all([cycle, overlap]);

    assert.deepEqual(claimLimits, [3, 2]);
    assert.deepEqual(
      idsBeforeCancellation,
      [1, 2, 3],
      'the initial claim must be retained when replenished claims are appended',
    );
    assert.deepEqual(
      [...new Set(harness.released)].sort((a, b) => a - b),
      [1, 2, 3],
      'cancelling the rage cycle must release initial and replenished claims',
    );
  } finally {
    try { freshScheduler.loaded.stopScheduler(); } catch {}
    freshScheduler.restore();
    global.setInterval = originalSetInterval;
    global.clearInterval = originalClearInterval;
    console.log = originalLog;
    restoreWriter();
    freshControl.restore();
    restoreClient();
    restorePlanner();
    restoreConfig();
    restoreDb();
  }
});

test('a delayed search-engine submission stays silent after a fast master-switch cycle', async () => {
  const settings = { ai_agent_enabled: '1' };
  const restoreDb = replaceCachedModule(dbPath, {
    getSetting: key => settings[key] ?? null,
  });
  const freshControl = loadFreshModule(agentControlPath);
  const control = freshControl.loaded;
  const freshSubmitter = loadFreshModule(searchEngineSubmitPath);
  const logCalls = [];
  const fetchCalls = [];
  const article = {
    id: 42,
    status: 'published',
    title: 'A published article eligible for indexing',
    slug: 'published-article-for-indexing',
  };
  const db = {
    getPublishedPages: () => [article],
    getIndexJobs: () => [],
    setIndexJobs: () => {},
    getSetting: key => key === 'indexnow_key' ? '0123456789abcdef0123456789abcdef' : null,
    setSetting: () => {},
    logAgent: (...args) => logCalls.push(args),
  };
  const config = {
    site_url: 'https://example.test',
    indexing_quality_gate_enabled: '0',
    indexing_push_enabled: '1',
    indexnow_enabled: '1',
    indexnow_key: '0123456789abcdef0123456789abcdef',
    baidu_push_enabled: '0',
  };

  const originalSetTimeout = global.setTimeout;
  const delayedCallbacks = [];
  global.setTimeout = (callback, delay) => {
    delayedCallbacks.push({ callback, delay });
    return {};
  };

  try {
    assert.equal(
      freshSubmitter.loaded.queueArticleIndexSubmission(article, {
        db,
        config,
        catalog: { bySlug: new Map([[article.slug, article]]) },
        delayMs: 250,
        fetchImpl: async (...args) => {
          fetchCalls.push(args);
          return { ok: true, status: 200, text: async () => '' };
        },
      }),
      true,
    );
    assert.equal(delayedCallbacks.length, 1);
    assert.equal(delayedCallbacks[0].delay, 250);

    settings.ai_agent_enabled = '0';
    control.stopAIAgentRuntime();
    settings.ai_agent_enabled = '1';
    control.resumeAIAgentRuntime();
    await delayedCallbacks[0].callback();

    assert.equal(fetchCalls.length, 0, 'a callback from the old runtime must not send HTTP requests');
    assert.equal(logCalls.length, 0, 'intentional cancellation must not be recorded as a push failure');
  } finally {
    global.setTimeout = originalSetTimeout;
    freshSubmitter.restore();
    freshControl.restore();
    restoreDb();
  }
});

test('disabling the automatic loop tears down every smart-scheduler resource', () => {
  const settings = {
    ai_agent_enabled: '1',
    ai_loop_enabled: '1',
    work_mode: 'smart',
  };
  const harness = createSchedulerDatabase(settings, [], {
    getSchedules: () => [{
      id: 1,
      enabled: true,
      task_type: 'heartbeat',
      cron_expr: '*/5 * * * *',
      description: 'heartbeat schedule',
    }],
  });
  const scheduledJobs = [];
  const fakeCron = {
    validate: () => true,
    schedule: (expression, callback, options) => {
      const job = {
        expression,
        callback,
        options,
        stopCalls: 0,
        stop() { this.stopCalls += 1; },
      };
      scheduledJobs.push(job);
      return job;
    },
  };
  let recoveryCallback = null;
  let stopRecoveryCalls = 0;
  const fakeClient = {
    setRecoveryCallback: callback => { recoveryCallback = callback; },
    stopRecovery: () => { stopRecoveryCalls += 1; },
  };

  const restoreDb = replaceCachedModule(dbPath, harness.db);
  const restoreConfig = replaceCachedModule(configPath, {
    isAIConfigured: () => true,
    getSetting: key => settings[key] ?? null,
  });
  const restoreCron = replaceCachedModule(cronPath, fakeCron);
  const restoreClient = replaceCachedModule(clientPath, fakeClient);
  const freshControl = loadFreshModule(agentControlPath);

  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  const originalLog = console.log;
  const startupTimer = {};
  const timeoutCalls = [];
  const clearedTimeouts = [];
  global.setTimeout = (callback, delay) => {
    timeoutCalls.push({ callback, delay });
    return startupTimer;
  };
  global.clearTimeout = handle => { clearedTimeouts.push(handle); };
  console.log = () => {};
  const freshScheduler = loadFreshModule(schedulerPath);

  try {
    assert.equal(freshScheduler.loaded.startScheduler(), true);
    assert.equal(scheduledJobs.length, 1);
    assert.equal(timeoutCalls.length, 1);
    assert.equal(timeoutCalls[0].delay, 5000);
    assert.equal(typeof recoveryCallback, 'function');
    assert.deepEqual(
      {
        schedulerActive: freshScheduler.loaded.getAutomationRuntimeStatus().schedulerActive,
        cronJobs: freshScheduler.loaded.getAutomationRuntimeStatus().cronJobs,
        startupPending: freshScheduler.loaded.getAutomationRuntimeStatus().startupPending,
        recoveryRegistered: freshScheduler.loaded.getAutomationRuntimeStatus().recoveryRegistered,
      },
      { schedulerActive: true, cronJobs: 1, startupPending: true, recoveryRegistered: true },
    );

    settings.ai_loop_enabled = '0';
    const stopped = freshScheduler.loaded.syncAutomationRuntime();

    assert.equal(stopped.active, false);
    assert.equal(stopped.reason, 'loop-disabled');
    assert.equal(stopped.schedulerActive, false);
    assert.equal(stopped.cronJobs, 0);
    assert.equal(stopped.rageActive, false);
    assert.equal(stopped.startupPending, false);
    assert.equal(stopped.recoveryRegistered, false);
    assert.equal(scheduledJobs[0].stopCalls, 1, 'registered cron work must be stopped');
    assert.deepEqual(clearedTimeouts, [startupTimer], 'the five-second startup task must be cleared');
    assert.equal(recoveryCallback, null, 'the recovery callback must be unregistered');
    assert.equal(stopRecoveryCalls, 1, 'the provider recovery poll must be stopped');
  } finally {
    try { freshScheduler.loaded.stopScheduler(); } catch {}
    freshScheduler.restore();
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
    console.log = originalLog;
    freshControl.restore();
    restoreClient();
    restoreCron();
    restoreConfig();
    restoreDb();
  }
});

test('disabling the automatic loop tears down every rage-mode resource', () => {
  const settings = {
    ai_agent_enabled: '1',
    ai_loop_enabled: '1',
    work_mode: 'rage',
    rage_level: '4',
  };
  const harness = createSchedulerDatabase(settings, []);
  let recoveryCallback = 'not-cleared';
  let stopRecoveryCalls = 0;
  let cronScheduleCalls = 0;
  const fakeClient = {
    setRecoveryCallback: callback => { recoveryCallback = callback; },
    stopRecovery: () => { stopRecoveryCalls += 1; },
  };
  const fakeCron = {
    validate: () => true,
    schedule: () => {
      cronScheduleCalls += 1;
      return { stop: () => {} };
    },
  };

  const restoreDb = replaceCachedModule(dbPath, harness.db);
  const restoreConfig = replaceCachedModule(configPath, {
    isAIConfigured: () => true,
    getSetting: key => settings[key] ?? null,
  });
  const restoreCron = replaceCachedModule(cronPath, fakeCron);
  const restoreClient = replaceCachedModule(clientPath, fakeClient);
  const freshControl = loadFreshModule(agentControlPath);

  const originalSetInterval = global.setInterval;
  const originalClearInterval = global.clearInterval;
  const originalLog = console.log;
  const rageInterval = {};
  const intervalCalls = [];
  const clearedIntervals = [];
  global.setInterval = (callback, delay) => {
    intervalCalls.push({ callback, delay });
    return rageInterval;
  };
  global.clearInterval = handle => { clearedIntervals.push(handle); };
  console.log = () => {};
  const freshScheduler = loadFreshModule(schedulerPath);

  try {
    assert.equal(freshScheduler.loaded.startRageMode(4), true);
    assert.equal(intervalCalls.length, 1);
    assert.equal(intervalCalls[0].delay, 10000);
    assert.equal(freshScheduler.loaded.getAutomationRuntimeStatus().rageActive, true);

    settings.ai_loop_enabled = '0';
    const stopped = freshScheduler.loaded.syncAutomationRuntime();

    assert.equal(stopped.active, false);
    assert.equal(stopped.reason, 'loop-disabled');
    assert.equal(stopped.schedulerActive, false);
    assert.equal(stopped.cronJobs, 0);
    assert.equal(stopped.rageActive, false);
    assert.equal(stopped.startupPending, false);
    assert.equal(stopped.recoveryRegistered, false);
    assert.equal(cronScheduleCalls, 0, 'rage mode must not leave a smart cron job behind');
    assert.deepEqual(clearedIntervals, [rageInterval], 'the rage interval must be cleared');
    assert.equal(recoveryCallback, null, 'any stale recovery callback must be cleared');
    assert.equal(stopRecoveryCalls, 1, 'the provider recovery poll must be stopped');
  } finally {
    try { freshScheduler.loaded.stopScheduler(); } catch {}
    freshScheduler.restore();
    global.setInterval = originalSetInterval;
    global.clearInterval = originalClearInterval;
    console.log = originalLog;
    freshControl.restore();
    restoreClient();
    restoreCron();
    restoreConfig();
    restoreDb();
  }
});

test('turning off only the automatic loop does not block a manual Agent task', async () => {
  const settings = {
    ai_agent_enabled: '1',
    ai_loop_enabled: '0',
    work_mode: 'smart',
  };
  const harness = createSchedulerDatabase(settings, []);
  let userTestCalls = 0;
  const restoreDb = replaceCachedModule(dbPath, harness.db);
  const restoreConfig = replaceCachedModule(configPath, {
    isAIConfigured: () => true,
    getSetting: key => settings[key] ?? null,
  });
  const restoreClient = replaceCachedModule(clientPath, {
    setRecoveryCallback: () => {},
    stopRecovery: () => {},
  });
  const restoreUserTester = replaceCachedModule(userTesterPath, {
    runUserTester: async () => {
      userTestCalls += 1;
      return { checked: 3, provider: 'stub-provider', model: 'stub-model' };
    },
  });
  const freshControl = loadFreshModule(agentControlPath);
  const freshScheduler = loadFreshModule(schedulerPath);

  try {
    const result = await freshScheduler.loaded.executeTask('user_test');

    assert.deepEqual(result, { checked: 3, provider: 'stub-provider', model: 'stub-model' });
    assert.equal(userTestCalls, 1);
    assert.equal(settings.ai_loop_enabled, '0');
    const runtime = freshScheduler.loaded.getAutomationRuntimeStatus();
    assert.equal(runtime.active, false);
    assert.equal(runtime.reason, 'loop-disabled');
  } finally {
    try { freshScheduler.loaded.stopScheduler(); } catch {}
    freshScheduler.restore();
    freshControl.restore();
    restoreUserTester();
    restoreClient();
    restoreConfig();
    restoreDb();
  }
});
