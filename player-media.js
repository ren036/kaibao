// Keep only file IDs and times. Playback also works when local storage is unavailable.
const historyKey = 'kaibao.video.positions';
export function playbackHistory() {
  let entries = new Map();
  try { entries = new Map(JSON.parse(localStorage.getItem(historyKey))); } catch {}
  return {
    resume(id, duration = entries.get(id)?.duration) {
      const item = entries.get(id);
      return item && item.duration === duration && Number.isFinite(item.time) && item.time > 0 && item.time < duration
        ? item.time : 0;
    },
    save(id, time, duration) {
      if (!id || !Number.isFinite(time) || !Number.isFinite(duration) || duration <= 0) return;
      const changed = entries.delete(id);
      if (time >= Math.min(3, Math.max(1, duration * .05)) && duration - time > Math.min(5, duration * .05)) {
        entries.set(id, { time, duration });
      } else if (!changed) return;
      while (entries.size > 100) entries.delete(entries.keys().next().value);
      try { localStorage.setItem(historyKey, JSON.stringify([...entries])); } catch {}
    }
  };
}

// A request can resolve after pause or dismissal. Release that lock immediately.
export function screenAwake(wakeLock) {
  let wanted = false, pending = false, lock;
  return async active => {
    wanted = active;
    if (!wanted) {
      const previous = lock;
      lock = null;
      await previous?.release().catch(() => {});
    } else if (wakeLock && !pending && (!lock || lock.released)) {
      pending = true;
      try {
        const next = await wakeLock.request('screen');
        if (wanted) lock = next;
        else await next.release();
      } catch { /* Power saving or permissions can prevent a screen lock. */ }
      finally { pending = false; }
    }
  };
}

// Some WebViews accept volume writes but always return 1. Scale only this
// player's audio in that case, never the device's system volume.
export function mediaLevels(video) {
  let context, gain, brightness = 1, volume = 1;
  function setVolume(value) {
    if (!gain) {
      try { video.volume = value; } catch {}
      if (Math.abs(video.volume - value) > .001) {
        const Audio = window.AudioContext || window.webkitAudioContext;
        if (!Audio) return false;
        try {
          context = new Audio();
          const node = context.createGain();
          node.connect(context.destination);
          context.createMediaElementSource(video).connect(node);
          gain = node;
        } catch {
          context?.close().catch(() => {});
          context = null;
          return false;
        }
      }
    }
    if (gain) gain.gain.value = value;
    video.muted = value === 0;
    volume = value;
    return true;
  }
  return {
    start(left) {
      const muted = video.muted;
      const initial = left ? brightness : muted ? 0 : volume;
      const previous = volume;
      function apply(value) {
        if (left) {
          brightness = value;
          video.style.filter = value === 1 ? '' : 'brightness(' + value + ')';
        } else if (!setVolume(value)) return '请使用设备音量键';
        return (left ? '画面亮度 ' : '音量 ') + Math.round(value * 100) + '%';
      }
      return {
        move: delta => apply(Math.min(left ? 1.5 : 1, Math.max(left ? .1 : 0, initial + delta))),
        cancel() {
          apply(left ? initial : previous);
          if (!left) video.muted = muted;
        }
      };
    },
    resume() {
      if (context && context.state !== 'running') context.resume().catch(() => {});
    },
    toggleMute() {
      if (video.muted && volume === 0) setVolume(1);
      else video.muted = !video.muted;
    },
    destroy() {
      if (context) {
        context.close().catch(() => {});
        // A media element can be attached to just one audio graph.
        video.replaceWith(video.cloneNode(false));
      }
    }
  };
}

// Use one muted decoder during a scrub. Coalesce moves while a frame is
// pending and release it on pointer-up, including when metadata never arrived.
export function framePreview(canvas) {
  let decoder, target, requested, timer;
  function render() {
    if (!decoder || decoder.readyState < 1 || decoder.seeking || !Number.isFinite(decoder.duration)) return;
    requested = target;
    decoder.currentTime = Math.min(target, Math.max(0, decoder.duration - .04));
  }
  function draw() {
    const { videoWidth: w, videoHeight: h } = decoder;
    if (!w || !h) return;
    const scale = Math.min(320 / w, 180 / h, 1);
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    try {
      canvas.getContext('2d').drawImage(decoder, 0, 0, canvas.width, canvas.height);
      canvas.hidden = false;
    } catch { canvas.hidden = true; }
    if (target !== requested) render();
  }
  return {
    show(src, time) {
      target = time;
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        if (decoder) return render();
        decoder = document.createElement('video');
        decoder.muted = decoder.playsInline = true;
        decoder.preload = 'metadata';
        decoder.onloadedmetadata = render;
        decoder.onseeked = draw;
        decoder.src = src;
      }, 70);
    },
    clear() {
      clearTimeout(timer);
      timer = null;
      canvas.hidden = true;
      if (!decoder) return;
      decoder.onloadedmetadata = decoder.onseeked = null;
      decoder.removeAttribute('src');
      decoder.load();
      decoder = null;
      canvas.width = 0;
    }
  };
}
