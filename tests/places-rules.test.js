/**
 * Tests for F10 > Go to…: what counts as a place, and what the list shows.
 *
 *   npm test
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

require('../src/places-rules.js');
const { placeOf, arrangeAreas, headingsToShow, rank, readings, opensPlaces, currentHeading, MAX_HEADINGS } = globalThis.TuiPlacesRules;

function el(tag, attrs = {}, parent = null) {
  return {
    tagName: tag.toUpperCase(),
    parentElement: parent,
    getAttribute: (name) => (name in attrs ? attrs[name] : null)
  };
}
const kind = (...args) => (placeOf(el(...args)) || {}).kind;

test('areas are known by tag or role', () => {
  assert.equal(kind('main'), 'main');
  assert.equal(kind('div', { role: 'main' }), 'main');
  assert.equal(kind('nav'), 'nav');
  assert.equal(kind('div', { role: 'grid' }), 'list');
  assert.equal(kind('div'), undefined);
  // The role is what counts when both are there.
  assert.equal(kind('nav', { role: 'presentation' }), undefined);
});

test('a card\'s own footer and aside are not the page\'s', () => {
  assert.equal(kind('footer'), 'footer');
  assert.equal(kind('footer', {}, el('div', {}, el('article'))), undefined);
  assert.equal(kind('aside', {}, el('section')), undefined);
  assert.equal(kind('aside', {}, el('main')), 'aside');
});

test('headings, with their level', () => {
  assert.deepEqual(placeOf(el('h2')), { kind: 'heading', level: 2 });
  assert.deepEqual(placeOf(el('div', { role: 'heading', 'aria-level': '3' })), { kind: 'heading', level: 3 });
  assert.deepEqual(placeOf(el('div', { role: 'heading' })), { kind: 'heading', level: 2 });
  assert.equal(placeOf(el('h4')), null);
  assert.equal(placeOf(el('h2', { role: 'tab' })), null);
});

test('a search box is told from other boxes, and from a box to write in', () => {
  assert.equal(kind('input', { type: 'search' }), 'searchbox');
  assert.equal(kind('textarea', { name: 'q', role: 'combobox' }), 'searchbox');
  assert.equal(kind('input', { type: 'hidden', name: 'q' }), undefined);
  assert.equal(kind('input', { type: 'text', name: 'city' }), undefined);
  assert.equal(kind('textarea'), 'write');
  assert.equal(kind('div', { contenteditable: 'true', role: 'textbox' }), 'write');
  assert.equal(kind('div', { contenteditable: 'false' }), undefined);
  assert.equal(kind('p', { contenteditable: '' }, el('div', { contenteditable: 'true' })), undefined);
});

test('areas keep one order, and only so many of each', () => {
  const nav = (n) => ({ kind: 'nav', name: String(n) });
  const got = arrangeAreas([{ kind: 'footer' }, nav(1), nav(2), nav(3), nav(4), nav(5), { kind: 'main' }]);
  assert.deepEqual(got.map((p) => p.kind), ['main', 'nav', 'nav', 'nav', 'nav', 'footer']);
  assert.equal(got[0].label, 'Main content');
});

test('many headings: the deep ones wait, unless too few would be left', () => {
  const of = (level, n) => Array.from({ length: n }, () => ({ level }));
  assert.equal(headingsToShow(of(2, 6).concat(of(3, 10))).length, 16);
  assert.equal(headingsToShow(of(1, 1).concat(of(2, 8), of(3, MAX_HEADINGS))).length, 9);
  assert.equal(headingsToShow(of(1, 1).concat(of(2, 40))).length, 41);
  assert.equal(headingsToShow([]).length, 0);
});

test('typing finds every word, in any order, without accents or points', () => {
  const finds = (place, query) => rank(place, query) >= 0;
  assert.ok(finds({ name: 'Early life and Career' }, 'career early'));
  assert.ok(finds({ label: 'Navigation', name: 'Files' }, 'nav file'));
  assert.ok(finds({ name: 'Café society' }, 'cafe'));
  assert.ok(finds({ name: 'שָׁלוֹם' }, 'שלום'));
  assert.ok(!finds({ name: 'History' }, 'histories'));
});

test('the nearer to the start of a name, the better', () => {
  assert.equal(rank({ name: 'Cooking' }, 'cooking '), 0);
  assert.equal(rank({ name: 'Cooking' }, 'co'), 1);
  assert.equal(rank({ label: 'Main content' }, 'co'), 2);
  assert.equal(rank({ name: 'Sign in/Join now' }, 'join sign'), 2);
  assert.equal(rank({ name: 'Taco' }, 'co'), 3);
  assert.equal(rank({ name: 'Bread' }, 'co'), -1);
});

test('keys typed with the keyboard in another language', () => {
  const keys = (text, codes) => Array.from(text).map((key, i) => ({ key, code: codes[i] }));
  const flour = ['KeyF', 'KeyL', 'KeyO', 'KeyU', 'KeyR'];
  assert.equal(readings(keys('כךםור', flour))[0], 'כךםור');
  assert.ok(readings(keys('כךםור', flour)).includes('flour'));
  assert.ok(readings(keys('адщгк', flour)).includes('flour'));
  const shalom = keys('akuo', ['KeyA', 'KeyK', 'KeyU', 'KeyO']);
  assert.equal(readings(shalom)[0], 'akuo');
  assert.ok(readings(shalom).includes('שלום'));
  assert.ok(readings(keys('ghbdtn', ['KeyG', 'KeyH', 'KeyB', 'KeyD', 'KeyT', 'KeyN'])).includes('привет'));
  assert.ok(readings(keys('sghl', ['KeyS', 'KeyG', 'KeyH', 'KeyL'])).includes('سلام'));
  // Digits, spaces and keys with no code stay as they are.
  assert.ok(readings([{ key: 'ש', code: 'KeyA' }, { key: ' ', code: 'Space' }, { key: '7', code: 'Digit7' }]).includes('a 7'));
  assert.deepEqual(readings([{ key: 'x', code: '' }]), ['x']);
});

test('Ctrl+Q opens the list in any language, and Ctrl+A on a French keyboard does not', () => {
  const press = (key, code, more) => opensPlaces(Object.assign({ key, code, ctrlKey: true }, more));
  assert.ok(press('q', 'KeyQ'));
  assert.ok(press('/', 'KeyQ'));
  assert.ok(press('й', 'KeyQ'));
  assert.ok(press('q', 'KeyA'));
  assert.ok(!press('a', 'KeyQ'));
  assert.ok(!press('q', 'KeyQ', { shiftKey: true }));
  assert.ok(!press('q', 'KeyQ', { ctrlKey: false }));
});

test('the heading being read is the last one passed', () => {
  assert.equal(currentHeading([100, 900], 300), -1);          // not scrolled yet
  assert.equal(currentHeading([-800, -50, 700], 300), 1);
  assert.equal(currentHeading([-800, 200, 700], 300), 1);     // just arrived at
  assert.equal(currentHeading([], 300), -1);
  assert.equal(currentHeading([-800, 200, 700], 750), 2);     // the ring is further down
});
