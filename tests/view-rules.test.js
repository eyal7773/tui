/**
 * Tests for which rectangles count as reachable.
 *
 * The bug this band exists to prevent is subtle from a screenshot: everything
 * looks fine, the ring just leaves the column you were reading whenever the
 * next row happens to sit a few pixels below the fold. So the cases below are
 * written in terms of that fold, not in terms of round numbers.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

require('../src/view-rules.js');
const { nearestScroll, enoughShown, withinReach, onScreen, bandFor, holdsPage, scrollCueSpot, CUE_INSET, VERTICAL_REACH_RATIO } = globalThis.TuiViewRules;

const VIEW = { width: 1000, height: 800 };

/** left, top, width, height -> the corners the rules read. */
function r(left, top, width, height) {
  return { left, top, right: left + width, bottom: top + height, width, height };
}

const MARGIN = VIEW.height * VERTICAL_REACH_RATIO;

/* ── the band itself ────────────────────────────────────────────────────── */

test('the band reaches half a screen past the top and bottom', () => {
  const band = bandFor(VIEW);
  assert.equal(band.top, -MARGIN);
  assert.equal(band.bottom, VIEW.height + MARGIN);
});

test('the band does not reach past the sides', () => {
  const band = bandFor(VIEW);
  assert.equal(band.left, 0);
  assert.equal(band.right, VIEW.width);
});

test('the margin scales with the window rather than being a fixed pixel count', () => {
  assert.equal(bandFor({ width: 800, height: 400 }).bottom, 400 + 400 * VERTICAL_REACH_RATIO);
  assert.equal(bandFor({ width: 800, height: 1600 }).bottom, 1600 + 1600 * VERTICAL_REACH_RATIO);
});

/* ── what is reachable ──────────────────────────────────────────────────── */

test('anything on screen is reachable', () => {
  assert.equal(withinReach(r(100, 100, 200, 40), VIEW), true);
  assert.equal(withinReach(r(0, 0, VIEW.width, VIEW.height), VIEW), true);
});

test('the row just past the fold is reachable', () => {
  // This is the case that broke: the next search result starts 42px below the
  // last thing on screen, so clipping at the fold hid it from the engine.
  assert.equal(withinReach(r(100, VIEW.height + 42, 240, 53), VIEW), true);
});

test('a sidebar item that is slightly higher no longer wins by default', () => {
  // Both of these were on the page at once. Before the band, only the sidebar
  // one survived the filter, so ArrowDown had nothing else to choose.
  const nextInColumn = r(100, VIEW.height + 42, 240, 53);   // just past the fold
  const sidebarItem = r(860, VIEW.height - 20, 98, 24);     // just above it
  assert.equal(withinReach(nextInColumn, VIEW), true);
  assert.equal(withinReach(sidebarItem, VIEW), true);
});

test('the footer of a long page stays out of reach', () => {
  assert.equal(withinReach(r(100, VIEW.height + MARGIN + 1, 200, 40), VIEW), false);
});

test('content scrolled off the top is reachable for the same distance', () => {
  assert.equal(withinReach(r(100, -MARGIN + 10, 200, 40), VIEW), true);
  assert.equal(withinReach(r(100, -MARGIN - 100, 200, 40), VIEW), false);
});

test('a rectangle straddling an edge counts', () => {
  assert.equal(withinReach(r(100, VIEW.height - 5, 200, 400), VIEW), true);
  assert.equal(withinReach(r(100, -20, 200, 40), VIEW), true);
});

/* ── sideways stays strict ──────────────────────────────────────────────── */

test('a drawer parked off to the side stays unreachable', () => {
  // Off-canvas menus sit just beyond an edge without being hidden. Giving them
  // the same margin as the fold would make them navigable while closed.
  assert.equal(withinReach(r(VIEW.width + 1, 100, 300, 600), VIEW), false);
  assert.equal(withinReach(r(-320, 100, 300, 600), VIEW), false);
  // Right against the edge, outside it: go.dev's drawer link.
  assert.equal(withinReach(r(VIEW.width, 0, 114, 64), VIEW), false);
  assert.equal(withinReach(r(-114, 0, 114, 64), VIEW), false);
});

