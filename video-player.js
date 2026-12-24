import { bindSaveLink } from './save.js';
import { playbackHistory, screenAwake, mediaLevels, framePreview } from './player-media.js';

const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
const speeds = [0.5, 0.75, 1, 1.25, 1.5, 2];

export function clock(seconds) {
  const s = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const pad = part => String(part).padStart(2, '0');
  const h = Math.floor(s / 3600);
  return (h ? h + ':' : '') + pad(Math.floor(s / 60) % 60) + ':' + pad(s % 60);
}

// Fine control on long videos. The timeline still covers the full duration.
export function swipeTime(start, dx, width, duration) {
  return clamp(start + dx / width * Math.min(duration, 120), 0, duration);
}

export function trackTime(rect, point, turned, duration) {
  const fraction = turned ? (point.clientY - rect.top) / rect.height : (point.clientX - rect.left) / rect.width;
  return clamp(fraction, 0, 1) * duration;
}

// Clamp panning to the visible picture, excluding letterbox bars.
export function boundedView(width, height, videoWidth, videoHeight, scale, x, y, cover = false) {
  const fit = videoWidth && videoHeight ? (cover ? Math.max : Math.min)(width / videoWidth, height / videoHeight) : 0;
  const limitX = Math.max(0, (videoWidth * fit * scale - width) / 2);
  const limitY = Math.max(0, (videoHeight * fit * scale - height) / 2);
  return { scale, x: clamp(x, -limitX, limitX), y: clamp(y, -limitY, limitY) };
}

