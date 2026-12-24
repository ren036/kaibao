import { isNativeAndroid, nativeFilesystem, writeBlob } from './save.js';

const directory = isNativeAndroid ? 'DATA' : 'LIBRARY';
const readStep = 768 * 1024;
const objects = 'Application Support/Kaibao/objects';
const media = /\.(mp4|m4v|webm|mov|mp3|m4a|aac|wav|flac|ogg|opus)$/i;
const validId = /^\d+(?:-\d+){3}(?:\.(?:mp4|m4v|webm|mov|mp3|m4a|aac|wav|flac|ogg|opus))?$/;
const filename = item => item.id + (item.media || '');

function object(id) {
  if (!validId.test(id)) throw new Error('无效文件编号。');
  return { directory, path: objects + '/' + id };
}

// A single native WebView owns the catalog. File objects are immutable and always
// written before atomically replacing the index. Never use filenames as paths.
export function createNativeStore(legacy) {
  const { KaibaoFiles } = window.Capacitor.Plugins;
  const Filesystem = nativeFilesystem();
  let ready;
  let records;
  const receipts = new Set();
  const finished = new Set();
  let writing = false;

  async function discard(ids) {
    for (const id of ids) await Filesystem.deleteFile(object(id)).catch(() => {});
  }

  async function readRange(item, signal, start, size) {
    const result = new Uint8Array(size);
    for (let offset = 0; offset < size; offset += readStep) {
      if (signal?.aborted) throw signal.reason;
      const length = Math.min(readStep, size - offset);
      const { data } = await Filesystem.readFile({ ...object(filename(item)), offset: start + offset, length });
      const bytes = atob(data);
      if (bytes.length !== length) throw new Error('文件读取不完整。');
      for (let i = 0; i < length; i++) result[offset + i] = bytes.charCodeAt(i);
    }
    return result;
  }

  async function store(item, source, signal) {
    const target = object(filename(item));
    if (typeof source.writeTo === 'function') {
      // Coalesce small decoder chunks into one bounded bridge message.
      const buffer = new Uint8Array(Math.min(item.size, readStep));
      let written = 0, pending = 0;
      async function flush() {
        await writeBlob(target, new Blob([buffer.subarray(0, pending)]), signal, written > 0);
        written += pending;
        pending = 0;
      }
      await source.writeTo(async bytes => {
        if (signal?.aborted) throw signal.reason;
        if (written + pending + bytes.length > item.size) throw new Error('解压数据超过目录中记录的大小。');
        while (bytes.length) {
          const n = Math.min(buffer.length - pending, bytes.length);
          buffer.set(bytes.subarray(0, n), pending);
          pending += n;
          bytes = bytes.subarray(n);
          if (pending === buffer.length) await flush();
        }
      });
      if (written + pending !== item.size) throw new Error('解压数据不完整。');
      if (pending || !written) await flush();
    } else if (source instanceof Blob) {
      await writeBlob(target, source, signal);
      item.type = source.type;
    } else {
      const from = source.uri || object(filename(source)).path;
      await Filesystem.copy({
        from, to: target.path, toDirectory: directory,
        ...(!source.uri && { directory })
      });
    }
    const { size } = await Filesystem.stat(target);
    if (isNativeAndroid && source.uri && item.size == null) item.size = size;
    if (size !== item.size) throw new Error('文件未完整写入，请检查设备空间后重试。');
  }

  async function publish(items, token) {
    const data = JSON.stringify({ items: [...items.values()], receipts: [...receipts, ...(token ? [token] : [])] });
    await KaibaoFiles.commit({ data });
    records = items;
    if (token) receipts.add(token);
  }

  async function load() {
    const { data } = await KaibaoFiles.catalog();
    if (data == null) {
      const items = isNativeAndroid ? [] : await legacy.items();
      const staged = [];
      try {
        for (const item of items) {
          if (item.directory) continue;
          item.media = item.name.match(media)?.[0].toLowerCase();
          staged.push(filename(item));
          await store(item, await legacy.file(item));
        }
        await publish(new Map(items.map(item => [item.path, item])));
      } catch (error) {
        await discard(staged);
        throw new Error('旧版文件迁移未完成，原数据已保留。请检查设备空间后重试。', { cause: error });
      }
      if (!isNativeAndroid) await legacy.clear().catch(() => {});
    } else {
      const catalog = JSON.parse(data);
      records = new Map(catalog.items.map(item => [item.path, item]));
      for (const token of catalog.receipts) receipts.add(token);
    }
    // Interrupted writes or post-commit cleanup can leave unreferenced objects.
    const used = new Set([...records.values()].map(filename));
    const entries = await Filesystem.readdir({ directory, path: objects });
    await discard(entries.files.map(file => file.name).filter(id => validId.test(id) && !used.has(id)));
  }

  function initialize() {
    if (!ready) {
      ready = load();
      ready.catch(() => { ready = null; });
    }
    return ready;
  }

  async function write(source, change, destination, signal, subtree, token, beforePublish) {
    await initialize();
    if (writing) throw new Error('正在保存文件，请稍后再试。');
    if (token && receipts.has(token)) return;
    const sources = Array.isArray(source) ? source : [source];
    for (const item of [...sources, destination]) {
      if (item && records.get(item.path)?.id !== item.id) throw new Error('文件已更改，请重新打开文件夹。');
    }
    writing = true;
    const staged = [];
    const removed = [];
    try {
      const next = new Map(records);
      const data = new Map();
      const items = {
        add(item) {
          if (next.has(item.path)) throw new DOMException('Duplicate', 'ConstraintError');
          next.set(item.path, item);
        },
        put: item => next.set(item.path, item),
        delete: path => next.delete(path)
      };
      const blobs = {
        add: (blob, id) => data.set(id, blob),
        copy: (original, id) => data.set(id, original),
        delete: entry => removed.push(filename(entry))
      };
      const children = [];
      if (subtree) {
        const roots = new Set(sources.filter(item => item.directory).map(item => item.path));
        const start = sources[0].parent.length + 1;
        for (const item of records.values()) {
          const end = item.path.indexOf('/', start);
          if (end >= start && roots.has(item.path.slice(0, end))) children.push(item);
        }
      }
      change(items, blobs, children);
      for (const item of next.values()) {
        if (!data.has(item.id)) continue;
        if (signal?.aborted) throw signal.reason;
        item.media = item.name.match(media)?.[0].toLowerCase();
        staged.push(filename(item));
        await store(item, data.get(item.id), signal);
      }
      if (signal?.aborted) throw signal.reason;
      beforePublish?.();
      await publish(next, token);
    } catch (error) {
      await discard(staged);
      throw error;
    } finally {
      writing = false;
    }
    await discard(removed);
  }

  return {
    write,
    async extract(volumes, options, signal, progress) {
      await initialize();
      const ids = volumes.map(item => {
        if (records.get(item.path)?.id !== item.id) throw new Error('分卷已更改，请重新打开文件夹。');
        return filename(item);
      });
      const token = crypto.getRandomValues(new Uint32Array(4)).join('-');
      const stop = () => { KaibaoFiles.stopExtraction({ token }).catch(() => {}); };
      const listener = await KaibaoFiles.addListener('extractionProgress', event => {
        if (event.token === token && !signal.aborted) progress(event.done, event.total);
      });
      try {
        if (signal.aborted) throw signal.reason;
        signal.addEventListener('abort', stop, { once: true });
        const { data } = await KaibaoFiles.extract({ token, request: JSON.stringify({ ...options, ids }) });
        return JSON.parse(data);
      } finally {
        signal.removeEventListener('abort', stop);
        try { await listener.remove(); } catch { /* The bridge may already be closing. */ }
      }
    },
    async rollback(files) {
      const used = new Set([...records.values()].map(filename));
      await discard(files.filter(file => !file.directory).map(filename).filter(id => validId.test(id) && !used.has(id)));
    },
    reference: item => ({ size: item.size, nativeFile: object(filename(item)) }),
    async mediaUrl(item) {
      const { uri } = await Filesystem.getUri(object(filename(item)));
      return window.Capacitor.convertFileSrc(uri);
    },
    async list(parent) {
      await initialize();
      return [...records.values()].filter(item => item.parent === (parent?.path ?? ''));
    },
    readRange,
    async read(item, signal, limit = item.size) {
      const chunks = [];
      const size = Math.min(item.size, limit);
      for (let offset = 0; offset < size; offset += readStep) {
        const chunk = await readRange(item, signal, offset, Math.min(readStep, size - offset));
        chunks.push(new Blob([chunk]));
      }
      return new File(chunks, item.name, { type: item.type || '' });
    },
    async receive(batch, importBatch) {
      await initialize();
      if (finished.has(batch.token)) return 0;
      const imported = !receipts.has(batch.token);
      if (imported) await importBatch(null, batch.files, { shared: true, token: batch.token });
      await KaibaoFiles.finish({ token: batch.token });
      finished.add(batch.token);
      receipts.delete(batch.token);
      return imported ? batch.files.length : 0;
    }
  };
}
