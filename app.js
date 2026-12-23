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
const PAGE_LENGTH = 100;
let worker;
let entries = [];
let matches = [];
let selected = new Set();
let locked = false;
let visible = PAGE_LENGTH;
let archiveNote = '';
let downloadUrl;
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
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button text-button';
    button.textContent = '提取';
    button.setAttribute('aria-label', '提取 ' + entry.path);
    button.disabled = locked;
    button.addEventListener('click', () => extract([entry.index]));
    row.append(button);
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
  for (const id of ['pick', 'example', 'change', 'search', 'more']) get(id).disabled = value;
  for (const control of list.querySelectorAll('input, button')) control.disabled = value;
  renderSelection();
}

function showContents(file, data) {
  entries = data.entries;
  matches = entries;
  selected = new Set();
  search.value = '';
  visible = PAGE_LENGTH;
  dropzone.hidden = true;
  contents.hidden = false;
  get('archive-name').textContent = file.name;
  get('archive-meta').textContent = data.format + ' · ' + formatBytes(file.size) + ' · ' + entries.length + ' 项';
  archiveNote = [
    data.encrypted && '跳过了 ' + data.encrypted + ' 个加密条目',
    data.skipped && '跳过了 ' + data.skipped + ' 个链接、重复路径或不安全条目'
  ].filter(Boolean).join('。');
  message(archiveNote ? archiveNote + '。' : '');
  renderFiles();
}

function showSave({ blob, name }) {
  const link = get('save-file');
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  downloadUrl = URL.createObjectURL(blob);
  shareFile = new File([blob], name, { type: blob.type || 'application/octet-stream' });
  link.href = downloadUrl;
  link.download = name;
  get('save-name').textContent = name + ' · ' + formatBytes(blob.size);
  get('share-file').hidden = !navigator.canShare?.({ files: [shareFile] });
  get('share-result').textContent = '';
  saveDialog.showModal();
}

function startFile(file) {
  if (!file) {
    setLocked(false);
    return;
  }
  worker?.terminate();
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
    if (data.kind === 'open') showContents(file, data);
    if (data.kind === 'error') message(data.message, true);
    if (data.kind === 'extract') {
      message(archiveNote ? archiveNote + '。' : '');
      showSave(data);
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
  message('解压组件无法启动。请使用现代浏览器，通过 HTTPS 或本机 localhost 打开应用。', true);
}

function extract(indexes) {
  if (locked || !worker || !indexes.length) return;
  setLocked(true);
  message('正在提取文件…');
  worker.postMessage({ action: 'extract', indexes });
}

for (const id of ['pick', 'change']) get(id).addEventListener('click', () => fileInput.click());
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
  const query = search.value.trim().normalize('NFC').toLowerCase();
  matches = entries.filter(entry => entry.path.normalize('NFC').toLowerCase().includes(query));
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
install.hidden = isInstalled();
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

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('./sw.js').then(() => navigator.serviceWorker.ready).then(() => {
    get('offline-note').textContent = '离线资源已就绪，断网后也能解压。';
  }).catch(() => {
    get('offline-note').textContent = '当前浏览器未能缓存离线资源。';
  });
} else {
  get('offline-note').textContent = '通过 HTTPS 打开应用即可缓存离线资源。';
}
