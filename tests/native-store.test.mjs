import assert from 'node:assert/strict';
import test from 'node:test';
import { archivePlan, headerLength } from '../formats.js';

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

test('successful large iOS extraction reads only signatures and adopts native output without copying', async () => {
  const { bridge, data, fs } = device();
  const item = { name: '照片.zip', path: '/照片.zip', parent: '', id: '1-2-3-4', size: 615723827, depth: 0 };
  bridge.index = JSON.stringify({ items: [item], receipts: [] });
  const store = await import('../library-store.js?large');
  const dir = 'Application Support/Kaibao/objects/';
  const file = { id: '5-6-7-8', path: '剪辑/a.mp4', media: '.mp4', directory: false, size: 2 ** 32 + 10 };
  const plan = archivePlan(item, [item]);
  data.set(dir + item.id, Buffer.alloc(headerLength));
  data.get(dir + item.id).write('UA\x03\x04');
  const read = fs.readFile;
  fs.readFile = opts => {
    assert.equal(opts.length, headerLength);
    assert.equal(opts.offset, 0);
    return read(opts);
  };
  fs.copy = fs.writeFile = () => assert.fail('must never copy payloads');
  let listeners = 0;
  bridge.addListener = (name, handler) => {
    assert.equal(name, 'extractionProgress');
    listeners++;
    bridge.tick = handler;
    return { remove: () => { listeners--; } };
  };
  bridge.extract = async ({ token, request }) => {
    const { ids, format, password } = JSON.parse(request);
    assert.deepEqual(ids, [item.id]);
    assert.equal(format, 'DZIP');
    if (password !== 'yes') return { data: JSON.stringify({ error: 'Password' }) };
    bridge.tick({ token, done: 456, total: file.size });
    data.set(dir + file.id + file.media, Buffer.from('mock video'));
    return { data: JSON.stringify({ files: [file], skipped: 0, format }) };
  };
  const retries = [];
  const progress = [];
  const run = () => store.extractNative(plan, [item], new AbortController().signal,
    ({ retry }) => { retries.push(retry); return 'yes'; },
    (...args) => progress.push(args), () => {});
  const commit = bridge.commit;
  bridge.commit = async () => { throw new Error('storage full'); };
  await assert.rejects(run(), /storage full/);
  assert.equal(data.size, 1);
  assert.deepEqual(retries, [false]);
  assert.deepEqual(progress.at(-1), [456, file.size]);
  bridge.commit = commit;
  const result = await run();
  assert.match(result.notice, /DZIP/);
  assert.equal(result.output.source, item.id);
  assert.equal(result.output.depth, 1);
  assert.equal(listeners, 0);
  const reopened = await import('../library-store.js?large-restart');
  const [folder] = await reopened.listItems(result.output);
  const [clip] = await reopened.listItems(folder);
  assert.equal(clip.size, file.size);
  assert.match(await reopened.mediaUrl(clip), /5-6-7-8\.mp4$/);
  await reopened.removeItem(result.output);
  assert.deepEqual([...data.keys()], [dir + item.id]);
});

test('aborting a native split job removes even a late success and never publishes partial output', async () => {
  const { bridge, data } = device();
  const items = [2, 1].map(i => ({ id: '1-1-1-' + i, parent: '', path: '/p.7z.00' + i, name: 'p.7z.00' + i, size: 2 ** 30 }));
  const dir = 'Application Support/Kaibao/objects/';
  bridge.index = JSON.stringify({ items, receipts: [] });
  const store = await import('../library-store.js?aborted');
  const plan = archivePlan(items[0], items);
  const header = Buffer.alloc(headerLength);
  header.set([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]);
  data.set(dir + items[1].id, header);
  const controller = new AbortController();
  let stopped;
  bridge.addListener = () => ({ remove() {} });
  bridge.stopExtraction = async ({ token }) => { stopped = token; };
  bridge.extract = async ({ token, request }) => {
    assert.deepEqual(JSON.parse(request).ids, ['1-1-1-1', '1-1-1-2']);
    controller.abort();
    assert.equal(stopped, token);
    data.set(dir + '6-6-6-6', Buffer.alloc(1));
    return { data: JSON.stringify({ files: [{ id: '6-6-6-6', path: 'a', size: 1 }] }) };
  };
  await assert.rejects(store.extractNative(plan, items, controller.signal, null, () => {}, () => {}), { name: 'AbortError' });
  assert.deepEqual([...data.keys()], [dir + items[1].id]);
  assert.deepEqual(await store.listItems(null), items);
});

