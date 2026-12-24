// Run with node --test tests/archives.test.mjs (Node 22+).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { archiveBase, archiveInput, archiveSignature, archiveTypo, extensionNotice, maxInput } from '../formats.js';
import { checkMemory, isMemoryError, memoryMessage, workingLimit } from '../memory.js';

// Drive the actual worker protocol, using zip.js's CommonJS export in Node.
const zipModule = await import('../vendor/zip.js');
globalThis.zip ??= zipModule.default;
let receive;
globalThis.self = { addEventListener(type, listener) { if (type === 'message') receive = listener; } };
await import('../worker.js');

async function unpack(input, answers = []) {
  const prompts = [];
  let result;
  self.postMessage = data => {
    if (data.kind === 'password') {
      prompts.push(data.retry);
      queueMicrotask(() => receive({ data: { action: 'password', value: answers.shift() ?? null } }));
    } else if (data.kind !== 'progress') result = data;
  };
  await receive({ data: { action: 'unpack', ...input } });
  return { prompts, ...result };
}

const part = (name, text = name) => new File([text], name);
const group = (list, index = 0) => archiveInput(list[index], list, item => item);

test('memory protection distinguishes working memory from storage and format errors', () => {
  assert(workingLimit(1) < workingLimit(4));
  assert.throws(() => checkMemory(workingLimit() + 1), { message: memoryMessage });
  assert(isMemoryError(new RangeError('Array buffer allocation failed')));
  assert(isMemoryError(new Error('Aborted(OOM)')));
  assert(!isMemoryError(new Error('memory access out of bounds')));
  assert(!isMemoryError(new DOMException('Storage quota exceeded', 'QuotaExceededError')));
});

test('a small ZIP declaring a large file stops before allocating the output on a low-memory device', async t => {
  const writer = new zip.ZipWriter(new zip.Uint8ArrayWriter(), { useWebWorkers: false });
  await writer.add('large.txt', new zip.TextReader('test'));
  const data = Buffer.from(await writer.close());
  const central = data.indexOf(Buffer.from([0x50, 0x4b, 1, 2]));
  assert(central > 0);
  data.writeUInt32LE(110 * 1024 * 1024, central + 24);
  const previous = Object.getOwnPropertyDescriptor(navigator, 'deviceMemory');
  Object.defineProperty(navigator, 'deviceMemory', { value: 2, configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(navigator, 'deviceMemory', previous);
    else delete navigator.deviceMemory;
  });
  const result = await unpack({ file: part('large.zip', data) });
  assert.equal(result.kind, 'error');
  assert.equal(result.message, memoryMessage);
  assert.equal(result.files, undefined);
});

test('allocation failures stop without reporting a bad suffix or prompting for a password', async () => {
  const file = part('资料.ziip', await readFile(new URL('../assets/example.zip', import.meta.url)));
  file.arrayBuffer = async () => { throw new RangeError('Array buffer allocation failed'); };
  const result = await unpack({ file });
  assert.equal(result.kind, 'error');
  assert.equal(result.message, memoryMessage);
  assert.equal(result.files, undefined);
  assert.deepEqual(result.prompts, []);
});

test('split input stops between volumes on a memory warning', async () => {
  const files = [part('x.001'), part('x.002')];
  const controller = new AbortController();
  const reads = [];
  await assert.rejects(archiveInput(files[0], files, file => {
    reads.push(file.name);
    controller.abort(new Error(memoryMessage));
    return file;
  }, controller.signal), { message: memoryMessage });
  assert.deepEqual(reads, ['x.001']);
});

test('numeric volumes are sorted, scoped by stem and joined without renaming the source', async () => {
  const input = await group([part('notes.txt.002', 'two'), part('NOTES.txt.001', 'one'), part('other.001')]);
  assert.equal(input.source.name, 'NOTES.txt.001');
  assert.equal(input.file.name, 'NOTES.txt');
  const result = await unpack(input);
  assert.equal(result.kind, 'unpack');
  assert.equal(await result.files[0].blob.text(), 'onetwo');
  assert.equal(archiveBase('backup.tar.xz.001'), 'backup');
  assert.equal(archiveBase('项目.part01.rar'), '项目');
});

