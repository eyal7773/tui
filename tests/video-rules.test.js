/**
 * Tests for telling a page that plays a video from one that only has some.
 *
 *   npm test
 *
 * Taken for the page's own, a video keeps the arrows; so a preview, a feed or
 * a silent background taken for one would leave the ring dead on the page.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

require('../src/video-rules.js');
const { isMainSize, pickMain, fitsPlayer, samePlace, ringInWindow } = globalThis.TuiVideoRules;

const window_ = { width: 1400, height: 900 };
const box = (left, top, width, height) => ({ left, top, width, height });

test('the players of video sites are the page\'s own', () => {
  assert.equal(isMainSize(box(16, 68, 967, 544), window_), true);   // YouTube
  assert.equal(isMainSize(box(0, 88, 1400, 595), window_), true);   // Vimeo
  assert.equal(isMainSize(box(76, 245, 665, 374), window_), true);  // Dailymotion
});

test('a small video, or one further down the page, is not', () => {
  assert.equal(isMainSize(box(275, 516, 424, 238), window_), false);  // a channel's trailer
  assert.equal(isMainSize(box(980, 660, 400, 225), window_), false);  // a mini player
  assert.equal(isMainSize(box(100, 1500, 900, 506), window_), false);
  assert.equal(isMainSize(box(1500, 100, 900, 506), window_), false); // parked off the side
  assert.equal(isMainSize(null, window_), false);
  assert.equal(isMainSize(box(0, 0, 900, 506), { width: 0, height: 0 }), false);
});

test('one video is picked, whatever small ones are around it', () => {
  const main = { box: box(16, 68, 967, 544) };
  const preview = { box: box(1000, 68, 240, 135) };
  assert.equal(pickMain([preview, main, preview], window_), 1);
  assert.equal(pickMain([preview], window_), -1);
  assert.equal(pickMain([], window_), -1);
  assert.equal(pickMain(null, window_), -1);
});

test('several of a size are a feed, on screen or not', () => {
  const post = (top) => ({ box: box(400, top, 600, 700) });
  assert.equal(pickMain([post(60), post(800), post(1540)], window_), -1);
});

test('a silent background and a linked preview are not the page\'s video, nor its rivals', () => {
  const hero = { box: box(0, 0, 1400, 700), background: true };
  const linked = { box: box(0, 60, 900, 506), linked: true };
  const main = { box: box(16, 68, 967, 544) };
  assert.equal(pickMain([hero], window_), -1);
  assert.equal(pickMain([linked], window_), -1);
  assert.equal(pickMain([hero, linked, main], window_), 2);
});

test('black bars and a bar of controls are the player\'s', () => {
  const tall = box(330, 68, 306, 544);
  assert.equal(fitsPlayer(tall, box(0, 68, 966, 544)), true);           // an upright video
  const wide = box(16, 140, 967, 405);
  assert.equal(fitsPlayer(wide, box(16, 68, 967, 544)), true);          // a cinema one
  const video = box(20, 60, 800, 450);
  assert.equal(fitsPlayer(video, box(20, 60, 800, 490), true), true);   // buttons under it
  assert.equal(fitsPlayer(video, box(20, 60, 800, 490), false), false); // links under it: a caption
});

test('a title below the video or a chat beside it is the page', () => {
  const video = box(20, 60, 800, 450);
  assert.equal(fitsPlayer(video, box(20, 60, 800, 700), true), false);
  assert.equal(fitsPlayer(video, box(20, 60, 1150, 450), true), false);
  assert.equal(fitsPlayer(video, box(20, 0, 800, 510), true), true);    // a little room above
  assert.equal(fitsPlayer(video, box(20, -200, 800, 710), true), false);
});

test('the same place, give or take a border', () => {
  assert.equal(samePlace(box(0, 0, 800, 450), box(1, 1, 798, 448)), true);
  assert.equal(samePlace(box(0, 0, 800, 450), box(0, -450, 800, 450)), false);
});

test('the ring round a player at the window\'s edges stays in the window', () => {
  const wide = ringInWindow(box(0, 88, 1400, 595), window_);
  assert.deepEqual([wide.left, wide.right, wide.top, wide.height], [6, 1394, 88, 595]);
  const whole = ringInWindow(box(0, 0, 1400, 900), window_);
  assert.deepEqual([whole.left, whole.top, whole.right, whole.bottom], [6, 6, 1394, 894]);
  const inside = ringInWindow(box(16, 68, 967, 544), window_);
  assert.deepEqual([inside.left, inside.top, inside.width, inside.height], [16, 68, 967, 544]);
});
