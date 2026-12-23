import './web-version.js';
import { createUpdateDialog } from './update-dialog.js';

const current = self.KAIBAO_REVISION;
const get = id => document.getElementById(id);
const ui = createUpdateDialog(current, () => check(true));
const { action, message } = ui;
const offline = get('offline-note');
const readyText = '离线资源已就绪，断网后也能解压。';
const workers = window.isSecureContext && navigator.serviceWorker;
let available = current;
let registration;
let checking = false;
let downloading = 0;
const watched = new WeakSet();

function offer(revision) {
  if (!Number.isSafeInteger(revision) || revision <= available) return;
  available = revision;
  downloading = 0;
  ui.show(revision, {
    title: '发现新版本',
    text: workers ? '新版资源已下载。立即更新会重新加载页面，已保存的文件会保留。'
      : '立即更新会重新加载页面，已保存的文件会保留。',
    run: () => location.reload()
  });
}

function progress({ revision, done, total }) {
  if (!Number.isSafeInteger(revision) || revision <= available || revision < downloading) return;
  if (!downloading || revision > downloading) {
    downloading = revision;
    ui.show(revision, {
      title: '正在下载更新', text: '收起后会继续下载，可以照常使用开包。', downloading: true
    });
  }
  if (!total) return;
  ui.updateProgress(done, total, done === total ? '正在准备更新…' : `已缓存 ${done} / ${total} 个文件`);
}

function failed() {
  const revision = downloading;
  downloading = 0;
  if (!revision) return message('资源下载失败，请稍后重新检查。');
  ui.show(revision, {
    title: '更新未完成', text: '下载失败，当前版本仍可使用。请检查网络后重试。',
    label: '重新下载', run: () => check(true)
  });
}

// Only offer a reload once the new worker owns this page and its offline cache is ready.
function readActiveVersion() {
  workers.controller?.postMessage('get-revision');
}

function watchInstall(worker) {
  if (!worker || watched.has(worker)) return;
  watched.add(worker);
  function onState() {
    if (worker.state === 'activated' || worker.state === 'redundant') {
      worker.removeEventListener('statechange', onState);
    }
    if (worker.state === 'redundant') {
      if (!registration.active) {
        offline.textContent = '离线资源未能缓存，请联网后重试。';
        registration = null;
      }
      if (available === current) failed();
    } else if (worker.state === 'activated') {
      offline.textContent = readyText;
      if (available === current) message('');
      readActiveVersion();
    } else if (registration.active && registration.active !== worker && available === current) {
      message('正在下载新版资源…');
    }
  }
  worker.addEventListener('statechange', onState);
  onState();
}

async function register(revision) {
  // Version the entry script too. Some browsers fail to update a module
  // worker when only an imported script (web-version.js) has changed.
  const options = { updateViaCache: 'none' };
  const next = await workers.register('./share-worker.js?r=' + revision, { ...options, type: 'module' })
    .catch(() => workers.register('./sw.js?r=' + revision, options));
  if (registration !== next) {
    registration = next;
    next.addEventListener('updatefound', () => watchInstall(next.installing));
  }
  watchInstall(next.installing);
  if (next.active) offline.textContent = readyText;
  readActiveVersion();
}

async function check(manual = false) {
  if (checking || downloading || available > current) return;
  checking = true;
  action.disabled = true;
  if (manual) message('正在检查更新…');
  try {
    if (workers && !registration) {
      await register(current);
      if (!registration.active) return;
    }
    if (!navigator.onLine) throw new Error('offline');
    // Bypass the active worker's version cache without executing remote code.
    const response = await fetch('./web-version.js?check', { cache: 'no-store' });
    const revision = Number(/self\.KAIBAO_REVISION = (\d+);/.exec(await response.text())?.[1]);
    if (!response.ok || !Number.isSafeInteger(revision) || !revision) throw new Error('Invalid revision');
    if (revision > current) {
      if (!workers) return offer(revision);
      if (available >= revision) return;
      progress({ revision });
      await register(revision);
    } else if (manual && available === current) {
      message('已是最新版本。');
    }
  } catch {
    if (workers && !registration && !workers.controller) offline.textContent = '暂时无法确认离线资源状态。';
    if (downloading) failed();
    else if (manual && available === current) message('暂时无法检查更新，请联网后重试。');
  } finally {
    checking = false;
    action.disabled = false;
  }
}

if (workers) {
  if (workers.controller) offline.textContent = readyText;
  workers.addEventListener('controllerchange', readActiveVersion);
  workers.addEventListener('message', event => {
    if (event.data?.type === 'kaibao-progress' && event.source === registration?.installing) {
      progress(event.data);
    } else if (event.source === workers.controller && event.data?.type === 'kaibao-revision') {
      offer(event.data.revision);
    }
  });
} else {
  offline.textContent = '当前环境不支持离线缓存，请使用支持 HTTPS 的浏览器。';
}
window.addEventListener('online', () => check());
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) check();
});
setInterval(() => {
  if (!document.hidden) check();
}, 30 * 60 * 1000);
check();
