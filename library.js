import {
  createFolder, exportFile, extensionStart, importFile, listItems, mediaUrl, readFile, removeItem,
  extractNative, receiveShared, renameItem, saveFolder, transferItem
} from './library-store.js';
import { isNativeIOS } from './save.js';
import { previewType } from './preview.js';
import { checkMemory, isMemoryError, memoryError, memoryMessage, watchMemory } from './memory.js';
import { archiveExtension, archiveInput, archivePlan, archiveSignature, archiveTypo, headerLength, maxInput, volumeKey } from './formats.js';

const get = id => document.getElementById(id);
const pageSize = 100;
const collator = new Intl.Collator('zh-CN', { numeric: true });

async function hasArchiveHeader(file, name) {
  const format = archiveSignature(new Uint8Array(await file.slice(0, headerLength).arrayBuffer()));
  // Keep the normal save action for ZIP-based documents and ebooks.
  if (format === 'ZIP' && /\.(?:doc[xm]|xls[xmb]|ppt[xm]|od[tps]|epub|pages|numbers|key)$/i.test(name)) return false;
  return Boolean(format);
}

function unpack({ file, parts, split, rawCandidate }, askPassword, progress, signal) {
  return new Promise((resolve, reject) => {
    checkMemory();
    const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    function finish(error, result) {
      signal.removeEventListener('abort', abort);
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      worker.terminate();
      if (error) reject(error);
      else resolve(result);
    }
    const abort = () => finish(signal.reason || memoryError());
    signal.addEventListener('abort', abort, { once: true });
    worker.onerror = worker.onmessageerror = event => finish(new Error(isMemoryError(event)
      ? memoryMessage : '解压任务意外中断，可能是内存不足或组件加载失败。请关闭其他应用后重试。'));
    worker.onmessage = ({ data }) => {
      if (data.kind === 'progress') return progress(data.done, data.total);
      if (data.kind === 'password') return askPassword(worker, data);
      if (data.kind === 'error') finish(new Error(data.message));
      else finish(null, data.kind === 'cancel' ? null : data);
    };
    try { worker.postMessage({ action: 'unpack', file, parts, split, rawCandidate }); }
    catch (error) { finish(error); }
  });
}

function errorText(error) {
  if (error.name === 'QuotaExceededError' || /no space|disk full|out of space/i.test(error.message)) return '本机存储空间不足，请先释放空间。';
  if (isMemoryError(error)) return memoryMessage;
  if (error.name === 'ConstraintError') return '已有同名文件或文件夹，请使用其他名称。';
  if (error instanceof Error && /[\u3400-\u9fff]/u.test(error.message)) return error.message;
  return '无法访问本机存储，请检查可用空间和浏览器的网站数据设置。';
}

function editName(parent, item, done, editSuffix = false) {
  const dialog = get('name-dialog');
  const input = get('name-input');
  const tip = get('name-tip');
  const name = item?.name ?? '新建文件夹';
  const end = item && !item.directory ? extensionStart(name) : name.length;
  get('name-title').textContent = item ? '重命名' : '新建文件夹';
  input.value = name;
  tip.textContent = '';
  input.oninput = () => {
    const changed = end < name.length && !input.value.trim().toLowerCase().endsWith(name.slice(end).toLowerCase());
    tip.textContent = changed ? '修改扩展名可能会影响文件的打开方式。' : '';
  };
  get('name-cancel').onclick = () => dialog.close();
  dialog.oncancel = event => { if (dialog.inert) event.preventDefault(); };
  get('name-form').onsubmit = async event => {
    event.preventDefault();
    if (dialog.inert) return;
    dialog.inert = true;
    try {
      const result = item ? await renameItem(item, input.value) : await createFolder(parent, input.value);
      dialog.close();
      done(result);
    } catch (error) {
      tip.textContent = errorText(error);
    } finally {
      dialog.inert = false;
      if (dialog.open) input.focus();
    }
  };
  dialog.showModal();
  if (editSuffix) input.setSelectionRange(end + 1, name.length);
  else input.setSelectionRange(0, end);
}

