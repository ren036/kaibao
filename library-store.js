import { archiveBase, archiveExtension, archiveSignature, archiveTypo, extensionNotice, headerLength, maxInput } from './formats.js';
import { checkMemory, memoryError } from './memory.js';
import { isNativeIOS } from './save.js';
import { createNativeStore } from './native-store.js';

const native = isNativeIOS && createNativeStore({
  items: () => read('items', store => store.getAll()),
  file: readLegacyFile,
  clear: () => writeBrowser(null, (items, blobs) => {
    items.clear();
    blobs.clear();
  })
});

export async function receiveShared(batch) {
  return native.receive(batch, importFile);
}

// The keys are app-local paths. Only metadata is read when browsing a folder.
const key = name => name.normalize('NFC').toLowerCase();
const identity = () => crypto.getRandomValues(new Uint32Array(4)).join('-');
let connection;

function database() {
  if (!connection) {
    connection = new Promise((resolve, reject) => {
      const request = indexedDB.open('kaibao-files', 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        const items = db.createObjectStore('items', { keyPath: 'path' });
        items.createIndex('parent', 'parent');
        db.createObjectStore('blobs');
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    connection.catch(() => { connection = null; });
  }
  return connection;
}

async function read(store, query) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const request = query(db.transaction(store).objectStore(store));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function listItems(parent) {
  if (native) return native.list(parent);
  return read('items', store => store.index('parent').getAll(parent?.path ?? ''));
}

export function readFile(item, signal, limit) {
  return native ? native.read(item, signal, limit) : readLegacyFile(item);
}

export function exportFile(item) {
  return native ? native.reference(item) : readLegacyFile(item);
}

export function mediaUrl(item) {
  return native.mediaUrl(item);
}

async function readLegacyFile(item) {
  const blob = await read('blobs', store => store.get(item.id));
  if (!blob) throw new Error('文件已被移除，请重新打开文件夹。');
  return new File([blob], item.name, { type: blob.type });
}

// Check that the source still exists in the same transaction as all writes.
// A failed extraction, quota error or competing import cannot leave half a folder.
const write = native ? native.write : writeBrowser;

async function writeBrowser(source, change, destination = null, signal, subtree) {
  const db = await database();
  if (signal?.aborted) throw signal.reason;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['items', 'blobs'], 'readwrite');
    const items = tx.objectStore('items');
    const blobs = tx.objectStore('blobs');
    const cancel = () => {
      try { tx.abort(); } catch { /* Already committed or aborted. */ }
    };
    signal?.addEventListener('abort', cancel, { once: true });
    tx.oncomplete = () => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    };
    tx.onabort = () => {
      signal?.removeEventListener('abort', cancel);
      reject(signal?.reason ?? tx.error ?? new Error('文件已更改，请重新打开文件夹。'));
    };
    function apply() {
      if (!subtree) return update([]);
      const request = items.getAll(descendants(source.path));
      request.onsuccess = () => update(request.result);
    }
    function update(children) {
      try {
        change(items, {
          add: (blob, id) => blobs.add(new Blob([blob], { type: blob.type }), id),
          delete: entry => blobs.delete(entry.id),
          clear: () => blobs.clear(),
          copy(original, id) {
            const request = blobs.get(original.id);
            request.onsuccess = () => {
              if (!request.result) tx.abort();
              else blobs.add(request.result, id);
            };
          }
        }, children);
      } catch (error) {
        tx.abort();
        reject(error);
      }
    }
    const checks = [source, destination].filter(Boolean);
    let pending = checks.length;
    if (!pending) return apply();
    for (const expected of checks) {
      const request = items.get(expected.path);
      request.onsuccess = () => {
        if (request.result?.id !== expected.id) tx.abort();
        else if (--pending === 0) apply();
      };
    }
  });
}

function makeItem(parent, name, directory, depth = 0) {
  if (!name || name === '.' || name === '..' || /[\\/\0]/.test(name)) throw new Error('文件名无效。');
  return { id: identity(), path: parent + '/' + key(name), parent, name, directory, depth, created: Date.now() };
}

function uniqueName(siblings, base, suffix = '') {
  const used = new Set(siblings.map(item => key(item.name)));
  let name = base + suffix;
  for (let i = 2; used.has(key(name)); i++) name = base + ' (' + i + ')' + suffix;
  return name;
}

