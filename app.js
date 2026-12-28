import { createFilePreview } from './preview.js';
import { bindSaveLink, isNative, isNativeAndroid, isNativeIOS, webShareFile } from './save.js';
import { createLibrary } from './library.js';

const get = id => document.getElementById(id);
const fileInput = get('file');
const dropzone = get('dropzone');
const status = get('status');
const saveDialog = get('save-dialog');
const showPreview = createFilePreview(get('preview-dialog'));
const library = createLibrary({ formatBytes, preview: showPreview, save: showSave, askPassword });
let locked = false;
let shareFile;

if (isNative) {
  if (window.Capacitor.Plugins.KaibaoFiles?.playVideo) {
    get('web-video-help').hidden = true;
    get('native-video-help').hidden = false;
    get('native-video-tips').textContent = isNativeIOS
      ? '左右滑动调进度，左侧上下滑调亮度，右侧上下滑调音量。长按临时 2 倍速，双指捏合切换画面填充方式，点全屏按钮切换横竖屏。'
      : '拖动进度条跳转，点设置调整倍速。点「铺满」或「适应」调整画面，点全屏按钮切换横竖屏。';
  }
  get('extract-limits').textContent = 'ZIP、常见 DZIP、RAR、7Z、TAR 等支持大文件分块解压。单次输出最多 32 GiB，需额外保留 128 MiB 可用空间。其他格式仍限输入 128 MiB、输出 192 MiB。';
}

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

function setLocked(value) {
  locked = value;
  for (const id of ['pick', 'example', 'my-files']) get(id).disabled = value;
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
  link.href = isNative ? '#' : URL.createObjectURL(blob);
  bindSaveLink(link, blob, name, get('share-result'));
  get('save-name').textContent = name + ' · ' + formatBytes(blob.size);
  if (!isNative) {
    shareFile = webShareFile(blob, name);
    get('share-file').hidden = !shareFile;
  }
  get('share-result').textContent = '';
  saveDialog.showModal();
}

function askPassword(target, { name, retry }) {
  const dialog = get('password-dialog');
  const input = get('password-input');
  get('password-cancel').onclick = () => dialog.close();
  get('password-name').textContent = name;
  get('password-error').hidden = !retry;
  input.value = '';
  input.type = 'password';
  get('show-password').checked = false;
  get('show-password').onchange = event => {
    input.type = event.target.checked ? 'text' : 'password';
  };
  dialog.onclose = () => {
    const value = dialog.returnValue === 'open' ? input.value : null;
    input.value = '';
    dialog.onclose = null;
    target.postMessage({ action: 'password', value });
  };
  dialog.returnValue = '';
  dialog.showModal();
}

function startFiles(files) {
  if (!files.length) return;
  setLocked(false);
  message('');
  library.open(files);
}

for (const id of ['settings', 'formats', 'help']) {
  get(id).addEventListener('click', () => get(id + '-dialog').showModal());
}
for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('click', event => {
    if (event.target !== dialog || dialog.inert || dialog.id === 'extract-dialog') return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
  });
}
get('my-files').addEventListener('click', () => library.open());
get('pick').addEventListener('click', library.pick);
fileInput.addEventListener('change', () => {
  const files = [...fileInput.files];
  fileInput.value = '';
  if (!locked) startFiles(files);
});
get('example').addEventListener('click', async () => {
  if (locked) return;
  setLocked(true);
  message('正在打开示例…');
  try {
    const response = await fetch('./assets/example.zip');
    if (!response.ok) throw new Error();
    startFiles([new File([await response.blob()], '开包示例.zip', { type: 'application/zip' })]);
  } catch {
    setLocked(false);
    message('暂时无法打开示例。你仍然可以选择设备上的压缩包。', true);
  }
});

for (const area of [dropzone, get('library')]) {
  area.addEventListener('dragover', event => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    if (locked) return;
    event.dataTransfer.dropEffect = 'copy';
    area.classList.add('drag');
  });
  area.addEventListener('dragleave', event => {
    if (!area.contains(event.relatedTarget)) area.classList.remove('drag');
  });
  area.addEventListener('drop', event => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    area.classList.remove('drag');
    if (!locked) startFiles([...event.dataTransfer.files]);
  });
}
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
install.hidden = isNative || isInstalled();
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

if (isNativeAndroid) {
  get('offline-note').textContent = '安卓原生版 · 离线资源已内置，可直接解压本机文件。';
} else if (isNativeIOS) {
  let checking = false;
  let again = false;
  async function checkInbox() {
    if (checking) {
      again = true;
      return;
    }
    checking = true;
    try {
      const { batches, failed } = await window.Capacitor.Plugins.KaibaoFiles.pending();
      await library.receive({
        batches,
        failed: failed ? '未能复制文件，请确认文件已下载并检查设备空间后重试。' : ''
      });
    } catch {
      library.receive({ failed: '无法读取分享的文件，请重新打开开包。' });
    } finally {
      checking = false;
      if (again) {
        again = false;
        checkInbox();
      }
    }
  }
  window.addEventListener('kaibao-inbox', checkInbox);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) checkInbox();
  });
  checkInbox();
  get('offline-note').textContent = '离线资源已内置，断网后也能解压。';
  import('./updates.js').then(({ startUpdates }) => startUpdates()).catch(() => {
    get('offline-note').textContent = '可离线使用。更新组件启动失败，请重新打开应用。';
  });
} else {
  const url = new URL(location.href);
  if (url.searchParams.has('received')) {
    const result = url.searchParams.get('received');
    url.searchParams.delete('received');
    history.replaceState(history.state, '', url);
    if (/^[1-9]\d{0,5}$/.test(result)) library.receive({ count: Number(result) });
    else library.receive({ failed: result === 'full' ? '本机存储空间不足，请释放空间后重新分享。'
      : '未能导入，请确认分享的是文件，然后重试。' });
  }
  import('./web-updates.js').catch(() => {
    get('offline-note').textContent = '更新组件加载失败，请联网后刷新页面。';
  });
}
