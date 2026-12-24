import test from 'node:test';
import assert from 'node:assert/strict';
import { clock, swipeTime, trackTime, boundedView } from '../video-player.js';
import { playbackHistory, screenAwake, mediaLevels } from '../player-media.js';

test('player timestamps cover initial metadata, sub-minute and long videos', () => {
  assert.equal(clock(NaN), '00:00');
  assert.equal(clock(Infinity), '00:00');
  assert.equal(clock(-1), '00:00');
  assert.equal(clock(9.9), '00:09');
  assert.equal(clock(3599), '59:59');
  assert.equal(clock(3661.5), '1:01:01');
});

test('swipe uses the gesture start time, respects both endpoints and caps long seeks', () => {
  assert.equal(swipeTime(6, 100, 400, 12), 9);
  assert.equal(swipeTime(6, -100, 400, 12), 3);
  assert.equal(swipeTime(1, -200, 400, 12), 0);
  assert.equal(swipeTime(10, 150, 400, 12), 12);
  assert.equal(swipeTime(1000, 400, 400, 7200), 1120);
});

test('timeline uses the visible axis in portrait and rotated layouts', () => {
  const rect = { left: 24, top: 60, width: 200, height: 400 };
  const point = { clientX: 74, clientY: 360 };
  assert.equal(trackTime(rect, point, false, 600), 150);
  assert.equal(trackTime(rect, point, true, 600), 450);
  assert.equal(trackTime(rect, { clientX: -20 }, false, 600), 0);
  assert.equal(trackTime(rect, { clientY: 800 }, true, 600), 600);
});

test('panning stays inside the image after pinch, rotation and reset', () => {
  const pan = (w, h, zoom) => boundedView(w, h, 1600, 900, zoom, 9999, -9999);
  assert.equal(pan(400, 800, 2).x, 200);
  assert.equal(Math.abs(pan(400, 800, 2).y), 0);
  assert.equal(pan(400, 800, 4).y, -50);
  assert.equal(pan(800, 400, 2).y, -200);
  assert.equal(pan(800, 400, 1).x, 0);
  assert.equal(Math.abs(pan(800, 400, 1).y), 0);
  const portrait = boundedView(800, 400, 900, 1600, 2, 1000, 1000);
  assert.deepEqual(portrait, { scale: 2, x: 0, y: 200 });
  const filled = boundedView(400, 800, 1600, 900, 1.5, 1000, 1000, true);
  assert.equal(Math.round(filled.x), 867);
  assert.equal(filled.y, 200);
});

test('resume is scoped to a file, bounded, and cleared after completion', t => {
  const data = new Map();
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => data.get(key), setItem: (key, value) => data.set(key, value)
  } });
  t.after(() => old ? Object.defineProperty(globalThis, 'localStorage', old) : delete globalThis.localStorage);
  const history = playbackHistory();
  history.save('first', 10, 30);
  assert.equal(playbackHistory().resume('first', 30), 10);
  assert.equal(history.resume('first', 50), 0);
  assert.equal(history.resume('other', 30), 0);
  history.save('first', 29.8, 30);
  assert.equal(playbackHistory().resume('first', 30), 0);
  for (let i = 0; i < 110; i++) history.save(String(i), 15, 60);
  assert.equal(playbackHistory().resume('9', 60), 0);
  assert.equal(playbackHistory().resume('10', 60), 15);
  assert.equal(playbackHistory().resume('109', 60), 15);
});

test('screen lock releases after a late grant, never duplicates and tolerates denial', async () => {
  let grant, count = 0, releases = 0;
  const active = screenAwake({
    request(type) {
      assert.equal(type, 'screen');
      count++;
      return new Promise(resolve => { grant = () => resolve({ async release() { releases++; } }); });
    }
  });
  const pending = active(true);
  await active(true);
  await active(false);
  grant();
  await pending;
  assert.equal(releases, 1);
  const second = active(true);
  grant();
  await second;
  await active(true);
  assert.equal(count, 2);
  await active(false);
  assert.equal(releases, 2);
  await screenAwake({ async request() { throw Error('denied'); } })(true);
  await screenAwake(undefined)(true);
});

test('vertical gestures clamp levels, respect mute and roll back on cancellation', () => {
  const video = { style: {}, volume: 1, muted: true };
  const levels = mediaLevels(video);
  const left = levels.start(true);
  assert.equal(left.move(.25), '画面亮度 125%');
  assert.equal(left.move(-2), '画面亮度 10%');
  left.cancel();
  assert.equal(video.style.filter, '');
  const right = levels.start(false);
  assert.equal(right.move(.4), '音量 40%');
  assert.equal(video.volume, .4);
  assert.equal(video.muted, false);
  right.cancel();
  assert.equal(video.volume, 1);
  assert.equal(video.muted, true);
  levels.toggleMute();
  assert.equal(levels.start(false).move(-2), '音量 0%');
  levels.toggleMute();
  assert.equal(video.volume, 1);
  assert.equal(video.muted, false);
});

test('read-only media volume uses a single gain node and closes it with the video', t => {
  let connections = 0, closed = false, replaced = false;
  const gain = {};
  const video = {
    get volume() { return 1; }, muted: false,
    cloneNode: () => ({}), replaceWith() { replaced = true; }
  };
  const old = globalThis.window;
  t.after(() => { if (old) globalThis.window = old; else delete globalThis.window; });
  globalThis.window = { AudioContext: class {
    createGain() { return { gain, connect() {} }; }
    createMediaElementSource(element) {
      assert.equal(element, video);
      return { connect() { connections++; } };
    }
    async close() { closed = true; }
  } };
  const levels = mediaLevels(video);
  const right = levels.start(false);
  right.move(-.25);
  right.move(-.5);
  assert.equal(gain.value, .5);
  assert.equal(connections, 1);
  assert.equal(video.volume, 1);
  levels.destroy();
  assert.ok(closed && replaced);
});
