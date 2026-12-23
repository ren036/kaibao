import { decodeUaDzip, extractRedDzip, readRedDzip } from './dzip.js';
import { archiveBase, archiveSignature, archiveTypo, archiveExtension, extensionNotice, headerLength, isTar,
  maxInput as MAX_INPUT, maxOutput as MAX_OUTPUT,
  maxEntries as MAX_ENTRIES, passwordError, sizeError } from './formats.js';
import { decodeExtra, sevenZip } from './decoders.js';
import { checkMemory, isMemoryError, memoryError, memoryMessage } from './memory.js';

const MAX_PATH = 1024;
const EMPTY = new Uint8Array();
const encryptedError = () => new Error('此格式的加密方式暂不支持。');
class UnreadableArchive extends Error {}
const damaged = () => new UnreadableArchive('压缩包无法读取。它可能已损坏、受密码保护，或使用了暂不支持的压缩方式。');
let engine;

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

function identify(bytes, name) {
  if (bytes.length < 4) throw damaged();
  const signature = archiveSignature(bytes);
  if (signature) return signature === 'ZIP' && /\.zipx$/i.test(name) ? 'ZIPX' : signature;
  const type = name.match(/\.(tar|iso|cab|wim|deb|rpm|lzh|lha|arj|ace|lzma|lz4|zipx|zst|xz|bz2)$/i);
  if (type) return type[1].toUpperCase();
  if (/\.dzip$/i.test(name)) throw new Error('无法识别这个 DZIP 变体。请确认生成它的软件，以及压缩包是否完整。');
  throw new UnreadableArchive('无法识别压缩格式，请确认文件完整并已导入所有分卷。');
}

// Do not pass a misleading archive suffix on to the decompressed file.
function streamName(name) {
  const base = archiveExtension.test(name) || archiveTypo(name) ? archiveBase(name) : name;
  return safePath(base) || '解压文件';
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
  return streamName(fallback);
}

async function unzipGzip(bytes, base) {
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
      if (length > MAX_OUTPUT) throw sizeError();
      checkMemory(base + 2 * length);
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  return new Blob(chunks);
}

