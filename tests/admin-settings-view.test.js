const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');
const { JSDOM } = require('jsdom');

test('admin settings page uses a readable responsive form layout', async () => {
  const html = await ejs.renderFile(
    path.join(__dirname, '..', 'views', 'admin', 'settings.ejs'),
    {
      title: '系统设置',
      currentPath: '/admin/settings',
      csrfToken: 'token',
      success: '',
      error: '',
      config: {
        site_title: 'AI 纪元',
        site_description: '追踪人工智能最新进展，深度解读前沿技术',
        site_theme: '通用人工智能前沿技术与行业创新观测',
        site_direction: '聚焦 AI 最新技术动态、产品发布、行业应用',
        site_url: 'https://aiweb.bt199.com',
        site_language: 'zh-CN',
        work_mode: 'smart',
        rage_level: '3',
      },
    },
    { views: [path.join(__dirname, '..', 'views', 'admin')] },
  );

  assert.match(html, /settings-form-grid/);
  assert.match(html, /settings-site-form-grid/);
  assert.match(html, /settings-field-card/);
  assert.match(html, /settings-site-meta-grid/);
  assert.match(html, /class="form-group settings-field-wide"/);
  assert.match(html, /settings-textarea/);
  assert.match(html, /settings-save-bar/);
  assert.match(html, /data-settings-tabs/);
  assert.match(html, /data-settings-pane="site"/);
});

test('admin settings page switches sections with folder tabs', async () => {
  const html = await ejs.renderFile(
    path.join(__dirname, '..', 'views', 'admin', 'settings.ejs'),
    {
      title: '系统设置',
      currentPath: '/admin/settings',
      csrfToken: 'token',
      success: '',
      error: '',
      config: {
        site_title: 'AI 纪元',
        site_url: 'https://aiweb.bt199.com',
        site_language: 'zh-CN',
        tavily_api_key: 'tvly-a',
        moa_enabled: '0',
        image_generation_enabled: '1',
        work_mode: 'smart',
        rage_level: '3',
      },
    },
    { views: [path.join(__dirname, '..', 'views', 'admin')] },
  );

  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'https://aiweb.bt199.com/admin/settings',
  });
  const document = dom.window.document;

  assert.equal(document.querySelectorAll('[data-settings-tab]').length, 6);
  assert.equal(document.querySelector('[data-settings-tab="site"]').getAttribute('aria-selected'), 'true');
  assert.equal(document.querySelector('[data-settings-pane="site"]').hidden, false);
  assert.equal(document.querySelector('[data-settings-pane="search"]').hidden, true);

  document.querySelector('[data-settings-tab="search"]').click();

  assert.equal(document.querySelector('[data-settings-tab="site"]').getAttribute('aria-selected'), 'false');
  assert.equal(document.querySelector('[data-settings-tab="search"]').getAttribute('aria-selected'), 'true');
  assert.equal(document.querySelector('[data-settings-pane="site"]').hidden, true);
  assert.equal(document.querySelector('[data-settings-pane="search"]').hidden, false);
});

test('admin settings page exposes indexing push and quality gate controls', async () => {
  const html = await ejs.renderFile(
    path.join(__dirname, '..', 'views', 'admin', 'settings.ejs'),
    {
      title: '系统设置',
      currentPath: '/admin/settings',
      csrfToken: 'token',
      success: '',
      error: '',
      config: {
        site_title: 'AI 纪元',
        site_url: 'https://aiweb.bt199.com',
        site_language: 'zh-CN',
        indexing_push_enabled: '1',
        indexnow_enabled: '1',
        indexnow_key: '0123456789abcdef0123456789abcdef',
        baidu_push_enabled: '0',
        baidu_push_endpoint: '',
        indexing_quality_gate_enabled: '1',
        indexing_min_words: '800',
        indexing_min_fact_anchors: '2',
        indexing_require_sources: '0',
        work_mode: 'smart',
        rage_level: '3',
      },
    },
    { views: [path.join(__dirname, '..', 'views', 'admin')] },
  );

  assert.match(html, /data-settings-tab="indexing"/);
  assert.match(html, /name="indexing_push_enabled"/);
  assert.match(html, /name="indexnow_key"/);
  assert.match(html, /0123456789abcdef0123456789abcdef\.txt/);
  assert.match(html, /name="baidu_push_endpoint"/);
  assert.match(html, /name="indexing_min_words"/);
  assert.match(html, /name="indexing_require_sources"/);
});

test('admin settings page exposes the MoA mode switch', async () => {
  const html = await ejs.renderFile(
    path.join(__dirname, '..', 'views', 'admin', 'settings.ejs'),
    {
      title: '系统设置',
      currentPath: '/admin/settings',
      csrfToken: 'token',
      success: '',
      error: '',
      config: {
        site_title: 'AI 纪元',
        site_description: '测试描述',
        site_url: 'https://aiweb.bt199.com',
        site_language: 'zh-CN',
        moa_enabled: '1',
        work_mode: 'smart',
        rage_level: '3',
      },
    },
    { views: [path.join(__dirname, '..', 'views', 'admin')] },
  );

  assert.match(html, /name="moa_enabled"/);
  assert.match(html, /value="1" checked/);
  assert.match(html, /MoA/);
});

