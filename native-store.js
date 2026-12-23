import { writeBlob } from './save.js';

const directory = 'LIBRARY';
const objects = 'Application Support/Kaibao/objects';
const media = /\.(mp4|m4v|webm|mov|mp3|m4a|aac|wav|flac|ogg|opus)$/i;
const validId = /^\d+(?:-\d+){3}(?:\.(?:mp4|m4v|webm|mov|mp3|m4a|aac|wav|flac|ogg|opus))?$/;
const filename = item => item.id + (item.media || '');

function object(id) {
  if (!validId.test(id)) throw new Error('无效文件编号。');
  return { directory, path: objects + '/' + id };
}

// A single iOS scene owns the catalog. File objects are immutable and always
// written before atomically replacing the index. Never use filenames as paths.
export function createNativeStore(legacy) {
  const { KaibaoFiles, Filesystem } = window.Capacitor.Plugins;
  let ready;
  let records;
  const receipts = new Set();
  const finished = new Set();
  let writing = false;

  async function discard(ids) {
    for (const id of ids) await Filesystem.deleteFile(object(id)).catch(() => {});
  }

  async function store(item, source, signal) {
    const target = object(filename(item));
    if (source instanceof Blob) {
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
      const items = await legacy.items();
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
      await legacy.clear().catch(() => {});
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

  async function write(source, change, destination, signal, subtree, token) {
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
    async read(item, signal, limit = item.size) {
      const chunks = [];
      const size = Math.min(item.size, limit);
      const step = 768 * 1024;
      for (let offset = 0; offset < size; offset += step) {
        if (signal?.aborted) throw signal.reason;
        const length = Math.min(step, size - offset);
        const { data } = await Filesystem.readFile({ ...object(filename(item)), offset, length });
        const bytes = atob(data);
        if (bytes.length !== length) throw new Error('文件读取不完整。');
        const chunk = new Uint8Array(length);
        for (let i = 0; i < length; i++) chunk[i] = bytes.charCodeAt(i);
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
