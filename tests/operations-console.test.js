const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const ejs = require('ejs');
const { JSDOM } = require('jsdom');

test('seven-day dashboard uses Beijing calendar days and recorded events only', () => {
  const { buildWeeklyActivity } = require('../routes/admin-activity-brief');
  const now = Date.parse('2026-11-30T16:03:00Z');
  const data = {
    analytics: [
      { event_type: 'pageview', created_at: '2026-11-25 00:00:00' },
      { event_type: 'pageview', created_at: '2026-12-01 00:02:00' },
      { event_type: 'pageview', created_at: '2026-11-24 23:59:59' },
      { event_type: 'scroll_depth', created_at: '2026-12-01 00:01:00' },
    ],
    agent_logs: [{ status: 'failed', created_at: '2026-11-29 09:00:00' }],
    pages: [{ status: 'draft', published_at: '2026-11-28 20:00:00' }, { status: 'published', published_at: '2026-12-01 00:01:00' }],
  };
  const week = buildWeeklyActivity(data, now);
  assert.equal(week.length, 7);
  assert.equal(week[0].date, '2026-11-25');
  assert.deepEqual(week.map(d => d.views), [1,0,0,0,0,0,1]);
  assert.deepEqual(week.map(d => d.published), [0,0,0,0,0,0,1]);
  assert.deepEqual(week.map(d => d.errors), [0,0,0,0,1,0,0]);
});

test('operations menu shows a single current page and opens and closes with accessible controls', async () => {
  const html = await ejs.renderFile(path.join(__dirname, '../views/admin/layout-open.ejs'), {
    currentPath: '/admin/articles/124/edit', title: '编辑文章', siteTitle: '演示站点',
  });
  const { window } = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.com/admin/articles/124/edit' });
  window.matchMedia = () => ({ matches: true, addEventListener() {} });
  window.eval(fs.readFileSync(path.join(__dirname, '../public/js/admin.js'), 'utf8'));
  const { document } = window;
  assert.equal(document.querySelectorAll('.sidebar-link[aria-current=page]').length, 1);
  assert.equal(document.querySelector('.sidebar-link[aria-current=page]').getAttribute('href'), '/admin/articles');
  const menu = document.querySelector('[aria-controls="console-nav"]');
  assert.equal(menu.getAttribute('aria-expanded'), 'false');
  menu.click();
  assert.equal(menu.getAttribute('aria-expanded'), 'true');
  assert.equal(document.querySelector('.admin-main').inert, true);
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(menu.getAttribute('aria-expanded'), 'false');
  assert.equal(document.querySelector('.admin-main').inert, false);
  assert.equal(document.activeElement, menu);
  window.close();
});

test('quick navigation filters only safe admin read destinations with a separate article search', async () => {
  const html = await ejs.renderFile(path.join(__dirname, '../views/admin/layout-open.ejs'), {
    currentPath: '/admin/usage', title: '用量与成本', siteTitle: '演示站点',
  });
  const { window } = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.com/admin/usage' });
  window.matchMedia = () => ({ matches: false, addEventListener() {} });
  window.eval(fs.readFileSync(path.join(__dirname, '../public/js/admin.js'), 'utf8'));
  const { document } = window;
  const dialog = document.querySelector('dialog[data-finder]');
  const field = dialog.querySelector('input[type=search]');
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true }));
  assert.equal(dialog.open, true);
  assert.equal(document.activeElement, field);
  field.value = '维护';
  field.dispatchEvent(new window.Event('input'));
  const visible = [...dialog.querySelectorAll('a')].filter(a => !a.hidden);
  assert.equal(visible.length, 1);
  assert.equal(visible[0].pathname, '/admin/maintenance');
  assert.equal(dialog.querySelector('form').getAttribute('action'), '/admin/articles');
  assert.equal(dialog.querySelectorAll('a[href*="logout"],a[href*="trigger"]').length, 0);
  field.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  assert.equal(document.activeElement, visible[0]);
  window.close();
});