test('a rectangle touching a side edge still counts', () => {
  assert.equal(withinReach(r(VIEW.width - 1, 100, 300, 40), VIEW), true);
  assert.equal(withinReach(r(-299, 100, 300, 40), VIEW), true);
});

/* ── onScreen ───────────────────────────────────────────────────────────── */

test('onScreen is the strict check, with no margin at all', () => {
  const pastFold = r(100, VIEW.height + 42, 240, 53);
  assert.equal(withinReach(pastFold, VIEW), true);
  assert.equal(onScreen(pastFold, VIEW), false);
  assert.equal(onScreen(r(100, 100, 200, 40), VIEW), true);
});

/* ── nothing to measure against ─────────────────────────────────────────── */

test('a missing rectangle is not reachable', () => {
  assert.equal(withinReach(null, VIEW), false);
  assert.equal(withinReach(undefined, VIEW), false);
});

test('with no window to measure against, nothing is filtered out', () => {
  // Better to offer a candidate than to silently drop every one of them.
  assert.equal(withinReach(r(100, 100, 200, 40), null), true);
});

test('a bar along the bottom edge is reserved (The Guardian support banner)', () => {
  const { coveredEdges } = globalThis.TuiViewRules;
  // Exact: the banner starts at 492 in a 900px window.
  assert.deepEqual(coveredEdges(900, [{ top: 492, bottom: 900 }]), { top: 0, bottom: 408 });
});

test('a pinned header is reserved at the top, and the taller of two bars wins', () => {
  const { coveredEdges } = globalThis.TuiViewRules;
  assert.deepEqual(coveredEdges(900, [{ top: 0, bottom: 64 }, { top: 0, bottom: 40 }]), { top: 64, bottom: 0 });
});

test('full-screen dialogs and bars away from the edges reserve nothing', () => {
  const { coveredEdges } = globalThis.TuiViewRules;
  assert.deepEqual(coveredEdges(900, [{ top: 0, bottom: 900 }]), { top: 0, bottom: 0 }, 'covers both edges');
  assert.deepEqual(coveredEdges(900, [{ top: 300, bottom: 900 }]), { top: 0, bottom: 0 }, 'two thirds of the window');
  assert.deepEqual(coveredEdges(900, [{ top: 200, bottom: 300 }]), { top: 0, bottom: 0 }, 'floating mid-screen');
  assert.deepEqual(coveredEdges(900, [{ top: 0, bottom: 0 }, null]), { top: 0, bottom: 0 }, 'empty');
  assert.deepEqual(coveredEdges(undefined, [{ top: 0, bottom: 50 }]), { top: 0, bottom: 0 }, 'no window');
});

test('a card floating a margin above the edge counts only when slack allows it (Stack Overflow cookies)', () => {
  const { coveredEdges } = globalThis.TuiViewRules;
  const card = { top: 705, bottom: 884 };
  assert.deepEqual(coveredEdges(900, [card]), { top: 0, bottom: 0 });
  assert.deepEqual(coveredEdges(900, [card], 40), { top: 0, bottom: 195 });
  assert.deepEqual(coveredEdges(900, [{ top: 200, bottom: 300 }], 40), { top: 0, bottom: 0 }, 'still not mid-screen');
});

/* ── an empty box around drawn content ──────────────────────────────────── */

test('an empty inline link is as big as the swatch it holds', () => {
  const { unionRect } = globalThis.TuiViewRules;
  const own = r(750, 403, 0, 0);
  assert.deepEqual(
    [unionRect(own, [r(752, 405, 17, 17)]).width, unionRect(own, [r(752, 405, 17, 17)]).top],
    [17, 405]);
});

test('several children make one box around all of them', () => {
  const { unionRect } = globalThis.TuiViewRules;
  const u = unionRect(r(0, 0, 0, 0), [r(10, 10, 20, 20), r(40, 5, 10, 10)]);
  assert.deepEqual([u.left, u.top, u.right, u.bottom], [10, 5, 50, 30]);
});

test('children with no area leave the element as it was', () => {
  const { unionRect } = globalThis.TuiViewRules;
  const own = r(5, 5, 0, 0);
  assert.equal(unionRect(own, [r(1, 1, 0, 0)]), own);
  assert.equal(unionRect(own, []), own);
});

/* ── where the first press starts ───────────────────────────────────────── */

const { firstInReadingOrder } = globalThis.TuiViewRules;