export function createLibrary({ formatBytes, preview, save, askPassword }) {
  const screen = get('library');
  const list = get('folder-files');
  const search = get('folder-search');
  const back = get('folder-back');
  const path = get('folder-path');
  const pathRoot = get('path-root');
  const pathMore = path.querySelector('.path-more');
  const folderName = get('folder-name');
  const pathDialog = get('path-dialog');
  const status = get('folder-status');
  const rename = get('folder-rename');
  const dialog = get('item-dialog');
  const parents = [];
  const recognized = new Set();
  let current = null;
  let items = [];
  let visible = pageSize;
  let watcher;
  let busy = false;
  let incoming;

  function message(text = '', error = false) {
    status.textContent = text;
    status.classList.toggle('error', error);
    rename.hidden = true;
    rename.onclick = null;
  }

  function archiveError(item, text) {
    message(text, true);
    if (text !== memoryMessage && archiveTypo(item.name)) {
      rename.hidden = false;
      rename.onclick = () => editName(current, item, reveal, true);
    }
  }

  function watchBack() {
    if (!window.CloseWatcher || watcher || screen.hidden) return;
    watcher = new CloseWatcher();
    watcher.addEventListener('close', () => {
      watcher = null;
      back.click();
    });
  }

  async function run(operation) {
    if (busy) return;
    busy = true;
    screen.inert = true;
    message();
    try {
      await operation();
    } catch (error) {
      message(errorText(error), true);
    } finally {
      busy = false;
      screen.inert = false;
      watchBack();
      if (incoming) queueMicrotask(drain);
    }
  }

  function view() {
    return { current, visible, query: search.value, scroll: screen.scrollTop };
  }

  function goToParent(index) {
    return run(async () => {
      const state = parents[index];
      const records = await listItems(state.current);
      parents.length = index;
      show(state, records);
    });
  }

  function pathEntry(folder, index) {
    const here = index === parents.length;
    const entry = document.createElement(here ? 'span' : 'button');
    const label = document.createElement('bdi');
    label.textContent = folder?.name ?? '我的文件';
    entry.append(label);
    if (here) {
      entry.setAttribute('aria-current', 'location');
    } else {
      entry.type = 'button';
      entry.onclick = () => {
        if (pathDialog.open) pathDialog.close();
        goToParent(index);
      };
    }
    return entry;
  }

  function showFullPath() {
    const list = get('path-list');
    list.replaceChildren(...parents.map((state, i) => pathEntry(state.current, i)), pathEntry(current, parents.length));
    pathDialog.showModal();
    pathDialog.scrollTop = 0;
  }

  function fitPath() {
    if (!current || !path.clientWidth) return;
    const ancestors = Array.from(path.children).slice(2, -1);
    // Keep the root and the closest ancestors that fit, including after rotation.
    path.classList.remove('compact-root');
    for (const entry of ancestors) entry.hidden = false;
    pathMore.hidden = true;
    const widths = ancestors.map(entry => entry.offsetWidth);
    let total = widths.reduce((sum, width) => sum + width, 0);
    const room = path.clientWidth - folderName.scrollWidth;
    if (total + pathRoot.offsetWidth <= room) return;
    path.classList.add('compact-root');
    if (total + pathRoot.offsetWidth <= room) return;
    pathMore.hidden = false;
    const available = room - pathRoot.offsetWidth - pathMore.offsetWidth;
    for (let i = 0; i < ancestors.length && total > available; i++) {
      ancestors[i].hidden = true;
      total -= widths[i];
    }
  }

  function renderPath() {
    pathRoot.hidden = !current;
    pathMore.hidden = true;
    folderName.textContent = current?.name ?? '我的文件';
    const ancestors = parents.slice(1).map((state, i) => pathEntry(state.current, i + 1));
    path.replaceChildren(pathRoot, pathMore, ...ancestors, folderName);
    fitPath();
  }

  pathRoot.onclick = () => goToParent(0);
  pathMore.onclick = showFullPath;
  new ResizeObserver(fitPath).observe(path);

  function show(state, records) {
    current = state.current ?? null;
    visible = state.visible ?? pageSize;
    search.value = state.query ?? '';
    items = records;
    renderPath();
    back.setAttribute('aria-label', current ? '返回上一层' : '返回首页');
    render(state.reveal);
    screen.scrollTop = state.scroll ?? 0;
  }

  async function enter(folder) {
    const records = await listItems(folder);
    parents.push(view());
    show({ current: folder }, records);
  }

  function reveal(item, notice = '') {
    return run(async () => {
      show({ current, reveal: item.id }, await listItems(current));
      message(notice);
      get('row-' + item.id)?.scrollIntoView({ block: 'nearest' });
    });
  }

  function chooseDestination(item, copy) {
    const picker = get('destination-dialog');
    const up = get('destination-up');
    const folders = get('destination-list');
    const tip = get('destination-tip');
    const submit = get('destination-submit');
    const create = get('destination-new');
    const trail = [...parents.map(state => state.current), current];
    get('destination-title').textContent = copy ? '复制到' : '移动到';
    submit.textContent = copy ? '复制到这里' : '移动到这里';
    get('destination-cancel').onclick = () => picker.close();

    async function refresh() {
      const destination = trail.at(-1);
      up.disabled = trail.length === 1;
      get('destination-path').textContent = trail.map(folder => folder?.name ?? '我的文件').join(' / ');
      folders.replaceChildren();
      submit.disabled = true;
      create.disabled = true;
      tip.textContent = '';
      try {
        const records = await listItems(destination);
        if (destination !== trail.at(-1) || submit.onclick !== transfer) return;
        const choices = records.filter(record => record.directory && record.id !== item.id)
          .sort((a, b) => collator.compare(a.name, b.name));
        for (const folder of choices) {
          const button = document.createElement('button');
          button.type = 'button';
          const icon = document.createElement('span');
          icon.className = 'file-icon folder-icon';
          button.append(icon, folder.name);
          button.onclick = () => {
            trail.push(folder);
            refresh();
          };
          folders.append(button);
        }
        folders.scrollTop = 0;
        create.disabled = false;
        submit.disabled = !copy && item.parent === (destination?.path ?? '');
        if (submit.disabled) tip.textContent = '请选择其他文件夹，或新建文件夹。';
        else if (!choices.length) tip.textContent = '这里没有其他子文件夹。';
      } catch (error) {
        tip.textContent = errorText(error);
      }
    }
    async function transfer() {
      const destination = trail.at(-1);
      picker.inert = true;
      tip.textContent = copy ? '正在复制…' : '正在移动…';
      try {
        const result = await transferItem(item, destination, copy);
        picker.close();
        parents.length = 0;
        for (const folder of trail.slice(0, -1)) parents.push({ current: folder });
        current = destination;
        await reveal(result, '已' + (copy ? '复制' : '移动') + '「' + result.name + '」到当前文件夹');
      } catch (error) {
        tip.textContent = errorText(error);
      } finally {
        picker.inert = false;
      }
    }
    submit.onclick = transfer;
    create.onclick = () => editName(trail.at(-1), null, folder => {
      // A newly created folder remains even if the transfer is cancelled.
      if (trail.at(-1) === current) {
        items.push(folder);
        render();
      }
      trail.push(folder);
      refresh();
    });
    up.onclick = () => {
      trail.pop();
      refresh();
    };
    picker.oncancel = event => { if (picker.inert) event.preventDefault(); };
    picker.showModal();
    refresh();
  }

  function locateFolder(folder, notices = []) {
    show({ current, scroll: screen.scrollTop, visible, reveal: folder.id }, items);
    message([...notices, '已解压到「' + folder.name + '」，点文件夹进入'].join('。'));
    const target = get('row-' + folder.id);
    target?.classList.add('located');
    target?.scrollIntoView({ block: 'nearest' });
  }

  async function openItem(item, archive, folder) {
    if (item.directory) return enter(item);
    if (folder) return locateFolder(folder);
    if (archive) return extractToFolder(item);
    const header = await readFile(item, undefined, headerLength);
    if (await hasArchiveHeader(header, item.name)) return extractToFolder(item);
    const [kind] = previewType(item.name) ?? [];
    if (item.media && (kind === 'audio' || kind === 'video')) {
      return preview({ blob: await exportFile(item), name: item.name, url: await mediaUrl(item) });
    }
    if (kind && (header.size === item.size || item.size <= maxInput)) {
      const blob = header.size === item.size ? header : await readFile(item);
      return preview({ blob, name: item.name });
    }
    return save({ blob: await exportFile(item), name: item.name });
  }

  async function extractToFolder(item) {
    const controller = new AbortController();
    const { signal } = controller;
    const unwatch = watchMemory(() => {
      controller.abort(memoryError());
      if (get('password-dialog').open) get('password-dialog').close();
    });
    const dialog = get('extract-dialog');
    const cancel = get('extract-cancel');
    const bar = get('extract-progress');
    const detail = get('extract-amount');
    const percent = get('extract-percent');
    const title = get('extract-title');
    const stop = () => {
      if (cancel.disabled) return;
      cancel.disabled = true;
      title.textContent = '正在取消…';
      controller.abort();
    };
    const progress = (done, total) => {
      if (signal.aborted) return;
      title.textContent = done || total ? '正在解压' : '正在读取压缩包…';
      detail.textContent = total ? formatBytes(done) + ' / ' + formatBytes(total) : done ? '已处理 ' + formatBytes(done) : '正在检查文件和存储空间';
      if (total) bar.value = Math.min(100, done / total * 100);
      else bar.removeAttribute('value');
      percent.textContent = total ? Math.floor(bar.value) + '%' : '';
    };
    const saving = () => {
      title.textContent = '正在保存到本机…';
      cancel.disabled = true;
      bar.value = 100;
      percent.textContent = '100%';
      detail.textContent = '正在更新文件列表';
    };
    let output, result;
    try {
      checkMemory();
      const plan = archivePlan(item, items);
      if (plan.source.depth > 8) throw new Error('已达到 8 层内层压缩包上限。可另存后重新导入。');
      if (isNativeIOS) {
        cancel.disabled = false;
        cancel.onclick = stop;
        dialog.oncancel = event => { event.preventDefault(); stop(); };
        get('extract-name').textContent = plan.source.name;
        progress(0, 0);
        dialog.showModal();
        const prompt = data => new Promise(resolve => askPassword({ postMessage: answer => resolve(answer.value) }, data));
        result = await extractNative(plan, items, signal, prompt, progress, saving);
        if (result === null) return message('已取消解压');
        output = result?.output;
      }
      if (!output) {
        if (dialog.open) dialog.close();
        const input = await archiveInput(item, items, entry => readFile(entry, signal), signal);
        if (signal.aborted) throw signal.reason;
        message('正在解压…');
        result = await unpack(input, askPassword, (done, total) => message('正在解压 ' + done + ' / ' + total + ' 项…'), signal);
        if (!result) return message('已取消解压');
        checkMemory();
        message('正在保存到本机…');
        output = await saveFolder(input.source, items, result.files, signal);
      }
    } catch (error) {
      if (get('password-dialog').open) get('password-dialog').close();
      if (signal.aborted && !isMemoryError(signal.reason)) return message('已取消解压');
      return archiveError(item, signal.aborted ? memoryMessage : errorText(error));
    } finally {
      unwatch();
      if (dialog.open) dialog.close();
      cancel.onclick = dialog.oncancel = null;
    }
    const skipped = result.skipped + result.encrypted;
    const notices = [];
    if (result.notice) notices.push(result.notice);
    if (result.format === '分卷合并') notices.push('无法自动确认末卷是否齐全，请核对文件大小');
    if (skipped) notices.push('已跳过 ' + skipped + ' 个加密或无效条目');
    items = await listItems(current);
    locateFolder(output, notices);
  }

  function options(item) {
    get('item-title').textContent = item.name;
    const action = (id, handler) => {
      get(id).onclick = () => {
        dialog.close();
        run(handler);
      };
    };
    get('item-save').hidden = item.directory;
    action('item-rename', () => editName(current, item, reveal));
    action('item-copy', () => chooseDestination(item, true));
    action('item-move', () => chooseDestination(item, false));
    action('item-save', async () => save({ blob: await exportFile(item), name: item.name }));
    action('item-remove', async () => {
      const warning = item.directory ? '文件夹里的所有内容也会移除。' : '设备上的原文件不受影响。';
      if (!window.confirm('从开包移除「' + item.name + '」？' + warning)) return;
      await removeItem(item);
      show(view(), await listItems(current));
    });
    dialog.showModal();
  }

  function row(item, folder) {
    const li = document.createElement('li');
    li.id = 'row-' + item.id;
    li.className = 'file-row';
    const suggestion = !item.directory && !folder && archiveTypo(item.name);
    const archive = !item.directory && (folder || archiveExtension.test(item.name) || suggestion || recognized.has(item.id));
    const open = document.createElement('button');
    open.className = 'item-name';
    const icon = document.createElement('span');
    icon.className = 'file-icon' + (item.directory ? ' folder-icon' : archive ? ' zip-icon' : '');
    const text = document.createElement('span');
    const name = document.createElement('bdi');
    name.className = 'file-name';
    name.textContent = item.name;
    const detail = document.createElement('span');
    detail.className = 'file-detail';
    detail.textContent = item.directory ? '文件夹' : formatBytes(item.size) + (folder ? ' · 已解压' : '');
    if (suggestion) detail.textContent += ' · 请检查后缀';
    text.append(name, detail);
    open.append(icon, text);
    open.onclick = () => run(() => openItem(item, archive, folder));
    li.append(open);
    if (archive && !folder) {
      const extract = document.createElement('button');
      extract.className = 'button subtle unpack';
      extract.textContent = '解压';
      extract.setAttribute('aria-label', '解压 ' + item.name);
      extract.onclick = open.onclick;
      li.append(extract);
    }
    const more = document.createElement('button');
    more.className = 'button text-button item-more';
    more.textContent = '···';
    more.setAttribute('aria-label', '更多操作 ' + item.name);
    more.onclick = () => options(item);
    li.append(more);
    return li;
  }

  function render(reveal) {
    const query = search.value.trim().normalize('NFC').toLowerCase();
    const folders = new Map(items.filter(item => item.source).map(item => [item.source, item]));
    const volumeFolders = new Map();
    for (const item of items) {
      if (!folders.has(item.id)) continue;
      const key = volumeKey(item.name);
      if (key) volumeFolders.set(key, folders.get(item.id));
    }
    const ids = new Set(items.map(item => item.id));
    // Keep an extracted folder next to its archive, even after reopening the app.
    const ordered = items.filter(item => !ids.has(item.source))
      .sort((a, b) => b.created - a.created || collator.compare(a.name, b.name))
      .flatMap(item => folders.has(item.id) ? [item, folders.get(item.id)] : [item]);
    const matches = ordered.filter(item => item.name.normalize('NFC').toLowerCase().includes(query));
    if (reveal) visible = Math.max(visible, matches.findIndex(item => item.id === reveal) + 1);
    list.replaceChildren(...matches.slice(0, visible).map(item => {
      const folder = folders.get(item.id) ?? (item.directory ? null : volumeFolders.get(volumeKey(item.name)));
      return row(item, folder);
    }));
    if (!matches.length) {
      const empty = document.createElement('li');
      empty.className = 'file-empty';
      empty.textContent = query ? '当前文件夹没有匹配项。' : '这里还没有文件，点右上角「导入」添加文件。';
      list.append(empty);
    }
    get('folder-more').hidden = matches.length <= visible;
  }

  back.onclick = () => {
    if (busy) return;
    if (parents.length) return goToParent(parents.length - 1);
    watcher?.destroy();
    watcher = null;
    screen.hidden = true;
    get('dropzone').hidden = false;
    get('dropzone').scrollTop = 0;
  };
  get('folder-more').onclick = () => {
    visible += pageSize;
    render();
  };
  get('import-file').onclick = () => get('file').click();
  get('new-folder').onclick = () => editName(current, null, reveal);
  search.oninput = () => {
    message();
    visible = pageSize;
    render();
  };
  search.onkeydown = event => { if (event.key === 'Enter') search.blur(); };

  function root() {
    get('dropzone').hidden = true;
    screen.hidden = false;
    parents.length = 0;
    show({}, []);
  }

  // Wait for an active extraction, password prompt or file operation to finish.
  function drain() {
    if (!incoming || busy || document.querySelector('dialog[open]')) return;
    const { batches, count, failed } = incoming;
    incoming = null;
    return run(async () => {
      root();
      message('正在接收分享的文件…');
      let total = count;
      try {
        for (const batch of batches) total += await receiveShared(batch);
      } finally {
        show({}, await listItems(null));
      }
      if (failed) return message(failed, true);
      if (total) message('已将 ' + total + ' 个分享的文件保存到「我的文件」。');
    });
  }
  document.addEventListener('close', () => queueMicrotask(drain), true);

  return {
    receive({ batches = [], count = 0, failed = '' }) {
      if (!batches.length && !count && !failed) return;
      // The native inbox is a snapshot of all unacknowledged batches.
      incoming = { batches, count, failed: failed || incoming?.failed };
      return drain();
    },
    open(files = []) {
      return run(async () => {
        if (screen.hidden) {
          root();
          show({}, await listItems(null));
        }
        if (!files.length) return;
        message('正在导入…');
        const [file] = files;
        const item = await importFile(current, files);
        if (files.length === 1 && !archiveExtension.test(item.name) && await hasArchiveHeader(file, item.name)) {
          recognized.add(item.id);
        }
        show({ current, reveal: item.id }, await listItems(current));
        if (files.length > 1) return message('已导入 ' + files.length + ' 个文件，分卷齐全后点任意一卷解压。');
        if (recognized.has(item.id)) return message('检测到压缩包，点文件可按实际格式解压。');
        const suggestion = archiveTypo(item.name);
        if (suggestion) return message('文件后缀可能是 ' + suggestion + '，点文件可按内容尝试解压。');
        message(archiveExtension.test(item.name) ? '点包名或「解压」生成同层文件夹，再点文件夹进入。' : '已保存到当前文件夹');
        if (previewType(item.name)) preview({ blob: file, name: item.name });
      });
    }
  };
}
