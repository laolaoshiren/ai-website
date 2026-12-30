const { buildPagination } = require('./pagination');
const { checkPublication, getPublicationCatalog, REASONS } = require('../utils/publication');
const { auditEvidence } = require('../utils/evidence');
const { historyFor, versionOf, restoreRevision } = require('../utils/revisions');
const { withAgentLogContext } = require('../ai/agent-log-context');

function registerArticles(router, {
  db, requireCsrf, rejectDisabledAIAgentRedirect, isMasterSwitchCancellation,
  runAIAgentOperation, assertAIAgentEnabled, AGENT_DISABLED_MESSAGE,
}) {
  // ============ 文章 CRUD ============
  function publicationError(article) {
    const reasons = checkPublication(article);
    return reasons.length ? '未通过发布检查：' + reasons.map(reason => REASONS[reason] || reason).join('、') : '';
  }

  router.get('/articles', (req, res) => {
    const status = ['draft', 'planned', 'writing', 'published', 'archived', 'blocked'].includes(req.query.status) ? req.query.status : null;
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 150) : '';
    const sort = req.query.sort || 'newest';
    const cat = req.query.cat || '';
    const limit = 20;

    const catalog = getPublicationCatalog();
    let allPages = db.getAllPages(status === 'blocked' ? 'published' : status);
    if (status === 'blocked') allPages = allPages.filter(p => !catalog.byId.get(p.id)?.indexable);

    // 栏目筛选
    if (cat) {
      const catId = parseInt(cat);
      if (catId) allPages = allPages.filter(p => p.category_id === catId);
    }

    // 关键词搜索
    if (q) {
      const qLower = q.toLowerCase();
      allPages = allPages.filter(p =>
        (p.title || '').toLowerCase().includes(qLower) ||
        (p.summary || '').toLowerCase().includes(qLower) ||
        (p.seo_keywords || '').toLowerCase().includes(qLower)
      );
    }

    // 排序
    if (sort === 'views') {
      allPages.sort((a, b) => (b.view_count || 0) - (a.view_count || 0));
    } else if (sort === 'oldest') {
      allPages.sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
    } else {
      allPages.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
    }

    const total = allPages.length;
    const pagination = buildPagination({
      totalItems: total,
      requestedPage: req.query.page,
      perPage: limit,
      basePath: '/admin/articles',
      query: { q, status, sort, cat },
    });
    const pages = allPages.slice(pagination.offset, pagination.offset + pagination.perPage).map(page => ({
      ...page,
      blockedReasons: (catalog.byId.get(page.id)?.reasons || []).map(reason => REASONS[reason] || reason),
    }));
    const categories = db.getCategories();
    res.render('admin/articles', { title: '文章管理', pages, status, q, sort, cat, pagination, total, categories, csrfToken: req.session?.csrf || '', success: req.query.success, error: req.query.error });
  });

  router.get('/articles/new', (req, res) => {
    const categories = db.getCategories();
    res.render('admin/article-edit', { title: '新建文章', article: null, categories, csrfToken: req.session?.csrf || '', success: req.query.success, error: req.query.error });
  });

  router.get('/articles/:id/edit', (req, res) => {
    const article = db.getPageById(parseInt(req.params.id));
    if (!article) return res.redirect('/admin/articles?error=' + encodeURIComponent('文章不存在'));
    const categories = db.getCategories();
    res.render('admin/article-edit', { title: '编辑文章', article, categories, history: historyFor(article.id),
      baseVersion: versionOf(article), csrfToken: req.session?.csrf || '', success: req.query.success, error: req.query.error });
  });

  router.post('/articles/:id/restore', requireCsrf, (req, res) => {
    const id = Number(req.params.id);
    try {
      restoreRevision(id, req.body.revision, req.body.base_version);
      res.redirect('/admin/articles/' + id + '/edit?success=' + encodeURIComponent('已恢复版本，原稿已存入历史'));
    } catch (error) {
      res.redirect('/admin/articles/' + id + '/edit?error=' + encodeURIComponent(error.message));
    }
  });

  router.post('/articles/save', requireCsrf, (req, res) => {
    const { id, title, slug, category_id, summary, content_md, status, seo_title, seo_description, seo_keywords, featured } = req.body;
    const json = req.get('accept') === 'application/json';
    const reject = (error, code = 422) => json
      ? res.status(code).json({ error })
      : res.redirect('/admin/articles?error=' + encodeURIComponent(error));
    if (status && !['draft', 'planned', 'published', 'archived'].includes(status)) return reject('文章状态无效');
    if (typeof title !== 'string' || !title.trim()) return reject('标题不能为空');
    if ([slug, summary, content_md, seo_title, seo_description, seo_keywords].some(value => value != null && typeof value !== 'string')) {
      return reject('文章字段格式不正确');
    }
    let pageId = id ? Number(id) : null;
    const before = id ? db.getPageById(pageId) : null;
    if (id && !before) return reject('文章不存在', 404);
    const finalSlug = slug?.trim() || before?.slug || require('../ai/utils').slugify(title.trim());
    if (!finalSlug) return reject('URL 标识不能为空');
    const existing = db.getPageBySlug(finalSlug);
    if (existing && existing.id !== pageId) return reject('URL 标识已存在，换一个再保存');
    const { marked } = require('marked');
    const { createDOMPurify } = require('../ai/utils');
    const markdown = content_md ?? before?.content_md ?? '';
    // 旧站可能只有已发布 HTML。仅修改信息时不能用空白 Markdown 抹去正文。
    const content_html = !markdown && !before?.content_md && before?.content_html
      ? before.content_html : createDOMPurify().sanitize(marked(markdown));
    const published_at = status === 'published' ?
      (before?.published_at || new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' })) : null;
    const pageData = {
      title: title.trim(), slug: finalSlug, category_id: category_id ? Number(category_id) : before?.category_id || null,
      summary: summary?.trim() ?? before?.summary ?? '', content_md: markdown, content_html, status: status || 'draft',
      seo_title: seo_title?.trim() ?? before?.seo_title, seo_description: seo_description?.trim() ?? before?.seo_description,
      seo_keywords: seo_keywords?.trim() ?? before?.seo_keywords, featured: featured === 'on' ? 1 : 0, published_at,
    };
    if (before && req.body.base_version && req.body.base_version !== versionOf(before)) {
      const error = '文章已变更，未覆盖新版本。请先保留下方编辑内容，再重新打开文章。';
      if (req.get('accept') === 'application/json') return res.status(409).json({ error });
      return res.status(409).render('admin/article-edit', {
        title: '编辑文章', article: { ...before, ...pageData }, categories: db.getCategories(), success: null,
        baseVersion: req.body.base_version, error, csrfToken: req.session.csrf,
      });
    }
    if (before?.fact_check || before?.ai_model) pageData.fact_check = auditEvidence({ ...before, ...pageData });
    if (status === 'published') {
      const candidate = { ...before, ...pageData };
      if (candidate.style_status === 'blocked' && before.content_md !== content_md) {
        const audit = require('../ai/style-guardian').auditArticleStyle(candidate);
        if (audit.status === 'pass') {
          candidate.style_status = pageData.style_status = 'passed';
          pageData.style_score = audit.humanScore;
          pageData.style_issues = '[]';
        }
      }
      const error = publicationError(candidate);
      if (error) {
        if (req.get('accept') === 'application/json') return res.status(422).json({ error });
        return res.status(422).render('admin/article-edit', {
          title: id ? '编辑文章' : '新建文章', article: candidate, categories: db.getCategories(),
          success: null, error, baseVersion: before && versionOf(before), csrfToken: req.session.csrf,
        });
      }
    }
    if (id) { db.updatePage(pageId, pageData); } else { pageId = db.insertPage(pageData); }
    if (status === 'published' && pageId) {
      try { require('../utils/search-engine-submit').queueArticleIndexSubmission(db.getPageById(pageId), { reason: 'admin_publish' }); } catch {}
    }
    if (json) {
      const saved = db.getPageById(pageId);
      return res.json({
        id: pageId, version: versionOf(saved), editUrl: '/admin/articles/' + pageId + '/edit',
        category: saved.category_id, slug: saved.slug, message: '文章已保存',
      });
    }
    res.redirect('/admin/articles?success=1');
  });

  router.post('/articles/:id/delete', requireCsrf, (req, res) => {
    db.deletePage(parseInt(req.params.id));
    res.redirect('/admin/articles?success=1');
  });

  router.post('/articles/:id/status', requireCsrf, (req, res) => {
    const { status } = req.body;
    const article = db.getPageById(parseInt(req.params.id));
    if (!article || !['draft', 'planned', 'published', 'archived'].includes(status)) {
      return res.redirect('/admin/articles?error=' + encodeURIComponent('文章或状态无效'));
    }
    const updates = { status, published_at: null };
    if (status === 'published') {
      if (article.fact_check || article.ai_model) updates.fact_check = auditEvidence(article);
      const error = publicationError(article);
      if (error) return res.redirect('/admin/articles?error=' + encodeURIComponent(error));
      updates.published_at = article.published_at || new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).replace('T', ' ');
    }
    db.updatePage(parseInt(req.params.id), updates);
    if (status === 'published') {
      try { require('../utils/search-engine-submit').queueArticleIndexSubmission(db.getPageById(parseInt(req.params.id)), { reason: 'admin_status_publish' }); } catch {}
    }
    res.redirect('/admin/articles?success=1');
  });

  // AI 润色文章
  router.post('/articles/:id/polish', requireCsrf, async (req, res) => {
    if (rejectDisabledAIAgentRedirect(res, '/admin/articles')) return;
    let article = null;
    let polishStarted = false;
    try {
      await runAIAgentOperation(async () => {
        assertAIAgentEnabled();
        article = db.getPageById(parseInt(req.params.id));
        if (!article) throw new Error('文章不存在');
        const { callAIForJSON } = require('../ai/client');
        const polishLogId = db.logAgent('polisher', '润色文章', 'running', `润色: ${article.title}`);
        polishStarted = true;
        const { data } = await withAgentLogContext(polishLogId, () => callAIForJSON([
          { role: 'system', content: '你是专业的内容编辑。请润色以下文章，使其更专业、更有深度、更易读。保持原文结构和核心观点，但提升文字质量和信息密度。以 JSON 格式返回。' },
          { role: 'user', content: `请润色以下文章（当前日期：${new Date().toLocaleDateString('zh-CN')}）：\n\n标题：${article.title}\n\n${article.content_md}\n\n返回 JSON: {"title":"润色后标题","summary":"润色后摘要","content_md":"润色后全文","seo_title":"SEO标题","seo_description":"SEO描述"}` }
        ], { maxTokens: 8192, taskType: 'polish', articleId: article.id }));
        assertAIAgentEnabled();
        const { marked } = require('marked');
        const { createDOMPurify } = require('../ai/utils');
        const DOMPurify = createDOMPurify();
        const current = db.getPageById(article.id);
        if (!current || current.status === 'writing' || versionOf(current) !== versionOf(article)) {
          throw new Error('文章已变更，保留当前版本');
        }
        const changes = { title: data.title || article.title, summary: data.summary || article.summary, content_md: data.content_md || article.content_md, content_html: DOMPurify.sanitize(marked(data.content_md || article.content_md)), seo_title: data.seo_title || article.seo_title, seo_description: data.seo_description || article.seo_description };
        changes.fact_check = auditEvidence({ ...article, ...changes });
        if (article.status === 'published') {
          const error = publicationError({ ...article, ...changes });
          if (error) throw new Error(error);
        }
        db.updatePage(article.id, changes, { reason: 'AI 润色' });
        if (article.status === 'published') require('../utils/search-engine-submit').queueArticleIndexSubmission(db.getPageById(article.id));
        db.logAgent('polisher', '润色文章', 'success', `完成: ${article.title}`);
      });
      res.redirect('/admin/articles/' + article.id + '/edit?success=' + encodeURIComponent('润色完成'));
    } catch (err) {
      const cancelled = isMasterSwitchCancellation(err);
      if (polishStarted && !cancelled) db.logAgent('polisher', '润色文章', 'failed', err.message);
      const message = cancelled ? AGENT_DISABLED_MESSAGE : '润色失败: ' + err.message;
      res.redirect('/admin/articles?error=' + encodeURIComponent(message));
    }
  });
}

module.exports = { registerArticles };