export function extensionStart(name) {
  const split = name.search(/(?:\.tar\.gz|\.[^.]+)$/i);
  return split > 0 ? split : name.length;
}

export async function importFile(parent, files, { shared = false, token } = {}) {
  let siblings = await listItems(parent);
  let folder;
  // Isolate a conflicting batch so split archives keep their original names.
  if (shared && files.some(file => (files.length > 1 || /\.(?:part\d+\.rar|[zr]\d{2,}|\d{3,})$/i.test(file.name))
      && siblings.some(item => key(item.name) === key(file.name)))) {
    folder = makeItem('', uniqueName(siblings, '来自分享'), true);
    siblings = [];
  }
  const records = files.map(file => {
    const at = extensionStart(file.name);
    const name = uniqueName(siblings, file.name.slice(0, at), file.name.slice(at));
    if (!shared && name !== file.name && (files.length > 1 || /\.(?:part\d+\.rar|[zr]\d{2,}|\d{3,})$/i.test(file.name))) {
      throw new Error('「' + file.name + '」已存在，请只导入缺少的分卷，或新建文件夹后再导入。');
    }
    const item = makeItem(folder?.path ?? parent?.path ?? '', name, false);
    item.size = file.size;
    siblings.push(item);
    return item;
  });
  await write(parent, (items, blobs) => {
    if (folder) items.add(folder);
    records.forEach((item, index) => {
      items.add(item);
      blobs.add(files[index], item.id);
    });
  }, null, null, false, token);
  return folder || records[0];
}

// Only metadata crosses the native bridge. A failed catalog commit must also
// discard objects which the decoder finished before returning to JavaScript.
export async function extractNative(plan, siblings, signal, passwordPrompt, progress, saving) {
  const { name, source, split, size, volumes } = plan;
  const header = new Uint8Array(Math.min(size, headerLength));
  let offset = 0;
  for (const volume of volumes) {
    if (offset === header.length) break;
    const part = await native.read(volume, signal, header.length - offset);
    header.set(new Uint8Array(await part.arrayBuffer()), offset);
    offset += part.size;
    if (split !== 'number') break;
  }
  let format = archiveSignature(header);
  if (!format && /\.lzma$/i.test(name)) format = 'LZMA';
  const named = archiveExtension.test(name) || archiveTypo(name);
  if (!format && split === 'number' && volumes.length > 1 && !named) format = '分卷合并';
  const unsupported = () => {
    if (size <= maxInput) return undefined; // Small, uncommon formats retain the existing decoder.
    throw new Error('这个压缩格式或分卷方式暂不支持大文件解压，请检查文件是否完整。');
  };
  if (!['ZIP', 'DZIP', 'RED DZIP', 'RAR', '7Z', 'TAR', 'GZ', 'BZ2', 'XZ', 'ZST', 'LZ4', 'LZMA', '分卷合并'].includes(format)) {
    return unsupported();
  }
  let password = '';
  for (;;) {
    if (signal.aborted) throw signal.reason;
    progress(0, 0);
    const result = await native.extract(volumes, {
      format, split, name: named ? archiveBase(name) : name, password
    }, signal, progress);
    if (result.files) {
      try {
        if (signal.aborted) throw signal.reason;
        checkMemory();
        saving();
        const output = await saveFolder(source, siblings, result.files, signal, true);
        const notice = split && !(split === 'number' && named) ? '' : extensionNotice(name, result.format);
        return { output, format: result.format, skipped: result.skipped, encrypted: 0, notice };
      } catch (error) {
        await native.rollback(result.files);
        throw error;
      }
    }
    if (signal.aborted) throw signal.reason;
    // Some older RAR archives report a corrupt header for an incorrect password.
    if (result.error === 'Invalid' && password && format === 'RAR') result.error = 'Password';
    switch (result.error) {
      case 'Cancel': return null;
      case 'Password':
        password = await passwordPrompt({ name, retry: Boolean(password) });
        if (signal.aborted) throw signal.reason;
        if (!password) return null;
        break;
      case 'Unsupported': return unsupported();
      case 'Memory': throw memoryError();
      case 'Count': throw new Error('压缩包内的条目超过了 10,000 个。');
      case 'Limit': throw new Error('单次解压结果超过 32 GiB 安全上限。');
      case 'Storage': throw new Error('本机存储空间不足。除解压所需空间外，还需预留 128 MiB。');
      case 'Write': throw new Error('文件写入失败，请检查设备存储空间。');
      default:
        if (size <= maxInput && !password) return undefined;
        throw new Error('无法完整解压，请检查压缩包是否损坏、密码是否正确或分卷是否齐全。');
    }
  }
}

