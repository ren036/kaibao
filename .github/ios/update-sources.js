const repository = 'ren036/kaibao';
const releases = 'https://github.com/' + repository + '/releases';
const api = 'https://api.github.com/repos/' + repository + '/releases/latest';
const metadata = releases + '/latest/download/Kaibao-web.json';
const officialHosts = new Set(['api.github.com', 'github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);

// Trust only the project's GitHub release for both the tag and the checksum.
// An accelerator can deliver the ZIP but must never choose what to install.
async function readRelease(http, url) {
  const response = await http.get({
    url, headers: { Accept: 'application/json', 'Cache-Control': 'no-cache', 'User-Agent': 'Kaibao-iOS' },
    responseType: 'json', connectTimeout: 8000, readTimeout: 8000
  });
  const final = new URL(response.url || url);
  if (response.status !== 200 || final.protocol !== 'https:' || !officialHosts.has(final.host)) {
    throw new Error('无法读取官方发布信息。');
  }
  const release = response.data;
  const tag = release?.tag_name;
  const match = typeof tag === 'string' && /^web-r([1-9]\d*)-([a-f0-9]{16})$/.exec(tag);
  if (!match || !Number.isSafeInteger(Number(match[1])) || release.draft || release.prerelease) {
    throw new Error('更新版本无效。');
  }
  const asset = release.assets?.find(item => item.name === 'Kaibao-web.zip');
  const digest = /^sha256:([a-f0-9]{64})$/.exec(asset?.digest);
  if (!digest || asset.state !== 'uploaded' || !Number.isSafeInteger(asset.size) || asset.size <= 0) {
    throw new Error('更新包缺少校验信息。');
  }
  return {
    revision: Number(match[1]), runtime: match[2], bundleId: tag, checksum: digest[1],
    bytes: asset.size, url: releases + '/download/' + tag + '/Kaibao-web.zip'
  };
}

export async function latestBundle(http) {
  try {
    return await readRelease(http, api);
  } catch {
    return readRelease(http, metadata);
  }
}

export const sources = {
  github: { label: 'GitHub 直连', prefix: '' },
  auto: { label: '国内加速 · 自动换线' },
  first: { label: '加速 1 · gh-proxy.org', prefix: 'https://gh-proxy.org/' },
  second: { label: '加速 2 · ghproxy.net', prefix: 'https://ghproxy.net/' }
};

export function downloadError(error) {
  const message = String(error?.message || '');
  if (/no space|disk full|out of space|磁盘.*满|空间不足|没有足够.*空间/i.test(message)) return '设备存储空间不足';
  if (/signature|checksum|校验/i.test(message)) return '更新包校验失败';
  if (/index\.html|unzip|archive|解压/i.test(message)) return '更新包解压失败';
  if (/timeout|timed out|超时/i.test(message)) return '连接超时';
  if (/offline|not connected|未连接|离线/i.test(message)) return '网络未连接';
  return '下载失败';
}

// Probe only the two public accelerators, and only after the user opts in.
// Never start concurrent native downloads for the same bundle.
async function candidates(http, bundle, choice) {
  if (choice !== 'auto') return [Object.hasOwn(sources, choice) ? choice : 'github'];
  const mirrors = ['first', 'second'];
  try {
    const fastest = await Promise.any(mirrors.map(async key => {
      const result = await http.request({
        method: 'HEAD', url: sources[key].prefix + bundle.url,
        connectTimeout: 4500, readTimeout: 4500
      });
      const length = Number(result.headers?.['content-length']);
      if (result.status !== 200 || (length > 0 && length !== bundle.bytes)) throw new Error();
      return key;
    }));
    if (fastest === 'second') mirrors.reverse();
  } catch { /* A mirror may serve GET but reject HEAD. */ }
  return [...mirrors, 'github'];
}

export async function downloadUpdate(http, live, bundle, choice, onSource) {
  const { bundleId, checksum, url } = bundle;
  const routes = await candidates(http, bundle, choice);
  for (const [index, key] of routes.entries()) {
    const source = sources[key];
    onSource(source.label, index, routes.length);
    try {
      await live.downloadBundle({ bundleId, checksum, url: source.prefix + url, artifactType: 'zip' });
      return;
    } catch (error) {
      if (error.code === 'BUNDLE_ALREADY_EXISTS' && (await live.getDownloadedBundles()).bundleIds.includes(bundleId)) return;
      const reason = downloadError(error);
      if (reason === '设备存储空间不足' || reason === '更新包解压失败' || reason === '网络未连接' ||
          error.code === 'BUNDLE_ALREADY_EXISTS' || index + 1 === routes.length) throw error;
    }
  }
}
