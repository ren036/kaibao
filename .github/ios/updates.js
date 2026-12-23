import { version } from './version.js';

const repository = 'ren036/kaibao';
const { LiveUpdate, CapacitorHttp } = window.Capacitor.Plugins;
const action = document.getElementById('update-action');
const status = document.getElementById('update-status');

function message(text) {
  status.textContent = text;
  status.hidden = !text;
}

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
    url: `https://github.com/${repository}/releases/download/${release.tag_name}/Kaibao-web.zip`
  };
}

async function applyUpdate() {
  if (!window.confirm('立即重新加载开包？当前打开的文件会关闭。')) return;
  action.disabled = true;
  try {
    await LiveUpdate.reload();
  } catch {
    message('重新加载失败，请关闭应用后再打开。');
    action.disabled = false;
  }
}

async function checkForUpdate(manual) {
  if (action.disabled) return;
  action.disabled = true;
  message(manual ? '正在检查更新…' : '');
  let downloading = false;
  try {
    const bundle = await latestBundle();
    if (bundle.revision <= version.revision) {
      if (manual) message('已是最新版本。');
      return;
    }
    if (bundle.runtime !== version.runtime) {
      message('新版需要更新 iOS 组件，请安装新版 IPA。');
      return;
    }
    const { bundleId, checksum, url } = bundle;
    const blocked = await LiveUpdate.getBlockedBundles();
    if (blocked.bundleIds.includes(bundleId)) {
      message('已跳过启动失败的版本，等待下一次更新。');
      return;
    }
    downloading = true;
    message(`正在下载并校验 R${bundle.revision}…`);
    const downloaded = await LiveUpdate.getDownloadedBundles();
    if (!downloaded.bundleIds.includes(bundleId)) {
      await LiveUpdate.downloadBundle({ bundleId, checksum, url, artifactType: 'zip' });
    }
    await LiveUpdate.setNextBundle({ bundleId });
    action.textContent = '立即更新';
    action.onclick = applyUpdate;
    message(`R${bundle.revision} 已就绪，下次重新启动时生效。`);
  } catch {
    if (downloading) message('下载或校验失败，已保留当前版本。可稍后重试。');
    else if (manual) message('暂时无法检查更新，请检查网络后重试。');
  } finally {
    action.disabled = false;
  }
}

export async function startUpdates() {
  // Acknowledge startup only after the main UI has initialized, before any network request.
  const { rollback } = await LiveUpdate.ready();
  document.getElementById('updates').hidden = false;
  document.getElementById('update-version').textContent = `网页资源 R${version.revision}`;
  action.onclick = () => checkForUpdate(true);
  if (rollback) {
    message('上次更新启动失败，已恢复安装包内置版本。');
    return;
  }
  await checkForUpdate(false);
}
