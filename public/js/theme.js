/* 所有前台主题共用阅读偏好。浏览器禁用本地存储时仍可阅读和导航。 */
(() => {
  'use strict';
  const one = (selector, root = document) => root.querySelector(selector);
  const all = (selector, root = document) => [...root.querySelectorAll(selector)];
  const html = document.documentElement;
  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const read = key => { try { return localStorage.getItem(key); } catch { return null; } };
  function store(key, value) {
    try { localStorage.setItem(key, value); return true; } catch { return false; }
  }
  let toastTimer;
  function announce(message) {
    const toast = one('.reader-toast');
    if (!toast) return;
    clearTimeout(toastTimer);
    toast.textContent = message;
    toast.hidden = false;
    toastTimer = setTimeout(() => { toast.hidden = true; }, 2400);
  }

  function updateMode() {
    const dark = html.dataset.theme === 'dark';
    all('[data-theme-mode-icon]').forEach(node => { node.textContent = dark ? '☀' : '☾'; });
    all('[data-theme-mode-toggle]').forEach(node => {
      node.setAttribute('aria-pressed', String(dark));
      node.title = dark ? '切换到浅色模式' : '切换到深色模式';
    });
  }
  updateMode();
  for (const toggle of all('[data-theme-mode-toggle]')) {
    toggle.addEventListener('click', () => {
      html.dataset.theme = html.dataset.theme === 'dark' ? 'light' : 'dark';
      store('frontend-theme-mode', html.dataset.theme);
      updateMode();
    });
  }

  const menuButton = one('[data-menu-toggle]');
  const nav = one('#mobile-menu');
  const topics = one('.topic-menu');
  function setMenu(open) {
    if (!nav || !menuButton) return;
    nav.hidden = !open;
    menuButton.setAttribute('aria-expanded', String(open));
    menuButton.setAttribute('aria-label', open ? '关闭导航' : '展开导航');
    one('use', menuButton)?.setAttribute('href', '/icons.svg#' + (open ? 'close' : 'menu'));
  }
  menuButton?.addEventListener('click', () => setMenu(nav.hidden));
  document.addEventListener('click', event => {
    if (!event.target.closest('.masthead')) setMenu(false);
    if (topics && !topics.contains(event.target)) topics.open = false;
  });
  window.addEventListener('resize', () => {
    if (nav && !nav.hidden && !menuButton.offsetWidth) setMenu(false);
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      if (nav && !nav.hidden) { setMenu(false); menuButton.focus(); }
      if (topics?.open) { topics.open = false; one('summary', topics).focus(); }
    }
    if (event.key !== '/' || event.altKey || event.metaKey || event.ctrlKey ||
        event.target.closest('input,textarea,select,[contenteditable]') || one('dialog[open]')) return;
    const search = all('input[type=search]').find(input => input.offsetWidth);
    if (search) { event.preventDefault(); search.focus(); search.select(); }
  });

  const savedKey = 'reader-saved-v1';
  function savedList() {
    try {
      const items = JSON.parse(read(savedKey) || '[]');
      return items.filter(item => typeof item?.slug === 'string' && item.slug && typeof item.title === 'string');
    } catch { return []; }
  }
  const dialog = one('[data-saved-list]');
  const savedEntries = one('[data-saved-entries]');
  function updateBookmarks() {
    const entries = savedList();
    const slugs = new Set(entries.map(item => item.slug));
    for (const button of all('[data-save-slug]')) {
      const saved = slugs.has(button.dataset.saveSlug);
      button.setAttribute('aria-pressed', String(saved));
      button.title = saved ? '取消收藏' : '收藏文章';
      button.setAttribute('aria-label', button.title);
    }
    for (const button of all('[data-open-saved]')) button.classList.toggle('has-items', entries.length > 0);
    if (!savedEntries) return;
    savedEntries.replaceChildren();
    if (!entries.length) savedEntries.append(element('li', '', '还没有收藏。点击文章旁的书签即可保存。'));
    entries.forEach(entry => {
      const li = element('li');
      const link = element('a', '', entry.title);
      link.href = '/article/' + encodeURIComponent(entry.slug);
      const remove = element('button', '', '移除');
      remove.dataset.removeSlug = entry.slug;
      remove.setAttribute('aria-label', '移除收藏 ' + entry.title);
      li.append(link, remove);
      savedEntries.append(li);
    });
  }
  updateBookmarks();
  window.addEventListener('storage', event => {
    if (event.key === savedKey) updateBookmarks();
  });
  document.addEventListener('click', event => {
    const button = event.target.closest('[data-save-slug],[data-remove-slug],[data-open-saved]');
    if (!button) return;
    if (button.hasAttribute('data-open-saved')) {
      updateBookmarks();
      dialog?.showModal();
      return;
    }
    const slug = button.dataset.saveSlug || button.dataset.removeSlug;
    const entries = savedList();
    const next = entries.filter(item => item.slug !== slug);
    const add = !button.dataset.removeSlug && next.length === entries.length;
    if (add) next.unshift({ slug, title: button.dataset.saveTitle });
    if (!store(savedKey, JSON.stringify(next))) return announce('浏览器无法保存收藏，请检查存储权限。');
    updateBookmarks();
    if (dialog?.open) {
      (one('[data-remove-slug]', dialog) || one('button', dialog))?.focus();
    } else {
      announce(add ? '已加入我的收藏' : '已取消收藏');
    }
  });
  dialog?.addEventListener('click', event => {
    const rect = dialog.getBoundingClientRect();
    if (event.target === dialog && (event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom)) dialog.close();
  });

  const prose = one('[data-article-body]');
  const headings = prose ? all('h2, h3', prose) : [];
  if (prose) {
    const focus = one('[data-focus-reading]');
    function focusReading(active) {
      document.body.classList.toggle('focus-reading', active);
      focus.setAttribute('aria-pressed', String(active));
      focus.title = active ? '退出专注阅读' : '专注阅读';
      requestAnimationFrame(updateReading);
    }
    focus?.addEventListener('click', () => focusReading(!document.body.classList.contains('focus-reading')));
    document.addEventListener('keydown', event => {
      if (focus && event.key === 'Escape' && document.body.classList.contains('focus-reading') && !dialog?.open) focusReading(false);
    });
    for (const code of all('pre > code', prose)) {
      const wrapper = element('div', 'code-example');
      const pre = code.parentElement;
      pre.before(wrapper);
      const button = element('button', 'copy-example', '复制代码');
      button.type = 'button';
      button.dataset.copyCode = '';
      button.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(code.textContent); announce('已复制代码'); }
        catch { window.prompt('复制代码', code.textContent); }
      });
      wrapper.append(button, pre);
    }
    function textSize(size) {
      const value = Math.min(26, Math.max(15, size));
      prose.style.setProperty('--text-size', value + 'px');
      return value;
    }
    const previous = Number(read('reader-text-size'));
    if (previous > 0) textSize(previous);
    for (const button of all('[data-text-scale]')) {
      button.addEventListener('click', () => {
        const size = textSize(parseFloat(getComputedStyle(prose).fontSize) + Number(button.dataset.textScale));
        store('reader-text-size', String(size));
        announce('正文字号 ' + size + ' 像素');
      });
    }
    one('[data-copy-url]')?.addEventListener('click', async () => {
      const link = location.origin + location.pathname;
      try { await navigator.clipboard.writeText(link); announce('已复制文章链接'); }
      catch { window.prompt('复制文章链接', link); }
    });
    if (headings.length) {
      all('[data-toc-compact],[data-toc-desktop]').forEach(node => { node.hidden = false; });
      headings.forEach((heading, index) => {
        if (!heading.id) heading.id = 'section-' + (index + 1);
        for (const list of all('[data-toc]')) {
          const link = element('a', heading.tagName === 'H3' ? 'subheading' : '', heading.textContent);
          link.href = '#' + encodeURIComponent(heading.id);
          link.addEventListener('click', () => {
            const compact = link.closest('details');
            if (compact) compact.open = false;
          });
          list.append(link);
        }
      });
    }
    if (location.hash.startsWith('#section-')) document.getElementById(location.hash.slice(1))?.scrollIntoView();
  }
  const progress = one('.reading-progress');
  const back = one('.to-top');
  const tocLinks = all('[data-toc-desktop] [data-toc] a');
  let scheduled = false;
  function updateReading() {
    scheduled = false;
    if (back) back.hidden = scrollY < 540;
    if (!prose) return;
    const rect = prose.getBoundingClientRect();
    const portion = (innerHeight - rect.top) / Math.max(1, rect.height);
    if (progress) progress.style.transform = 'scaleX(' + Math.max(0, Math.min(1, portion)) + ')';
    const current = headings.filter(h => h.getBoundingClientRect().top <= 130).length - 1;
    tocLinks.forEach((link, i) => {
      if (i === Math.max(0, current)) link.setAttribute('aria-current', 'location');
      else link.removeAttribute('aria-current');
    });
  }
  updateReading();
  window.addEventListener('scroll', () => {
    if (!scheduled) { scheduled = true; requestAnimationFrame(updateReading); }
  }, { passive: true });
  window.addEventListener('resize', updateReading);

  const feed = one('[data-feed]');
  const density = one('.density-toggle');
  if (feed && density) {
    const controls = all('[data-density]', density);
    const setLayout = layout => {
      feed.dataset.layout = layout;
      controls.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.density === layout)));
    };
    setLayout(read('reader-layout') === 'list' ? 'list' : 'grid');
    density.hidden = false;
    controls.forEach(button => button.addEventListener('click', () => {
      setLayout(button.dataset.density);
      store('reader-layout', feed.dataset.layout);
    }));
  }
  const more = one('[data-load-more]');
  let page = 1;
  if (feed && more) {
    const status = one('[data-feed-status]');
    more.addEventListener('click', async () => {
      if (more.disabled) return;
      more.disabled = true;
      more.textContent = '加载中…';
      status.textContent = '';
      try {
        const response = await fetch('/api/more-articles?page=' + (page + 1) + '&format=cards');
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (typeof data.cards !== 'string' || data.page !== page + 1) throw new Error();
        const templates = document.createElement('template');
        templates.innerHTML = data.cards;
        const seen = new Set(all('[data-save-slug]').map(button => button.dataset.saveSlug));
        let added = 0;
        for (const item of all('article', templates.content)) {
          const slug = one('[data-save-slug]', item)?.dataset.saveSlug;
          if (!slug || seen.has(slug)) continue;
          seen.add(slug);
          feed.append(item);
          added++;
        }
        updateBookmarks();
        page++;
        more.hidden = !data.hasMore;
        status.textContent = data.hasMore ? '已加载 ' + added + ' 篇' : '已显示全部文章';
      } catch {
        status.textContent = '加载失败，请重试或打开归档。';
      } finally {
        more.disabled = false;
        more.textContent = '加载更多文章';
        rewritePreviewLinks();
      }
    });
  }

  // 预览中继续翻页或打开文章仍保留当前主题，不改动站点配置。
  function rewritePreviewLinks() {
    const preview = new URLSearchParams(location.search).get('preview_theme');
    if (!preview || !/^[a-z-]+$/.test(preview)) return;
    for (const link of all('a[href^="/"]')) {
      const url = new URL(link.href);
      if (url.origin !== location.origin || !/^\/(?:$|article\/|category\/|archive$|about$|search$|editorial-policy$|author\/)/.test(url.pathname)) continue;
      url.searchParams.set('preview_theme', preview);
      link.href = url.href;
    }
    all('form[action="/search"]').forEach(form => {
      if (one('[name="preview_theme"]', form)) return;
      const hidden = element('input');
      hidden.type = 'hidden';
      hidden.name = 'preview_theme';
      hidden.value = preview;
      form.append(hidden);
    });
  }
  rewritePreviewLinks();
})();
