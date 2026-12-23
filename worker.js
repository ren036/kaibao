import createLibarchive from './vendor/libarchive.js';
import { decodeUaDzip, extractRedDzip, isUaDzip, readRedDzip } from './dzip.js';
import { createZipExport } from './zip-export.js';

const MAX_INPUT = 128 * 1024 * 1024;
const MAX_OUTPUT = 192 * 1024 * 1024;
const MAX_ENTRIES = 10000;
const MAX_PATH = 1024;
const MAX_NESTED = 8;
const EMPTY = new Uint8Array();
const sizeError = () => new RangeError('解压结果超过 192 MiB，请减少所选文件或在电脑上解压。');
const nestedSizeError = () => new RangeError('多层压缩包累计超过 192 MiB。可以保存内层压缩包，再单独打开。');
const encryptedError = () => new Error('当前版本只支持提取无密码的压缩包。');
const damaged = () => new Error('压缩包无法读取。它可能已损坏、受密码保护，或使用了暂不支持的压缩方式。');
const archives = [];
let engine;
let zipModule;

function safePath(raw) {
  const normalized = raw.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (normalized.length > MAX_PATH) return null;
  const parts = normalized.split('/');
  const invalid = parts.some(part => (
    !part || part === '.' || part === '..' || /[\x00-\x1f\x7f<>:"|?*]|[ .]$/.test(part) ||
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)
  ));
  return invalid ? null : normalized;
}

function isTar(bytes) {
  if (bytes.length < 512) return false;
  const text = new TextDecoder().decode(bytes.subarray(148, 156)).replace(/\0/g, '').trim();
  if (!/^[0-7]+$/.test(text)) return false;
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : bytes[i];
  return sum === parseInt(text, 8);
}

function identify(bytes, name) {
  if (bytes.length < 4) throw damaged();
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
  if (isUaDzip(header)) return 'DZIP';
  if (header === 0x50495a44) return 'RED DZIP';
  if ([0x04034b50, 0x06054b50, 0x08074b50].includes(header)) return 'ZIP';
  if (header === 0xafbc7a37 && bytes[4] === 0x27 && bytes[5] === 0x1c) return '7Z';
  if (header === 0x21726152 && bytes[4] === 0x1a && bytes[5] === 0x07) return 'RAR';
  if ((header & 0xffffff) === 0x088b1f) return 'GZ';
  if (isTar(bytes) || /\.tar$/i.test(name)) return 'TAR';
  if (/\.dzip$/i.test(name)) throw new Error('无法识别这个 DZIP 变体。请确认生成它的软件，以及压缩包是否完整。');
  throw new Error('无法识别压缩格式。请选择 DZIP、ZIP、7z、RAR、TAR 或 GZIP 文件。');
}

function gzipName(bytes, fallback) {
  let position = 10;
  const flags = bytes[3];
  if (flags & 4) position += 2 + (bytes[10] | (bytes[11] << 8));
  if (flags & 8 && position < bytes.length) {
    const end = bytes.subarray(position, position + 1024).indexOf(0);
    if (end > 0) {
      const nameBytes = bytes.subarray(position, position + end);
      for (const encoding of ['utf-8', 'windows-1252']) {
        try {
          const stored = new TextDecoder(encoding, { fatal: true }).decode(nameBytes);
          const path = safePath(stored);
          if (path) return path;
        } catch { /* Some GZIP producers use Latin-1 for the optional filename. */ }
      }
    }
  }
  return safePath(fallback.replace(/\.(?:gzip|gz)$/i, '')) || '解压文件';
}

async function unzipGzip(bytes, budget) {
  if (typeof DecompressionStream !== 'function') throw new Error('此浏览器版本无法解压 GZIP，请更新浏览器。');
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > budget) {
        await reader.cancel();
        throw budget < MAX_OUTPUT ? nestedSizeError() : sizeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new Blob(chunks);
}

function loadEngine() {
  engine ??= createLibarchive({
    locateFile: filename => new URL('./vendor/' + filename, import.meta.url).href
  }).then(module => {
    const wrap = (name, out, ...args) => module.cwrap(name, out, args);
    const n = 'number';
    return {
      module,
      open: wrap('archive_open', n, n, n, 'string', 'string'),
      free: wrap('archive_close', null, n),
      next: wrap('get_next_entry', n, n),
      error: wrap('archive_error_string', 'string', n),
      read: wrap('get_filedata', n, n, n),
      skip: wrap('archive_read_data_skip', n, n),
      path: wrap('archive_entry_pathname', 'string', n),
      size: wrap('archive_entry_size', n, n),
      type: wrap('archive_entry_filetype', n, n),
      encrypted: wrap('archive_entry_is_encrypted', n, n)
    };
  });
  return engine;
}

function checkArchive(archiveEngine, handle) {
  const message = archiveEngine.error(handle);
  if (/encrypt|passphrase|password/i.test(message)) throw encryptedError();
  throw damaged();
}

