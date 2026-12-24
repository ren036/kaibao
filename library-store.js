import { archiveBase, archiveExtension, archiveSignature, archiveTypo, extensionNotice, headerLength, maxInput, volumeKey } from './formats.js';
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

export async function archiveReader(item, signal) {
  const file = native ? null : await readLegacyFile(item);
  return async (offset, length) => {
    if (signal.aborted) throw signal.reason;
    if (offset < 0 || length < 0 || offset + length > item.size || length > 2 * 1024 * 1024) {
      throw new RangeError('诊断范围超出限制。');
    }
    checkMemory();
    const bytes = native ? await native.readRange(item, signal, offset, length)
      : new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
    if (signal.aborted) throw signal.reason;
    if (bytes.length !== length) throw new Error('文件读取不完整。');
    return bytes;
  };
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
    const sources = Array.isArray(source) ? source : [source];
    function apply() {
      const folders = subtree ? sources.filter(item => item.directory) : [];
      if (!folders.length) return update([]);
      const children = [];
      let remaining = folders.length;
      for (const folder of folders) {
        const request = items.getAll(descendants(folder.path));
        request.onsuccess = () => {
          for (const item of request.result) children.push(item);
          if (!--remaining) update(children);
        };
      }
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
    const checks = [...sources, destination].filter(Boolean);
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
  return availableName(new Set(siblings.map(item => key(item.name))), base, suffix);
}

function availableName(used, base, suffix) {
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

// The native engine returns metadata for staged files. A failed catalog
// commit must also discard those objects.
export async function extractNative(plan, siblings, signal, passwordPrompt, progress, saving, engine = () => {}) {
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
    engine('原生');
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
    // A native ZIP reader can reject a supported archive before or after
    // asking for a password. Give the other reader the exact same input.
    const zip = format === 'DZIP' || format === 'ZIP';
    const dzip = format === 'DZIP' || /\.dzip$/i.test(name);
    if (!split && zip && ((result.error === 'Invalid' && (dzip || password)) ||
        (result.error === 'Password' && password))) {
      const { extractCompatibleZip } = await import('./zip-compat.js');
      engine('原生 → ZIP 兼容');
      progress(0, 0, password ? '正在用兼容模式验证密码…' : '正在检查兼容格式…');
      const retry = await extractCompatibleZip({
        source, format, signal, prompt: passwordPrompt, progress, initialPassword: password,
        read: (offset, length) => native.readRange(source, signal, offset, length),
        save: files => saveFolder(source, siblings, files, signal, false, saving)
      });
      // An unavailable fallback (e.g. ZIP64) leaves the native diagnosis intact.
      if (retry?.error === 'Password') result.error = 'Password';
      else if (retry !== undefined) return retry && { ...retry, notice: extensionNotice(name, format) };
      else engine('原生（兼容模式不可用）');
    }
    // Some older RAR archives report a corrupt header for an incorrect password.
    const ambiguous = result.error === 'Invalid' && password && format === 'RAR';
    if (ambiguous) result.error = 'Password';
    switch (result.error) {
      case 'Cancel': return null;
      case 'Password':
        password = await passwordPrompt({ name, retry: Boolean(password), ambiguous });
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
        if (/\.dzip$/i.test(name)) {
          throw new Error('已识别为 ' + format + '，' + (password ? '密码或数据校验失败。' : '读取归档结构失败，无法确认是否需要密码。'));
        }
        throw new Error('无法完整解压，请检查压缩包是否损坏、密码是否正确或分卷是否齐全。');
    }
  }
}

export async function saveFolder(source, siblings, files, signal, staged = false, beforePublish) {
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
  }, null, signal, false, undefined, beforePublish);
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
  return relocate([item], item.parent, [checkedName(value)], false).then(([result]) => result);
}

export async function transferItem(item, destination, copy) {
  return (await transferItems([item], destination, copy))[0];
}

function checkSelection(entries) {
  if (!entries.length || new Set(entries.map(entry => entry.id)).size !== entries.length ||
      entries.some(entry => entry.parent !== entries[0].parent)) {
    throw new Error('请重新选择同一目录中的文件。');
  }
}

export async function transferItems(entries, destination, copy) {
  checkSelection(entries);
  const parent = destination?.path ?? '';
  if (entries.some(item => parent === item.path || parent.startsWith(item.path + '/'))) {
    throw new Error('不能将文件夹放入自身或其子文件夹。');
  }
  if (!copy && parent === entries[0].parent) throw new Error('文件已在当前目录，请选择其他位置。');
  const used = new Set((await listItems(destination)).map(item => key(item.name)));
  // Reserve unconflicted names before assigning suffixes to duplicates.
  const reserved = new Set([...used, ...entries.map(item => key(item.name))]);
  const split = new Set(entries.filter(item => !item.directory && /\.(?:part\d+\.rar|[rz]\d{2,}|\d{3,})$/i.test(item.name))
    .map(item => volumeKey(item.name)));
  const names = entries.map(item => {
    if (!used.has(key(item.name))) return item.name;
    if (!item.directory && split.has(volumeKey(item.name))) {
      throw new Error('目标目录有同名分卷，请新建文件夹以保留分卷名称。');
    }
    const at = item.directory ? item.name.length : extensionStart(item.name);
    const name = availableName(reserved, item.name.slice(0, at), item.name.slice(at));
    reserved.add(key(name));
    return name;
  });
  return relocate(entries, parent, names, copy, destination);
}

// All roots are siblings. Remap IDs together so an archive and its output
// folder stay linked even if the two were selected in reverse order.
async function relocate(entries, parent, names, copy, destination) {
  const targets = entries.map((item, i) => ({
    ...item, name: names[i], parent, path: parent + '/' + key(names[i])
  }));
  await write(entries, (items, blobs, records) => {
    const ids = new Map();
    const roots = new Map();
    for (const original of [...entries, ...records]) {
      ids.set(original.id, copy ? identity() : original.id);
    }
    function store(original, next) {
      next.id = ids.get(original.id);
      if (!copy && original.path === next.path) {
        items.put(next);
        return;
      }
      if (copy || original.parent === entries[0].parent) {
        if (original.source && ids.has(original.source)) next.source = ids.get(original.source);
        else if (copy || original.parent !== parent) delete next.source;
      }
      if (!copy) items.delete(original.path);
      items.add(next);
      if (copy && !original.directory) blobs.copy(original, next.id);
    }
    entries.forEach((item, i) => {
      const target = targets[i];
      if (copy || item.parent !== parent) target.created = Date.now();
      roots.set(item.path, target.path);
      store(item, target);
    });
    for (const child of records) {
      const root = child.path.slice(0, child.path.indexOf('/', entries[0].parent.length + 1));
      const prefix = roots.get(root);
      store(child, { ...child, path: prefix + child.path.slice(root.length), parent: prefix + child.parent.slice(root.length) });
    }
  }, destination, null, entries.some(item => item.directory));
  return targets;
}

export function removeItem(item) {
  return removeItems([item]);
}

export function removeItems(entries) {
  checkSelection(entries);
  return write(entries, (items, blobs, children) => {
    for (const entry of [...entries, ...children]) {
      items.delete(entry.path);
      if (!entry.directory) blobs.delete(entry);
    }
  }, null, null, entries.some(item => item.directory));
}