test('batch transfer preserves archive links, rolls back failed copies and checks all selected roots', async () => {
  const { bridge, data, fs } = device();
  bridge.index = JSON.stringify({ items: [], receipts: [] });
  const lib = await import('../library-store.js?batch');
  const archive = await lib.importFile(null, [new File(['zip'], '项目.zip')]);
  const folder = await lib.saveFolder(archive, [archive], [{ path: '子目录/a.txt', directory: false, blob: new Blob(['document']) }]);
  const other = await lib.createFolder(null, '其他');
  const nested = await lib.createFolder(other, '内层');
  const target = await lib.createFolder(null, '目标');
  const group = [folder, other, archive];
  await assert.rejects(lib.transferItems(group, nested, true), /子文件夹/);
  const before = bridge.index;
  const copy = fs.copy;
  let count = 0;
  fs.copy = async request => {
    await copy(request);
    if (++count === 2) throw new Error('disk full');
  };
  await assert.rejects(lib.transferItems(group, target, true), /disk full/);
  assert.equal(bridge.index, before);
  assert.equal(data.size, 2);
  fs.copy = copy;
  const copied = await lib.transferItems(group, target, true);
  assert.equal(copied[0].source, copied[2].id);
  assert.notEqual(copied[0].source, archive.id);
  const [sub] = await lib.listItems(copied[0]);
  const [doc] = await lib.listItems(sub);
  assert.equal(await (await lib.readFile(doc)).text(), 'document');
  const moved = await lib.transferItems(copied, null, false);
  assert.deepEqual(moved.map(item => item.name), ['项目 (2)', '其他 (2)', '项目 (2).zip']);
  assert.equal(moved[0].source, moved[2].id);
  assert.deepEqual(await lib.listItems(target), []);
  assert.equal((await lib.listItems(moved[1]))[0].name, '内层');
  await assert.rejects(lib.removeItems([folder, { ...archive, id: 'changed' }]), /文件已更改/);
  assert.equal(data.size, 4);
  await lib.removeItems(moved);
  assert.equal(data.size, 2);
  assert.equal((await lib.listItems(folder))[0].name, '子目录');
  await lib.removeItems(group);
  assert.equal(data.size, 0);
  assert.deepEqual(await lib.listItems(null), [target]);
});

test('iOS shares the original archive by file URL and cleans only the temporary copy, even on cancel', async () => {
  const { fs, data } = device();
  const { shareNative } = await import('../save.js');
  const item = { name: '测试 资料.dzip', id: '1-2-3-4', size: 8 };
  const blob = createNativeStore().reference(item);
  const original = Buffer.from([85, 65, 3, 4, 255, 0, 8, 0]);
  data.set(blob.nativeFile.path, original);
  fs.readFile = async () => assert.fail('must not load the archive into JavaScript');
  const copy = fs.copy;
  fs.copy = async request => {
    assert.equal(request.directory, 'LIBRARY');
    assert.equal(request.toDirectory, 'CACHE');
    await copy(request);
    return { uri: 'file:///' + encodeURI(request.to) };
  };
  let folder, cancel = false;
  fs.mkdir = async ({ path }) => { folder = path; };
  fs.rmdir = async ({ path, directory, recursive }) => {
    assert.equal(path, folder);
    assert.equal(directory, 'CACHE');
    assert.ok(recursive);
    data.delete(path + '/' + item.name);
  };
  window.Capacitor.Plugins.Share = { async share({ files }) {
    const temp = folder + '/' + item.name;
    assert.deepEqual(files, ['file:///' + encodeURI(temp)]);
    assert.deepEqual(data.get(temp), original);
    if (cancel) throw new Error('Share canceled');
  } };
  const share = () => shareNative([{ name: item.name, blob }]);
  await share();
  assert.deepEqual([...data.keys()], [blob.nativeFile.path]);
  cancel = true;
  await assert.rejects(share(), /Share canceled/);
  assert.deepEqual([...data.keys()], [blob.nativeFile.path]);
  assert.deepEqual(data.get(blob.nativeFile.path), original);
});

