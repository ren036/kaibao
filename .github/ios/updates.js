import { createUpdateDialog } from './update-dialog.js';
import { version } from './version.js';
import { sources, latestBundle, downloadUpdate, downloadError } from './update-sources.js';

const { LiveUpdate, CapacitorHttp } = window.Capacitor.Plugins;
const get = id => document.getElementById(id);
const preference = 'kaibao-update-source';
let choice = 'github';
let ui;
let offered = 0;
let lastCheck = 0;
const size = bytes => (bytes / 1024 / 1024).toFixed(2) + ' MiB';

function setupSources() {
  const boxes = [get('settings-source'), get('update-source')];
  const select = key => {
    choice = Object.hasOwn(sources, key) ? key : 'github';
    for (const box of boxes) {
      box.querySelector('select').value = choice;
      box.querySelector('small').textContent = choice === 'github'
        ? '直连较慢时，可选择「国内加速」。'
        : '使用第三方加速服务。下载时服务方可见 IP 和 iOS 供应商标识，更新包按 GitHub 官方校验值验证。';
    }
  };
  for (const box of boxes) {
    const input = box.querySelector('select');
    for (const [key, source] of Object.entries(sources)) input.add(new Option(source.label, key));
    input.onchange = () => {
      select(input.value);
      try { localStorage.setItem(preference, choice); } catch { /* Session only. */ }
    };
  }
  try { select(localStorage.getItem(preference)); } catch { select('github'); }
  boxes[0].hidden = false;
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
  const { revision, bundleId } = bundle;
  const selected = choice;
  get('update-source').hidden = true;
  get('settings-source').querySelector('select').disabled = true;
  ui.show(revision, {
    title: '正在下载更新', text: '收起后继续下载，完成时不会打断操作。', downloading: true
  });
  let listener, route;
  let stage = '读取本机更新列表失败';
  try {
    const downloaded = await LiveUpdate.getDownloadedBundles();
    if (!downloaded.bundleIds.includes(bundleId)) {
      stage = '准备下载失败';
      listener = await LiveUpdate.addListener('downloadBundleProgress', event => {
        if (event.bundleId !== bundleId) return;
        const total = event.totalBytes > 0 ? event.totalBytes : bundle.bytes;
        if (!total || !Number.isFinite(event.downloadedBytes)) return;
        const done = Math.min(event.downloadedBytes, total);
        ui.updateProgress(done, total, done === total ? '正在校验更新包…' : size(done) + ' / ' + size(total));
      });
      stage = '';
      if (selected === 'auto') ui.updateProgress(0, 0, '正在选择加速线路…');
      await downloadUpdate(CapacitorHttp, LiveUpdate, bundle, selected, (name, index, count) => {
        route = name;
        get('update-description').textContent = name + (count > 1 ? '（' + (index + 1) + '/' + count + '）' : '');
        ui.updateProgress(0, 0, index ? '正在切换线路…' : '正在连接…');
      });
    }
    stage = '设置新版本失败';
    ui.updateProgress(1, 1, '正在准备更新…');
    await LiveUpdate.setNextBundle({ bundleId });
  } catch (error) {
    const reason = stage || downloadError(error);
    const tip = reason === '设备存储空间不足' ? '请先释放空间。' : stage
      ? '请重新打开应用后再试。' : '可更换下载源后重试。';
    get('update-source').hidden = Boolean(stage);
    ui.show(revision, {
      title: '更新未完成', text: (route && !stage ? route + ' · ' : '') + reason + '。' + tip,
      label: '重试', run: () => install(bundle)
    });
    return;
  } finally {
    await listener?.remove().catch(() => {});
    get('settings-source').querySelector('select').disabled = false;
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
    const bundle = await latestBundle(CapacitorHttp);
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
    get('update-source').hidden = false;
    ui.show(revision, {
      title: '发现新版本',
      text: (bytes > 0 ? '更新包大小为 ' + size(bytes) + '。' : '') + '校验通过后将自动重新加载，已保存的文件会保留。',
      run: () => install(bundle)
    });
  } catch {
    if (manual) ui.message('无法从 GitHub 获取官方版本和校验信息，请稍后再试。');
  } finally {
    ui.action.disabled = false;
  }
}

export async function startUpdates() {
  // Signal startup before waiting on the network to avoid a false rollback.
  const { rollback } = await LiveUpdate.ready();
  ui = createUpdateDialog(version.revision, () => checkForUpdate(true));
  setupSources();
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
