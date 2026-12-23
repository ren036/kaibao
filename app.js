import { createFilePreview, previewType } from './preview.js';
import { bindSaveLink, isNativeIOS } from './save.js';

const get = id => document.getElementById(id);
const fileInput = get('file');
const dropzone = get('dropzone');
const contents = get('contents');
const status = get('status');
const search = get('search');
const selectAll = get('select-all');
const list = get('files');
const exportButton = get('export');
const saveDialog = get('save-dialog');
const showPreview = createFilePreview(get('preview-dialog'));
const PAGE_LENGTH = 100;
const archiveExtension = /\.(?:dzip|zip|7z|rar|tar|gz|gzip|tgz)$/i;
const previousViews = [];
let worker;
let entries = [];
let matches = [];
let selected = new Set();
let locked = false;
let visible = PAGE_LENGTH;
let archiveNote = '';
let shareFile;

function formatBytes(size) {
  if (size < 1024) return size + ' B';
  const units = ['KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  const unit = Math.min(units.length, Math.floor(Math.log2(size) / 10));
  return (size / 1024 ** unit).toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + ' ' + units[unit - 1];
}

function message(text, error = false) {
  status.textContent = text;
  status.classList.toggle('error', error);
}

function renderSelection() {
  const pickedInResults = matches.filter(entry => selected.has(entry.index)).length;
  selectAll.checked = matches.length > 0 && pickedInResults === matches.length;
  selectAll.indeterminate = pickedInResults > 0 && pickedInResults < matches.length;
  selectAll.disabled = locked || !matches.length;
  exportButton.disabled = locked || !selected.size;
  const chosen = entries.filter(entry => selected.has(entry.index));
  const size = chosen.reduce((sum, entry) => sum + entry.size, 0);
  get('selected-count').textContent = chosen.length ? '已选 ' + chosen.length + ' 项 · ' + formatBytes(size) : '尚未选择文件';
  exportButton.textContent = chosen.length > 1 || chosen[0]?.directory ? '导出所选为 ZIP' : '导出所选';
}

function fileAction(text, entry, action) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'button text-button';
  button.textContent = text;
  button.setAttribute('aria-label', text + ' ' + entry.path);
  button.disabled = locked;
  button.addEventListener('click', action);
  return button;
}

function makeRow(entry) {
  const row = document.createElement('li');
  row.className = 'file-row';
  const label = document.createElement('label');
  const check = document.createElement('input');
  check.type = 'checkbox';
  check.checked = selected.has(entry.index);
  check.disabled = locked;
  check.addEventListener('change', () => {
    if (check.checked) selected.add(entry.index);
    else selected.delete(entry.index);
    renderSelection();
  });
  const icon = document.createElement('span');
  icon.className = 'file-icon' + (entry.directory ? ' folder-icon' : '');
  icon.setAttribute('aria-hidden', 'true');
  const text = document.createElement('span');
  const name = document.createElement('bdi');
  name.className = 'file-name';
  const parts = entry.path.split('/');
  name.textContent = parts.pop();
  const details = document.createElement('span');
  details.className = 'file-detail';
  details.textContent = [parts.join('/'), entry.directory ? '文件夹' : formatBytes(entry.size)].filter(Boolean).join(' · ');
  text.append(name, details);
  label.append(check, icon, text);
  row.append(label);
  if (!entry.directory) {
    const actions = document.createElement('div');
    actions.className = 'file-actions';
    if (archiveExtension.test(entry.path)) {
      const button = fileAction('打开内层', entry, () => requestWorker({ action: 'nested', index: entry.index }, '正在打开内层压缩包…'));
      button.classList.add('file-primary-action');
      button.id = 'inner-' + entry.index;
      actions.append(button);
    } else {
      const type = previewType(entry.path);
      if (type) {
        const action = ['video', 'audio'].includes(type[0]) ? '播放' : '预览';
        const button = fileAction(action, entry, () => requestWorker({ action: 'preview', index: entry.index }, '正在读取预览…'));
        button.classList.add('file-primary-action');
        actions.append(button);
      }
    }
    actions.append(fileAction('提取', entry, () => extract([entry.index])));
    row.append(actions);
  }
  return row;
}

