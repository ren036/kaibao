export const isNativeIOS = globalThis.location?.protocol === 'capacitor:';
export const isNativeAndroid = globalThis.window?.Capacitor?.getPlatform?.() === 'android';
export const isNative = isNativeIOS || isNativeAndroid;

export function nativeFilesystem() {
  const plugins = window.Capacitor.Plugins;
  return isNativeAndroid ? plugins.KaibaoFiles : plugins.Filesystem;
}

// Bound each bridge message independently of the size of the extracted file.
const chunkSize = 768 * 1024;

function readBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export async function writeBlob(file, blob, signal, append = false) {
  const Filesystem = nativeFilesystem();
  let uri;
  for (let offset = 0; offset < blob.size || offset === 0; offset += chunkSize) {
    if (signal?.aborted) throw signal.reason;
    const data = await readBase64(blob.slice(offset, offset + chunkSize));
    if (!append && offset === 0) {
      ({ uri } = await Filesystem.writeFile({ ...file, recursive: true, data }));
    } else {
      await Filesystem.appendFile({ ...file, data });
    }
  }
  return uri;
}

export function webShareFile(blob, name) {
  if (!navigator.share || !navigator.canShare) return null;
  const file = new File([blob], name, { type: blob.type || 'application/octet-stream' });
  return navigator.canShare({ files: [file] }) ? file : null;
}

export function shareNative(entries) {
  return sendNative(entries, false);
}

export function canOpenWith() {
  return isNative || Boolean(navigator.share && navigator.canShare);
}

export async function openWith({ blob, name }) {
  if (isNative) return sendNative([{ blob, name }], true);
  const file = webShareFile(blob, name);
  if (!file) throw new Error('浏览器无法转交此文件，请先保存到设备再打开。');
  await navigator.share({ files: [file] });
}

async function sendNative(entries, opening) {
  const Filesystem = nativeFilesystem();
  const { Share, KaibaoFiles } = window.Capacitor.Plugins;
  const folder = 'kaibao-' + crypto.getRandomValues(new Uint32Array(4)).join('-');
  const files = [];
  const used = new Set();
  let retain = false;
  await Filesystem.mkdir({ directory: 'CACHE', path: folder });
  try {
    for (const { blob, name } of entries) {
      const filename = name.replace(/[\\/:\u0000-\u001f]/g, '_');
      if (!filename || filename === '.' || filename === '..') throw new Error('无效文件名');
      const key = filename.normalize('NFC').toLowerCase();
      if (used.has(key)) throw new Error('保存时文件名重复，请先重命名。');
      used.add(key);
      const file = { directory: 'CACHE', path: folder + '/' + filename };
      if (blob.nativeFile) {
        const { uri } = await Filesystem.copy({
          directory: blob.nativeFile.directory, from: blob.nativeFile.path,
          toDirectory: file.directory, to: file.path
        });
        files.push(uri);
      } else {
        files.push(await writeBlob(file, blob));
      }
      if (opening && typeof KaibaoFiles?.openWith === 'function') {
        const { available } = await KaibaoFiles.openWith({ path: file.path });
        if (available) {
          retain = isNativeAndroid;
          return;
        }
      }
    }
    // If the system has no registered document handler, try share extensions.
    await Share.share({ files });
    retain = isNativeAndroid;
  } finally {
    // Android's chooser can return before the recipient has read its URI.
    if (!retain) {
      await Filesystem.rmdir({ directory: 'CACHE', path: folder, recursive: true }).catch(() => {});
    }
  }
}

export function bindSaveLink(link, blob, name, status) {
  link.download = name;
  if (!isNative) return;
  link.textContent = '保存或分享';
  const save = async event => {
    event.preventDefault();
    if (link.hasAttribute('aria-busy')) return;
    link.setAttribute('aria-busy', 'true');
    link.textContent = '正在准备文件…';
    try {
      await shareNative([{ blob, name }]);
    } catch (error) {
      if (link.onclick === save && error.message !== 'Share canceled') {
        status.textContent = '无法保存文件，请检查可用空间后重试。';
      }
    } finally {
      link.removeAttribute('aria-busy');
      link.textContent = '保存或分享';
    }
  };
  link.onclick = save;
}