test('admin settings page manages Tavily keys with a modal and validation action', async () => {
  const html = await ejs.renderFile(
    path.join(__dirname, '..', 'views', 'admin', 'settings.ejs'),
    {
      title: '系统设置',
      currentPath: '/admin/settings',
      csrfToken: 'token',
      success: '',
      error: '',
      config: {
        site_title: 'AI 纪元',
        site_url: 'https://aiweb.bt199.com',
        site_language: 'zh-CN',
        tavily_api_key: 'tvly-a\ntvly-b',
        work_mode: 'smart',
        rage_level: '3',
      },
    },
    { views: [path.join(__dirname, '..', 'views', 'admin')] },
  );

  assert.match(html, /id="tavilyKeysModal"/);
  assert.match(html, /name="tavily_api_key"/);
  assert.match(html, /\/admin\/settings\/tavily\/save/);
  assert.match(html, /\/admin\/settings\/tavily\/test/);
  assert.match(html, /一键验证|验证/);
  assert.match(html, /剩余额度/);
  assert.match(html, /不可用/);
});

test('admin settings Tavily modal apply persists keys before leaving the page', async () => {
  const html = await ejs.renderFile(
    path.join(__dirname, '..', 'views', 'admin', 'settings.ejs'),
    {
      title: '系统设置',
      currentPath: '/admin/settings',
      csrfToken: 'token',
      success: '',
      error: '',
      config: {
        site_title: 'AI 纪元',
        site_url: 'https://aiweb.bt199.com',
        site_language: 'zh-CN',
        tavily_api_key: 'tvly-a',
        work_mode: 'smart',
        rage_level: '3',
      },
    },
    { views: [path.join(__dirname, '..', 'views', 'admin')] },
  );

  const calls = [];
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'https://aiweb.bt199.com/admin/settings',
    beforeParse(window) {
      window.fetch = async (url, options = {}) => {
        calls.push({ url, options });
        return {
          json: async () => ({ success: true, count: 2, keys: 'tvly-a\ntvly-b' }),
        };
      };
    },
  });

  dom.window.document.getElementById('tavilyKeysInput').value = 'tvly-a\ntvly-b';
  await dom.window.applyTavilyKeysModal();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/admin/settings/tavily/save');
  assert.match(calls[0].options.body, /csrf_token=token/);
  assert.match(calls[0].options.body, /tavily_api_key=tvly-a%0Atvly-b/);
  assert.equal(dom.window.document.getElementById('tavilyKeyCount').textContent, '2');
});

test('admin settings page exposes the article image generation switch', async () => {
  const html = await ejs.renderFile(
    path.join(__dirname, '..', 'views', 'admin', 'settings.ejs'),
    {
      title: '绯荤粺璁剧疆',
      currentPath: '/admin/settings',
      csrfToken: 'token',
      success: '',
      error: '',
      config: {
        site_title: 'AI 绾厓',
        site_url: 'https://aiweb.bt199.com',
        site_language: 'zh-CN',
        image_generation_enabled: '1',
        image_cleanup_keep_days: '180',
        image_cleanup_max_mb: '2048',
        work_mode: 'smart',
        rage_level: '3',
      },
    },
    { views: [path.join(__dirname, '..', 'views', 'admin')] },
  );

  assert.match(html, /name="image_generation_enabled"/);
  assert.match(html, /value="1" checked/);
  assert.match(html, /image_cleanup_keep_days/);
  assert.match(html, /image_cleanup_max_mb/);
});

test('admin settings form CSS avoids cramped one-row fields and native bright scrollbars', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'admin.css'), 'utf8');

  assert.match(css, /\.settings-form-grid \{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/s);
  assert.match(css, /\.settings-field-wide \{[^}]*grid-column:\s*span 2/s);
  assert.match(css, /\.settings-site-form-grid \{[^}]*grid-template-columns:\s*minmax\(320px,\s*0\.82fr\)\s*minmax\(460px,\s*1\.18fr\)/s);
  assert.match(css, /\.settings-site-meta-grid \{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s*180px/s);
  assert.match(css, /\.settings-save-bar \{[^}]*justify-content:\s*space-between/s);
  assert.match(css, /\.settings-textarea \{[^}]*min-height:\s*96px/s);
  assert.match(css, /\.settings-folder-tabs \{[^}]*display:\s*flex/s);
  assert.match(css, /\.settings-folder-tab\.is-active \{[^}]*margin-bottom:\s*-1px/s);
  assert.match(css, /\.form-group textarea \{[^}]*scrollbar-color:\s*var\(--border\)\s*var\(--surface\)/s);
});