function renderFiles() {
  const fragment = document.createDocumentFragment();
  for (const entry of matches.slice(0, visible)) fragment.append(makeRow(entry));
  if (!matches.length) {
    const empty = document.createElement('li');
    empty.className = 'file-empty';
    empty.textContent = entries.length ? '找不到匹配的文件。' : '这个压缩包里没有可提取的文件。';
    fragment.append(empty);
  }
  list.replaceChildren(fragment);
  get('result-count').textContent = matches.length + ' 项';
  get('more').hidden = matches.length <= visible;
  renderSelection();
}

function setLocked(value) {
  locked = value;
  for (const id of ['pick', 'example', 'change', 'search', 'more', 'back']) get(id).disabled = value;
  for (const control of list.querySelectorAll('input, button')) control.disabled = value;
  renderSelection();
}

function filterEntries() {
  const query = search.value.trim().normalize('NFC').toLowerCase();
  return query ? entries.filter(entry => entry.path.normalize('NFC').toLowerCase().includes(query)) : entries;
}

function showContents(data, view = {}) {
  entries = data.entries;
  selected = view.selected ?? new Set();
  search.value = view.query ?? '';
  matches = filterEntries();
  visible = view.visible ?? PAGE_LENGTH;
  dropzone.hidden = true;
  contents.hidden = false;
  get('back').hidden = data.depth === 0;
  get('archive-name').textContent = data.name;
  const metadata = [data.format, formatBytes(data.size), entries.length + ' 项'];
  if (data.depth) metadata.push('第 ' + (data.depth + 1) + ' 层');
  get('archive-meta').textContent = metadata.join(' · ');
  archiveNote = [
    data.encrypted && '跳过了 ' + data.encrypted + ' 个加密条目',
    data.skipped && '跳过了 ' + data.skipped + ' 个链接、重复路径或不安全条目'
  ].filter(Boolean).join('。');
  message(archiveNote ? archiveNote + '。' : '');
  renderFiles();
}

saveDialog.addEventListener('close', () => {
  if (saveDialog.open) return;
  const link = get('save-file');
  URL.revokeObjectURL(link.href);
  link.removeAttribute('href');
  link.onclick = null;
  shareFile = null;
});

function showSave({ blob, name }) {
  const link = get('save-file');
  link.href = URL.createObjectURL(blob);
  bindSaveLink(link, blob, name, get('share-result'));
  get('save-name').textContent = name + ' · ' + formatBytes(blob.size);
  if (!isNativeIOS) {
    shareFile = new File([blob], name, { type: blob.type || 'application/octet-stream' });
    get('share-file').hidden = !navigator.canShare?.({ files: [shareFile] });
  }
  get('share-result').textContent = '';
  saveDialog.showModal();
}

function startFile(file) {
  if (!file) {
    setLocked(false);
    return;
  }
  if (previewType(file.name)) {
    showPreview({ blob: file, name: file.name });
    return;
  }
  worker?.terminate();
  previousViews.length = 0;
  archiveNote = '';
  contents.hidden = true;
  dropzone.hidden = false;
  setLocked(true);
  message('正在读取压缩包…');
  try {
    worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  } catch {
    workerFailed();
    return;
  }
  worker.addEventListener('error', workerFailed);
  worker.addEventListener('message', ({ data }) => {
    if (data.kind === 'progress') {
      message('正在提取 ' + data.done + ' / ' + data.total + ' 项…');
      return;
    }
    setLocked(false);
    if (data.kind === 'open') {
      showContents(data);
    } else if (data.kind === 'nested') {
      previousViews.push({ selected, query: search.value, visible, opener: 'inner-' + data.parentIndex });
      showContents(data);
      get('archive-name').focus();
    } else if (data.kind === 'back') {
      const view = previousViews.pop();
      showContents(data, view);
      (get(view?.opener) ?? get('archive-name')).focus();
    } else if (data.kind === 'error') {
      message(data.message, true);
    } else if (data.kind === 'extract') {
      message(archiveNote ? archiveNote + '。' : '');
      showSave(data);
    } else if (data.kind === 'preview') {
      message(archiveNote ? archiveNote + '。' : '');
      showPreview(data);
    }
  });
  worker.postMessage({ action: 'open', file });
}

