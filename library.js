import {
  archiveReader, createFolder, exportFile, extensionStart, importFile, listItems, mediaUrl, readFile, removeItem,
  extractNative, receiveShared, renameItem, saveFolder, transferItems, removeItems
} from './library-store.js';
import { canOpenWith, isNative, isNativeAndroid, openWith, shareNative, webShareFile } from './save.js';
import { previewType } from './preview.js';
import { checkMemory, isMemoryError, memoryError, memoryMessage, watchMemory } from './memory.js';
import { archiveExtension, archiveInput, archivePlan, archiveSignature, archiveTypo, headerLength, maxInput, volumeKey } from './formats.js';
import { showDiagnosis } from './diagnostics.js';

const get = id => document.getElementById(id);
const pageSize = 100;
const collator = new Intl.Collator('zh-CN', { numeric: true });

// Lock the direction after the initial touch jitter. A vertical scroll or a
// rightward drag must never turn into a back gesture later in the same touch.
export function trackBackSwipe(x, y, width) {
  const threshold = Math.min(96, Math.max(60, width * .18));
  let dragging = false;
  return (clientX, clientY) => {
    const left = x - clientX, vertical = Math.abs(y - clientY);
    if (!dragging && Math.hypot(left, vertical) < 12) return 0;
    if (left < 0 || left < vertical * 1.6) return null;
    dragging = true;
    return Math.min(1, left / threshold);
  };
}

// A release can synthesize a click on a row that replaced the original one.
// A fresh press is always a deliberate tap.
function suppressTouchClick() {
  const suppress = click => {
    if (!click.detail) return;
    click.preventDefault();
    click.stopPropagation();
  };
  document.addEventListener('click', suppress, { capture: true, once: true });
  document.addEventListener('pointerdown', () => document.removeEventListener('click', suppress, true),
    { capture: true, once: true });
}

function bindSwipeBack(screen, back, enabled) {
  const hint = get('swipe-back');
  let swipe;
  function cancel() {
    swipe = null;
    hint.hidden = true;
  }
  screen.addEventListener('pointerdown', event => {
    cancel();
    if (event.pointerType !== 'touch' || !event.isPrimary || !enabled() ||
        event.target.closest('input, .filter, .folder-header, #folder-footer, #batch-actions')) return;
    swipe = { id: event.pointerId, progress: trackBackSwipe(event.clientX, event.clientY, screen.clientWidth) };
    hint.style.top = event.clientY + 'px';
  });
  screen.addEventListener('pointermove', event => {
    if (swipe?.id !== event.pointerId) return;
    const progress = swipe.progress(event.clientX, event.clientY);
    if (progress === null || !enabled()) return cancel();
    hint.hidden = !progress;
    hint.classList.toggle('ready', progress === 1);
    hint.style.setProperty('--pull', progress);
  });
  screen.addEventListener('pointerup', event => {
    if (swipe?.id !== event.pointerId) return;
    const progress = swipe.progress(event.clientX, event.clientY);
    const dragged = !hint.hidden;
    cancel();
    if (!enabled()) return;
    if (progress === 1) back.click();
    if (dragged || progress === 1) suppressTouchClick();
  });
  screen.addEventListener('pointercancel', cancel);
  window.addEventListener('blur', cancel);
  return cancel;
}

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

function errorText(error, fallback = '无法访问本机存储，请检查可用空间和浏览器的网站数据设置。') {
  if (error.name === 'QuotaExceededError' || /no space|disk full|out of space/i.test(error.message)) return '本机存储空间不足，请先释放空间。';
  if (isMemoryError(error)) return memoryMessage;
  if (error.name === 'ConstraintError') return '已有同名文件或文件夹，请使用其他名称。';
  if (error instanceof Error && /[\u3400-\u9fff]/u.test(error.message)) return error.message;
  return fallback;
}

