const DEFAULT_FRONTEND_THEME = 'builtin-default';

const FRONTEND_THEMES = [
  {
    id: DEFAULT_FRONTEND_THEME,
    name: '默认模板',
    description: '暖白纸色、衬线标题与细版线，适合以文字和深度报道为主的内容站。',
    badge: '默认',
  },
  {
    id: 'aurora-press',
    name: '极光刊物',
    description: '高级资讯模板，采用杂志化排版、清晰层级和现代响应式布局。',
    badge: '杂志',
  },
  {
    id: 'ink-scroll',
    name: '墨韵长卷',
    description: '适合深度阅读和知识沉淀的长卷式模板，强调留白、节奏和文字质感。',
    badge: '阅读',
  },
  {
    id: 'star-harbor',
    name: '星港简报',
    description: '面向资讯站和快讯站的现代简报模板，突出信息密度、扫描效率和醒目导读。',
    badge: '简报',
  },
  {
    id: 'lumen-flow',
    name: '流光科技媒体 GLM5.2',
    description: '松针绿与浅灰纸面，宽幅焦点图配合双栏图文和紧凑列表。文章支持专注阅读与资料对照。',
    badge: '科技',
  },
  {
    id: 'neo-blog',
    name: '霓光博客',
    description: '仿 AnZhiYu 风格的深色门户博客模板，黑色顶栏、双推荐卡、彩色入口、栏目胶囊和双列文章流。',
    badge: '博客',
  },
];

const THEME_IDS = new Set(FRONTEND_THEMES.map(theme => theme.id));

function listFrontendThemes() {
  return FRONTEND_THEMES.map(theme => ({ ...theme }));
}

function resolveFrontendTheme(themeId) {
  const id = String(themeId || '').trim();
  return FRONTEND_THEMES.find(theme => theme.id === id) || FRONTEND_THEMES[0];
}

function isValidFrontendTheme(themeId) {
  return THEME_IDS.has(String(themeId || '').trim());
}

function resolveFrontendThemeForRequest(req, config) {
  const previewThemeId = String(req?.query?.preview_theme || '').trim();
  if (previewThemeId && isValidFrontendTheme(previewThemeId)) {
    return resolveFrontendTheme(previewThemeId);
  }
  return resolveFrontendTheme(config?.frontend_theme);
}

function attachFrontendThemePreview(req, res, next) {
  const { getConfig } = require('../config');
  res.locals.previewFrontendTheme = resolveFrontendThemeForRequest(req, getConfig());
  res.locals.isThemePreview = isValidFrontendTheme(req.query?.preview_theme);
  next();
}

function getFrontendThemeView(themeOrId, pageName) {
  const themeId = typeof themeOrId === 'object' ? themeOrId.id : themeOrId;
  const resolved = resolveFrontendTheme(themeId);
  if (resolved.id === DEFAULT_FRONTEND_THEME) return `pages/${pageName}`;
  return `themes/${resolved.id}/${pageName}`;
}

function prepareFrontendPage(res, pageName, data = {}) {
  const { getConfig } = require('../config');
  const { buildSeoMeta, absoluteUrl } = require('../utils/seo');
  const config = getConfig();
  const theme = resolveFrontendTheme(
    data.previewFrontendThemeId ||
    data.frontendThemeId ||
    res.locals?.previewFrontendTheme?.id ||
    config.frontend_theme
  );
  const view = getFrontendThemeView(theme, pageName);
  const fallbackView = getFrontendThemeView(DEFAULT_FRONTEND_THEME, pageName);
  const siteUrl = config.site_url || res.locals?.siteUrl || 'http://localhost:3000';
  const currentPath = data.canonicalPath || res.locals?.currentPath || '/';
  const pageType = data.pageType || (data.article ? 'article' : data.category ? 'category' : pageName);
  const payload = {
    ...data,
    verification: pageName === 'home' ? {
      'google-site-verification': config.verify_google,
      'msvalidate.01': config.verify_bing,
      'baidu-site-verification': config.verify_baidu,
    } : null,
    activeFrontendTheme: theme,
    seoMeta: data.seoMeta || buildSeoMeta({
      siteUrl,
      siteTitle: res.locals?.siteTitle || config.site_title || 'AI 智能网站',
      siteDescription: res.locals?.siteDescription || config.site_description || '',
      currentPath,
      canonicalUrl: data.canonicalUrl || absoluteUrl(siteUrl, currentPath),
      pageType,
      title: data.title,
      description: data.metaDescription,
      keywords: data.metaKeywords,
      robots: res.locals?.isThemePreview || res.statusCode >= 400 ? 'noindex, follow' : data.metaRobots,
      ogImage: data.ogImage,
      article: data.article,
      category: data.category,
    }),
  };

  return { view, fallbackView, payload, theme };
}

function renderFrontendPage(res, pageName, data = {}) {
  const { view, fallbackView, payload, theme } = prepareFrontendPage(res, pageName, data);
  if (view === fallbackView && !res.locals?.rememberDocument) return res.render(fallbackView, payload);

  return res.render(view, payload, (err, html) => {
    if (!err) {
      res.locals?.rememberDocument?.(html);
      return res.send(html);
    }
    if (view === fallbackView) return res.req.next(err);
    console.error(`Frontend theme "${theme.id}" failed on page "${pageName}":`, err.message);
    return res.render(fallbackView, { ...payload, activeFrontendTheme: resolveFrontendTheme(DEFAULT_FRONTEND_THEME) });
  });
}

module.exports = {
  DEFAULT_FRONTEND_THEME,
  listFrontendThemes,
  resolveFrontendTheme,
  resolveFrontendThemeForRequest,
  isValidFrontendTheme,
  attachFrontendThemePreview,
  getFrontendThemeView,
  prepareFrontendPage,
  renderFrontendPage,
};
