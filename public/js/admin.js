// 后台异步表单共享提交状态，避免重复操作或刷新时丢失当前位置。
document.addEventListener('submit', async event => {
  const form = event.target.closest('form[data-async-form]');
  if (!form) return;
  event.preventDefault();
  if (form.getAttribute('aria-busy') === 'true') return;
  const button = event.submitter || form.querySelector('button[type="submit"],button:not([type])');
  const label = button?.textContent;
  let message = form.querySelector('[data-form-result]');
  if (!message) {
    message = document.createElement('span');
    message.dataset.formResult = '';
    message.setAttribute('role', 'status');
    form.append(message);
  }
  message.textContent = '';
  form.setAttribute('aria-busy', 'true');
  if (button) { button.disabled = true; button.textContent = '处理中…'; }
  try {
    const response = await fetch(form.action, {
      method: 'POST', body: new URLSearchParams(new FormData(form)),
      headers: { Accept: 'application/json' },
    });
    if (response.redirected) throw new Error('登录状态已过期，请重新登录。');
    const result = await response.json();
    if (!response.ok || result.error) throw new Error(result.error || '未完成操作');
    if (form.classList.contains('rate-form') && form.elements.clear?.checked) {
      form.querySelectorAll('input[type=number]').forEach(input => { input.value = ''; });
      form.elements.clear.checked = false;
    }
    message.className = 'form-result success';
    message.textContent = result.message || '已保存';
  } catch (error) {
    message.className = 'form-result error';
    message.textContent = error.message || '操作失败，请重试';
  } finally {
    form.removeAttribute('aria-busy');
    if (button) { button.disabled = false; button.textContent = label; }
  }
});