function readEntry(archiveEngine, handle, length) {
  const { module } = archiveEngine;
  if (length === 0) {
    if (archiveEngine.skip(handle) < 0) checkArchive(archiveEngine, handle);
    return EMPTY;
  }
  const buffer = archiveEngine.read(handle, length);
  if (buffer <= 0) checkArchive(archiveEngine, handle);
  try {
    if (archiveEngine.error(handle)) checkArchive(archiveEngine, handle);
    return module.HEAPU8.slice(buffer, buffer + length);
  } finally {
    module._free(buffer);
  }
}

async function walk(bytes, visit) {
  const archiveEngine = await loadEngine();
  const { module } = archiveEngine;
  const memory = module._malloc(bytes.byteLength);
  if (!memory) throw sizeError();
  let handle = 0;
  try {
    module.HEAPU8.set(bytes, memory);
    handle = archiveEngine.open(memory, bytes.byteLength, null, 'en_US.UTF-8');
    if (!handle) throw damaged();
    for (let index = 0; ; index++) {
      const pointer = archiveEngine.next(handle);
      if (!pointer) {
        if (archiveEngine.error(handle)) checkArchive(archiveEngine, handle);
        break;
      }
      if (index >= MAX_ENTRIES) throw new Error('压缩包内的条目超过了 10,000 个。');
      const type = archiveEngine.type(pointer);
      const entry = {
        index,
        path: archiveEngine.path(pointer),
        size: archiveEngine.size(pointer),
        directory: type === 0o040000,
        special: type !== 0o100000 && type !== 0o040000,
        encrypted: Boolean(archiveEngine.encrypted(pointer))
      };
      const outcome = visit(entry, () => readEntry(archiveEngine, handle, entry.size));
      if (outcome === 'stop') break;
      if (outcome !== 'read' && archiveEngine.skip(handle) < 0) checkArchive(archiveEngine, handle);
    }
  } finally {
    if (handle) archiveEngine.free(handle);
    module._free(memory);
  }
}

async function openZip(bytes) {
  zipModule ??= import('./vendor/zip.js').then(() => globalThis.zip);
  const { Uint8ArrayReader, ZipReader } = await zipModule;
  return new ZipReader(new Uint8ArrayReader(bytes), { useWebWorkers: false });
}

async function readZipEntry(entry) {
  const output = new Uint8Array(entry.uncompressedSize);
  let written = 0;
  const writer = new WritableStream({
    write(chunk) {
      if (written + chunk.length > output.length) throw damaged();
      output.set(chunk, written);
      written += chunk.length;
    }
  });
  await entry.getData(writer, { checkSignature: true, useWebWorkers: false });
  if (written !== output.length) throw damaged();
  return output;
}

async function readArchive(file, budget = MAX_OUTPUT) {
  if (!file.size) throw new Error('这个文件是空的。');
  if (file.size > MAX_INPUT) throw new Error('压缩包超过 128 MiB，请在电脑上解压。');
  if (file.size > budget) throw nestedSizeError();
  let bytes = new Uint8Array(await file.arrayBuffer());
  let format = identify(bytes, file.name);
  let single;
  let red;
  let zipReader;
  if (format === 'DZIP') bytes = decodeUaDzip(bytes, MAX_ENTRIES);
  if (format === 'RED DZIP') {
    red = readRedDzip(bytes, MAX_ENTRIES);
    format = 'DZIP';
  }
  if (format === 'GZ') {
    const name = gzipName(bytes, file.name);
    let blob;
    try {
      blob = await unzipGzip(bytes, budget);
    } catch (error) {
      if (error instanceof RangeError) throw error;
      if (typeof DecompressionStream !== 'function') throw error;
      throw damaged();
    }
    if (isTar(new Uint8Array(await blob.slice(0, 512).arrayBuffer())) || /\.(?:tgz|tar\.gz)$/i.test(file.name)) {
      format = 'TAR.GZ';
      bytes = new Uint8Array(await blob.arrayBuffer());
    } else {
      single = { blob, path: name, size: blob.size, index: 0, directory: false };
      bytes = null;
    }
  }
  const entries = new Map();
  const paths = new Set();
  let skipped = 0;
  let encrypted = 0;
  function collect(entry) {
    if (entry.encrypted) {
      encrypted++;
      return;
    }
    if (entry.directory && /^(?:\.\/?)+$/.test(entry.path)) return;
    const path = safePath(entry.path);
    const key = path?.normalize('NFC').toLowerCase();
    if (entry.special || !path || paths.has(key) || !Number.isSafeInteger(entry.size) || entry.size < 0) {
      skipped++;
      return;
    }
    paths.add(key);
    entries.set(entry.index, { ...entry, path, size: entry.directory ? 0 : entry.size });
  }
  if (red || single) {
    (red || [single]).forEach(collect);
  } else if (format === 'ZIP' || format === 'DZIP') {
    zipReader = await openZip(bytes);
    let index = 0;
    for await (const entry of zipReader.getEntriesGenerator()) {
      if (index >= MAX_ENTRIES) throw new Error('压缩包内的条目超过了 10,000 个。');
      const type = (entry.unixMode ?? 0) & 0o170000;
      collect({
        index: index++,
        path: entry.filename,
        size: entry.uncompressedSize,
        directory: entry.directory,
        encrypted: entry.encrypted,
        special: Boolean(type && type !== 0o100000 && type !== 0o040000),
        zipEntry: entry
      });
    }
  } else {
    await walk(bytes, collect);
  }
  if (!entries.size && encrypted) throw encryptedError();

  return {
    bytes, red, single, zipReader, entries, format, skipped, encrypted,
    name: file.name, size: file.size,
    retainedSize: bytes?.buffer.byteLength ?? single.blob.size
  };
}

