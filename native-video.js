import { playbackHistory } from './player-media.js';

// Keep video bytes in the app's private storage. Titles are display-only.
export async function playNativeVideo(plugin, videos, id) {
  const index = videos.findIndex(item => item.id === id);
  if (index < 0) throw new Error('找不到视频，请重新打开文件夹。');
  const history = playbackHistory();
  const items = videos.map(item => ({
    file: item.id + (item.media || ''), title: item.name, start: history.resume(item.id)
  }));
  const key = 'kaibao.video.autoplay';
  let autoplay = true;
  try { autoplay = localStorage.getItem(key) !== 'off'; } catch {}
  const listener = await plugin.addListener('videoProgress', event => {
    const video = videos[event.index];
    if (video) history.save(video.id, event.time, event.duration);
    if (typeof event.autoplay === 'boolean' && autoplay !== event.autoplay) {
      autoplay = event.autoplay;
      try { localStorage.setItem(key, autoplay ? 'on' : 'off'); } catch {}
    }
  });
  try {
    // Native code resolves only after dismissal, keeping the library busy.
    await plugin.playVideo({ items, index, autoplay });
  } finally {
    await listener.remove().catch(() => {});
  }
}