test('the first press starts at the top, whatever the markup order (LinkedIn)', () => {
  const card = r(1033, 819, 119, 35);      // "Open the app", first in the markup
  const logo = r(136, 24, 102, 30);
  const signIn = r(1044, 13, 100, 50);
  assert.equal(firstInReadingOrder([card, signIn, logo]), 2);
});

test('the top row starts at its left end, even when the menu beside the logo is higher', () => {
  const logo = r(20, 16, 100, 40);
  const menu = r(400, 10, 60, 20);
  const below = r(0, 80, 300, 20);
  assert.equal(firstInReadingOrder([menu, below, logo]), 2);
});

test('a right-to-left page starts at the right end of the top row', () => {
  const left = r(20, 10, 100, 30);
  const right = r(880, 12, 100, 30);
  assert.equal(firstInReadingOrder([left, right], true), 1);
});

test('nothing to start from is -1', () => {
  assert.equal(firstInReadingOrder([]), -1);
});

/* ── frames that are the page ───────────────────────────────────────────── */

test('a frame under the header and beside the sidebar holds the page', () => {
  // AWS's console: 1679x787 of a 1920x945 window.
  assert.equal(holdsPage(r(241, 123, 1679, 787), { width: 1920, height: 945 }), true);
});

test('an embedded video or live example is no page', () => {
  assert.equal(holdsPage(r(100, 200, 560, 315), VIEW), false);
  assert.equal(holdsPage(r(0, 300, 1000, 200), VIEW), false);
});

test('only the part of a frame on screen counts', () => {
  // A tall frame scrolled mostly above the window.
  assert.equal(holdsPage(r(0, -2000, 1000, 2200), VIEW), false);
  assert.equal(holdsPage(r(0, 0, 1000, 5000), VIEW), true);
});

/* ── where the scroll cue goes ──────────────────────────────────────────── */

const CUE = { width: 36, height: 36 };

test('the page scrolled: the cue is by the right edge of the window, halfway down', () => {
  const spot = scrollCueSpot(r(0, 0, 1000, 800), VIEW, CUE);
  assert.deepEqual(spot, { left: 1000 - 36 - CUE_INSET, top: (800 - 36) / 2 });
});

test('a box scrolled: by its own right edge, halfway down it', () => {
  const spot = scrollCueSpot(r(100, 200, 400, 300), VIEW, CUE);
  assert.deepEqual(spot, { left: 500 - 36 - CUE_INSET, top: 200 + (300 - 36) / 2 });
});

test('a box partly off screen: halfway down the part that shows', () => {
  const spot = scrollCueSpot(r(100, -500, 400, 900), VIEW, CUE);
  assert.equal(spot.top, (0 + 400 - 36) / 2);
});

test('a box wider than the window: by the edge of the window', () => {
  assert.equal(scrollCueSpot(r(-50, 0, 2000, 800), VIEW, CUE).left, 1000 - 36 - CUE_INSET);
});

test('the cue stays inside the window, however little of the box shows', () => {
  const low = scrollCueSpot(r(0, 790, 20, 300), VIEW, CUE);
  assert.ok(low.top + 36 <= 800 - CUE_INSET, JSON.stringify(low));
  assert.ok(low.left >= CUE_INSET, JSON.stringify(low));
});

/* ── what a box cuts off ────────────────────────────────────────────────── */

test('nothing scrolls for what is in view, or fills the view', () => {
  assert.equal(nearestScroll(100, 200, 0, 800), 0);
  assert.equal(nearestScroll(-50, 900, 0, 800), 0);
});

test('what fits is brought in by its nearer edge', () => {
  assert.equal(nearestScroll(-30, 70, 0, 800), -30);
  assert.equal(nearestScroll(750, 850, 0, 800), 50);
});

test('what does not fit fills the view, by the shorter way', () => {
  assert.equal(nearestScroll(-300, 700, 0, 800), -100);
  assert.equal(nearestScroll(100, 1100, 0, 800), 100);
});

test('half of a small thing is enough of it to see, and 40px of a tall one', () => {
  assert.equal(enoughShown(12, 24), true);
  assert.equal(enoughShown(8, 24), false);
  assert.equal(enoughShown(40, 455), true);
  assert.equal(enoughShown(30, 455), false);
});
