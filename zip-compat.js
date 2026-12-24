import { maxEntries, safePath, zipEntryError } from './formats.js';
import { checkMemory, isMemoryError, memoryError } from './memory.js';

const MiB = 1024 * 1024;
const directoryError = () => new Error('无法读取压缩包目录。可能是特殊的 DZIP 格式，或文件不完整。');
const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const signature = (data, offset, kind) => {
  const mark = data.getUint16(offset, true);
  return (mark === 0x4155 || mark === 0x4b50) && data.getUint16(offset + 2, true) === kind;
};

export function findZipEnd(tail) {
  const end = view(tail);
  for (let pos = tail.length - 22; pos >= 0; pos--) {
    if (signature(end, pos, 0x0605) && pos + 22 + end.getUint16(pos + 20, true) <= tail.length) return pos;
  }
  return -1;
}

// Some writers mix UA and PK markers, or append a trailer of arbitrary
// length. Use the directory to locate records. Never scan/modify file data.
async function compatibilityReader(zip, size, read, nativeRetry) {
  const tail = await read(Math.max(0, size - MiB), Math.min(size, MiB));
  const end = view(tail);
  const pos = findZipEnd(tail);
  if (pos < 0) throw new Error('未找到 ZIP 或 DZIP 的结束记录。请核对网盘文件大小和分卷（包尾）。');
  const count = end.getUint16(pos + 10, true);
  const length = end.getUint32(pos + 12, true);
  const start = end.getUint32(pos + 16, true);
  const footer = size - tail.length + pos;
  if (count === 0xffff || start === 0xffffffff || length === 0xffffffff) {
    if (nativeRetry) return;
    throw new Error('兼容模式暂不支持这种 ZIP64 目录。');
  }
  if (end.getUint32(pos + 4, true) || end.getUint16(pos + 8, true) !== count) {
    throw new Error('检测到分卷目录，请导入所有分卷后再试。');
  }
  if (count > maxEntries) throw new Error('压缩包内的条目超过了 10,000 个。');
  if (length > 16 * MiB) throw memoryError();
  if (!count || length < count * 46 || start + length > footer) throw directoryError();
  let directory = await read(start, length);
  let shift = 0;
  if (!signature(view(directory), 0, 0x0201)) {
    shift = footer - length - start;
    if (!shift) throw directoryError();
    directory = await read(start + shift, length);
  }
  const central = view(directory);
  const local = new Map();
  let cursor = 0;
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > length || !signature(central, cursor, 0x0201)) throw directoryError();
    const flags = central.getUint16(cursor + 8, true);
    const method = central.getUint16(cursor + 10, true);
    const packed = central.getUint32(cursor + 20, true);
    const offset = central.getUint32(cursor + 42, true) + shift;
    if (flags & 0x2040) throw new Error('这个压缩包使用了暂不支持的加密方式。');
    if (packed === 0xffffffff || central.getUint32(cursor + 24, true) === 0xffffffff) {
      if (nativeRetry) return;
      throw new Error('兼容模式暂不支持这种 ZIP64 目录。');
    }
    if (central.getUint16(cursor + 34, true) || offset + 30 + packed > start + shift ||
        offset >= 0xffffffff || local.has(offset)) throw directoryError();
    local.set(offset, { flags, method, packed });
    central.setUint16(cursor, 0x4b50, true);
    central.setUint32(cursor + 42, offset, true);
    cursor += 46 + central.getUint16(cursor + 28, true) +
      central.getUint16(cursor + 30, true) + central.getUint16(cursor + 32, true);
  }
  if (cursor !== length || start + shift >= 0xffffffff) throw directoryError();
  const offsets = [...local.keys()].sort((a, b) => a - b);
  for (let i = 0; i < offsets.length; i++) local.get(offsets[i]).end = offsets[i + 1] ?? start + shift;

  // Expose only a validated directory and a 22-byte EOCD to zip.js. Local
  // headers and payloads are fetched lazily from the original file on disk.
  const ending = tail.slice(pos, pos + 22);
  const eocd = view(ending);
  eocd.setUint16(0, 0x4b50, true);
  eocd.setUint32(16, start + shift, true);
  eocd.setUint16(20, 0, true);
  const reader = new zip.Reader();
  reader.size = start + shift + length + 22;
  reader.readUint8Array = async (offset, len) => {
    if (offset === reader.size - 22 && len === 22) return ending;
    if (offset === start + shift && len === length) return directory;
    if (offset < 0 || len < 0 || len > 2 * MiB || offset + len > start + shift) throw directoryError();
    const bytes = await read(offset, len);
    const meta = local.get(offset);
    if (meta && len >= 30) {
      const head = view(bytes);
      if (!signature(head, 0, 0x0403) || head.getUint16(8, true) !== meta.method ||
          ((head.getUint16(6, true) ^ meta.flags) & 0x2041) ||
          offset + 30 + head.getUint16(26, true) + head.getUint16(28, true) + meta.packed > meta.end) {
        throw new Error('文件头与压缩包目录不一致，已停止解压。');
      }
      head.setUint16(0, 0x4b50, true);
    }
    return bytes;
  };
  return reader;
}

