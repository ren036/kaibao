import assert from 'node:assert/strict';
import test from 'node:test';

globalThis.location = { protocol: 'capacitor:' };
const { createNativeStore } = await import('../native-store.js');
globalThis.FileReader = class {
  async readAsDataURL(blob) {
    this.result = 'data:;base64,' + Buffer.from(await blob.arrayBuffer()).toString('base64');
    this.onload();
  }
};

function device() {
  const data = new Map();
  const bridge = {
    async catalog() { return { data: this.index }; },
    async commit({ data }) { this.index = data; },
    async finish({ token }) { this.ack = token; }
  };
  const fs = {
    async writeFile({ path, data: encoded }) {
      data.set(path, Buffer.from(encoded, 'base64'));
      return { uri: path };
    },
    async appendFile({ path, data: encoded }) {
      data.set(path, Buffer.concat([data.get(path), Buffer.from(encoded, 'base64')]));
    },
    async stat({ path }) { return { size: data.get(path).length }; },
    async getUri({ path }) { return { uri: 'file:///' + path }; },
    async readdir({ path }) {
      return { files: [...data.keys()].filter(key => key.startsWith(path + '/'))
        .map(key => ({ name: key.slice(path.length + 1) })) };
    },
    async readFile({ path, offset, length }) {
      return { data: data.get(path).subarray(offset, offset + length).toString('base64') };
    },
    async copy({ from, to }) { data.set(to, Buffer.from(data.get(from))); },
    async deleteFile({ path }) { data.delete(path); }
  };
  globalThis.window = { Capacitor: { Plugins: { KaibaoFiles: bridge, Filesystem: fs }, convertFileSrc: uri => uri } };
  return { bridge, data, fs };
}

test('migration retains the old library until native writes and index commit succeed', async () => {
  const { bridge, data, fs } = device();
  const content = '中'.repeat(300000);
  const blob = new Blob([content], { type: 'text/plain' });
  const item = { id: '1-2-3-4', name: '旧.txt', parent: '', path: '/旧.txt', size: blob.size };
  let cleared = false;
  const store = createNativeStore({
    async items() { return [item]; },
    async file() { return blob; },
    async clear() { cleared = true; }
  });
  const append = fs.appendFile;
  fs.appendFile = async () => {};
  await assert.rejects(store.list(null), /原数据已保留/);
  assert.equal(cleared, false);
  assert.equal(bridge.index, undefined);
  assert.equal(data.size, 0);
  fs.appendFile = append;
  assert.deepEqual(await store.list(null), [item]);
  assert.equal(cleared, true);
  data.set('Application Support/Kaibao/objects/0-0-0-0', Buffer.from('partial'));
  const reopened = createNativeStore();
  const [persisted] = await reopened.list(null);
  assert.equal(data.size, 1);
  assert.equal(await (await reopened.read(persisted)).text(), content);
});

test('native inbox is durable across lost acknowledgements and file operations', async () => {
  const { bridge, data, fs } = device();
  bridge.index = JSON.stringify({ items: [], receipts: [] });
  const batch = { token: 'batch1', files: [{ name: '外层.zip', size: 3, uri: 'file:///inbox/1' }] };
  data.set(batch.files[0].uri, Buffer.from('zip'));
  let store = await import('../library-store.js?first');
  const finish = bridge.finish;
  bridge.finish = async () => { throw new Error('ack interrupted'); };
  await assert.rejects(store.receiveShared(batch), /ack interrupted/);
  bridge.finish = finish;
  store = await import('../library-store.js?restart');
  assert.equal(await store.receiveShared(batch), 0);
  assert.equal(bridge.ack, 'batch1');
  assert.equal((await store.listItems(null)).length, 1);
  const [archive] = await store.listItems(null);
  assert.equal(await (await store.readFile(archive)).text(), 'zip');
  const files = [{ path: 'sub/a.txt', blob: new Blob(['hello']) }, { path: 'empty', blob: new Blob() }];
  const abort = new AbortController();
  const stat = fs.stat;
  fs.stat = async file => { abort.abort(); return stat(file); };
  await assert.rejects(store.saveFolder(archive, [archive], files, abort.signal), { name: 'AbortError' });
  assert.equal(data.size, 2);
  fs.stat = stat;
  const commit = bridge.commit;
  bridge.commit = async () => { throw new Error('storage full'); };
  await assert.rejects(store.saveFolder(archive, [archive], files), /storage full/);
  assert.equal(data.size, 2);
  assert.deepEqual(await store.listItems(null), [archive]);
  bridge.commit = commit;
  const folder = await store.saveFolder(archive, [archive], files);
  const renamed = await store.renameItem(folder, '资料');
  assert.equal(renamed.source, archive.id);
  const copied = await store.transferItem(renamed, null, true);
  await store.removeItem(renamed);
  const [sub] = await store.listItems(copied);
  const [child] = await store.listItems(sub);
  assert.equal(await (await store.readFile(child)).text(), 'hello');
  await store.removeItem(copied);
  assert.equal(data.size, 2);
  assert.equal((await store.importFile(null, [new File(['x'], '外层.zip')])).name, '外层 (2).zip');
});

test('native media preview and export can refer to the original file without loading it', async () => {
  const { bridge, data, fs } = device();
  bridge.index = JSON.stringify({ items: [], receipts: [] });
  const store = await import('../library-store.js?media');
  const item = await store.importFile(null, [new File(['movie'], '假期.MP4')]);
  assert.equal(await (await store.readFile(item, undefined, 2)).text(), 'mo');
  fs.readFile = () => assert.fail('should use a file reference');
  const renamed = await store.renameItem(item, '影片.mp4');
  const { nativeFile } = await store.exportFile(renamed);
  assert.match(nativeFile.path, /objects\/[0-9-]+\.mp4$/);
  assert.equal(await store.mediaUrl(renamed), 'file:///' + nativeFile.path);
  await store.removeItem(renamed);
  assert.equal(data.size, 0);
});
