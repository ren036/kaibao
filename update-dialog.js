const get = id => document.getElementById(id);

export function createUpdateDialog(current, check) {
  const dialog = get('update-dialog');
  const action = get('update-action');
  const confirm = get('update-confirm');
  const later = get('update-later');
  const progress = get('update-progress');
  const notice = get('update-notice');
  const status = get('update-status');
  let revision = current;
  let pending = false;
  let collapsed = false;

  get('update-version').textContent = `网页资源 R${current}`;
  get('updates').hidden = false;

  function message(text) {
    status.textContent = text;
    status.hidden = !text;
  }

  function present() {
    if (!pending || document.hidden || dialog.open) return;
    if (document.querySelector('#library[inert], #pick:disabled, dialog[open]:not(#settings-dialog)')) return;
    pending = false;
    notice.hidden = true;
    dialog.showModal();
  }

  function reopen() {
    pending = true;
    present();
  }

  // Keep the prompt out of password, preview, import and extraction flows.
  const observer = new MutationObserver(present);
  observer.observe(get('library'), { attributes: true, attributeFilter: ['inert'] });
  observer.observe(get('pick'), { attributes: true, attributeFilter: ['disabled'] });
  document.addEventListener('visibilitychange', present);
  document.addEventListener('close', () => queueMicrotask(present), true);
  later.onclick = () => dialog.close();
  dialog.addEventListener('close', () => {
    collapsed = true;
    if (!dialog.open) notice.hidden = false;
  });
  action.onclick = () => revision > current ? reopen() : check();
  get('update-now').onclick = reopen;

  function show(next, { title, text, label, run, downloading = false }) {
    if (!Number.isSafeInteger(next) || next <= current || next < revision) return;
    if (next > revision) pending = true;
    revision = next;
    get('update-title').textContent = title;
    get('update-description').textContent = text;
    get('update-release').textContent = `开包 R${current} → R${revision}`;
    get('update-transfer').hidden = !downloading;
    confirm.hidden = !run;
    confirm.textContent = label || '立即更新';
    confirm.onclick = run || null;
    later.textContent = downloading ? '收起' : run ? '稍后再说' : '知道了';
    action.disabled = false;
    action.textContent = get('update-now').textContent = downloading ? '查看进度' : '查看更新';
    get('update-tip').textContent = `R${revision} · ${title}`;
    message(`R${revision} · ${text}`);
    if (downloading) {
      collapsed = false;
      updateProgress();
    }
    present();
  }

  function updateProgress(done, total, detail = '正在连接…') {
    const known = Number.isFinite(done) && total > 0;
    const value = known ? Math.max(0, Math.min(100, Math.floor(done / total * 100))) : null;
    if (known) progress.value = value;
    else progress.removeAttribute('value');
    const percent = known ? value + '%' : '';
    get('update-amount').textContent = detail;
    get('update-percent').textContent = percent;
    get('update-tip').textContent = `正在下载 R${revision} ${percent}`;
    message(`正在下载 R${revision} ${percent}`);
  }

  return { action, message, show, updateProgress, get canReload() { return dialog.open && !collapsed && !document.hidden; } };
}
