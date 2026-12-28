import assert from 'node:assert/strict';
import test from 'node:test';
import { playNativeVideo } from '../native-video.js';
import { playbackHistory } from '../player-media.js';

const videos = [
  { id: '1-2-3-4', name: '第一集.mp4', media: '.mp4', size: 3 * 1024 ** 3 },
  { id: '5-6-7-8', name: '第二集.MOV', media: '.mov' }
];

test('native queue uses stored IDs, resumes in seconds and saves per-video playback events', async t => {
  const data = new Map([['kaibao.video.autoplay', 'off']]);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => data.get(key), setItem: (key, value) => data.set(key, value)
  } });
  t.after(() => previous ? Object.defineProperty(globalThis, 'localStorage', previous) : delete globalThis.localStorage);
  playbackHistory().save(videos[1].id, 15.25, 120);
  let notify, removed = false;
  await playNativeVideo({
    async addListener(name, callback) {
      assert.equal(name, 'videoProgress');
      notify = callback;
      return { async remove() { removed = true; } };
    },
    async playVideo(request) {
      assert.equal(removed, false);
      assert.deepEqual(request, { index: 1, autoplay: false, items: [
        { file: '1-2-3-4.mp4', title: '第一集.mp4', start: 0 },
        { file: '5-6-7-8.mov', title: '第二集.MOV', start: 15.25 }
      ] });
      notify({ index: 1, time: 119.9, duration: 120, autoplay: true });
      notify({ index: 0, time: 27.5, duration: 300, autoplay: true });
      notify({ index: 0, time: 0, duration: -1, autoplay: true });
    }
  }, videos, videos[1].id);
  assert.equal(removed, true);
  assert.equal(data.get('kaibao.video.autoplay'), 'on');
  assert.equal(playbackHistory().resume(videos[1].id, 120), 0);
  assert.equal(playbackHistory().resume(videos[0].id, 300), 27.5);
});

test('native player rejects missing files and removes progress listeners on launch failure', async () => {
  let removed = 0;
  const plugin = {
    async addListener() { return { async remove() { removed++; } }; },
    async playVideo() { throw new Error('无法打开播放器'); }
  };
  await assert.rejects(playNativeVideo(plugin, videos, 'gone'), /找不到视频/);
  await assert.rejects(playNativeVideo(plugin, videos, videos[0].id), /无法打开播放器/);
  assert.equal(removed, 1);
});
