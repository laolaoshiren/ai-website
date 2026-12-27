/**
 * AI 工具函数
 */

function hashStr(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) {
    h = ((h << 5) - h + str.charCodeAt(i)) | 0;
  }
  return Math.abs(h).toString(36);
}

function slugify(text) {
  if (!text) return '';
  // 只为新增内容生成网址，保留可读的中文标题。
  const slug = text
    .replace(/[^一-龥a-zA-Z0-9\s-]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[\s]+/g, '-')
    .slice(0, 80);

  return !slug || /^-+$/.test(slug) ? 'p-' + hashStr(text) : slug;
}

function createDOMPurify() {
  const { JSDOM } = require('jsdom');
  const createDOMPurify = require('dompurify');
  const window = new JSDOM('').window;
  return createDOMPurify(window);
}

module.exports = { slugify, createDOMPurify };