function failureStage(error, stage) {
  const text = errorText(error);
  if (isMemoryError(error)) return '内存不足';
  if (/存储空间不足|空间不足/.test(text)) return '存储空间不足';
  if (/写入|保存文件/.test(text)) return '写入文件失败';
  if (/多个密码/.test(text)) return '部分文件密码验证失败';
  if (/加密方式|加密标记/.test(text)) return '加密方式无法识别';
  if (/文件校验/.test(text)) return '文件校验失败';
  if (/结束记录|包尾/.test(text)) return '读取包尾失败';
  if (/文件头|压缩包目录/.test(text)) return '读取文件头或目录失败';
  if (/压缩方法|暂不支持/.test(text)) return '格式或算法不支持';
  if (/超过|上限/.test(text)) return '超出安全限制';
  return stage;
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
  const diagnose = get('folder-diagnose');
  const folderOpenWith = get('folder-open-with');
  const passwordOpenWith = get('password-open-with');
  const passwordDiagnosis = get('password-diagnose');
  const attempts = new Map();
  const inspect = item => showDiagnosis(item, items, attempts.get(item.id), formatBytes, archiveReader);
  const dialog = get('item-dialog');
  const parents = [];
  const recognized = new Set();
  const selected = new Set();
  const extractable = new Set();
  let selecting = false;
  let matches = [];
  let current = null;
  let items = [];
  let visible = pageSize;
  let watcher;
  let busy = false;
  let incoming;
  const cancelSwipe = bindSwipeBack(screen, back, () =>
    !screen.hidden && !busy && !selecting && !document.querySelector('dialog[open]'));

  function message(text = '', error = false) {
    status.textContent = text;
    status.classList.toggle('error', error);
    rename.hidden = true;
    rename.onclick = null;
    diagnose.hidden = true;
    diagnose.onclick = null;
    folderOpenWith.hidden = true;
    folderOpenWith.onclick = null;
  }

  function archiveError(item, text) {
    message(text, true);
    diagnose.hidden = false;
    diagnose.onclick = () => inspect(item);
    folderOpenWith.hidden = !canOpenWith();
    folderOpenWith.onclick = () => run(() => openElsewhere(item, text));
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
    cancelSwipe();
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
    if (selecting) setSelection(false);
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

  function chooseDestination(entries, copy) {
    const excluded = new Set(entries.map(item => item.id));
    const picker = get('destination-dialog');
    const up = get('destination-up');
    const folders = get('destination-list');
    const tip = get('destination-tip');
    const submit = get('destination-submit');
    const create = get('destination-new');
    const trail = [...parents.map(state => state.current), current];
    const verb = copy ? '复制' : '移动';
    get('destination-title').textContent = verb + (entries.length > 1 ? ' ' + entries.length + ' 项' : '') + '到';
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
        const choices = records.filter(record => record.directory && !excluded.has(record.id))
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
        submit.disabled = !copy && entries[0].parent === (destination?.path ?? '');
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
        const results = await transferItems(entries, destination, copy);
        picker.close();
        parents.length = 0;
        for (const folder of trail.slice(0, -1)) parents.push({ current: folder });
        current = destination;
        const what = results.length === 1 ? '「' + results[0].name + '」' : ' ' + results.length + ' 项';
        await reveal(results[0], '已' + verb + what + '到当前文件夹');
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

  const fileOrder = (a, b) => b.created - a.created || collator.compare(a.name, b.name);

  async function previewVideo(item, file) {
    // Keep the queue in the same order as the folder. Never preload sibling files.
    const videos = items.filter(entry => !entry.directory && !recognized.has(entry.id)
      && previewType(entry.name)?.[0] === 'video' && (entry.media || !isNative || entry.size <= maxInput))
      .sort(fileOrder);
    if (isNative && window.Capacitor.Plugins.KaibaoFiles?.playVideo) {
      const { playNativeVideo } = await import('./native-video.js');
      return playNativeVideo(window.Capacitor.Plugins.KaibaoFiles, videos, item.id);
    }
    const playlist = videos.map(entry => ({
      id: entry.id, name: entry.name,
      async load() {
        const mime = previewType(entry.name)[1];
        if (entry.media) return { mime, blob: await exportFile(entry), url: await mediaUrl(entry) };
        return { mime, blob: await readFile(entry) };
      }
    }));
    const active = playlist.find(entry => entry.id === item.id);
    if (!active) return preview({ blob: file, name: item.name });
    const source = file && !item.media ? { blob: file } : await active.load();
    return preview({ ...source, name: item.name, id: item.id, playlist });
  }

  async function openItem(item, archive, folder) {
    if (item.directory) return enter(item);
    if (folder) return locateFolder(folder);
    if (archive) return extractToFolder(item);
    const header = await readFile(item, undefined, headerLength);
    if (await hasArchiveHeader(header, item.name)) return extractToFolder(item);
    const [kind] = previewType(item.name) ?? [];
    if (kind === 'video' && (item.media || header.size === item.size || item.size <= maxInput)) {
      return previewVideo(item, !item.media && header.size === item.size ? header : undefined);
    }
    if (item.media && kind === 'audio') {
      return preview({ blob: await exportFile(item), name: item.name, url: await mediaUrl(item) });
    }
    if (kind && (header.size === item.size || item.size <= maxInput)) {
      const blob = header.size === item.size ? header : await readFile(item);
      return preview({ blob, name: item.name });
    }
    return save({ blob: await exportFile(item), name: item.name });
  }

  async function extractToFolder(item, batch = '') {
    const controller = new AbortController();
    const { signal } = controller;
    let stage = '检查文件或分卷失败', engine;
    const remember = (stage, failed = true) => {
      attempts.delete(item.id);
      attempts.set(item.id, { stage, engine, failed });
      if (attempts.size > 64) attempts.delete(attempts.keys().next().value);
    };
    let external = false;
    const promptUser = (target, data) => {
      if (data.retry) remember(data.ambiguous ? '密码或文件头校验失败' : '密码验证未通过');
      passwordDiagnosis.hidden = !data.retry;
      passwordDiagnosis.onclick = () => inspect(item);
      passwordOpenWith.hidden = Boolean(batch) || !canOpenWith();
      passwordOpenWith.onclick = () => {
        // Close without submitting the input. Finish cancelling the decoder
        // before handing the stored file to the system picker.
        external = true;
        get('password-dialog').close();
      };
      askPassword(target, data);
    };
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
    const progress = (done, total, stage) => {
      if (signal.aborted) return;
      title.textContent = stage || (done || total ? '正在解压' : '正在读取压缩包…');
      detail.textContent = total ? formatBytes(done) + ' / ' + formatBytes(total) : done ? '已处理 ' + formatBytes(done) : '正在检查文件和存储空间';
      if (total) bar.value = Math.min(100, done / total * 100);
      else bar.removeAttribute('value');
      percent.textContent = total ? Math.floor(bar.value) + '%' : '';
    };
    const saving = () => {
      stage = '保存文件失败';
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
      if (isNative || batch) {
        cancel.disabled = false;
        cancel.onclick = stop;
        dialog.oncancel = event => { event.preventDefault(); stop(); };
        get('extract-name').textContent = batch + plan.source.name;
        progress(0, 0);
        dialog.showModal();
      }
      if (isNative) {
        const prompt = data => new Promise(resolve => promptUser({ postMessage: answer => resolve(answer.value) }, data));
        result = await extractNative(plan, items, signal, prompt, progress, saving, name => {
          engine = name;
          stage = '解码或校验失败';
        });
        if (result === null) return external ? openElsewhere(item) : batch ? null : message('已取消解压');
        output = result?.output;
      }
      if (!output) {
        if (dialog.open && !batch) dialog.close();
        const input = await archiveInput(item, items, entry => readFile(entry, signal), signal);
        if (signal.aborted) throw signal.reason;
        message('正在解压…');
        if (batch) {
          title.textContent = '正在解压';
          detail.textContent = '正在读取压缩包…';
        }
        engine = '网页解压';
        stage = '解码或校验失败';
        result = await unpack(input, promptUser, (done, total) => {
          if (!batch) return message('正在解压 ' + done + ' / ' + total + ' 项…');
          bar.value = 100 * done / total;
          detail.textContent = done + ' / ' + total + ' 项';
          percent.textContent = Math.floor(bar.value) + '%';
        }, signal);
        if (!result) return external ? openElsewhere(item) : batch ? null : message('已取消解压');
        checkMemory();
        if (batch) saving();
        stage = '保存文件失败';
        message('正在保存到本机…');
        output = await saveFolder(input.source, items, result.files, signal);
      }
    } catch (error) {
      if (get('password-dialog').open) get('password-dialog').close();
      if (signal.aborted && !isMemoryError(signal.reason)) return batch ? null : message('已取消解压');
      remember(failureStage(signal.reason || error, stage));
      if (batch) throw signal.aborted ? memoryError() : error;
      return archiveError(item, signal.aborted ? memoryMessage : errorText(error));
    } finally {
      unwatch();
      passwordDiagnosis.onclick = null;
      passwordOpenWith.onclick = null;
      passwordOpenWith.hidden = true;
      if (dialog.open) dialog.close();
      cancel.onclick = dialog.oncancel = null;
    }
    remember('已完成', false);
    const skipped = result.skipped + result.encrypted;
    const notices = [];
    if (result.notice) notices.push(result.notice);
    if (result.format === '分卷合并') notices.push('无法自动确认末卷是否齐全，请核对文件大小');
    if (skipped) notices.push('已跳过 ' + skipped + ' 个加密或无效条目');
    items = await listItems(current);
    if (batch) return { output, notices };
    locateFolder(output, notices);
  }

  async function openElsewhere(item, previousError) {
    message('正在准备「' + item.name + '」…');
    try {
      await openWith({ blob: await exportFile(item), name: item.name });
    } catch (error) {
      if (error.name !== 'AbortError' && error.message !== 'Share canceled') {
        const text = errorText(error, '无法转交文件，请尝试「分享」或「保存到设备」。');
        if (previousError) archiveError(item, text);
        else message(text, true);
        return;
      }
    }
    if (previousError) archiveError(item, previousError);
    else message();
  }

  async function shareFiles(entries) {
    message('正在准备分享 ' + entries.length + ' 个文件…');
    try {
      if (isNative) {
        // Share the stored originals by reference, including encrypted archives.
        await shareNative(entries.map(item => ({ name: item.name, blob: exportFile(item) })));
      } else {
        const [item] = entries;
        const blob = await exportFile(item);
        const file = webShareFile(blob, item.name);
        if (!file) {
          message();
          return save({ blob, name: item.name });
        }
        await navigator.share({ files: [file] });
      }
      if (selecting) cancelSelection();
      else message();
    } catch (error) {
      if (error.name === 'AbortError' || error.message === 'Share canceled') return message();
      message(errorText(error, '分享未完成，请重试或选择「保存到设备」后再发送。'), true);
    }
  }

  function options(item, archive) {
    get('item-title').textContent = item.name;
    const action = (id, handler) => {
      get(id).onclick = () => {
        dialog.close();
        run(handler);
      };
    };
    get('item-save').hidden = item.directory;
    get('item-open-with').hidden = item.directory || !canOpenWith();
    get('item-share').hidden = item.directory || (!isNative && !(navigator.share && navigator.canShare));
    get('item-diagnose').hidden = !archive && !attempts.has(item.id);
    action('item-diagnose', () => inspect(item));
    action('item-rename', () => editName(current, item, reveal));
    action('item-copy', () => chooseDestination([item], true));
    action('item-move', () => chooseDestination([item], false));
    action('item-share', () => shareFiles([item]));
    action('item-open-with', () => openElsewhere(item));
    action('item-save', async () => save({ blob: await exportFile(item), name: item.name }));
    action('item-remove', async () => {
      const warning = item.directory ? '文件夹里的所有内容也会移除。' : '设备上的原文件不受影响。';
      if (!window.confirm('从开包移除「' + item.name + '」？' + warning)) return;
      await removeItem(item);
      show(view(), await listItems(current));
    });
    dialog.showModal();
  }

  function setSelection(enabled, first) {
    selecting = enabled;
    selected.clear();
    if (first) selected.add(first.id);
    screen.classList.toggle('selecting', enabled);
    get('browse-header').hidden = enabled;
    get('selection-header').hidden = !enabled;
    get('select-files').hidden = enabled;
    get('batch-actions').hidden = !enabled;
    if (!enabled && incoming) queueMicrotask(drain);
  }

  const chosen = () => matches.filter(item => selected.has(item.id));

  function updateSelection() {
    const count = selected.size;
    get('selection-count').textContent = count ? '已选 ' + count + ' 项' : '请选择项目';
    get('select-all').textContent = count && count === matches.length ? '取消全选' : '全选';
    get('select-all').disabled = !matches.length;
    for (const id of ['batch-copy', 'batch-move', 'batch-remove']) get(id).disabled = !count;
    get('batch-save').hidden = !isNative;
    get('batch-save').disabled = !count || matches.some(item => selected.has(item.id) && item.directory);
    get('batch-extract').disabled = !count || ![...selected].some(id => extractable.has(id));
  }

  function startSelection(first) {
    if (busy || selecting) return;
    cancelSwipe();
    message();
    setSelection(true, first);
    render();
    if (first) get('row-' + first.id)?.scrollIntoView({ block: 'nearest' });
  }

  function cancelSelection() {
    message();
    setSelection(false);
    render();
    fitPath();
  }

  function longPress(button, item) {
    let timer;
    button.onpointerdown = event => {
      if (!event.isPrimary || event.button !== 0) return;
      const { clientX, clientY } = event;
      timer = setTimeout(() => {
        if (!button.isConnected || document.querySelector('dialog[open]')) return;
        if (event.pointerType === 'touch') suppressTouchClick();
        startSelection(item);
      }, 480);
      button.onpointermove = move => {
        if (Math.hypot(move.clientX - clientX, move.clientY - clientY) > 10) clearTimeout(timer);
      };
    };
    button.onpointerup = button.onpointercancel = button.onpointerleave = () => clearTimeout(timer);
    button.oncontextmenu = event => event.preventDefault();
  }

  get('select-files').onclick = () => startSelection();
  get('select-cancel').onclick = cancelSelection;
  get('select-all').onclick = () => {
    const all = selected.size === matches.length;
    selected.clear();
    if (!all) for (const item of matches) selected.add(item.id);
    render();
  };
  get('batch-copy').onclick = () => chooseDestination(chosen(), true);
  get('batch-move').onclick = () => chooseDestination(chosen(), false);
  get('batch-save').onclick = () => run(() => shareFiles(chosen()));
  get('batch-remove').onclick = () => {
    const entries = chosen();
    const folders = entries.filter(item => item.directory).length;
    const confirm = get('remove-dialog');
    get('remove-title').textContent = '从开包移除 ' + entries.length + ' 项？';
    get('remove-warning').textContent = (folders ? '所选 ' + folders + ' 个文件夹内的全部内容也会移除。' : '') +
      '此操作无法撤销，不影响网盘或设备上的原文件。';
    get('remove-cancel').onclick = () => confirm.close();
    confirm.returnValue = '';
    confirm.onclose = () => {
      if (confirm.returnValue !== 'remove') return;
      run(async () => {
        message('正在移除…');
        await removeItems(entries);
        show(view(), await listItems(current));
        message('已从开包移除 ' + entries.length + ' 项');
      });
    };
    confirm.showModal();
  };

  get('batch-extract').onclick = () => run(async () => {
    const queue = new Map();
    let skipped = 0;
    for (const item of chosen()) {
      if (!extractable.has(item.id)) { skipped++; continue; }
      queue.set(volumeKey(item.name) || item.id, item);
    }
    const state = view();
    setSelection(false);
    render();
    let done = 0, failed = 0, index = 0, cancelled = false;
    let first, warning = '', notice = '';
    for (const item of queue.values()) {
      const label = ++index + ' / ' + queue.size + ' · ';
      try {
        const result = await extractToFolder(item, label);
        if (!result) { cancelled = true; break; }
        done++;
        first ??= result.output;
        if (result.notices.length) notice ||= item.name + '：' + result.notices.join('。');
      } catch (error) {
        failed++;
        const reason = errorText(error);
        const stop = reason === memoryMessage || /空间不足|存储空间|写入失败/.test(reason);
        if (!warning || stop) warning = item.name + '：' + reason;
        if (stop) break;
      }
    }
    show({ ...state, query: first ? '' : state.query, reveal: first?.id }, items);
    if (first) get('row-' + first.id)?.scrollIntoView({ block: 'nearest' });
    const summary = ['已解压 ' + done + ' 个包'];
    if (skipped) summary.push('跳过 ' + skipped + ' 项');
    if (failed) summary.push('失败 ' + failed + ' 个');
    if (cancelled) summary.push('已取消');
    if (queue.size > index) summary.push('未处理 ' + (queue.size - index) + ' 个');
    message([summary.join('，'), warning, notice].filter(Boolean).map(text => text.replace(/。$/, '')).join('。'), Boolean(failed));
  });

  function row(item, folder) {
    const li = document.createElement('li');
    li.id = 'row-' + item.id;
    li.className = 'file-row';
    const suggestion = !item.directory && !folder && archiveTypo(item.name);
    const archive = !item.directory && (folder || archiveExtension.test(item.name) || suggestion || recognized.has(item.id));
    const open = document.createElement(selecting ? 'label' : 'button');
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
    if (selecting) {
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = selected.has(item.id);
      li.classList.toggle('checked', check.checked);
      check.onchange = () => {
        if (check.checked) selected.add(item.id);
        else selected.delete(item.id);
        li.classList.toggle('checked', check.checked);
        updateSelection();
      };
      open.prepend(check);
      li.append(open);
      return li;
    }
    longPress(open, item);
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
    more.onclick = () => options(item, archive);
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
      .sort(fileOrder)
      .flatMap(item => folders.has(item.id) ? [item, folders.get(item.id)] : [item]);
    matches = ordered.filter(item => item.name.normalize('NFC').toLowerCase().includes(query));
    get('select-files').disabled = !matches.length;
    const outputFor = item => folders.get(item.id) ?? (item.directory ? null : volumeFolders.get(volumeKey(item.name)));
    if (selecting) {
      extractable.clear();
      const ids = new Set();
      for (const item of matches) {
        ids.add(item.id);
        if (!item.directory && !outputFor(item) &&
            (archiveExtension.test(item.name) || archiveTypo(item.name) || recognized.has(item.id))) {
          extractable.add(item.id);
        }
      }
      for (const id of selected) if (!ids.has(id)) selected.delete(id);
      updateSelection();
    }
    if (reveal) visible = Math.max(visible, matches.findIndex(item => item.id === reveal) + 1);
    list.replaceChildren(...matches.slice(0, visible).map(item => row(item, outputFor(item))));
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
    cancelSwipe();
    if (selecting) {
      cancelSelection();
      watchBack();
      return;
    }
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
  function pick() {
    if (busy) return;
    if (!isNativeAndroid) return get('file').click();
    return library.open(null);
  }
  get('import-file').onclick = pick;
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
    if (!incoming || busy || selecting || document.querySelector('dialog[open]')) return;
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

  const library = {
    pick,
    receive({ batches = [], count = 0, failed = '' }) {
      if (!batches.length && !count && !failed) return;
      // The native inbox is a snapshot of all unacknowledged batches.
      incoming = { batches, count, failed: failed || incoming?.failed };
      return drain();
    },
    open(files = []) {
      return run(async () => {
        if (files === null) {
          ({ files } = await window.Capacitor.Plugins.KaibaoFiles.pickFiles());
          if (!files.length) return;
        }
        if (screen.hidden) {
          root();
          show({}, await listItems(null));
        }
        if (!files.length) return;
        message('正在导入…');
        const [file] = files;
        const item = await importFile(current, files);
        const picked = isNativeAndroid && file.uri;
        if (files.length === 1 && !archiveExtension.test(item.name) &&
            await hasArchiveHeader(picked ? await readFile(item, undefined, headerLength) : file, item.name)) {
          recognized.add(item.id);
        }
        show({ current, reveal: item.id }, await listItems(current));
        if (files.length > 1) return message('已导入 ' + files.length + ' 个文件，分卷齐全后点任意一卷解压。');
        if (recognized.has(item.id)) return message('检测到压缩包，点文件可按实际格式解压。');
        const suggestion = archiveTypo(item.name);
        if (suggestion) return message('文件后缀可能是 ' + suggestion + '，点文件可按内容尝试解压。');
        message(archiveExtension.test(item.name) ? '点包名或「解压」生成同层文件夹，再点文件夹进入。' : '已保存到当前文件夹');
        if (picked && previewType(item.name)) return openItem(item);
        if (previewType(item.name)?.[0] === 'video') return previewVideo(item, file);
        if (previewType(item.name)) return preview({ blob: file, name: item.name });
      });
    }
  };
  return library;
}
