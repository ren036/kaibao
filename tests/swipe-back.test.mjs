import test from 'node:test';
import assert from 'node:assert/strict';
import { trackBackSwipe } from '../library.js';

test('back requires a deliberate left swipe and can be withdrawn before release', () => {
  const move = trackBackSwipe(260, 320, 390);
  assert.equal(move(262, 321), 0);
  assert.equal(move(250, 320), 0);
  assert.ok(move(222, 320) < 1);
  assert.equal(move(180, 324), 1);
  assert.ok(move(236, 322) < 1);
  assert.equal(move(260, 320), 0);
});

test('right swipes, vertical scroll and diagonal drags cancel back', () => {
  for (const [x, y] of [[300, 320], [260, 250], [160, 400], [160, 220]]) {
    assert.equal(trackBackSwipe(260, 320, 390)(x, y), null);
  }
});

test('swipe distance adapts to phones and stays bounded on wide displays', () => {
  for (const [width, threshold] of [[320, 60], [400, 72], [760, 96]]) {
    const move = trackBackSwipe(300, 50, width);
    assert.ok(move(301 - threshold, 50) < 1);
    assert.equal(move(300 - threshold, 50), 1);
  }
});
