const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const {
  ADMIN_SETUP_TOKEN_HASH_SETTING,
  ADMIN_SETUP_TOKEN_CREATED_AT_SETTING,
  ADMIN_SETUP_TOKEN_TTL_MS,
  hashAdminSetupToken,
  verifyAdminSetupToken,
  isInsecureDefaultAdmin,
} = require('../utils/admin-security');

test('initialized admin cannot be replaced through the public setup endpoint', async () => {
  const originalPassword = bcrypt.hashSync('Existing-Admin-Password-123!', 4);
  const state = {
    admin: { password: originalPassword, setup: true, auth_version: 3 },
    settings: { _sessions: '{}' },
  };

  const fakeDb = new Proxy({
    getAdmin: () => state.admin,
    initializeAdminPassword: password => {
      if (state.admin.setup) return false;
      state.admin = {
        password,
        setup: true,
        auth_version: (parseInt(state.admin.auth_version, 10) || 0) + 1,
      };
      return true;
    },
    setAdminPassword: password => { state.admin = { password, setup: true }; },
    getSetting: key => state.settings[key] ?? null,
    getAllSettings: () => ({ ...state.settings }),
    setSetting: (key, value) => { state.settings[key] = String(value); },
    getAIProviders: () => [],
    getImageProviders: () => [],
  }, {
    get(target, property) {
      if (property in target) return target[property];
      return () => [];
    },
  });

  const dbPath = require.resolve('../db/database');
  const adminPath = require.resolve('../routes/admin');
  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: fakeDb,
  };
  delete require.cache[adminPath];
  const adminRouter = require('../routes/admin');

  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: true }));
  app.use('/admin', adminRouter);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const address = server.address();
    const response = await fetch(`http://127.0.0.1:${address.port}/admin/setup`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        password: 'Attacker-Password-123!',
        password2: 'Attacker-Password-123!',
      }),
    });

    assert.equal(response.status, 404);
    assert.equal(state.admin.password, originalPassword);
    assert.equal(state.settings._sessions, '{}');

    state.admin = { password: '', setup: false, auth_version: 0 };
    const previousSetupToken = process.env.ADMIN_SETUP_TOKEN;
    const previousConsoleLog = console.log;
    process.env.ADMIN_SETUP_TOKEN = 'valid-setup-token-1234567890';
    console.log = () => {};
    try {
      delete require.cache[require.resolve('../db/bootstrap')];
      require('../db/bootstrap').prepareAdminSetup();
    } finally {
      console.log = previousConsoleLog;
      if (previousSetupToken === undefined) delete process.env.ADMIN_SETUP_TOKEN;
      else process.env.ADMIN_SETUP_TOKEN = previousSetupToken;
    }
    assert.equal(state.admin.password, '');
    assert.equal(state.admin.setup, false);
    assert.equal(state.settings[ADMIN_SETUP_TOKEN_HASH_SETTING], hashAdminSetupToken('valid-setup-token-1234567890'));
    assert.ok(Number(state.settings[ADMIN_SETUP_TOKEN_CREATED_AT_SETTING]) > 0);
    state.settings._sessions = JSON.stringify({
      legacy: { created: Date.now(), admin: true, csrf: 'legacy-csrf' },
    });
    assert.equal(adminRouter.getSession('legacy'), null);

    const rejected = await fetch(`http://127.0.0.1:${address.port}/admin/setup`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        setup_token: 'wrong-token',
        password: 'New-Admin-Password-123!',
        password2: 'New-Admin-Password-123!',
      }),
    });
    assert.equal(rejected.status, 403);
    assert.equal(state.admin.setup, false);
    assert.equal(rejected.headers.get('set-cookie'), null);

    const accepted = await fetch(`http://127.0.0.1:${address.port}/admin/setup`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        setup_token: 'valid-setup-token-1234567890',
        password: 'New-Admin-Password-123!',
        password2: 'New-Admin-Password-123!',
      }),
    });
    assert.equal(accepted.status, 302);
    assert.equal(state.admin.setup, true);
    assert.equal(state.admin.auth_version, 1);
    assert.equal(bcrypt.compareSync('New-Admin-Password-123!', state.admin.password), true);
    assert.match(accepted.headers.get('set-cookie') || '', /^admin_session=/);
    assert.equal(state.settings[ADMIN_SETUP_TOKEN_HASH_SETTING], '');
    assert.equal(state.settings[ADMIN_SETUP_TOKEN_CREATED_AT_SETTING], '');

    const sessions = JSON.parse(state.settings._sessions);
    const [activeSessionId, activeSession] = Object.entries(sessions)[0];
    assert.equal(activeSession.auth_version, state.admin.auth_version);
    assert.equal(adminRouter.getSession(activeSessionId)?.admin, true);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('bootstrap and seed scripts do not install a fixed admin password', () => {
  const bootstrap = fs.readFileSync(path.join(__dirname, '..', 'db', 'bootstrap.js'), 'utf8');
  const seed = fs.readFileSync(path.join(__dirname, '..', 'db', 'seed-content.js'), 'utf8');

  assert.doesNotMatch(bootstrap, /setAdminPassword\s*\(/);
  assert.doesNotMatch(seed, /setAdminPassword\s*\(/);
  assert.doesNotMatch(seed, /sha256[^\n]+admin/i);
});

test('setup tokens expire and legacy default admin passwords are detected', () => {
  const token = 'time-bound-setup-token-1234567890';
  const createdAt = 1_000_000;
  const hash = hashAdminSetupToken(token);

  assert.equal(verifyAdminSetupToken(token, hash, createdAt, { now: createdAt + 1_000 }), true);
  assert.equal(verifyAdminSetupToken(token, hash, createdAt, { now: createdAt + ADMIN_SETUP_TOKEN_TTL_MS + 1 }), false);
  assert.equal(verifyAdminSetupToken('wrong-token', hash, createdAt, { now: createdAt + 1_000 }), false);

  const legacyAdminHash = crypto.createHash('sha256').update('admin').digest('hex');
  assert.equal(isInsecureDefaultAdmin({ setup: true, password: legacyAdminHash }), true);
  assert.equal(isInsecureDefaultAdmin({ setup: true, password: bcrypt.hashSync('admin', 4) }), true);
  assert.equal(isInsecureDefaultAdmin({ setup: true, password: bcrypt.hashSync('not-the-default', 4) }), false);
});