function workerFailed() {
  worker?.terminate();
  worker = null;
  setLocked(false);
  contents.hidden = true;
  dropzone.hidden = false;
  message(isNativeIOS ? '解压组件无法启动，请重新打开应用。' : '解压组件无法启动。请使用现代浏览器，通过 HTTPS 或本机 localhost 打开应用。', true);
}

function requestWorker(payload, loadingText) {
  if (locked || !worker) return;
  setLocked(true);
  message(loadingText);
  worker.postMessage(payload);
}

function extract(indexes) {
  if (indexes.length) requestWorker({ action: 'extract', indexes }, '正在提取文件…');
}

for (const id of ['pick', 'change']) get(id).addEventListener('click', () => fileInput.click());
get('back').addEventListener('click', () => requestWorker({ action: 'back' }, '正在返回上一层…'));
fileInput.addEventListener('change', () => {
  const [file] = fileInput.files;
  fileInput.value = '';
  if (!locked) startFile(file);
});
get('example').addEventListener('click', async () => {
  if (locked) return;
  setLocked(true);
  message('正在打开示例…');
  try {
    const response = await fetch('./assets/example.zip');
    if (!response.ok) throw new Error();
    startFile(new File([await response.blob()], '开包示例.zip', { type: 'application/zip' }));
  } catch {
    setLocked(false);
    message('暂时无法打开示例。你仍然可以选择设备上的压缩包。', true);
  }
});

for (const area of [dropzone, contents]) {
  area.addEventListener('dragover', event => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    if (locked) return;
    event.dataTransfer.dropEffect = 'copy';
    dropzone.classList.add('drag');
  });
  area.addEventListener('dragleave', event => {
    if (!area.contains(event.relatedTarget)) dropzone.classList.remove('drag');
  });
  area.addEventListener('drop', event => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    dropzone.classList.remove('drag');
    if (!locked) startFile(event.dataTransfer.files[0]);
  });
}
search.addEventListener('input', () => {
  matches = filterEntries();
  visible = PAGE_LENGTH;
  renderFiles();
});
selectAll.addEventListener('change', () => {
  for (const entry of matches) {
    if (selectAll.checked) selected.add(entry.index);
    else selected.delete(entry.index);
  }
  renderFiles();
});
get('more').addEventListener('click', () => {
  visible += PAGE_LENGTH;
  renderFiles();
});
exportButton.addEventListener('click', () => extract([...selected]));
get('share-file').addEventListener('click', async () => {
  try {
    await navigator.share({ files: [shareFile] });
  } catch (error) {
    if (error.name !== 'AbortError') get('share-result').textContent = '分享未能完成，可以点「保存文件」。';
  }
});

let installEvent;
const install = get('install');
const isInstalled = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
install.hidden = isNativeIOS || isInstalled();
window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  installEvent = event;
});
window.addEventListener('appinstalled', () => {
  install.hidden = true;
  installEvent = null;
});
install.addEventListener('click', async () => {
  if (installEvent) {
    const prompt = installEvent;
    installEvent = null;
    try {
      const { outcome } = await prompt.prompt();
      if (outcome === 'accepted') install.hidden = true;
      return;
    } catch { /* Show the browser's manual installation steps below. */ }
  }
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  get('install-copy').textContent = !window.isSecureContext
    ? '安装应用需要 HTTPS。通过 HTTPS 打开本站后，再从浏览器菜单安装。'
    : ios
      ? '在 Safari 中打开本页，点「分享」，再点「添加到主屏幕」。'
      : '打开浏览器菜单，选择「安装应用」或「添加到主屏幕」。';
  get('install-dialog').showModal();
});

if (isNativeIOS) {
  get('offline-note').textContent = '离线资源已内置，断网后也能解压。';
  import('./updates.js').then(({ startUpdates }) => startUpdates()).catch(() => {
    get('offline-note').textContent = '可离线使用。更新组件启动失败，请重新打开应用。';
  });
} else if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('./sw.js').then(() => navigator.serviceWorker.ready).then(() => {
    get('offline-note').textContent = '离线资源已就绪，断网后也能解压。';
  }).catch(() => {
    get('offline-note').textContent = '当前浏览器未能缓存离线资源。';
  });
} else {
  get('offline-note').textContent = '通过 HTTPS 打开应用即可缓存离线资源。';
}
