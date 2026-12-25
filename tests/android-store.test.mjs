import test from 'node:test';
import assert from 'node:assert/strict';
import { archivePlan, headerLength } from '../formats.js';

globalThis.location = { protocol: 'https:' };
globalThis.window = { Capacitor: { getPlatform: () => 'android', Plugins: {} } };
const { isNativeAndroid, isNative, isNativeIOS } = await import('../save.js');

function device() {
  const data = new Map();
  const plugin = {
    async catalog() { return { data: this.index }; },
    async commit({ data }) { this.index = data; },
    async readdir() { return { files: [] }; },
    async copy({ from, to, toDirectory }) {
      assert.equal(toDirectory, 'DATA');
      assert.equal(from, 'picker-id');
      data.set(to, 3 * 2 ** 30);
    },
    async stat({ path }) { return { size: data.get(path) }; },
    async deleteFile({ path }) { data.delete(path); },
    async readFile({ offset, length, directory }) {
      assert.equal(directory, 'DATA');
      assert.ok(length <= headerLength);
      this.lastOffset = offset;
      const bytes = Buffer.alloc(length);
      if (!offset) bytes.write('PK\x03\x04');
      return { data: bytes.toString('base64') };
    },
    async addListener(name, fn) {
      assert.equal(name, 'extractionProgress');
      this.progress = fn;
      return { remove: () => { this.progress = null; } };
    }
  };
  window.Capacitor.Plugins.KaibaoFiles = plugin;
  return { plugin, data };
}

test('Android uses picked file IDs, 64-bit offsets and native output without whole-file bridge transfers', async () => {
  assert.ok(isNative && isNativeAndroid && !isNativeIOS);
  const { plugin } = device();
  const store = await import('../library-store.js?android');
  const item = await store.importFile(null, [{ name: '安卓.zip', size: null, uri: 'picker-id' }]);
  assert.equal(item.size, 3 * 2 ** 30);
  const signal = new AbortController().signal;
  const read = await store.archiveReader(item, signal);
  await read(item.size - 64, 64);
  assert.equal(plugin.lastOffset, item.size - 64);
  const plan = archivePlan(item, [item]);
  const progress = [];
  plugin.extract = async ({ token, request }) => {
    const { ids, format } = JSON.parse(request);
    assert.equal(format, 'ZIP');
    assert.deepEqual(ids, [item.id]);
    plugin.progress({ token, done: 100, total: 250 });
    const files = [{ path: '视频.mp4', id: '1-2-3-4', size: 2 ** 32 + 1, media: '.mp4', directory: false }];
    return { data: JSON.stringify({ files, skipped: 0, format }) };
  };
  const result = await store.extractNative(plan, [item], signal, assert.fail, (...p) => progress.push(p), () => {});
  assert.equal(result.output.source, item.id);
  const [video] = await store.listItems(result.output);
  assert.equal(video.size, 2 ** 32 + 1);
  assert.equal(video.media, '.mp4');
  assert.deepEqual(progress.at(-1), [100, 250]);
  assert.equal(plugin.progress, null);
  assert.equal(JSON.parse(plugin.index).items.length, 3);
});

test('Android Open With retains only a successfully handed off cache copy for asynchronous readers', async () => {
  const { plugin } = device();
  const { openWith } = await import('../save.js');
  const entry = { name: '相册.dzip', blob: { nativeFile: { directory: 'DATA', path: 'Application Support/Kaibao/objects/1-2-3-4' } } };
  let pending, cleanup = 0;
  plugin.mkdir = async () => {};
  plugin.rmdir = async () => { cleanup++; };
  plugin.copy = async ({ from, to, toDirectory }) => {
    assert.equal(from, entry.blob.nativeFile.path);
    assert.equal(toDirectory, 'CACHE');
    assert.ok(to.endsWith('/相册.dzip'));
    pending = to;
    return { uri: 'file:///' + to };
  };
  plugin.openWith = async args => {
    assert.deepEqual(args, { path: pending });
    return { available: true };
  };
  await openWith(entry);
  assert.equal(cleanup, 0);
  plugin.openWith = async () => { throw new Error('no access'); };
  await assert.rejects(openWith(entry), /no access/);
  assert.equal(cleanup, 1);
});

test('Android cancel stops the matching job and discards late output while retaining the archive', async () => {
  const { data, plugin } = device();
  const store = await import('../library-store.js?android-cancel');
  const item = await store.importFile(null, [{ name: '取消.zip', size: null, uri: 'picker-id' }]);
  const controller = new AbortController();
  plugin.extract = async ({ token }) => {
    plugin.stopExtraction = async args => { plugin.stopped = args.token === token; };
    controller.abort();
    const file = { id: '4-3-2-1', path: 'partial', size: 123, media: '', directory: false };
    data.set('Application Support/Kaibao/objects/' + file.id, file.size);
    return { data: JSON.stringify({ files: [file], skipped: 0, format: 'ZIP' }) };
  };
  await assert.rejects(store.extractNative(archivePlan(item, [item]), [item], controller.signal,
    assert.fail, () => {}, assert.fail), { name: 'AbortError' });
  assert.equal(plugin.stopped, true);
  assert.equal(plugin.progress, null);
  assert.deepEqual([...data.values()], [item.size]);
  assert.deepEqual(await store.listItems(null), [item]);
});