// Light/dark modes are independent from the public reading preference.
(() => {
  const root = document.documentElement;
  const mode = document.querySelector('[data-console-mode]');
  mode?.setAttribute('aria-pressed', String(root.dataset.theme === 'dark'));
  mode?.addEventListener('click', () => {
    root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
    mode.setAttribute('aria-pressed', String(root.dataset.theme === 'dark'));
    try { localStorage.setItem('console-mode', root.dataset.theme); } catch {}
  });
  document.querySelector('[data-show-password]')?.addEventListener('click', event => {
    const button = event.currentTarget;
    const input = document.getElementById('login-password');
    const reveal = input.type === 'password';
    input.type = reveal ? 'text' : 'password';
    button.setAttribute('aria-pressed', String(reveal));
    button.setAttribute('aria-label', reveal ? '隐藏密码' : '显示密码');
  });

  const drawer = document.querySelector('#console-nav');
  if (!drawer) return;
  const menu = document.querySelector('[aria-controls="console-nav"]');
  const mask = document.querySelector('.nav-mask');
  const bar = document.querySelector('.console-bar');
  const main = document.querySelector('.admin-main');
  const narrow = window.matchMedia('(max-width:960px)');
  function setDrawer(open, restoreFocus = false) {
    document.body.classList.toggle('nav-open', open);
    menu.setAttribute('aria-expanded', String(open));
    mask.hidden = !open;
    main.inert = open;
    bar.inert = open;
    drawer.inert = narrow.matches && !open;
    if (open) drawer.querySelector('[data-close-nav]').focus();
    else if (restoreFocus) menu.focus();
  }
  setDrawer(false);
  menu.addEventListener('click', () => setDrawer(true));
  document.querySelectorAll('[data-close-nav]').forEach(button => {
    button.addEventListener('click', () => setDrawer(false, true));
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && document.body.classList.contains('nav-open')) setDrawer(false, true);
  });
  narrow.addEventListener('change', () => setDrawer(false));

  const finder = document.querySelector('[data-finder]');
  if (finder) {
    const field = finder.querySelector('input');
    const links = [...finder.querySelectorAll('nav a')];
    const filter = () => {
      const words = field.value.toLowerCase().trim().split(/\s+/);
      for (const link of links) link.hidden = !words.every(word => link.textContent.toLowerCase().includes(word));
      finder.querySelector('[data-no-match]').hidden = links.some(link => !link.hidden);
    };
    const open = () => {
      if (document.body.classList.contains('nav-open')) setDrawer(false);
      field.value = '';
      filter();
      if (!finder.open) {
        if (typeof finder.showModal === 'function') finder.showModal();
        else finder.open = true;
      }
      field.focus();
    };
    document.querySelector('[data-open-finder]').addEventListener('click', open);
    const close = () => typeof finder.close === 'function' ? finder.close() : (finder.open = false);
    finder.querySelector('[data-close-finder]').addEventListener('click', close);
    field.addEventListener('input', filter);
    document.addEventListener('keydown', event => {
      if ((event.ctrlKey || event.metaKey) && event.key?.toLowerCase() === 'k' && !event.isComposing) {
        event.preventDefault();
        open();
      }
    });
    finder.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !finder.close) close();
      if (!['ArrowUp', 'ArrowDown'].includes(event.key) || event.isComposing) return;
      const options = [field, ...links.filter(link => !link.hidden)];
      const index = options.indexOf(document.activeElement);
      if (index < 0) return;
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      options[(index + step + options.length) % options.length].focus();
    });
    finder.addEventListener('click', event => {
      if (event.target !== finder) return;
      const bounds = finder.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right ||
          event.clientY < bounds.top || event.clientY > bounds.bottom) close();
    });
  }

  // Ensure that sortable tables and long log values never widen the page.
  function labelAndWrap(container) {
    for (const table of container.querySelectorAll('table.admin-table')) {
      const headers = [...(table.tHead?.rows[0]?.cells || [])];
      if (headers.length && (table.matches('.logs-table') || table.closest('.usage-page,.maintenance-page,.search-center'))) {
        for (const section of table.tBodies) {
          for (const row of section.rows) {
            [...row.cells].forEach((cell, i) => {
              if (cell.colSpan === 1) cell.dataset.column = headers[i]?.textContent.trim() || '';
            });
          }
        }
        table.classList.add('compact-records');
      }
      if (table.closest('.table-scroll')) continue;
      const wrap = document.createElement('div');
      wrap.className = 'table-scroll';
      table.before(wrap);
      wrap.append(table);
      if (wrap.scrollWidth > wrap.clientWidth) {
        wrap.tabIndex = 0;
        wrap.setAttribute('role', 'region');
        wrap.setAttribute('aria-label', '数据表，可横向滚动');
      }
    }
    container.querySelectorAll('.form-group').forEach((group, index) => {
      const label = group.querySelector('label');
      const control = group.querySelector('input:not([type=hidden]),textarea,select');
      if (!label || !control || label.htmlFor || label.contains(control)) return;
      if (!control.id) control.id = 'console-field-' + index;
      label.htmlFor = control.id;
    });
  }
  labelAndWrap(main);
  const editor = main.querySelector('[data-article-editor]');
  if (editor) {
    const text = editor.elements.content_md;
    const length = editor.querySelector('[data-length]');
    const polish = editor.querySelector('[data-polish]:not(:disabled)');
    const save = editor.querySelector('[data-editor-submit]');
    const status = editor.querySelector('[data-editor-result]');
    let edits = 0;
    const leave = event => { event.preventDefault(); event.returnValue = ''; };
    function setDirty(changed) {
      if (changed) window.addEventListener('beforeunload', leave);
      else window.removeEventListener('beforeunload', leave);
      if (polish) {
        polish.disabled = changed;
        editor.querySelector('[data-polish-hint]').textContent = changed ? '请先保存本次修改，再使用 AI 润色。' : '仅处理已保存的版本';
      }
      main.querySelectorAll('.revision-history button').forEach(item => { item.disabled = changed; });
    }
    function updateLength() {
      length.textContent = text.value.replace(/\s/g, '').length.toLocaleString('zh-CN') + ' 个非空字符';
    }
    updateLength();
    editor.addEventListener('input', () => {
      updateLength();
      edits++;
      setDirty(true);
      status.classList.remove('failed');
      status.textContent = '有未保存修改';
    });
    document.addEventListener('keydown', event => {
      if ((event.ctrlKey || event.metaKey) && event.key?.toLowerCase() === 's' && !event.isComposing && !finder?.open) {
        event.preventDefault();
        if (!save.disabled) editor.requestSubmit(save);
      }
    });
    editor.addEventListener('submit', async event => {
      if (event.submitter?.hasAttribute('data-polish')) return;
      event.preventDefault();
      if (save.disabled) return;
      const start = edits;
      const body = new URLSearchParams(new FormData(editor));
      save.disabled = true;
      save.setAttribute('aria-busy', 'true');
      status.textContent = '正在保存…';
      status.classList.remove('failed');
      try {
        const response = await fetch(editor.action, { method: 'POST', headers: { Accept: 'application/json' }, body });
        if (response.redirected) throw new Error('登录已过期，请先保留编辑内容再登录。');
        const result = await response.json();
        if (!response.ok || result.error) throw new Error(result.error || '保存失败');
        const isNew = !editor.elements.namedItem('id');
        for (const [name, value] of [['id', result.id], ['base_version', result.version]]) {
          let input = editor.elements.namedItem(name);
          if (!input) {
            input = document.createElement('input');
            input.type = 'hidden';
            input.name = name;
            editor.append(input);
          }
          input.value = value;
        }
        if (edits !== start) {
          status.textContent = '已保存上一稿，还有新的修改';
          return;
        }
        setDirty(false);
        editor.elements.slug.value = result.slug;
        editor.elements.category_id.value = result.category;
        status.textContent = '已保存';
        notify(result.message);
        if (isNew) { location.replace(result.editUrl); return; }
        try {
          const fresh = await fetch(result.editUrl);
          if (!fresh.ok || fresh.redirected || edits !== start) return;
          const next = new DOMParser().parseFromString(await fresh.text(), 'text/html');
          if (edits !== start || next.querySelector('[name=base_version]')?.value !== result.version) return;
          for (const selector of ['.page-header-bar', '[data-editor-evidence]', '.revision-history']) {
            const original = main.querySelector(selector);
            const replacement = next.querySelector(selector);
            if (original && replacement) original.replaceWith(replacement);
            else if (original) original.remove();
            else if (replacement) editor.after(replacement);
          }
        } catch { status.textContent = '已保存，重新打开可查看最新历史。'; }
      } catch (error) {
        status.classList.add('failed');
        status.textContent = error.message || '保存失败，修改仍保留在编辑器。';
        notify(status.textContent, true);
      } finally {
        save.disabled = false;
        save.removeAttribute('aria-busy');
      }
    });
  }
  let noticeTimer;
  function notify(text, error = false) {
    const notice = document.querySelector('.console-notice');
    if (!notice) return;
    clearTimeout(noticeTimer);
    notice.textContent = text;
    notice.classList.toggle('error', error);
    notice.hidden = false;
    noticeTimer = setTimeout(() => { notice.hidden = true; }, error ? 6500 : 3200);
  }

  function selectSeries(name) {
    main.querySelectorAll('[data-series]').forEach(node => {
      node.setAttribute('aria-pressed', String(node.dataset.series === name));
    });
    main.querySelectorAll('[data-plot]').forEach(node => { node.hidden = node.dataset.plot !== name; });
  }

  function showSchedule(form, open) {
    const toggle = main.querySelector('[aria-controls="' + form.id + '"]');
    form.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    if (open) form.querySelector('select,input:not([type=hidden])').focus();
    else {
      form.reset();
      toggle.focus({ preventScroll: true });
    }
  }

  function applySchedules(page, doc, submitted) {
    const content = doc.querySelector('.schedules-page');
    if (!content) throw new Error('任务列表未更新，请刷新重试。');
    // 只收起已提交的编辑器，保留其他正在输入的表单。
    for (const editor of page.querySelectorAll('.schedule-editor:not([hidden])')) {
      if (editor === submitted) continue;
      const replacement = doc.getElementById(editor.id);
      if (!replacement) continue;
      replacement.replaceWith(editor);
      content.querySelector('[aria-controls="' + editor.id + '"]').setAttribute('aria-expanded', 'true');
    }
    content.querySelectorAll(':scope > .alert-success').forEach(node => node.remove());
    page.replaceWith(content);
    const focus = submitted.id
      ? content.querySelector('[aria-controls="' + submitted.id + '"]')
      : [...content.querySelectorAll('form')].find(item => item.action === submitted.action)?.querySelector('button');
    (focus || content.querySelector('[data-schedule-editor]'))?.focus({ preventScroll: true });
  }

  let loading = false;
  async function updateConsole(form, silent = false) {
    if (loading) return;
    const dashboard = main.querySelector('.dashboard-page');
    const schedules = main.querySelector('.schedules-page');
    const submitter = form?.querySelector('[type=submit],button:not([type])');
    const wasDisabled = submitter?.disabled;
    const payload = form ? new URLSearchParams(new FormData(form)) : null;
    loading = true;
    if (submitter) { submitter.disabled = true; submitter.setAttribute('aria-busy', 'true'); }
    try {
      const response = await fetch(form?.action || '/admin', payload ? { method:'POST', body:payload } : {});
      const url = new URL(response.url);
      if (url.pathname === '/admin/login') throw new Error('登录已过期，请重新登录。');
      if (!response.ok) throw new Error('请求未完成，请稍后重试。');
      const failure = url.searchParams.get('error');
      if (failure) throw new Error(failure);
      if (schedules && form && url.pathname === '/admin/schedules') {
        const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
        applySchedules(schedules, doc, form);
      }
      if (form?.elements.baidu_push_endpoint) {
        const endpoint = form.elements.baidu_push_endpoint;
        if (form.elements.clear_baidu_endpoint.checked) endpoint.placeholder = '粘贴百度站长平台提供的完整接口 URL';
        else if (endpoint.value.trim()) endpoint.placeholder = '已配置，留空保持不变';
        endpoint.value = '';
        form.elements.clear_baidu_endpoint.checked = false;
      }
      if (dashboard && url.pathname === '/admin') {
        const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
        const content = doc.querySelector('.dashboard-page');
        if (!content) throw new Error('页面未更新，请刷新重试。');
        if (silent && (document.hidden || main.contains(document.activeElement))) return;
        const series = dashboard.querySelector('[data-series][aria-pressed=true]')?.dataset.series;
        const open = [...dashboard.querySelectorAll('details[open]')].map(d => d.className);
        content.querySelectorAll('details').forEach(d => { if (open.includes(d.className)) d.open = true; });
        content.querySelectorAll(':scope > .alert-success').forEach(node => node.remove());
        dashboard.replaceWith(content);
        labelAndWrap(content);
        if (series) selectSeries(series);
        if (!silent) {
          const button = form
            ? [...content.querySelectorAll('form')].find(item => item.action === form.action)?.querySelector('button')
            : content.querySelector('[data-dashboard-refresh]');
          button?.focus({ preventScroll:true });
        }
      }
      if (!silent) {
        const message = url.searchParams.get('success');
        notify(message && message !== '1' ? message : form ? '已保存设置' : '状态已刷新');
      }
    } catch (error) {
      if (!silent) notify(error.message || '操作失败，请重试。', true);
    } finally {
      loading = false;
      if (submitter) {
        submitter.disabled = wasDisabled;
        submitter.removeAttribute('aria-busy');
      }
    }
  }
  main.addEventListener('click', event => {
    const editor = event.target.closest('[data-schedule-editor]');
    if (editor) {
      const form = document.getElementById(editor.getAttribute('aria-controls'));
      showSchedule(form, form.hidden);
    }
    if (event.target.closest('[data-cancel-schedule]')) showSchedule(event.target.closest('form'), false);
    const toggle = event.target.closest('[data-series]');
    if (toggle) selectSeries(toggle.dataset.series);
    if (event.target.closest('[data-dashboard-refresh]')) updateConsole();
  });
  main.addEventListener('submit', event => {
    const form = event.target.closest('form[data-dashboard-action],form.settings-section-form[action="/admin/settings"],.schedules-page form');
    if (!form || event.defaultPrevented) return;
    event.preventDefault();
    updateConsole(form);
  });
  if (main.querySelector('.dashboard-page')) {
    setInterval(() => {
      if (!document.hidden && !document.body.classList.contains('nav-open') && !main.contains(document.activeElement)) {
        updateConsole(null, true);
      }
    }, 45000);
  }
})();
