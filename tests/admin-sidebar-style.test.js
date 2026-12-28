const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

test('the mobile menu is a drawer and active text keeps the same line and contrast in each theme', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'admin.css'), 'utf8');
  assert.match(css, /\.nav-open \.admin-sidebar\s*\{[^}]*visibility:\s*visible/);
  assert.doesNotMatch(css, /\.sidebar-nav\s*\{[^}]*flex-direction:\s*row/);
  const { window } = new JSDOM('<style>' + css + '</style><nav class="sidebar-nav"><a class="sidebar-link active">控制面板</a></nav>');
  const link = window.document.querySelector('a');
  for (const theme of ['light', 'dark']) {
    window.document.documentElement.dataset.theme = theme;
    const style = window.getComputedStyle(link);
    assert.equal(style.whiteSpace, 'nowrap');
    assert.ok(parseFloat(style.minHeight) >= 36);
    const root = window.getComputedStyle(window.document.documentElement);
    const luma = key => {
      const hex = root.getPropertyValue(key).trim();
      const channels = hex.slice(1).match(/../g).map(pair => parseInt(pair, 16) / 255)
        .map(rgb => rgb <= 0.04045 ? rgb / 12.92 : ((rgb + 0.055) / 1.055) ** 2.4);
      return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
    };
    const a = luma('--primary'), b = luma('--primary-soft');
    assert.ok((Math.max(a,b) + .05) / (Math.min(a,b) + .05) >= 4.5, theme + ' active contrast');
  }
  window.close();
});