test('split ZIP and RAR use the correct initial file and preserve volume boundaries', async () => {
  for (const [names, expected] of [
    [['x.Z02', 'X.zip', 'x.z01'], ['data.z01', 'data.z02', 'data.zip']],
    [['x.part02.rar', 'x.part01.rar'], ['data.part1.rar', 'data.part2.rar']],
    [['x.r00', 'x.rar'], ['data.rar', 'data.r00']]
  ]) {
    const input = await group(names.map(name => part(name)));
    assert.equal(input.file.name, names[1]);
    assert.deepEqual(input.parts.map(p => p.name), expected);
  }
});

test('missing, duplicate, empty and oversized parts fail before extracting', async () => {
  for (const files of [
    [part('x.7z.001'), part('x.7z.003')],
    [part('x.z01')],
    [part('x.r00')],
    [part('x.part1.rar'), part('x.part01.rar')],
    [part('x.001', ''), part('x.002')],
    [{ name: 'x.001', size: maxInput }, part('x.002')]
  ]) await assert.rejects(group(files), /分卷|末卷/);
});

test('AES and ZipCrypto require an explicit password, retry and allow cancellation', async () => {
  for (const zipCrypto of [false, true]) {
    const password = zipCrypto ? 'example' : '示例密码';
    const writer = new zip.ZipWriter(new zip.Uint8ArrayWriter(), { useWebWorkers: false });
    await writer.add('note.txt', new zip.TextReader('verified'), { password, zipCrypto });
    const data = await writer.close();
    const input = await group([part('secret.zip.002', data.slice(30)), part('secret.zip.001', data.slice(0, 30))]);
    assert.equal((await unpack(input)).kind, 'cancel');
    const result = await unpack(input, ['incorrect', password]);
    assert.deepEqual(result.prompts, [false, true]);
    assert.equal(result.kind, 'unpack');
    assert.equal(await result.files[0].blob.text(), 'verified');
  }
});

test('unpacking validates the password while reading each encrypted file once', async t => {
  const writer = new zip.ZipWriter(new zip.Uint8ArrayWriter(), { useWebWorkers: false });
  const names = ['one.txt', 'inner/two.txt'];
  for (const name of names) await writer.add(name, new zip.TextReader(name), { password: 'example' });
  const reads = [];
  const original = zip.ZipReader.prototype.getEntriesGenerator;
  t.mock.method(zip.ZipReader.prototype, 'getEntriesGenerator', async function* (...args) {
    for await (const entry of original.apply(this, args)) {
      const read = entry.getData.bind(entry);
      entry.getData = (...options) => {
        reads.push(entry.filename);
        return read(...options);
      };
      yield entry;
    }
  });
  const result = await unpack({ file: part('protected.zip', await writer.close()) }, ['example']);
  assert.deepEqual(result.prompts, [false]);
  assert.deepEqual(reads, names);
  assert.deepEqual(await Promise.all(result.files.map(file => file.blob.text())), names);
});

test('a damaged encrypted ZIP reports failed integrity instead of asking for the same password', async () => {
  const writer = new zip.ZipWriter(new zip.Uint8ArrayWriter(), { useWebWorkers: false });
  await writer.add('data.txt', new zip.TextReader('text'.repeat(500)), { password: 'test123', level: 0 });
  const bytes = await writer.close();
  bytes[450] ^= 1;
  const result = await unpack({ file: part('test.zip', bytes) }, ['test123']);
  assert.deepEqual(result.prompts, [false]);
  assert.equal(result.kind, 'error');
  assert.match(result.message, /校验/);
});

test('one valid encrypted entry followed by a different password does not restart the archive', async () => {
  const writer = new zip.ZipWriter(new zip.Uint8ArrayWriter(), { useWebWorkers: false });
  await writer.add('one.txt', new zip.TextReader('one'), { password: 'one123' });
  await writer.add('two.txt', new zip.TextReader('two'), { password: 'two456' });
  const result = await unpack({ file: part('test.zip', await writer.close()) }, ['one123']);
  assert.deepEqual(result.prompts, [false]);
  assert.equal(result.kind, 'error');
  assert.match(result.message, /多个密码/);
});