test('Open In hands off only the named archive copy, falling back only when no menu exists', async () => {
  const { fs, data, bridge } = device();
  const { openWith } = await import('../save.js');
  const entry = { name: '📦 原始 文件.dzip', blob: createNativeStore().reference({ id: '1-2-3-4', size: 3 * 2 ** 30 }) };
  const source = entry.blob.nativeFile.path;
  data.set(source, Buffer.from([85, 65, 3, 4, 42]));
  fs.readFile = assert.fail;
  let folder, shares = 0, menus = 0;
  fs.mkdir = async ({ path }) => { folder = path; };
  fs.rmdir = async ({ path }) => {
    assert.equal(path, folder);
    data.delete(folder + '/' + entry.name);
  };
  const copy = fs.copy;
  fs.copy = async options => {
    await copy(options);
    return { uri: 'file:///' + encodeURI(options.to) };
  };
  window.Capacitor.Plugins.Share = { async share({ files }) {
    assert.deepEqual(files, ['file:///' + encodeURI(folder + '/' + entry.name)]);
    shares++;
  } };
  bridge.openWith = async args => {
    assert.deepEqual(args, { path: folder + '/' + entry.name });
    assert.deepEqual(data.get(args.path), data.get(source));
    return { available: ++menus === 1 };
  };
  await openWith({ ...entry, password: 'not-for-export' });
  assert.equal(shares, 0);
  assert.equal(data.size, 1);
  await openWith(entry);
  assert.equal(menus, 2);
  assert.equal(shares, 1);
  bridge.openWith = async () => { throw new Error('Share canceled'); };
  await assert.rejects(openWith(entry), /Share canceled/);
  assert.equal(shares, 1);
  delete bridge.openWith;
  await openWith(entry);
  assert.equal(shares, 2);
  assert.deepEqual([...data.keys()], [source]);
});

test('iOS batch save uses one share sheet and clears its temporary copies on failure', async () => {
  const { fs } = device();
  const { shareNative } = await import('../save.js');
  const shared = [];
  let cleanup = 0;
  window.Capacitor.Plugins.Share = { async share({ files }) { shared.push(files); } };
  fs.mkdir = async () => {};
  fs.rmdir = async () => { cleanup++; };
  fs.copy = async ({ to }) => ({ uri: 'file:///' + to });
  const entries = ['a.zip', 'b.rar'].map(name => ({ name, blob: { nativeFile: { directory: 'LIBRARY', path: name } } }));
  await shareNative(entries);
  assert.deepEqual(shared.map(files => files.map(uri => uri.split('/').at(-1))), [['a.zip', 'b.rar']]);
  fs.copy = async ({ from }) => {
    if (from === 'b.rar') throw new Error('disk full');
    return { uri: from };
  };
  await assert.rejects(shareNative(entries), /disk full/);
  assert.equal(shared.length, 1);
  assert.equal(cleanup, 2);
});

async function mixedDzip(content, password, zipCrypto = false) {
  const module = await import('../vendor/zip.js');
  const zip = globalThis.zip ?? module.default;
  const writer = new zip.ZipWriter(new zip.Uint8ArrayWriter(), { useWebWorkers: false });
  await writer.add('片段.mp4', new zip.Uint8ArrayReader(content), { password, zipCrypto, level: 0 });
  const bytes = Buffer.from(await writer.close());
  bytes.write('UA', 0); // PK central directory, UA local header, nonstandard trailer.
  return Buffer.concat([bytes, Buffer.alloc(97)]);
}

async function compatDevice(bytes, name, filename = '测试.dzip') {
  const { bridge, data, fs } = device();
  const item = { id: '1-2-3-4', name: filename, path: '/' + filename, parent: '', depth: 0, size: bytes.length };
  const path = 'Application Support/Kaibao/objects/' + item.id;
  bridge.index = JSON.stringify({ items: [item], receipts: [] });
  data.set(path, bytes);
  bridge.addListener = () => ({ remove() {} });
  bridge.extract = async () => ({ data: JSON.stringify({ error: 'Invalid' }) });
  const store = await import('../library-store.js?compat-' + name);
  const controller = new AbortController();
  const stages = [];
  const extract = (prompt = () => assert.fail('unexpected password prompt')) =>
    store.extractNative(archivePlan(item, [item]), [item], controller.signal, prompt,
      (done, total, stage) => stages.push(stage || [done, total]), () => stages.push('saving'));
  return { data, fs, bridge, store, controller, stages, extract };
}

test('iOS retries mixed DZIP records, prompts only for encryption and streams to a sibling folder', async () => {
  const content = Buffer.alloc(1400000, 67);
  const bytes = await mixedDzip(content, '密码');
  const original = Buffer.from(bytes);
  const { store, data, extract, stages, fs } = await compatDevice(bytes, 'aes');
  const read = fs.readFile;
  let maxRead = 0;
  fs.readFile = options => {
    maxRead = Math.max(maxRead, options.length);
    return read(options);
  };
  assert.equal(await extract(() => null), null);
  assert.equal(data.size, 1);
  const attempts = [];
  const result = await extract(({ retry }) => {
    attempts.push(retry);
    assert.ok(attempts.length <= 2);
    return retry ? '密码' : 'wrong';
  });
  assert.deepEqual(attempts, [false, true]);
  assert.deepEqual(stages.slice(-2), [[content.length, content.length], 'saving']);
  assert.equal(result.format, 'DZIP');
  assert.equal(result.output.name, '测试');
  assert.deepEqual((await store.listItems(null)).map(item => item.name), ['测试.dzip', '测试']);
  const [video] = await store.listItems(result.output);
  assert.equal(video.media, '.mp4');
  assert.deepEqual(Buffer.from(await (await store.readFile(video)).arrayBuffer()), content);
  assert.deepEqual(bytes, original);
  assert.ok(maxRead <= 768 * 1024);
});

