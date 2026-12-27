const test = require('node:test');
const assert = require('node:assert/strict');
const { marked } = require('marked');
const { createDOMPurify } = require('../ai/utils');

test('article sanitization preserves Markdown formatting and removes executable HTML', () => {
  const markdown = [
    '## 运行记录',
    '',
    '中文正文和 [来源](https://example.com/news)。',
    '',
    '| 项目 | 数量 |',
    '| --- | --- |',
    '| 稿件 | 14 |',
    '',
    '正文里的 `<script>` 是代码示例。',
    '',
    '<script>untrusted()</script>',
    '<img src="/images/test.png" onerror="untrusted()" alt="配图">',
  ].join('\n');
  const clean = createDOMPurify().sanitize(marked(markdown));

  assert.match(clean, /<h2>运行记录<\/h2>/);
  assert.match(clean, /<a href="https:\/\/example\.com\/news">来源<\/a>/);
  assert.match(clean, /<table>.*<td>稿件<\/td>/s);
  assert.match(clean, /<code>&lt;script&gt;<\/code>/);
  assert.match(clean, /<img [^>]*alt="配图"/);
  assert.doesNotMatch(clean, /<script|onerror|untrusted/i);
});