function describeArchive() {
  const { name, size, format, entries, skipped, encrypted } = archives.at(-1);
  const records = [...entries.values()].map(({ index, path, size, directory }) => ({ index, path, size, directory }));
  return { name, size, format, entries: records, skipped, encrypted, depth: archives.length - 1 };
}

async function openNested(index) {
  if (archives.length > MAX_NESTED) throw new Error('已达到 8 层内层压缩包上限。可以保存当前压缩包，再单独打开。');
  const entry = archives.at(-1).entries.get(index);
  if (!entry || entry.directory) throw new Error('请选择内层压缩包。');
  if (entry.size > MAX_INPUT) throw new Error('内层压缩包超过 128 MiB，请在电脑上解压。');
  const budget = MAX_OUTPUT - archives.reduce((sum, archive) => sum + archive.retainedSize, 0);
  if (entry.size > budget) throw nestedSizeError();

  const { blob, name } = await extract([index], false);
  const nested = await readArchive(new File([blob], name), budget);
  archives.push(nested);
  return { ...describeArchive(), parentIndex: index };
}

async function extract(indexes, reportProgress = true) {
  const state = archives.at(-1);
  const entries = [...new Set(indexes)].map(index => state.entries.get(index));
  if (!entries.length || entries.some(entry => !entry)) throw new Error('请选择需要提取的文件。');
  const total = entries.reduce((sum, entry) => sum + entry.size, 0);
  if (total > MAX_OUTPUT) throw sizeError();
  if (state.single) return { blob: state.single.blob, name: state.single.path.split('/').at(-1) };
  const singleFile = entries.length === 1 && !entries[0].directory;
  const zip = singleFile ? null : createZipExport();
  let file;
  let remaining = entries.length;
  let lastUpdate = 0;
  const selected = new Map(entries.map(entry => [entry.index, entry]));
  function add(entry, data) {
    if (singleFile) file = new Blob([data], { type: 'application/octet-stream' });
    else zip.add(entry, data);
    remaining--;
    if (reportProgress && (performance.now() - lastUpdate > 110 || remaining === 0)) {
      self.postMessage({ kind: 'progress', done: entries.length - remaining, total: entries.length });
      lastUpdate = performance.now();
    }
  }
  if (state.red) {
    for (const entry of entries) add(entry, extractRedDzip(state.bytes, entry));
  } else if (state.zipReader) {
    for (const entry of entries) add(entry, entry.directory ? EMPTY : await readZipEntry(entry.zipEntry));
  } else {
    await walk(state.bytes, (entry, read) => {
      const chosen = selected.get(entry.index);
      if (!chosen) return;
      add(chosen, chosen.directory ? EMPTY : read());
      return remaining === 0 ? 'stop' : (chosen.directory ? undefined : 'read');
    });
  }
  if (remaining) throw damaged();
  const base = state.name.replace(/\.(?:tar\.gz|[^.]+)$/i, '') || '压缩包';
  return singleFile
    ? { blob: file, name: entries[0].path.split('/').at(-1) }
    : { blob: zip.finish(), name: base + '-已提取.zip' };
}

self.addEventListener('message', async ({ data }) => {
  try {
    let result;
    switch (data.action) {
      case 'open':
        archives.length = 0;
        archives.push(await readArchive(data.file));
        result = describeArchive();
        break;
      case 'nested':
        result = await openNested(data.index);
        break;
      case 'back':
        if (archives.length > 1) archives.pop();
        result = describeArchive();
        break;
      case 'extract':
        result = await extract(data.indexes);
        break;
      case 'preview':
        result = await extract([data.index], false);
        break;
      default:
        return;
    }
    self.postMessage({ kind: data.action, ...result });
  } catch (error) {
    // Keep engine diagnostics internal and expose the localized errors above.
    const message = error instanceof Error && /[\u3400-\u9fff]/u.test(error.message) ? error.message : damaged().message;
    self.postMessage({ kind: 'error', message });
  }
});
