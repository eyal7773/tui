/**
 * Go to… (Ctrl+Q, or F10 > Go to…): which parts of a page are worth going to straight away, and
 * which of them the list shows.
 *
 * Two kinds of page shaped it. An article is read by its headings. An app is
 * used by its areas: the list of chats, the search box, the box to write in.
 * So the list holds both, the areas first, always in the same order.
 *
 * Only what the page says about itself counts (its tags, roles and labels).
 * Nothing is guessed from sizes or class names: a wrong entry in a short list
 * costs more than a missing one, and the arrows still reach everything.
 *
 * Elements are read through tagName, getAttribute and parentElement only, so
 * the decisions can be tested against a plain object tree.
 */
(function (root) {
  'use strict';

  // The areas, in the order the list shows them, with how many of each.
  const AREAS = [
    { kind: 'top', label: 'Top of page', max: 1 },
    { kind: 'main', label: 'Main content', max: 1 },
    { kind: 'search', label: 'Search', max: 1 },
    { kind: 'write', label: 'Write', max: 1 },
    { kind: 'nav', label: 'Navigation', max: 4 },
    { kind: 'list', label: 'List', max: 4 },
    { kind: 'aside', label: 'Sidebar', max: 2 },
    { kind: 'footer', label: 'Footer', max: 1 }
  ];

  const ROLE_KINDS = {
    main: 'main', search: 'search', navigation: 'nav', complementary: 'aside', contentinfo: 'footer',
    feed: 'list', grid: 'list', treegrid: 'list', tree: 'list', listbox: 'list'
  };
  const TAG_KINDS = { MAIN: 'main', SEARCH: 'search', NAV: 'nav' };

  // Deeper headings are too many to choose from.
  const MAX_LEVEL = 3;

  // More headings than this and the deepest levels wait for the user to type,
  // as long as enough are left to be a list.
  const MAX_HEADINGS = 20;
  const MIN_HEADINGS = 5;

  function tagOf(el) {
    return el && el.tagName ? String(el.tagName).toUpperCase() : '';
  }

  function attr(el, name) {
    return (el && typeof el.getAttribute === 'function' && el.getAttribute(name)) || '';
  }

  function roleOf(el) {
    return attr(el, 'role').trim().toLowerCase().split(/\s+/)[0];
  }

  function isInside(el, tags) {
    for (let node = el.parentElement; node; node = node.parentElement) {
      if (tags.includes(tagOf(node))) return true;
    }
    return false;
  }

  function isEditable(el) {
    const value = el && typeof el.getAttribute === 'function' ? el.getAttribute('contenteditable') : null;
    return value !== null && value !== undefined && value !== 'false';
  }

  /** A box to search in. Google's is a <textarea name="q">. */
  function isSearchBox(el) {
    const tag = tagOf(el);
    if (tag !== 'INPUT' && tag !== 'TEXTAREA') return false;
    const type = attr(el, 'type').toLowerCase();
    if (tag === 'INPUT' && type && type !== 'text' && type !== 'search') return false;
    return type === 'search' || roleOf(el) === 'searchbox' ||
      /^(q|query|search|search_query)$/i.test(attr(el, 'name'));
  }

  /**
   * What el is on the page: { kind } and, for a heading, its level; or null.
   * kind is one of AREAS, 'heading', or 'searchbox', a box that stands for
   * the page's search.
   */
  function placeOf(el) {
    if (isSearchBox(el)) return { kind: 'searchbox' };
    const tag = tagOf(el);
    const role = roleOf(el);

    if (role === 'heading' || (!role && /^H[1-6]$/.test(tag))) {
      const given = parseInt(attr(el, 'aria-level'), 10);
      const level = given || (role === 'heading' && !/^H[1-6]$/.test(tag) ? 2 : Number(tag[1]));
      return level <= MAX_LEVEL ? { kind: 'heading', level: level } : null;
    }
    if (tag === 'TEXTAREA') return { kind: 'write' };
    if (isEditable(el)) return isEditable(el.parentElement) ? null : { kind: 'write' };
    if (ROLE_KINDS[role]) return { kind: ROLE_KINDS[role] };
    // Any other role takes the tag's own meaning away.
    if (role) return null;
    if (TAG_KINDS[tag]) return { kind: TAG_KINDS[tag] };
    // Inside an article or a section these two belong to it, not to the page.
    if (tag === 'ASIDE' && !isInside(el, ['ARTICLE', 'SECTION', 'ASIDE'])) return { kind: 'aside' };
    if (tag === 'FOOTER' && !isInside(el, ['ARTICLE', 'SECTION', 'ASIDE', 'MAIN', 'NAV'])) return { kind: 'footer' };
    return null;
  }

  /** The found areas in the list's order, no more of each than it takes. */
  function arrangeAreas(found) {
    const out = [];
    for (const area of AREAS) {
      found.filter((p) => p.kind === area.kind).slice(0, area.max)
        .forEach((p) => out.push(Object.assign({}, p, { label: area.label })));
    }
    return out;
  }

  /** The headings to show before anything is typed (see MAX_HEADINGS). */
  function headingsToShow(headings) {
    let shown = headings;
    while (shown.length > MAX_HEADINGS) {
      const deepest = Math.max(...shown.map((h) => h.level));
      const fewer = shown.filter((h) => h.level < deepest);
      if (fewer.length < MIN_HEADINGS) break;
      shown = fewer;
    }
    return shown;
  }

  // Accents, and the points under Hebrew and Arabic letters, are not typed.
  function plain(text) {
    return String(text || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
  }

  /**
   * How well a place answers to what was typed, or -1 for not at all. 0 is its
   * whole name, 1 the start of it, 2 the start of words in it, 3 anywhere. Every
   * word typed has to be there, in any order.
   */
  function rank(place, query) {
    const typed = plain(query).trim();
    // Kept on the place: a page may have thousands, asked about on every key.
    if (!place.names) {
      place.names = [place.label, place.name, place.also].filter(Boolean).map(plain);
      place.words = ' ' + place.names.join(' ').replace(/[^\p{L}\p{N}]+/gu, ' ');
    }
    const text = place.names.join(' ');
    const words = typed.split(/\s+/);
    if (!words.every((word) => text.includes(word))) return -1;
    if (place.names.includes(typed)) return 0;
    if (place.names.some((name) => name.startsWith(typed))) return 1;
    return words.every((word) => place.words.includes(' ' + word)) ? 2 : 3;
  }

  // What each key types, in the order of KEYS, for the layouts whose letters
  // are not Latin ones.
  const KEYS = 'q w e r t y u i o p [ ] a s d f g h j k l ; \' z x c v b n m , . /'.split(' ');
  const LAYOUTS = [
    KEYS.join(' '),
    '/ \' ק ר א ט ו ן ם פ ] [ ש ד ג כ ע י ח ל ך ף , ז ס ב ה נ מ צ ת ץ .',
    'ض ص ث ق ف غ ع ه خ ح ج د ش س ي ب ل ا ت ن م ك ط ئ ء ؤ ر لا ى ة و ز ظ',
    'й ц у к е н г ш щ з х ъ ф ы в а п р о л д ж э я ч с м и т ь б ю .',
    'й ц у к е н г ш щ з х ї ф і в а п р о л д ж є я ч с м и т ь б ю .',
    '; ς ε ρ τ υ θ ι ο π [ ] α σ δ φ γ η ξ κ λ ; \' ζ χ ψ ω β ν μ , . /'
  ].map((row) => row.split(' '));
  const CODES = { BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: '\'', Comma: ',', Period: '.', Slash: '/' };

  /**
   * What the keys pressed may have been meant to say: first as typed, then as
   * the same keys type with the keyboard in another language. typed is a list
   * of { key, code }, as key events have them.
   */
  function readings(typed) {
    const at = typed.map((t) => KEYS.indexOf(CODES[t.code] || String(t.code || '').replace(/^Key/, '').toLowerCase()));
    const all = [typed.map((t) => t.key).join('')]
      .concat(LAYOUTS.map((row) => typed.map((t, i) => (at[i] < 0 ? t.key : row[at[i]])).join('')));
    return Array.from(new Set(all));
  }

  /**
   * Is this Ctrl+Q, which opens the list? By the letter where the layout has
   * Latin ones (on a French keyboard the key in Q's place types A, and Ctrl+A
   * is not ours), and by the key where it has not.
   */
  function opensPlaces(e) {
    if (!e || !e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) return false;
    const key = String(e.key || '').toLowerCase();
    return key === 'q' || (e.code === 'KeyQ' && !/^[a-z]$/.test(key));
  }

  /**
   * The index of the heading the user is reading under, or -1 at the start of
   * the page. tops are the headings' distances from the window's top, line how
   * far down the window the reading is: what starts below it is still ahead.
   */
  function currentHeading(tops, line) {
    if (!tops.some((top) => top < 0)) return -1;
    let at = -1;
    tops.forEach((top, i) => {
      if (top <= line && (at < 0 || top >= tops[at])) at = i;
    });
    return at;
  }

  root.TuiPlacesRules = {
    MAX_HEADINGS: MAX_HEADINGS,
    placeOf: placeOf,
    arrangeAreas: arrangeAreas,
    headingsToShow: headingsToShow,
    rank: rank,
    readings: readings,
    opensPlaces: opensPlaces,
    currentHeading: currentHeading
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