// Use the existing native catalog transaction and stream directly into its
// staged objects. No temporary ZIP or complete output Blob is needed.
export async function extractCompatibleZip({ source, format, signal, read, prompt, progress, save, initialPassword = '' }) {
  const module = await import('./vendor/zip.js');
  const zip = globalThis.zip ?? module.default;
  function check() {
    if (signal.aborted) throw signal.reason;
    checkMemory();
  }
  const reader = await compatibilityReader(zip, source.size, async (offset, length) => {
    check();
    const bytes = await read(offset, length);
    if (bytes.length !== length) throw new Error('读取压缩包时文件长度不符，请重新导入。');
    return bytes;
  }, Boolean(initialPassword));
  if (!reader) return;
  const archive = new zip.ZipReader(reader, { useWebWorkers: false });
  try {
    const files = [];
    const used = new Set();
    let total = 0, done = 0, skipped = 0, encrypted = false;
    let password = initialPassword, last = 0, verified = false;
    for await (const entry of archive.getEntriesGenerator()) {
      check();
      const path = safePath(entry.filename);
      const key = path?.normalize('NFC').toLowerCase();
      const mode = (entry.unixMode ?? entry.unixExternalUpper ?? 0) & 0o170000;
      if (!path || used.has(key) || (mode && mode !== 0o100000 && mode !== 0o040000)) {
        skipped++;
        continue;
      }
      used.add(key);
      const file = { path, directory: entry.directory };
      files.push(file);
      if (entry.directory) continue;
      // Native ZIP supports additional codecs (e.g. bzip2). Keep the
      // native password retry available when zip.js cannot decode a file.
      if (initialPassword && ![0, 8, 9].includes(entry.compressionMethod)) return;
      encrypted ||= entry.encrypted;
      const size = entry.uncompressedSize;
      if (!Number.isSafeInteger(size) || size < 0) throw directoryError();
      total += size;
      if (total > 32 * 1024 * MiB) throw new Error('单次解压结果超过 32 GiB 安全上限。');
      file.blob = {
        size,
        async writeTo(write) {
          let written = 0, writeError;
          const writer = new WritableStream({
            async write(chunk) {
              check();
              if (written + chunk.length > size) throw directoryError();
              // zip.js may report a closed stream instead of the storage error.
              try {
                await write(chunk);
              } catch (error) {
                writeError = error;
                throw error;
              }
              written += chunk.length;
              done += chunk.length;
              if (performance.now() - last > 120 || done === total) {
                progress(done, total);
                last = performance.now();
              }
            }
          });
          try {
            await entry.getData(writer, { password, signal, checkSignature: true, useWebWorkers: false });
          } catch (error) {
            if (signal.aborted) throw signal.reason;
            if (writeError) throw writeError;
            if (isMemoryError(error)) throw memoryError();
            const mapped = zipEntryError(error, zip, entry, verified);
            if (mapped !== error) throw mapped;
            if (error.name === 'QuotaExceededError' || /[\u3400-\u9fff]|space|disk full/i.test(error.message)) throw error;
            throw new Error('读取压缩数据失败（' + format + '，方法 ' + entry.compressionMethod + '）。');
          }
          if (written !== size) throw new Error('文件解压后的大小与目录不符。');
          if (entry.encrypted) verified = true;
        }
      };
    }
    if (!files.length) throw new Error('压缩包中没有可安全解压的条目。');
    if (initialPassword && !encrypted) throw new Error('压缩包的加密标记不一致，无法验证密码。');
    // Reduce native bridge calls for stored videos without changing zip.js
    // global settings used by document previews.
    reader.chunkSize = 512 * 1024;
    for (;;) {
      check();
      if (encrypted && !initialPassword) {
        password = await prompt({ name: source.name, retry: Boolean(password) });
        check();
        if (!password) return null;
      }
      done = 0;
      progress(0, total);
      try {
        const output = await save(files);
        return { output, skipped, encrypted: 0, format };
      } catch (error) {
        if (!encrypted || error.message !== 'PASSWORD') throw error;
        if (initialPassword) return { error: 'Password' };
      }
    }
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    if (isMemoryError(error)) throw memoryError();
    if (error.name === 'QuotaExceededError' || /[\u3400-\u9fff]|space|disk full/i.test(error.message)) throw error;
    throw directoryError();
  } finally {
    await archive.close();
  }
}