test('ordinary ZIPs preserve nested archives and relative paths as files', async () => {
  const file = part('example.zip', await readFile(new URL('../assets/example.zip', import.meta.url)));
  const result = await unpack({ file });
  assert.equal(result.kind, 'unpack');
  assert(result.files.some(item => item.path === '笔记/周末清单.txt'));
  assert(result.files.some(item => item.path.endsWith('.zip')));
});

test('an incorrect suffix is a hint, never proof of an archive format', async () => {
  const data = await readFile(new URL('../assets/example.zip', import.meta.url));
  assert.equal(archiveSignature(data.subarray(0, 8)), 'ZIP');
  assert.equal(archiveTypo('内层/图片.ZIIP'), '.zip');
  assert.equal(archiveTypo('文档.zip.001'), '');
  assert.equal(archiveTypo('图片.jpg'), '');
  const file = part('内层.ziip', data);
  const result = await unpack({ file });
  assert.equal(result.kind, 'unpack');
  assert.match(result.notice, /\.ziip.*ZIP/);
  assert.equal(file.name, '内层.ziip');
  assert.equal((await unpack({ file: part('备份.raar', data) })).format, 'ZIP');
  const bad = await unpack({ file: part('损坏.ziip', 'bad') });
  assert.equal(bad.kind, 'error');
  assert.match(bad.message, /\.ziip.*\.zip/);
  const split = await unpack(await group([part('资料.001', data.subarray(0, 30)), part('资料.002', data.subarray(30))]));
  assert.equal(split.notice, '');
});

test('supported but mismatched extensions are reported after successful decoding', async () => {
  const data = await readFile(new URL('../assets/example.zip', import.meta.url));
  const rarHeader = Uint8Array.of(0x52, 0x61, 0x72, 0x21, 0x1a, 7, 1, 0);
  assert.equal(archiveSignature(rarHeader), 'RAR');
  assert.match(extensionNotice('照片.zip', 'RAR'), /\.zip.*不符.*RAR 格式解压/);
  for (const input of [
    { file: part('照片.RAR', data) },
    { file: part('照片.tar.gz', data) },
    await group([part('照片.7z.001', data.slice(0, 30)), part('照片.7z.002', data.slice(30))])
  ]) {
    const result = await unpack(input);
    assert.equal(result.kind, 'unpack');
    assert.equal(result.format, 'ZIP');
    assert.match(result.notice, /后缀.*不符.*已自动按 ZIP 格式解压/);
    assert(result.files.some(file => file.path === '旅行资料.zip'));
  }
});

test('aliases, ZIP-based packages and TAR combinations do not trigger warnings', () => {
  for (const [format, suffixes] of [
    ['ZIP', ['Zip', 'apk', 'ipa', 'jar', 'zipx']], ['ZIPX', ['zipx']],
    ['LZH', ['lha', 'lzh']], ['GZ', ['gz', 'gzip']], ['ZST', ['zstd', 'zst']],
    ['TAR.GZ', ['tgz', 'tar.GZ', 'tar.gzip', 'gz']], ['TAR.BZ2', ['tbz', 'tbz2', 'tar.bzip2']],
    ['TAR.XZ', ['txz', 'tar.xz']], ['TAR.ZST', ['tzst', 'tar.zstd']], ['DZIP', ['Dzip']]
  ]) {
    for (const ext of suffixes) assert.equal(extensionNotice('项目.1.' + ext, format), '', ext);
  }
  assert.match(extensionNotice('资料.tar.gz', 'TAR.XZ'), /\.tar\.gz.*TAR\.XZ/);
  assert.match(extensionNotice('照片.apk', 'RAR'), /\.apk.*RAR/);
});

test('a misleading TAR or ZIP suffix does not force an ordinary GZIP stream into the wrong decoder', async () => {
  for (const name of ['笔记.txt.tgz', '笔记.txt.zip']) {
    const result = await unpack({ file: part(name, gzipSync('内容')) });
    assert.equal(result.format, 'GZ');
    assert.match(result.notice, /不符.*GZ 格式解压/);
    assert.equal(result.files[0].path, '笔记.txt');
    assert.equal(await result.files[0].blob.text(), '内容');
  }
});
