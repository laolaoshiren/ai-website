const path = require('node:path');
const express = require('express');
const compress = require('compression');
const { getConfig } = require('../config');
const { getPublicationCatalog } = require('../utils/publication');

const publicCompression = compress({
  threshold: 1024,
  filter: (req, res) => ['GET', 'HEAD'].includes(req.method) &&
    !/^\/(?:admin|api)(?:\/|$)/i.test(req.path) && compress.filter(req, res),
});

const assets = express.static(path.resolve(__dirname, '../public'), {
  index: false,
  setHeaders(res) {
    if (res.req.app.enabled('view cache') && /^(?:[a-z0-9_.-]){1,60}$/i.test(res.req.query.v || '')) {
      res.set('Cache-Control', 'public, max-age=604800');
    }
  },
});
function publicAssets(req, res, next) {
  if (/^\/(?:css\/|js\/|images\/|icons\.svg$|favicon\.)/.test(req.path)) return assets(req, res, next);
  next();
}

const documents = new WeakMap();
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_PAGES = 150;

// 只复用服务器渲染的公开 HTML。访客级交互（收藏、主题等）在浏览器中独立处理。
function publicDocument(req, res, next) {
  if (!req.app.enabled('view cache') || req.method !== 'GET' || res.locals.isThemePreview ||
      !/^\/(?:article\/[^/]+|category\/[^/]+|archive|about|editorial-policy|author\/ai-editorial-team)?$/.test(req.path)) return next();
  const queryKeys = Object.keys(req.query);
  if (queryKeys.length && !(queryKeys.length === 1 && queryKeys[0] === 'page' &&
      /^\/(?:category\/|archive)/.test(req.path) && typeof req.query.page === 'string' && /^[1-9]\d{0,5}$/.test(req.query.page))) return next();
  const catalog = getPublicationCatalog();
  let cache = documents.get(req.app);
  if (!cache || cache.catalog !== catalog) {
    cache = { catalog, entries: new Map(), bytes: 0 };
    documents.set(req.app, cache);
  }
  const config = getConfig();
  const { siteUrl, siteTitle, siteLanguage, siteDescription, previewFrontendTheme, friendLinks } = res.locals;
  const key = JSON.stringify([req.path, req.query.page, siteUrl, siteTitle, siteLanguage, siteDescription,
    previewFrontendTheme?.id || config.frontend_theme, friendLinks, config.site_url, config.site_title,
    config.verify_google, config.verify_bing, config.verify_baidu]);
  const hit = cache.entries.get(key);
  if (hit) {
    cache.entries.delete(key);
    cache.entries.set(key, hit);
    return res.send(hit.html);
  }
  res.locals.rememberDocument = html => {
    if (res.statusCode !== 200 || res.get('Set-Cookie') || typeof html !== 'string' || cache.entries.has(key)) return;
    const bytes = Buffer.byteLength(html) + Buffer.byteLength(key);
    if (bytes > MAX_BYTES / 8) return;
    while (cache.entries.size >= MAX_PAGES || cache.bytes + bytes > MAX_BYTES) {
      const oldest = cache.entries.keys().next().value;
      cache.bytes -= cache.entries.get(oldest).bytes;
      cache.entries.delete(oldest);
    }
    cache.entries.set(key, { html, bytes });
    cache.bytes += bytes;
  };
  next();
}

module.exports = { publicCompression, publicAssets, publicDocument };