export async function saveFolder(source, siblings, files, signal, staged = false) {
  const base = archiveBase(source.name).replace(/[ .]+$/, '') || '解压文件';
  const folder = makeItem(source.parent, uniqueName(siblings, base), true, source.depth + 1);
  folder.source = source.id;
  const tree = new Map([[folder.path, folder]]);
  const data = new Map();
  for (const file of files) {
    let parent = folder;
    const parts = file.path.split('/');
    for (let i = 0; i < parts.length; i++) {
      const directory = i < parts.length - 1 || file.directory;
      const existing = tree.get(parent.path + '/' + key(parts[i]));
      if (existing) {
        if (!directory || !existing.directory) throw new Error('压缩包中有文件和文件夹重名，请在电脑上处理重名后再试。');
        parent = existing;
        continue;
      }
      if (tree.size > 20000) throw new Error('文件夹层级或数量过多，请在电脑上解压。');
      const item = makeItem(parent.path, parts[i], directory, folder.depth);
      if (!directory && staged) {
        item.id = file.id;
        item.size = file.size;
        if (file.media) item.media = file.media;
      } else if (!directory) {
        item.size = file.blob.size;
        data.set(item.id, file.blob);
      }
      tree.set(item.path, item);
      parent = item;
    }
  }
  await write(source, (items, blobs) => {
    for (const item of tree.values()) items.add(item);
    for (const [id, blob] of data) blobs.add(blob, id);
  }, null, signal);
  return folder;
}

// '/' is immediately followed by '0' in IndexedDB string key order.
function descendants(path) {
  return IDBKeyRange.bound(path + '/', path + '0', false, true);
}

function checkedName(value) {
  const name = value.trim();
  if (!name) throw new Error('请输入名称。');
  if (/[\\/\x00-\x1f\x7f]|\.$/.test(name)) throw new Error('名称不能包含斜杠、反斜杠或控制字符，也不能以点结尾。');
  return name;
}

export async function createFolder(parent, value) {
  const folder = makeItem(parent?.path ?? '', checkedName(value), true);
  await write(parent, items => items.add(folder));
  return folder;
}

export function renameItem(item, value) {
  return relocate(item, item.parent, checkedName(value), false);
}

export async function transferItem(item, destination, copy) {
  const parent = destination?.path ?? '';
  if (parent === item.path || parent.startsWith(item.path + '/')) {
    throw new Error('不能将文件夹放入自身或其子文件夹。');
  }
  if (!copy && parent === item.parent) throw new Error('文件已在当前目录，请选择其他位置。');
  const at = item.directory ? item.name.length : extensionStart(item.name);
  const name = uniqueName(await listItems(destination), item.name.slice(0, at), item.name.slice(at));
  return relocate(item, parent, name, copy, destination);
}

async function relocate(item, parent, name, copy, destination) {
  const target = { ...item, name, parent, path: parent + '/' + key(name) };
  if (copy || item.parent !== parent) {
    target.created = Date.now();
    delete target.source;
  }
  if (copy) target.id = identity();
  await write(item, (items, blobs, records) => {
    if (item.path === target.path) {
      items.put(target); // Only the spelling or letter case changed.
      return;
    }
    function store(original, next) {
      if (!copy) items.delete(original.path);
      items.add(next);
      if (copy && !original.directory) blobs.copy(original, next.id);
    }
    store(item, target);
    if (!item.directory) return;
    // Remap archive/folder links inside a copied tree, independent of key order.
    const ids = copy && new Map(records.map(child => [child.id, identity()]));
    for (const child of records) {
      const next = {
        ...child,
        path: target.path + child.path.slice(item.path.length),
        parent: target.path + child.parent.slice(item.path.length)
      };
      if (copy) {
        next.id = ids.get(child.id);
        next.source = ids.get(child.source);
      }
      store(child, next);
    }
  }, destination, null, item.directory);
  return target;
}

export function removeItem(item) {
  return write(item, (items, blobs, children) => {
    for (const entry of [item, ...children]) {
      items.delete(entry.path);
      if (!entry.directory) blobs.delete(entry);
    }
  }, null, null, item.directory);
}
