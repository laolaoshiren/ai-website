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
