/**
 * A page that plays a video: YouTube's watch page, Vimeo, a talk on TED.
 * There the arrows seek and change the volume, and they are the player's for
 * as long as the user is in it, as a text box has its own arrows while the
 * user types. Escape steps out to the page and the ring, and back in.
 *
 * This file only decides, from sizes and flags: which video is the one the
 * page is about, and which box around it is its player. The engine reads
 * them from the page, so the decisions can be tested without one.
 */
(function (root) {
  'use strict';

  /** The least of the window a page's own video fills. An embed in an article, a preview or a mini player is smaller. */
  const MIN_WINDOW_SHARE = 0.15;
  const MIN_WIDTH = 320;
  const MIN_HEIGHT = 180;

  /** The video starts in the first screen, this far down it at most. */
  const MAX_START = 0.75;

  /** Another video of at least this much of its size makes it one of many: a feed. */
  const RIVAL_SHARE = 0.5;

  /** Room for a bar of controls under the picture. */
  const CONTROLS_BAR_PX = 64;

  const area = (r) => Math.max(0, r.width) * Math.max(0, r.height);

  /**
   * Whether a box is where a page shows its own video. top is measured from
   * the top of the page rather than of the window, so scrolling down to the
   * comments does not change the answer.
   */
  function isMainSize(box, viewport) {
    if (!box || !viewport || !viewport.width || !viewport.height) return false;
    return box.width >= MIN_WIDTH && box.height >= MIN_HEIGHT &&
      area(box) >= MIN_WINDOW_SHARE * viewport.width * viewport.height &&
      box.top < MAX_START * viewport.height && box.top + box.height > 0 &&
      box.left < viewport.width && box.left + box.width > 0;
  }

  /**
   * The index of the video the page is about, or -1. Each video has its
   * player's box and two flags: background, one that loops in silence with
   * no controls, and linked, one inside a link or a button, a preview.
   * Several of about the same size are a feed, where the arrows keep moving
   * between the posts.
   */
  function pickMain(videos, viewport) {
    const real = (videos || []).map((v, i) => ({ v, i })).filter(({ v }) => !v.background && !v.linked);
    const main = real.filter(({ v }) => isMainSize(v.box, viewport))
      .sort((a, b) => area(b.v.box) - area(a.v.box))[0];
    if (!main) return -1;
    const rival = real.some(({ v, i }) => i !== main.i && area(v.box) >= RIVAL_SHARE * area(main.v.box));
    return rival ? -1 : main.i;
  }

  /**
   * Whether a box around the video is still the player: the same place, black
   * bars on two sides of it, or a bar of controls under it. A box with the
   * title below the video, or a chat beside it, is the page.
   */
  function fitsPlayer(video, box, controlsBelow) {
    const left = video.left - box.left;
    const right = (box.left + box.width) - (video.left + video.width);
    const top = video.top - box.top;
    const bottom = (box.top + box.height) - (video.top + video.height);
    if (Math.abs(left - right) > Math.max(16, box.width * 0.05)) return false;
    if (top > Math.max(16, video.height * 0.3)) return false;
    if (Math.abs(top - bottom) <= 16) return true;
    return bottom < top || (!!controlsBelow && bottom <= CONTROLS_BAR_PX);
  }

  /** Whether two boxes are the same place, give or take a border. */
  function samePlace(a, b) {
    return Math.abs(a.left - b.left) <= 8 && Math.abs(a.top - b.top) <= 8 &&
      Math.abs(a.width - b.width) <= 16 && Math.abs(a.height - b.height) <= 16;
  }

  /**
   * The ring's box round a player, drawn in from the window's edges where
   * the player reaches them, so all of it is seen. Up and down only for a
   * player that fills the window: any other scrolls with the page.
   */
  function ringInWindow(rect, viewport) {
    const EDGE = 6;
    const left = Math.max(rect.left, EDGE);
    const right = Math.min(rect.left + rect.width, viewport.width - EDGE);
    if (right - left < rect.width / 2) return rect;
    let top = rect.top;
    let bottom = rect.top + rect.height;
    if (rect.height >= viewport.height - 2 * EDGE && Math.abs(top) <= EDGE) {
      top = Math.max(top, EDGE);
      bottom = Math.min(bottom, viewport.height - EDGE);
    }
    return { left: left, right: right, top: top, bottom: bottom, width: right - left, height: bottom - top };
  }

  /** How many times Escape out of a video before the hint about it is learned. */
  const LEARNED_AFTER = 2;

  root.TuiVideoRules = {
    isMainSize: isMainSize,
    pickMain: pickMain,
    fitsPlayer: fitsPlayer,
    samePlace: samePlace,
    ringInWindow: ringInWindow,
    LEARNED_AFTER: LEARNED_AFTER
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