test('iOS DZIP compatibility rolls back corrupt data, cancellation and failed writes', async () => {
  const bytes = await mixedDzip(Buffer.alloc(1400000, 42));
  const { data, fs, bridge, controller, extract } = await compatDevice(bytes, 'rollback');
  const initial = bridge.index;
  bytes[250] ^= 1;
  await assert.rejects(extract(), /校验/);
  assert.equal(data.size, 1);
  bytes[250] ^= 1;
  const append = fs.appendFile;
  fs.appendFile = async () => { throw new Error('disk full'); };
  await assert.rejects(extract(), /disk full/);
  assert.equal(data.size, 1);
  fs.appendFile = async options => { await append(options); controller.abort(); };
  await assert.rejects(extract(), { name: 'AbortError' });
  assert.equal(data.size, 1);
  assert.equal(bridge.index, initial);
});

test('iOS DZIP distinguishes missing footer from memory and storage failures', async () => {
  const bytes = Buffer.from('UA\x03\x04truncated');
  const { bridge, extract, stages } = await compatDevice(bytes, 'bad');
  await assert.rejects(extract(), /结束记录/);
  stages.length = 0;
  for (const [error, reason] of [['Memory', /内存/], ['Storage', /存储空间/]]) {
    bridge.extract = async () => ({ data: JSON.stringify({ error }) });
    await assert.rejects(extract(), reason);
  }
  assert.deepEqual(stages, [[0, 0], [0, 0]]);
});

test('iOS uses the exact submitted ZIP or DZIP password with the second reader before prompting again', async () => {
  for (const [filename, zipCrypto, failure] of [
    ['测试.zip', false, 'Password'], ['测试.dzip', true, 'Password'], ['数据.zip', true, 'Invalid']
  ]) {
    const password = zipCrypto ? 'AbC00123' : '007012';
    const bytes = await mixedDzip(Buffer.from('content'), password, zipCrypto);
    if (filename.endsWith('.zip')) bytes.write('PK', 0);
    const { bridge, store, extract, stages } = await compatDevice(bytes, filename, filename);
    const requests = [];
    bridge.extract = async ({ request }) => {
      const { password } = JSON.parse(request);
      requests.push(password);
      return { data: JSON.stringify({ error: password ? failure : 'Password' }) };
    };
    const attempts = [];
    const result = await extract(({ retry }) => {
      attempts.push(retry);
      assert.equal(attempts.length, 1);
      return password;
    });
    assert.deepEqual(requests, ['', password]);
    assert.deepEqual(attempts, [false]);
    assert.ok(stages.includes('正在用兼容模式验证密码…'));
    const [video] = await store.listItems(result.output);
    assert.equal(await (await store.readFile(video)).text(), 'content');
    assert.ok(!bridge.index.includes(password));
  }
});

test('after both readers reject a password, cancellation cleans up and a new password goes to native first', async () => {
  const bytes = await mixedDzip(Buffer.from('content'), 'Abc123');
  const { bridge, data, extract } = await compatDevice(bytes, 'retry-native');
  const requests = [];
  bridge.extract = async ({ request }) => {
    const { password } = JSON.parse(request);
    requests.push(password);
    const success = { files: [{ path: 'folder', directory: true }], skipped: 0, format: 'DZIP' };
    return { data: JSON.stringify(password === 'Abc123' ? success : { error: 'Password' }) };
  };
  assert.equal(await extract(({ retry }) => retry ? null : 'bad'), null);
  assert.equal(data.size, 1);
  const result = await extract(({ retry }) => retry ? 'Abc123' : 'bad');
  assert.equal(result.output.name, '测试');
  assert.deepEqual(requests, ['', 'bad', '', 'bad', 'Abc123']);
});

test('iOS does not retry passwords after an encrypted entry fails integrity checks', async () => {
  const bytes = await mixedDzip(Buffer.alloc(2048, 65), 'AbC00123');
  bytes[500] ^= 1;
  const { bridge, data, extract } = await compatDevice(bytes, 'bad-auth');
  bridge.extract = async () => ({ data: JSON.stringify({ error: 'Password' }) });
  await assert.rejects(extract(({ retry }) => {
    assert.equal(retry, false);
    return 'AbC00123';
  }), /校验/);
  assert.equal(data.size, 1);
});
