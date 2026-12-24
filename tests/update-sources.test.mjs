import test from 'node:test';
import assert from 'node:assert/strict';
import { latestBundle, downloadUpdate, downloadError } from '../.github/ios/update-sources.js';

const tag = 'web-r17-2303ee29f2dc9dfa';
const zip = 'https://github.com/ren036/kaibao/releases/download/' + tag + '/Kaibao-web.zip';
const checksum = 'b'.repeat(64);
const bundle = { bundleId: tag, url: zip, checksum, bytes: 1234 };
const asset = {
  name: 'Kaibao-web.zip', state: 'uploaded', size: bundle.bytes, digest: 'sha256:' + checksum,
  browser_download_url: 'https://example.org/other.zip'
};
const release = { tag_name: tag, assets: [asset] };
const response = { status: 200, data: release };
const noop = () => {};

test('release only determines revision, runtime, bytes and checksum, never the download host', async () => {
  const actual = await latestBundle({ get: async () => response });
  assert.deepEqual(actual, { ...bundle, revision: 17, runtime: '2303ee29f2dc9dfa' });
});

test('GitHub API failure uses the GitHub release manifest', async () => {
  const requests = [];
  const actual = await latestBundle({ get: async ({ url }) => {
    requests.push(url);
    if (requests.length === 1) return { status: 403 };
    return { ...response, url: 'https://release-assets.githubusercontent.com/asset' };
  } });
  assert.deepEqual(requests, [
    'https://api.github.com/repos/ren036/kaibao/releases/latest',
    'https://github.com/ren036/kaibao/releases/latest/download/Kaibao-web.json'
  ]);
  assert.equal(actual.checksum, checksum);
});

test('invalid or untrusted metadata cannot supply an update', async () => {
  for (const invalid of [
    { ...response, url: 'https://github.com.example.org/manifest' },
    { ...response, url: 'http://github.com/manifest' },
    ...[{ tag_name: tag + '/other' }, { prerelease: true }, { draft: true },
      { assets: [{ ...asset, digest: '' }] }, { assets: [{ ...asset, size: 0 }] }
    ].map(fields => ({ ...response, data: { ...release, ...fields } }))
  ]) {
    await assert.rejects(latestBundle({ get: async () => invalid }));
  }
});

test('direct, invalid preference and manual choices never probe other hosts', async () => {
  for (const [choice, prefix] of [
    ['github', ''], ['constructor', ''], [undefined, ''],
    ['first', 'https://gh-proxy.org/'], ['second', 'https://ghproxy.net/']
  ]) {
    const calls = [];
    const http = { request: async () => calls.push('probe') };
    const live = { downloadBundle: async ({ url }) => { calls.push(url); throw new Error('timeout'); } };
    await assert.rejects(downloadUpdate(http, live, bundle, choice, noop), /timeout/);
    assert.deepEqual(calls, [prefix + zip]);
  }
});

test('auto uses the responsive mirror first, retries sequentially and pins the checksum', async () => {
  const calls = [];
  const heads = [];
  const http = { request: async ({ method, url }) => {
    heads.push([method, url]);
    return { status: url.startsWith('https://ghproxy.net/') ? 200 : 503 };
  } };
  const live = { downloadBundle: async options => {
    calls.push(options);
    if (calls.length === 1) throw new Error('Checksum mismatch');
    if (calls.length === 2) throw new Error('Timed out');
  } };
  const attempts = [];
  await downloadUpdate(http, live, bundle, 'auto', (_, index, total) => attempts.push([index, total]));
  const first = 'https://gh-proxy.org/' + zip;
  const second = 'https://ghproxy.net/' + zip;
  assert.deepEqual(heads, [['HEAD', first], ['HEAD', second]]);
  assert.deepEqual(calls, [second, first, zip].map(url => ({ url, checksum, bundleId: tag, artifactType: 'zip' })));
  assert.deepEqual(attempts, [[0, 3], [1, 3], [2, 3]]);
});

test('HEAD unsupported still tries GET, failed verification never reports success', async () => {
  let attempts = 0;
  const live = { downloadBundle: async () => { attempts++; throw new Error('checksum mismatch'); } };
  const http = { request: async () => { throw new Error('unsupported'); } };
  await assert.rejects(downloadUpdate(http, live, bundle, 'auto', noop), /checksum/);
  assert.equal(attempts, 3);
  assert.equal(downloadError(new Error('checksum mismatch')), '更新包校验失败');
});

test('local failures stop immediately and a cache race requires the exact bundle', async () => {
  const http = { request: async () => ({ status: 405 }) };
  for (const message of ['no space left', 'offline', 'unzip failed']) {
    let attempts = 0;
    const live = { downloadBundle: async () => { attempts++; throw new Error(message); } };
    await assert.rejects(downloadUpdate(http, live, bundle, 'auto', noop));
    assert.equal(attempts, 1);
  }
  const ids = [];
  const live = {
    downloadBundle: async () => { throw Object.assign(new Error('duplicate'), { code: 'BUNDLE_ALREADY_EXISTS' }); },
    getDownloadedBundles: async () => ({ bundleIds: ids })
  };
  await assert.rejects(downloadUpdate(http, live, bundle, 'auto', noop), /duplicate/);
  ids.push(tag);
  await downloadUpdate(http, live, bundle, 'auto', noop);
});
