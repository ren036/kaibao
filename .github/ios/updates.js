import { createUpdateDialog } from './update-dialog.js';
import { version } from './version.js';

const repository = 'ren036/kaibao';
const { LiveUpdate, CapacitorHttp } = window.Capacitor.Plugins;
let ui;
let offered = 0;
let lastCheck = 0;
const size = bytes => (bytes / 1024 / 1024).toFixed(2) + ' MiB';

async function latestBundle() {
  const response = await CapacitorHttp.get({
    url: `https://api.github.com/repos/${repository}/releases/latest`,
    headers: { Accept: 'application/vnd.github+json', 'Cache-Control': 'no-cache', 'User-Agent': 'Kaibao-iOS' },
    responseType: 'json',
    connectTimeout: 10000
  });
  const release = response.data;
  const match = /^web-r([1-9]\d*)-([a-f0-9]{16})$/.exec(release?.tag_name);
  if (response.status !== 200 || !match || release.draft || release.prerelease) {
    throw new Error('无法读取更新版本。');
  }
  const asset = release.assets.find(item => item.name === 'Kaibao-web.zip');
  const digest = /^sha256:([a-f0-9]{64})$/.exec(asset?.digest);
  if (!digest || asset.state !== 'uploaded') throw new Error('更新包缺少校验信息。');
  return {
    revision: Number(match[1]),
    runtime: match[2],
    bundleId: release.tag_name,
    checksum: digest[1],
    bytes: asset.size,
    url: `https://github.com/${repository}/releases/download/${release.tag_name}/Kaibao-web.zip`
  };
}

async function reload(revision) {
  ui.show(revision, { title: '正在更新', text: '即将重新打开开包…' });
  try {
    await LiveUpdate.reload();
  } catch {
    ui.show(revision, {
      title: '重新加载失败', text: '更新已下载，可以重试或关闭应用后重新打开。',
      label: '重试', run: () => reload(revision)
    });
  }
}

async function install(bundle) {
  const { revision, bundleId, checksum, url } = bundle;
  ui.show(revision, {
    title: '正在下载更新', text: '收起后继续下载，完成时不会打断操作。', downloading: true
  });
  let listener;
  try {
    const downloaded = await LiveUpdate.getDownloadedBundles();
    if (!downloaded.bundleIds.includes(bundleId)) {
      listener = await LiveUpdate.addListener('downloadBundleProgress', event => {
        if (event.bundleId !== bundleId) return;
        const total = event.totalBytes > 0 ? event.totalBytes : bundle.bytes;
        if (!total || !Number.isFinite(event.downloadedBytes)) return;
        const done = Math.min(event.downloadedBytes, total);
        ui.updateProgress(done, total, done === total ? '正在校验更新包…' : size(done) + ' / ' + size(total));
      });
      await LiveUpdate.downloadBundle({ bundleId, checksum, url, artifactType: 'zip' });
    }
    ui.updateProgress(1, 1, '正在准备更新…');
    await LiveUpdate.setNextBundle({ bundleId });
  } catch {
    ui.show(revision, {
      title: '更新未完成', text: '下载或校验失败，当前版本仍可使用。请检查网络后重试。',
      label: '重新下载', run: () => install(bundle)
    });
    return;
  } finally {
    await listener?.remove().catch(() => {});
  }

  if (ui.canReload) return reload(revision);
  ui.show(revision, {
    title: '更新已就绪', text: '可以立即重新加载，也可以等下次启动时生效。',
    run: () => reload(revision)
  });
}

async function checkForUpdate(manual = false) {
  if (ui.action.disabled || offered) return;
  lastCheck = Date.now();
  ui.action.disabled = true;
  ui.message(manual ? '正在检查更新…' : '');
  try {
    const bundle = await latestBundle();
    const { revision, bytes } = bundle;
    if (revision <= version.revision) {
      if (manual) ui.message('已是最新版本。');
      return;
    }
    if (bundle.runtime !== version.runtime) {
      offered = revision;
      ui.show(revision, { title: '需要新版安装包', text: '本次更新包含新的 iOS 组件，请安装新版 IPA。' });
      return;
    }
    const blocked = await LiveUpdate.getBlockedBundles();
    if (blocked.bundleIds.includes(bundle.bundleId)) {
      ui.message('已跳过启动失败的版本，等待下一次更新。');
      return;
    }
    offered = revision;
    ui.show(revision, {
      title: '发现新版本',
      text: (bytes > 0 ? '更新包大小为 ' + size(bytes) + '。' : '') + '校验通过后将自动重新加载，已保存的文件会保留。',
      run: () => install(bundle)
    });
  } catch {
    if (manual) ui.message('暂时无法检查更新，请检查网络后重试。');
  } finally {
    ui.action.disabled = false;
  }
}

export async function startUpdates() {
  // Signal startup before waiting on the network to avoid a false rollback.
  const { rollback } = await LiveUpdate.ready();
  ui = createUpdateDialog(version.revision, () => checkForUpdate(true));
  if (rollback) {
    ui.message('上次更新启动失败，已恢复安装包内置版本。');
    return;
  }
  window.addEventListener('online', () => checkForUpdate());
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && Date.now() - lastCheck > 5 * 60 * 1000) checkForUpdate();
  });
  await checkForUpdate();
}