function bindGestures({ player, video, on, toggle, skip, display, seek, hud, controls, action, levels, preview, blocked }) {
  const surface = player.querySelector('.player-surface');
  const zoom = action('zoom');
  const rotate = action('rotate');
  const shell = player.parentElement;
  const points = new Map();
  let view = { x: 0, y: 0, scale: 1 };
  let turned = false, cover = false, gesture, lastTap, tapTimer, holdTimer;
  let landscape = shell.clientWidth > shell.clientHeight;
  const width = () => player.clientWidth;
  const height = () => player.clientHeight;
  function setView(scale, x = 0, y = 0) {
    view = boundedView(width(), height(), video.videoWidth, video.videoHeight, scale, x, y, cover);
    video.style.transform = 'translate(' + view.x + 'px,' + view.y + 'px) scale(' + scale + ')';
    const enlarged = scale > 1;
    zoom.classList.toggle('active', enlarged);
    zoom.querySelector('span').textContent = enlarged ? '还原' : '放大';
    zoom.setAttribute('aria-label', enlarged ? '还原画面' : '放大画面');
  }
  function cancelTap() {
    clearTimeout(tapTimer);
    lastTap = null;
  }
  function cancelHold() {
    clearTimeout(holdTimer);
    if (gesture?.mode === 'hold') {
      video.playbackRate = gesture.rate;
      gesture.mode = 'ignore';
      hud('');
    }
  }
  function resetGesture() {
    cancelHold();
    gesture?.level?.cancel();
    if (gesture) hud('');
    cancelTap();
    points.clear();
    gesture = null;
    display(video.currentTime);
    controls(true);
  }
  function layout() {
    resetGesture();
    const w = shell.clientWidth, h = shell.clientHeight;
    if (!w || !h) return;
    if (landscape !== (w > h)) turned = false;
    landscape = w > h;
    player.classList.toggle('turned', turned);
    player.style.width = turned ? h + 'px' : '';
    player.style.height = turned ? w + 'px' : '';
    const label = (turned ? h > w : w > h) ? '竖屏' : '横屏';
    rotate.querySelector('span').textContent = label;
    rotate.setAttribute('aria-label', '切换' + label);
    setView(view.scale, view.x, view.y);
  }
  const resize = new ResizeObserver(layout);
  resize.observe(shell);
  layout();
  on(rotate, 'click', () => { turned = !turned; layout(); });
  function fit(fill) {
    cover = fill;
    video.style.objectFit = fill ? 'cover' : 'contain';
    action('fit').textContent = fill ? '适应' : '铺满';
    action('fit').setAttribute('aria-label', fill ? '适应画面' : '铺满画面');
    action('fit').setAttribute('aria-pressed', String(fill));
    setView(1);
  }
  fit(false);
  on(action('fit'), 'click', () => { fit(!cover); hud(cover ? '铺满画面' : '适应画面'); });
  on(video, 'pause', cancelHold);
  on(window, 'blur', resetGesture);
  on(player, 'contextmenu', e => { if (e.target.closest('.player-surface,.player-transport')) e.preventDefault(); });
  on(zoom, 'click', () => {
    setView(view.scale > 1 ? 1 : 2);
    hud(Math.round(view.scale * 100) + '%');
  });

  function localPoint(e) {
    const rect = player.getBoundingClientRect();
    return turned ? { x: e.clientY - rect.top, y: rect.right - e.clientX }
      : { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }
  function pinch() {
    const [a, b] = points.values();
    return {
      x: (a.x + b.x - width()) / 2, y: (a.y + b.y - height()) / 2,
      distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y))
    };
  }
  function tap(p) {
    if (lastTap && Math.hypot(lastTap.x - p.x, lastTap.y - p.y) < 50) {
      cancelTap();
      if (p.x < width() / 3) skip(-10);
      else if (p.x > width() * 2 / 3) skip(10);
      else toggle();
      return;
    }
    cancelTap();
    lastTap = p;
    tapTimer = setTimeout(() => {
      lastTap = null;
      controls(player.classList.contains('quiet'));
    }, 260);
  }
  on(player, 'pointerdown', e => {
    if (blocked() || e.button !== 0 || points.size >= 2 || !e.target.closest('.player-surface,.player-transport')) return;
    const point = localPoint(e);
    points.set(e.pointerId, point);
    const button = e.target.closest('button');
    (button || surface).setPointerCapture(e.pointerId);
    if (points.size === 2) {
      cancelHold();
      gesture.level?.cancel();
      hud('');
      cancelTap();
      display(video.currentTime);
      gesture = { mode: 'pinch', ...pinch(), view };
    } else {
      gesture = { mode: 'pending', ...point, view, time: video.currentTime, button };
      if (!video.paused) holdTimer = setTimeout(() => {
        if (gesture?.mode !== 'pending' || video.paused || blocked()) return;
        cancelTap();
        gesture.mode = 'hold';
        gesture.rate = video.playbackRate;
        video.playbackRate = 2;
        hud('2× 快进', true);
      }, 450);
    }
  });
  on(player, 'pointermove', e => {
    if (!points.has(e.pointerId) || blocked()) return;
    const p = localPoint(e);
    points.set(e.pointerId, p);
    const g = gesture;
    if (g.mode === 'pinch') {
      const next = pinch();
      const scale = clamp(g.view.scale * next.distance / g.distance, 1, 4);
      const ratio = scale / g.view.scale;
      setView(scale, next.x - (g.x - g.view.x) * ratio, next.y - (g.y - g.view.y) * ratio);
      hud(Math.round(scale * 100) + '%', true);
      return;
    }
    const dx = p.x - g.x, dy = p.y - g.y;
    if (g.mode === 'pending') {
      if (Math.hypot(dx, dy) < 9) return;
      cancelHold();
      cancelTap();
      if (view.scale > 1) g.mode = 'pan';
      else if (Math.abs(dx) > Math.abs(dy) && Number.isFinite(video.duration)) g.mode = 'seek';
      else if (Math.abs(dy) >= Math.abs(dx)) {
        g.mode = 'level';
        g.level = levels.start(g.x < width() / 2);
      }
      else g.mode = 'ignore';
    }
    if (g.mode === 'pan') {
      setView(g.view.scale, g.view.x + dx, g.view.y + dy);
      controls(false);
    } else if (g.mode === 'seek') {
      g.target = swipeTime(g.time, dx, width(), video.duration);
      controls(true);
      display(g.target);
      preview(g.target);
    } else if (g.mode === 'level') hud(g.level.move(-dy * 1.5 / height()), true);
  });
  // A drag beginning on a transport button must not click it on release.
  let suppressClick = false;
  on(player, 'click', e => {
    if (suppressClick && e.detail && e.target.closest('.player-transport')) e.stopPropagation();
  }, { capture: true });
  function end(e) {
    if (!points.delete(e.pointerId)) return;
    const g = gesture;
    cancelHold();
    if (g.level && e.type !== 'pointerup') g.level.cancel();
    suppressClick = g.mode !== 'pending' || e.type !== 'pointerup';
    if (points.size) {
      gesture = { mode: 'ignore' };
      return;
    }
    gesture = null;
    if (g.mode === 'seek') {
      if (e.type === 'pointerup') seek(g.target);
      display(video.currentTime);
      hud('');
    } else if (g.mode === 'pending' && !g.button && e.type === 'pointerup') tap(g);
    if (player.classList.contains('adjusting')) hud('');
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) on(player, type, end);
  return {
    seeking: () => gesture?.mode === 'seek',
    reset() { resetGesture(); setView(1); },
    cancel: resetGesture,
    destroy() { resize.disconnect(); cancelTap(); cancelHold(); }
  };
}

