import './web-version.js';

const current = self.KAIBAO_REVISION;
const get = id => document.getElementById(id);
const action = get('update-action');
const status = get('update-status');
const offline = get('offline-note');
const readyText = '离线资源已就绪，断网后也能解压。';
const workers = window.isSecureContext && navigator.serviceWorker;
let available = current;
let registration;
let checking = false;

get('update-version').textContent = `网页资源 R${current}`;
get('updates').hidden = false;

function message(text) {
  status.textContent = text;
  status.hidden = !text;
}

function offer(revision) {
  if (!Number.isSafeInteger(revision) || revision <= available) return;
  available = revision;
  message(`新版本 R${revision} 已就绪，刷新后生效。`);
  get('update-tip').textContent = `开包 R${revision} 已就绪`;
  get('update-notice').hidden = false;
  action.textContent = '立即更新';
  action.disabled = false;
}

function reload() {
  if (window.confirm('立即更新开包？页面将重新加载，当前打开的文件会关闭。')) {
    location.reload();
  }
}

// Only offer a reload once the new worker owns this page and its offline cache is ready.
function readActiveVersion() {
  workers.controller?.postMessage('get-revision');
}

function watchInstall(worker) {
  if (!worker) return;
  function onState() {
    if (worker.state === 'activated' || worker.state === 'redundant') {
      worker.removeEventListener('statechange', onState);
    }
    if (worker.state === 'redundant') {
      if (!registration.active) {
        offline.textContent = '离线资源未能缓存，请联网后重试。';
        registration = null;
      }
      if (available === current) message('资源下载失败，请稍后重新检查。');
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

async function check(manual = false) {
  if (checking || available > current) return;
  checking = true;
  action.disabled = true;
  if (manual) message('正在检查更新…');
  try {
    if (!navigator.onLine) throw new Error('offline');
    if (!workers) {
      // No offline cache in this browser. Read the deployed revision without executing it.
      const response = await fetch('./web-version.js', { cache: 'no-store' });
      const revision = Number(/self\.KAIBAO_REVISION = (\d+);/.exec(await response.text())?.[1]);
      if (!response.ok || !revision) throw new Error('Invalid revision');
      offer(revision);
    } else {
      if (!registration) {
        registration = await workers.register('./share-worker.js', { type: 'module', updateViaCache: 'none' })
          .catch(() => workers.register('./sw.js', { updateViaCache: 'none' }));
        registration.addEventListener('updatefound', () => watchInstall(registration.installing));
        watchInstall(registration.installing);
        if (registration.active) offline.textContent = readyText;
      }
      readActiveVersion();
      if (registration.active && !registration.installing) await registration.update();
      if (registration.installing || registration.waiting || registration.active?.state === 'activating') return;
    }
    if (manual && available === current) message('已是最新版本。');
  } catch {
    if (workers && !registration && !workers.controller) offline.textContent = '暂时无法确认离线资源状态。';
    if (manual && available === current) message('暂时无法检查更新，请联网后重试。');
  } finally {
    checking = false;
    action.disabled = false;
  }
}

if (workers) {
  if (workers.controller) offline.textContent = readyText;
  workers.addEventListener('controllerchange', readActiveVersion);
  workers.addEventListener('message', event => {
    if (event.source === workers.controller && event.data?.type === 'kaibao-revision') {
      offer(event.data.revision);
    }
  });
} else {
  offline.textContent = '当前环境不支持离线缓存，请使用支持 HTTPS 的浏览器。';
}
action.onclick = () => available > current ? reload() : check(true);
get('update-now').onclick = reload;
window.addEventListener('online', () => check());
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) check();
});
setInterval(() => {
  if (!document.hidden) check();
}, 30 * 60 * 1000);
check();