async function loadEngine() {
  if (engine) return engine;
  const { default: createLibarchive } = await import('./vendor/libarchive.js');
  engine = createLibarchive({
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
  if (isMemoryError(message)) throw memoryError();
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
  if (!memory) throw memoryError();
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
  await import('./vendor/zip.js');
  const { Uint8ArrayReader, ZipReader } = globalThis.zip;
  return new ZipReader(new Uint8ArrayReader(bytes), { useWebWorkers: false });
}

async function readZipEntry(entry, password) {
  const output = new Uint8Array(entry.uncompressedSize);
  let written = 0;
  const writer = new WritableStream({
    write(chunk) {
      if (written + chunk.length > entry.uncompressedSize) throw damaged();
      checkMemory();
      output.set(chunk, written);
      written += chunk.length;
    }
  });
  await entry.getData(writer, { password, checkSignature: true, useWebWorkers: false });
  if (written !== entry.uncompressedSize) throw damaged();
  return output;
}

let answerPassword;
async function unpack({ file, parts, split, rawCandidate }) {
  const size = parts ? parts.reduce((sum, part) => sum + part.data.size, 0) : file.size;
  if (size > MAX_INPUT) throw new Error('压缩包或分卷合计超过 128 MiB。');
  checkMemory(size);
  let password = '';
  for (;;) {
    try {
      const archive = await decodeArchive(file, password, parts, rawCandidate, size);
      const files = await extractAll(archive, password);
      // A numbered stream like name.zip.001 has already lost the volume number.
      // Bare .001 and native split sets don't declare a separate inner suffix.
      const namedStream = !parts && (archiveExtension.test(file.name) || archiveTypo(file.name));
      const notice = split && !namedStream ? '' : extensionNotice(file.name, archive.format);
      return { files, format: archive.format, skipped: archive.skipped, encrypted: archive.encrypted, notice };
    } catch (error) {
      if (isMemoryError(error)) throw memoryError();
      if (error.message !== 'PASSWORD') {
        const suggestion = archiveTypo(file.name);
        if (suggestion && !split && !(error instanceof RangeError)) {
          const ext = file.name.slice(file.name.lastIndexOf('.'));
          const generic = error instanceof UnreadableArchive || !/[\u3400-\u9fff]/u.test(error.message);
          const reason = generic ? '请同时检查文件是否完整。' : error.message;
          throw new Error('无法解压，「' + ext + '」可能是 ' + suggestion + '。' + reason);
        }
        if (split && !/[\u3400-\u9fff]/u.test(error.message)) throw new Error('无法读取分卷，请检查是否缺少末卷。');
        throw error;
      }
      self.postMessage({ kind: 'password', name: file.name, retry: Boolean(password) });
      password = await new Promise(resolve => { answerPassword = resolve; });
      if (!password) throw new Error('CANCEL');
    }
  }
}

async function decodeArchive(file, password, parts, rawCandidate, base) {
  if (!file.size) throw new Error('这个文件是空的。');
  let format;
  if (parts) {
    format = parts[0].name.endsWith('.rar') ? 'RAR' : 'ZIP';
  } else {
    const header = new Uint8Array(await file.slice(0, headerLength).arrayBuffer());
    try { format = identify(header, file.name); }
    catch (error) {
      if (!rawCandidate) throw error;
      format = '分卷合并';
    }
  }
  const direct = ['ZIP', 'DZIP', 'RED DZIP', 'TAR', 'GZ', 'ACE', 'LZ4', 'LHA', 'LZH'];
  // These paths copy the input into Wasm or a decompression stream.
  if (['TAR', 'GZ', 'ACE', 'LZ4', 'LHA', 'LZH'].includes(format)) checkMemory(base + file.size);
  let bytes = !parts && direct.includes(format) ? new Uint8Array(await file.arrayBuffer()) : null;
  let decoded;
  let red;
  let zipReader;
  if (format === 'DZIP') bytes = decodeUaDzip(bytes, MAX_ENTRIES);
  if (format === 'RED DZIP') {
    red = readRedDzip(bytes, MAX_ENTRIES);
    format = 'DZIP';
  }
  if (format === '分卷合并') {
    decoded = [{ path: file.name, blob: file, size: file.size, directory: false }];
  } else if (parts || !['ZIP', 'DZIP', 'TAR', 'GZ'].includes(format)) {
    try {
      decoded = ['ACE', 'LZ4', 'LHA', 'LZH'].includes(format)
        ? await decodeExtra(bytes, format, password, base)
        : await sevenZip(file, format, parts, password, base);
      bytes = null;
    } catch (error) {
      // Fall back to 7-Zip for other LHA compression methods.
      if (!['LZH', 'LHA'].includes(format) || error instanceof RangeError || isMemoryError(error)) throw error;
      decoded = await sevenZip(file, format, parts, password, base + bytes.length);
      bytes = null;
    }
    if (format === 'RPM' && decoded.length === 1 && /\.cpio$/i.test(decoded[0].path)) {
      decoded = await sevenZip(decoded[0].blob, 'CPIO', null, password, base + decoded[0].size);
    }
    if (['BZ2', 'XZ', 'ZST', 'LZMA', 'LZ4'].includes(format) && decoded.length === 1 && decoded[0].blob) {
      const { blob } = decoded[0];
      if (blob.size > MAX_OUTPUT) throw sizeError();
      if (isTar(new Uint8Array(await blob.slice(0, 512).arrayBuffer()))) {
        format = 'TAR.' + format;
        checkMemory(base + 2 * blob.size);
        bytes = new Uint8Array(await blob.arrayBuffer());
        decoded = null;
      } else {
        decoded[0].path = streamName(file.name);
      }
    }
  }
  if (format === 'GZ') {
    const name = gzipName(bytes, file.name);
    let blob;
    try {
      blob = await unzipGzip(bytes, base + bytes.length);
    } catch (error) {
      if (error instanceof RangeError || isMemoryError(error)) throw error;
      if (typeof DecompressionStream !== 'function') throw error;
      throw damaged();
    }
    if (isTar(new Uint8Array(await blob.slice(0, 512).arrayBuffer()))) {
      format = 'TAR.GZ';
      bytes = new Uint8Array(await blob.arrayBuffer());
    } else {
      decoded = [{ blob, path: name, size: blob.size, directory: false }];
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
  if (decoded) {
    decoded.forEach((entry, index) => collect({ ...entry, index }));
  } else if (red) {
    red.forEach(collect);
  } else if (format === 'ZIP' || format === 'DZIP') {
    zipReader = await openZip(bytes);
    let index = 0;
    for await (const entry of zipReader.getEntriesGenerator()) {
      if (index >= MAX_ENTRIES) throw new Error('压缩包内的条目超过了 10,000 个。');
      const type = (entry.unixMode ?? 0) & 0o170000;
      if (entry.encrypted && !password) throw passwordError();
      if (![0, 8, 9, 99].includes(entry.compressionMethod) && format === 'ZIP') {
        decoded = await sevenZip(file, 'ZIP', null, password, base + bytes.length);
        entries.clear();
        paths.clear();
        skipped = 0;
        decoded.forEach((item, index) => collect({ ...item, index }));
        bytes = zipReader = null;
        break;
      }
      collect({
        index: index++,
        path: entry.filename,
        size: entry.uncompressedSize,
        directory: entry.directory,
        special: Boolean(type && type !== 0o100000 && type !== 0o040000),
        zipEntry: entry
      });
    }
  } else {
    await walk(bytes, collect);
  }
  if (!entries.size && encrypted) throw encryptedError();

  const source = decoded ? 'blob' : red ? 'red' : zipReader ? 'zip' : 'tar';
  return { bytes, source, entries, format, skipped, encrypted };
}

// A worker handles one full extraction. Only the file library retains results.
async function extractAll({ bytes, source, entries }, password) {
  let total = 0;
  let largest = 0;
  for (const entry of entries.values()) {
    total += entry.size;
    largest = Math.max(largest, entry.size);
  }
  if (total > MAX_OUTPUT) throw sizeError();
  // TAR holds an extra copy of the input and the current entry in Wasm.
  const inputSize = bytes?.buffer.byteLength ?? 0;
  const temporary = source === 'blob' ? 0 : largest;
  checkMemory(inputSize + total + temporary + (source === 'tar' ? inputSize + largest : 0));

  const files = [];
  let lastUpdate = 0;
  function add(entry, data) {
    checkMemory();
    const blob = entry.directory ? null : data instanceof Blob ? data : new Blob([data]);
    files.push({ path: entry.path, directory: entry.directory, blob });
    if (performance.now() - lastUpdate > 110 || files.length === entries.size) {
      self.postMessage({ kind: 'progress', done: files.length, total: entries.size });
      lastUpdate = performance.now();
    }
  }
  if (source === 'blob') {
    for (const entry of entries.values()) add(entry, entry.blob);
  } else if (source === 'red') {
    for (const entry of entries.values()) add(entry, extractRedDzip(bytes, entry));
  } else if (source === 'zip') {
    let verified = false;
    for (const entry of entries.values()) {
      if (entry.directory) {
        add(entry);
        continue;
      }
      let data;
      try {
        data = await readZipEntry(entry.zipEntry, password);
      } catch (error) {
        if (!verified && entry.zipEntry.encrypted && !isMemoryError(error)) throw passwordError();
        throw error;
      }
      if (entry.zipEntry.encrypted) verified = true;
      add(entry, data);
    }
  } else {
    await walk(bytes, (entry, read) => {
      const chosen = entries.get(entry.index);
      if (!chosen) return;
      add(chosen, chosen.directory ? null : read());
      return files.length === entries.size ? 'stop' : (chosen.directory ? undefined : 'read');
    });
  }
  if (files.length !== entries.size) throw damaged();
  return files;
}

self.addEventListener('message', async ({ data }) => {
  if (data.action === 'password') {
    answerPassword?.(data.value);
    answerPassword = null;
    return;
  }
  if (data.action !== 'unpack') return;
  try {
    self.postMessage({ kind: 'unpack', ...await unpack(data) });
  } catch (error) {
    if (error.message === 'CANCEL') {
      self.postMessage({ kind: 'cancel' });
      return;
    }
    // Keep engine diagnostics internal and expose the localized errors above.
    const message = isMemoryError(error) ? memoryMessage
      : error instanceof Error && /[\u3400-\u9fff]/u.test(error.message) ? error.message : damaged().message;
    self.postMessage({ kind: 'error', message });
  }
});