export function openVideo({ blob, name, url, mime, id, playlist = [{ id, name }] }) {
  const dialog = document.getElementById('video-dialog');
  if (dialog.open) return;
  const $ = selector => dialog.querySelector(selector);
  const action = key => $('[data-action=' + key + ']');
  const shell = $('.player-shell'), player = $('.player'), video = $('video');
  const save = $('#video-save'), status = $('#video-status'), feedback = $('.player-feedback');
  const timeline = $('.player-track input'), current = $('[data-time=current]'), total = $('[data-time=duration]');
  const play = action('play'), mute = action('mute'), speed = action('speed');
  const fullscreen = action('fullscreen'), menu = $('#video-speeds');
  const list = $('#video-list'), entries = $('.player-entries'), lock = action('lock');
  const history = playbackHistory(), awake = screenAwake(navigator.wakeLock);
  const frames = framePreview(feedback.querySelector('canvas')), levels = mediaLevels(video);
  const controller = new AbortController();
  const on = (target, type, fn, options) => target.addEventListener(type, fn, { ...options, signal: controller.signal });
  let hideTimer, hudTimer, scrubPointer = null;
  let index = playlist.findIndex(entry => entry.id === id);
  let ownedUrl, generation = 0, ready = false, locked = false, lastSave = 0;
  let autoplay = true;
  const autoplayKey = 'kaibao.video.autoplay';
  try { autoplay = localStorage.getItem(autoplayKey) !== 'off'; } catch {}
  action('autoplay').setAttribute('aria-checked', String(autoplay));
  on(action('autoplay'), 'click', () => {
    autoplay = !autoplay;
    action('autoplay').setAttribute('aria-checked', String(autoplay));
    try { localStorage.setItem(autoplayKey, autoplay ? 'on' : 'off'); } catch {}
  });
  player.className = 'player';
  player.classList.toggle('multiple', playlist.length > 1);
  action('previous').hidden = action('next').hidden = playlist.length < 2;
  video.muted = false;
  video.style.filter = '';
  try { video.volume = 1; } catch {}
  video.defaultPlaybackRate = video.playbackRate = 1;
  dialog.showModal();

  function controls(visible) {
    clearTimeout(hideTimer);
    if (!list.hidden) return;
    player.classList.toggle('quiet', !visible && !video.error);
    if (!visible) showSpeeds(false);
    else if (!video.paused && scrubPointer === null && menu.hidden && !video.error) {
      hideTimer = setTimeout(() => controls(false), 3200);
    }
  }
  function hud(text, held = false) {
    clearTimeout(hudTimer);
    frames.clear();
    feedback.hidden = !text;
    feedback.querySelector('span').textContent = text;
    player.classList.toggle('adjusting', Boolean(text) && held);
    if (text && !held) hudTimer = setTimeout(() => hud(''), 750);
  }
  function preview(time) {
    clearTimeout(hudTimer);
    feedback.hidden = false;
    player.classList.add('adjusting');
    feedback.querySelector('span').textContent = clock(time) + ' / ' + clock(video.duration);
    frames.show(video.src, time);
  }
  function remember() {
    if (!ready) return;
    lastSave = performance.now();
    history.save(playlist[index].id, video.ended ? 0 : video.currentTime, video.duration);
  }
  function syncScreen() {
    awake(dialog.open && !document.hidden && !video.paused && !video.ended && !video.error);
  }
  on(document, 'visibilitychange', () => {
    if (document.hidden) { remember(); gestures.cancel(); }
    syncScreen();
  });
  on(window, 'pagehide', () => { remember(); awake(false); });
  on(window, 'pageshow', syncScreen);

  function showList(open) {
    if (open) {
      cancelScrub();
      gestures.cancel();
    }
    list.hidden = !open;
    action('list').setAttribute('aria-expanded', String(open));
    for (const element of player.children) {
      if (element !== list) element.inert = open;
    }
    if (open) {
      clearTimeout(hideTimer);
      showSpeeds(false);
      if (!entries.childElementCount) {
        entries.replaceChildren(...playlist.map((entry, i) => {
          const button = document.createElement('button');
          button.type = 'button';
          button.value = i;
          const number = document.createElement('span'), title = document.createElement('bdi');
          number.textContent = i + 1;
          title.textContent = entry.name;
          button.append(number, title);
          return button;
        }));
      }
      entries.querySelector('[aria-current]')?.removeAttribute('aria-current');
      const active = entries.children[index];
      active.setAttribute('aria-current', 'true');
      active.scrollIntoView({ block: 'nearest' });
      action('dismiss').focus({ preventScroll: true });
    } else {
      player.focus({ preventScroll: true });
      controls(true);
    }
  }
  function setLocked(value) {
    cancelScrub();
    gestures.cancel();
    locked = value;
    player.classList.toggle('locked', locked);
    lock.setAttribute('aria-pressed', String(locked));
    lock.setAttribute('aria-label', locked ? '解除锁定' : '锁定屏幕');
    showSpeeds(false);
    hud(locked ? '已锁定 · 轻点可显示解锁键' : '');
    controls(true);
  }
  on(lock, 'click', () => setLocked(!locked));
  on(action('list'), 'click', () => showList(true));
  on(action('dismiss'), 'click', () => showList(false));
  on(list, 'click', e => { if (e.target === list) showList(false); });
  on(entries, 'click', e => {
    const button = e.target.closest('button');
    if (!button) return;
    showList(false);
    if (+button.value !== index || video.error) change(+button.value);
  });
  on(action('previous'), 'click', () => change(index - 1));
  on(action('next'), 'click', () => change(index + 1));
  function setSource(source) {
    const entry = playlist[index];
    $('#video-name').textContent = entry.name;
    $('.player-heading span').textContent = (index + 1) + '/' + playlist.length;
    action('previous').disabled = index === 0;
    action('next').disabled = index === playlist.length - 1;
    status.textContent = '正在加载视频…';
    player.classList.remove('failed');
    if (ownedUrl) URL.revokeObjectURL(ownedUrl);
    ownedUrl = source.url ? null : URL.createObjectURL(source.blob.slice(0, source.blob.size, source.mime));
    video.src = source.url || ownedUrl;
    save.href = ownedUrl || '#';
    bindSaveLink(save, source.blob, entry.name, status);
    display(0);
  }
  async function change(next) {
    if (!playlist[next]) return;
    cancelScrub();
    const attempt = ++generation;
    video.pause();
    gestures.reset();
    remember();
    hud('');
    status.textContent = '正在切换视频…';
    try {
      const source = await playlist[next].load();
      if (attempt !== generation || !dialog.open) return;
      ready = false;
      index = next;
      setSource(source);
      if (!list.hidden) showList(true);
      toggle();
    } catch {
      if (attempt !== generation || !dialog.open) return;
      if (locked) setLocked(false);
      status.textContent = '无法打开视频，请检查文件是否还在当前文件夹。';
      controls(true);
    }
  }
  function display(value) {
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    const time = clamp(value || 0, 0, duration);
    timeline.disabled = !duration;
    timeline.max = duration || 1;
    timeline.value = time;
    timeline.style.setProperty('--progress', (duration ? time / duration * 100 : 0) + '%');
    current.textContent = clock(time);
    total.textContent = clock(duration);
    timeline.setAttribute('aria-valuetext', clock(time) + ' / ' + clock(duration));
  }
  function seek(value) {
    if (Number.isFinite(video.duration)) video.currentTime = clamp(value, 0, video.duration);
  }
  function skip(delta) {
    seek(video.currentTime + delta);
    hud((delta > 0 ? '快进 ' : '快退 ') + Math.abs(delta) + ' 秒');
    controls(true);
  }
  function toggle() {
    if (video.paused) {
      levels.resume();
      video.play().catch(error => {
        if (!controller.signal.aborted && error.name !== 'AbortError' && !video.error) {
          if (locked) setLocked(false);
          status.textContent = '请点击播放继续。';
          controls(true);
        }
      });
    } else video.pause();
  }
  function showSpeeds(open) {
    menu.hidden = !open;
    speed.setAttribute('aria-expanded', String(open));
  }
  function updateSpeed() {
    speed.textContent = video.playbackRate === 1 ? '倍速' : video.playbackRate + '×';
    for (const button of menu.children) {
      button.setAttribute('aria-pressed', String(Number(button.value) === video.playbackRate));
    }
  }
  menu.replaceChildren(...speeds.map(rate => {
    const button = document.createElement('button');
    button.type = 'button';
    button.value = rate;
    button.textContent = rate + '×';
    on(button, 'click', () => {
      video.defaultPlaybackRate = video.playbackRate = rate;
      showSpeeds(false);
      controls(true);
      speed.focus({ preventScroll: true });
    });
    return button;
  }));
  showSpeeds(false);
  updateSpeed();
  on(speed, 'click', () => { showSpeeds(menu.hidden); controls(true); });
  on(video, 'ratechange', updateSpeed);
  function playback() {
    syncScreen();
    if (video.paused) remember();
    play.classList.toggle('active', !video.paused);
    play.setAttribute('aria-label', video.paused ? '播放' : '暂停');
    controls(true);
  }
  on(play, 'click', toggle);
  on(video, 'play', playback);
  on(video, 'pause', playback);
  on(video, 'playing', () => { status.textContent = ''; syncScreen(); });
  on(video, 'waiting', () => { if (!video.error) status.textContent = '正在缓冲…'; });
  on(video, 'canplay', () => { status.textContent = ''; });
  on(video, 'loadedmetadata', () => {
    status.textContent = '';
    ready = true;
    const position = history.resume(playlist[index].id, video.duration);
    if (position) { seek(position); hud('继续播放 · ' + clock(position)); }
    display(video.currentTime);
  });
  on(video, 'ended', () => {
    remember();
    syncScreen();
    if (autoplay && index + 1 < playlist.length) change(index + 1);
    else if (locked) setLocked(false);
  });
  on(video, 'error', () => {
    syncScreen();
    if (locked) setLocked(false);
    player.classList.add('failed');
    status.textContent = '无法播放此视频，请保存后用其他播放器打开。';
    controls(true);
  });
  on(action('rewind'), 'click', () => skip(-10));
  on(action('forward'), 'click', () => skip(10));
  function updateMute() {
    mute.classList.toggle('active', video.muted);
    mute.setAttribute('aria-label', video.muted ? '取消静音' : '静音');
  }
  on(mute, 'click', () => levels.toggleMute());
  on(video, 'volumechange', updateMute);
  updateMute();
  const gestures = bindGestures({
    player, video, on, toggle, skip, display, seek, hud, controls, action, levels, preview,
    blocked: () => locked || !list.hidden || scrubPointer !== null
  });
  on(player, 'pointerup', () => levels.resume());
  on(video, 'timeupdate', () => {
    if (scrubPointer === null && !gestures.seeking()) display(video.currentTime);
    if (performance.now() - lastSave > 3000) remember();
  });
  on(video, 'durationchange', () => display(video.currentTime));
  // A native range can ignore vertical movement after a 90° CSS rotation.
  // Map pointer coordinates ourselves and keep the range for keyboard/VoiceOver.
  const track = $('.player-track');
  function cancelScrub() {
    if (scrubPointer === null) return;
    if (track.hasPointerCapture(scrubPointer)) track.releasePointerCapture(scrubPointer);
    scrubPointer = null;
    display(video.currentTime);
    hud('');
    controls(true);
  }
  on(window, 'blur', cancelScrub);
  function scrub(e) {
    if (scrubPointer !== e.pointerId) return;
    const time = trackTime(track.getBoundingClientRect(), e, player.classList.contains('turned'), video.duration);
    display(time);
    preview(time);
  }
  on(track, 'pointerdown', e => {
    if (locked || timeline.disabled || e.button !== 0 || scrubPointer !== null) return;
    gestures.cancel();
    scrubPointer = e.pointerId;
    track.setPointerCapture(scrubPointer);
    controls(true);
    scrub(e);
  });
  on(track, 'pointermove', scrub);
  on(track, 'lostpointercapture', e => {
    if (scrubPointer === e.pointerId) cancelScrub();
  });
  on(track, 'pointerup', e => {
    if (scrubPointer !== e.pointerId) return;
    scrub(e);
    seek(Number(timeline.value));
  });
  on(timeline, 'input', () => {
    seek(Number(timeline.value));
    display(video.currentTime);
    controls(true);
  });
  function refreshFullscreen() {
    const active = document.fullscreenElement === shell;
    fullscreen.classList.toggle('active', active);
    fullscreen.setAttribute('aria-label', active ? '退出全屏' : '进入全屏');
  }
  fullscreen.hidden = !document.fullscreenEnabled || !shell.requestFullscreen;
  refreshFullscreen();
  on(document, 'fullscreenchange', refreshFullscreen);
  on(fullscreen, 'click', async () => {
    try {
      if (document.fullscreenElement === shell) await document.exitFullscreen();
      else await shell.requestFullscreen();
    } catch { if (!controller.signal.aborted) hud('当前环境不支持全屏'); }
  });
  on(action('back'), 'click', () => dialog.close());
  on(player, 'pointerdown', e => {
    if (locked) { controls(true); return; }
    if (!e.target.closest('#video-speeds,[data-action=speed]')) showSpeeds(false);
    if (e.target.closest('.player-controls')) controls(true);
  });
  on(player, 'pointermove', e => { if (e.pointerType === 'mouse' && !e.buttons) controls(true); });
  on(player, 'focusin', () => controls(true));
  on(dialog, 'keydown', e => {
    controls(true);
    if (locked || !list.hidden) {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (locked) setLocked(false);
        else showList(false);
      }
      return;
    }
    if (e.key === 'Escape' && document.fullscreenElement !== shell) {
      e.preventDefault();
      if (!menu.hidden) showSpeeds(false);
      else dialog.close();
      return;
    }
    if (e.target === timeline) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      skip(e.key === 'ArrowLeft' ? -10 : 10);
    } else if (e.key === ' ' && !e.repeat && !e.target.closest('a, button')) {
      e.preventDefault();
      toggle();
    }
  });
  setSource({ blob, url, mime });
  playback();
  hud('');
  on(dialog, 'close', () => {
    generation++;
    remember();
    awake(false);
    controller.abort();
    if (!list.hidden) showList(false);
    entries.replaceChildren();
    lock.setAttribute('aria-pressed', 'false');
    lock.setAttribute('aria-label', '锁定屏幕');
    frames.clear();
    gestures.destroy();
    clearTimeout(hideTimer);
    clearTimeout(hudTimer);
    if (document.fullscreenElement === shell) document.exitFullscreen().catch(() => {});
    video.pause();
    video.removeAttribute('src');
    video.load();
    save.onclick = null;
    save.removeAttribute('href');
    levels.destroy();
    if (ownedUrl) URL.revokeObjectURL(ownedUrl);
  });
}
