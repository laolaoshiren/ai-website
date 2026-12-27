const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '..');

const themes = [
  { id: 'aurora-press', css: 'aurora-press.css', bodyClass: 'ap-body' },
  { id: 'ink-scroll', css: 'ink-scroll.css', bodyClass: 'ink-body' },
  { id: 'star-harbor', css: 'star-harbor.css', bodyClass: 'sh-body' },
  { id: 'lumen-flow', css: 'lumen-flow.css', bodyClass: 'lf-body' },
  { id: 'neo-blog', css: 'neo-blog.css', bodyClass: 'nb-body' },
];

test('each edition renders its own stylesheet and saves its working theme toggle', async () => {
  const script = fs.readFileSync(path.join(root, 'public/js/theme.js'), 'utf8');
  for (const theme of themes) {
    const template = path.join(root, 'views', 'themes', theme.id, 'home.ejs');
    const html = await ejs.renderFile(template, {
      siteTitle: '测试站点', siteDescription: '', siteLanguage: 'zh-CN', currentPath: '/', siteUrl: 'https://example.com',
      title: '首页', categories: [], featured: [], latest: [], friendLinks: [],
    });
    const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.com', pretendToBeVisual: true });
    const { document } = dom.window;
    const initial = document.head.querySelector('script:not([src]):not([type])');
    dom.window.localStorage.setItem('frontend-theme-mode', 'dark');
    dom.window.eval(initial.textContent);
    assert.equal(document.documentElement.dataset.theme, 'dark', theme.id);
    assert.equal(document.querySelectorAll('script[src^="/js/theme.js"]').length, 1, theme.id);
    dom.window.eval(script);
    document.querySelector('[data-theme-mode-toggle]').click();
    assert.equal(document.documentElement.dataset.theme, 'light', theme.id);
    assert.equal(dom.window.localStorage.getItem('frontend-theme-mode'), 'light', theme.id);
    assert.ok(document.querySelector('link[href^="/css/themes/' + theme.css + '"]'));
    const css = fs.readFileSync(path.join(root, 'public', 'css', 'themes', theme.css), 'utf8');
    assert.ok(css.includes('[data-theme="dark"] .' + theme.bodyClass));
    dom.window.close();
  }
});

test('template development manual requires independent visual direction and dark mode support', () => {
  const manual = fs.readFileSync(path.join(root, 'docs', 'template-development-manual.md'), 'utf8');

  assert.match(manual, /明暗模式/);
  assert.match(manual, /data-theme/);
  assert.match(manual, /不能复刻|不得复刻|不要复刻/);
});
