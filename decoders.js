import { maxOutput, maxEntries, passwordError, sizeError } from './formats.js';
import { checkMemory, isMemoryError, memoryError, workingLimit } from './memory.js';

const invalid = () => new Error('压缩包不完整、格式不受支持或数据校验失败。');
const unsafe = () => new Error('压缩包包含链接或无效路径，已停止解压。');

// Bound actual writes, including sparse files, before MEMFS allocates the data.
// Each invocation gets an isolated filesystem with no host directory mounts.
function limitWrites(fs, base) {
  const { write, doTruncate, mknod } = fs;
  let remaining = maxOutput;
  let count = 0;
  function reserve(node, end) {
    if (!fs.isFile(node.mode)) return;
    if (!Number.isSafeInteger(end) || end < 0) throw sizeError();
    remaining -= Math.max(0, end - node.usedBytes);
    if (remaining < 0) throw sizeError();
    // MEMFS and the final Blob may coexist. Stop before growing a file.
    checkMemory(base + 2 * (maxOutput - remaining));
  }
  fs.write = (stream, buffer, offset, length, position, ...rest) => {
    reserve(stream.node, (position ?? stream.position) + length);
    return write(stream, buffer, offset, length, position, ...rest);
  };
  fs.doTruncate = (stream, node, len) => {
    reserve(node, len);
    return doTruncate(stream, node, len);
  };
  fs.symlink = () => { throw unsafe(); };
  fs.mknod = (path, mode, dev) => {
    if (!path.startsWith('/out/') || path.length > 1029 || path.split('/').includes('..')) throw unsafe();
    if (++count > maxEntries) throw new Error('解压后的文件和目录超过 10,000 项。');
    return mknod(path, mode, dev);
  };
}

export async function sevenZip(file, format, parts, password, base) {
  checkMemory(base);
  const { default: SevenZip } = await import('./vendor/7zip/7zz.es6.js');
  let needsPassword = false;
  let missing = false;
  let outOfMemory = false;
  function observe(line) {
    if (isMemoryError(line)) outOfMemory = true;
    if (/enter password|wrong password|encrypted (?:file|archive)|password is incorrect/i.test(line)) needsPassword = true;
    if (/missing volume|unexpected end|cannot find volume/i.test(line)) missing = true;
  }
  const engine = await SevenZip({
    print: observe, printErr: observe,
    stdin: () => { needsPassword = true; return null; }
  });
  const fs = engine.FS;
  const suffix = format.toLowerCase();
  const name = parts ? (suffix === 'zip' ? 'data.zip' : parts[0].name) : 'data.' + suffix;
  const inputs = parts ?? [{ name, data: file }];
  fs.mkdir('/in');
  fs.mkdir('/out');
  if (typeof FileReaderSync === 'function') {
    fs.mount(engine.WORKERFS, { blobs: inputs }, '/in');
  } else {
    for (const input of inputs) fs.writeFile('/in/' + input.name, new Uint8Array(await input.data.arrayBuffer()), { canOwn: true });
  }
  limitWrites(fs, base);
  let code;
  try {
    const args = ['x', '-y', '-aos', '-bd', '-mmt=1', '-o/out'];
    // Without an explicit container type 7-Zip may skip the outer archive
    // (in particular, a DEB's control.tar alongside data.tar).
    const type = { DEB: 'Ar', BZ2: 'bzip2', XZ: 'xz', ZST: 'zstd', LZMA: 'lzma', ZIPX: 'zip', CPIO: 'cpio' }[format];
    if (type) args.push('-t' + type);
    if (password) args.push('-p' + password);
    code = engine.callMain([...args, '--', '/in/' + name]);
  } catch (error) {
    if (isMemoryError(error) || outOfMemory) throw memoryError();
    if (error instanceof Error && /[\u3400-\u9fff]/u.test(error.message)) throw error;
    code = 2;
  }
  if (code === 8 || outOfMemory) throw memoryError();
  if (code !== 0) {
    if (needsPassword) throw passwordError();
    if (missing || parts) throw new Error('分卷缺失或压缩包不完整，请检查卷号、末卷和文件大小。');
    throw invalid();
  }
  const files = [];
  function visit(directory, prefix) {
    for (const child of fs.readdir(directory)) {
      if (child === '.' || child === '..') continue;
      const full = directory + '/' + child;
      const path = prefix + child;
      const { mode, size } = fs.lstat(full);
      if (fs.isDir(mode)) {
        files.push({ path, directory: true, size: 0 });
        visit(full, path + '/');
      } else if (fs.isFile(mode)) {
        const bytes = fs.lookupPath(full).node.contents;
        files.push({ path, directory: false, size, blob: new Blob(size ? [bytes.subarray(0, size)] : []) });
      } else throw unsafe();
    }
  }
  visit('/out', '');
  return files;
}

export async function decodeExtra(bytes, format, password, base) {
  // Bound the Rust decoder before it expands an entry. Allow for its growable
  // buffer, the final Blob and the extra input copy in linear memory.
  const available = Math.floor((workingLimit() - base - bytes.length) / 3);
  if (available <= 0) throw memoryError();
  const limit = Math.min(maxOutput, available);
  let emitted = 0;
  const files = [];
  const response = await fetch(new URL('./vendor/codecs.wasm', import.meta.url));
  if (!response.ok) throw new Error('解码组件加载失败，请刷新页面。');
  const { instance } = await WebAssembly.instantiate(await response.arrayBuffer(), { env: {
    emit(name, length, data, size, directory) {
      const memory = instance.exports.memory.buffer;
      emitted += size;
      checkMemory(base + memory.byteLength + emitted);
      const raw = new Uint8Array(memory, name, length);
      let path = new TextDecoder().decode(raw);
      if ((format === 'LZH' || format === 'LHA') && path.includes('\ufffd')) {
        // A Unicode directory may contain a legacy Shift-JIS basename or vice versa.
        const utf8 = new TextDecoder('utf-8', { fatal: true });
        const legacy = new TextDecoder('shift_jis');
        const parts = [];
        let start = 0;
        for (let i = 0; i <= raw.length; i++) {
          if (i < raw.length && raw[i] !== 47) continue;
          const component = raw.subarray(start, i);
          try { parts.push(utf8.decode(component)); }
          catch { parts.push(legacy.decode(component)); }
          start = i + 1;
        }
        path = parts.join('/');
      }
      files.push({ path, size, directory: Boolean(directory), blob: new Blob([new Uint8Array(memory, data, size)]) });
    }
  } });
  const pass = new TextEncoder().encode(password);
  const { allocate, memory, decode } = instance.exports;
  const start = allocate(bytes.length + pass.length);
  new Uint8Array(memory.buffer, start, bytes.length).set(bytes);
  new Uint8Array(memory.buffer, start + bytes.length, pass.length).set(pass);
  const code = decode(start, bytes.length, pass.length, format === 'ACE' ? 1 : format === 'LZ4' ? 0 : 2, limit);
  if (code === 2) throw passwordError();
  if (code === 3) throw limit < maxOutput ? memoryError() : sizeError();
  if (code || !files.length) throw invalid();
  return files;
}
