/**
 * F10 > Go to…: a list of the page's areas and headings (see
 * places-rules.js), to go far in a few keys.
 *
 * The arrows show each place on the page behind the list, Enter goes there,
 * and Esc puts the page and the ring back as they were. Focus does not move
 * until Enter, so a page that closes something when it loses focus does not.
 * For the same reason what is typed to narrow the list is read from the keys,
 * not from a text box.
 */
(function () {
  'use strict';

  const SELECTOR = 'main, nav, search, aside, footer, h1, h2, h3, h4, h5, h6, textarea, input, [contenteditable], ' +
    '[role="main"], [role="navigation"], [role="search"], [role="complementary"], [role="contentinfo"], ' +
    '[role="heading"], [role="feed"], [role="grid"], [role="treegrid"], [role="tree"], [role="listbox"]';
  const OURS = '#tui-places, #tui-menu-container, #tui-help';
  const MODAL = 'dialog:modal, [aria-modal="true"]';
  const PAGE_STEP = 8;
  const GAP = 12;
  // Windows away: from here on a look jumps rather than scrolls.
  const FAR = 2;

  const squeeze = (text) => String(text || '').replace(/\s+/g, ' ').trim();
  const make = (tag, className, text) => {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text) el.textContent = text;
    return el;
  };

  class Places {
    constructor(engine) {
      this.engine = engine;
      this.isOpen = false;
      this.panel = null;
      this.mark = null;
    }

    /* Finding the places */

    isShown(el) {
      if (el.closest(OURS) || this.engine.composedClosest(el, '[inert], [aria-hidden="true"]')) return false;
      if (typeof el.checkVisibility === 'function' &&
        !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
      const r = el.getBoundingClientRect();
      // Smaller, or left of the page, is text for screen readers only.
      return r.width >= 8 && r.height >= 8 && r.right + window.scrollX > 0 && r.bottom + window.scrollY > 0;
    }

    nameOf(el) {
      const ids = el.getAttribute('aria-labelledby');
      const from = ids && squeeze(ids.split(/\s+/).map((id) => {
        const label = el.getRootNode().getElementById(id);
        return label ? label.textContent : '';
      }).join(' '));
      return from || squeeze(el.getAttribute('aria-label')) || squeeze(el.getAttribute('placeholder')) ||
        squeeze(el.getAttribute('aria-placeholder'));
    }

    /**
     * The dialog that keeps the user from the page, or null. A cookie strip
     * along the foot of the window often says aria-modal too, with the page
     * above it free to use: only one over the middle counts, or one with a
     * cover over the whole window.
     */
    openDialog(scopes) {
      let dialogs = [];
      try {
        dialogs = scopes.flatMap((scope) => Array.from(scope.querySelectorAll(MODAL))).filter((el) => this.isShown(el));
      } catch (e) { return null; /* no :modal selector */ }
      const x = window.innerWidth / 2;
      const y = window.innerHeight / 2;
      return dialogs.reverse().find((el) => {
        if (el.matches('dialog:modal') || this.engine.windowCover()) return true;
        const r = el.getBoundingClientRect();
        return r.left < x && r.right > x && r.top < y && r.bottom > y;
      }) || null;
    }

    /** The page's areas and headings; only the open dialog's, when one is open. */
    collect() {
      const rules = window.TuiPlacesRules;
      let shadows = Array.from(this.engine.shadowRoots());
      const dialog = this.openDialog([document, ...shadows]);
      if (dialog) shadows = shadows.filter((root) => this.engine.composedContains(dialog, root.host));
      this.inDialog = !!dialog;

      const found = [];
      const headings = [];
      const searches = [];
      for (const scope of dialog ? [dialog] : [document, ...shadows]) {
        for (const el of scope.querySelectorAll(SELECTOR)) {
          const place = rules.placeOf(el);
          if (!place || !this.isShown(el)) continue;
          place.el = el;
          if (place.kind === 'heading') {
            place.name = squeeze(el.innerText || el.textContent);
            if (place.name && !el.closest('nav, [role="navigation"], footer, [role="contentinfo"]')) headings.push(place);
          } else if (place.kind === 'searchbox' || place.kind === 'search') {
            searches.push(place);
          } else {
            const r = el.getBoundingClientRect();
            place.name = this.nameOf(el);
            place.area = r.width * r.height;
            // A list without a name says nothing in the menu.
            if (place.kind === 'list' && (!place.name || r.width < 120 || r.height < 80)) continue;
            if (place.kind === 'write' && (el.disabled || el.readOnly || r.width < 100)) continue;
            const nav = place.kind === 'nav';
            if (nav && el.parentElement && el.parentElement.closest('nav, [role="navigation"]')) continue;
            // Without a name of its own, by the first things in it: MDN has
            // two sidebars and three navigations.
            if (nav || place.kind === 'aside') {
              place.name = place.name || Array.from(el.querySelectorAll(nav ? 'a[href], button' : 'a[href]'))
                .map((a) => squeeze(a.innerText)).filter(Boolean).slice(0, 3).join(', ');
            }
            if (nav && !place.name) continue;
            found.push(place);
          }
        }
      }

      // The box itself where there is one; some pages have only a button.
      const search = searches.find((p) => p.kind === 'searchbox') || searches[0];
      if (search) found.push({ kind: 'search', el: search.el, name: '' });
      // Of several boxes to write in, the big one is the page's own.
      found.sort((a, b) => (a.kind === 'write' && b.kind === 'write' ? b.area - a.area : 0));
      const scroller = document.scrollingElement;
      if (!dialog && scroller && scroller.scrollHeight > window.innerHeight * 1.5) {
        found.push({ kind: 'top', el: document.body, name: '' });
      }

      // Shadow roots are searched after the document, wherever they stand.
      if (shadows.length) {
        headings.sort((a, b) => a.el.getBoundingClientRect().top - b.el.getBoundingClientRect().top);
      }
      this.areas = rules.arrangeAreas(found);
      this.headings = headings.filter((h, i) => !i || h.name !== headings[i - 1].name);
    }

    /* The list */

    open(wasActive) {
      if (!document.body || !window.TuiPlacesRules) return;
      this.wasActive = wasActive;
      this.scrolls = new Map();
      this.query = '';
      this.collect();
      this.build();
      this.isOpen = true;
      this.list();

      const tops = this.headings.map((h) => h.el.getBoundingClientRect().top);
      // The reading is in the upper third of the window, or at the ring.
      const ring = wasActive && this.engine.lastActiveElement;
      const ringTop = ring && ring.isConnected ? ring.getBoundingClientRect().top + 1 : 0;
      const line = Math.max(window.innerHeight / 3, ringTop < window.innerHeight ? ringTop : 0);
      this.here = this.headings[window.TuiPlacesRules.currentHeading(tops, line)] || null;
      this.render();
      // Nothing scrolls on opening: the page moves with the first arrow.
      this.select(Math.max(0, this.shown.indexOf(this.hereShown())), false);
      window.TuiLog.event('places', { open: true, areas: this.areas.length, headings: this.headings.length });
    }

    /** The heading being read, or the one above it when its level is left out. */
    hereShown() {
      if (!this.here) return null;
      const upTo = this.headings.slice(0, this.headings.indexOf(this.here) + 1).reverse();
      return upTo.find((h) => this.shown.includes(h)) || null;
    }

    build() {
      const panel = make('div', getComputedStyle(document.body).direction === 'rtl' ? 'tui-places-left' : '');
      panel.id = 'tui-places';
      const header = make('div', 'tui-places-header');
      this.queryBox = make('span', 'tui-places-query');
      this.queryBox.dir = 'auto';
      header.append(make('span', 'tui-places-title', 'Go to'), this.queryBox);
      this.body = make('div', 'tui-places-body');
      this.more = make('div', 'tui-places-more');
      panel.append(header, this.body, this.more, make('div', 'tui-places-footer', '↑ ↓ look  ·  Enter go  ·  Esc back'));
      // The page and the engine hear none of the mouse in here, and focus
      // stays where it is.
      ['mousedown', 'mouseup', 'click'].forEach((type) => panel.addEventListener(type, (e) => {
        e.preventDefault();
        e.stopPropagation();
      }));
      this.panel = panel;
      this.engine.styleCue(panel);
      if (!this.mark) this.mark = this.engine.makeCue('tui-place-mark');
      this.engine.styleCue(this.mark);
      this.attach();
      const ring = this.engine.spotlight;
      for (const name of ['--tui-ring-width', '--tui-ring-wash']) {
        const value = ring && ring.style.getPropertyValue(name);
        if (value) this.mark.style.setProperty(name, value);
      }
    }

    /**
     * Puts the list and the mark over the page. As popovers, or a dialog the
     * page opened with showModal() would be drawn over them, whatever their
     * z-index. Manual ones close nothing of the page's.
     */
    attach() {
      for (const el of [this.mark, this.panel]) {
        if (!el.isConnected) document.body.appendChild(el);
        if (typeof el.showPopover !== 'function') continue;
        el.setAttribute('popover', 'manual');
        try {
          // Hidden first: the one shown last is on top.
          if (el.matches(':popover-open')) el.hidePopover();
          el.showPopover();
        } catch (e) { /* z-index alone, then */ }
      }
    }

    list() {
      const rules = window.TuiPlacesRules;
      const typed = this.query.trim();
      const headings = typed ? this.headings : rules.headingsToShow(this.headings);
      this.shown = this.areas.concat(headings).filter((p) => !typed || rules.matches(p, typed));
      this.left = this.headings.length - headings.length;
    }

    render() {
      this.body.textContent = '';
      this.queryBox.textContent = this.query || 'Type to find';
      this.queryBox.classList.toggle('tui-places-empty', !this.query);
      const levels = this.shown.filter((p) => p.kind === 'heading').map((p) => p.level);
      const top = Math.min(...levels);
      const here = this.hereShown();
      let group = '';

      this.rows = this.shown.map((place, i) => {
        const heading = place.kind === 'heading';
        const name = heading ? 'Headings' : 'On this page';
        if (name !== group) this.body.appendChild(make('div', 'tui-places-group', name));
        group = name;

        const row = make('div', 'tui-places-row');
        if (heading) row.style.setProperty('--tui-depth', String(place.level - top));
        if (place === here) row.classList.add('tui-places-here');
        const text = make('span', 'tui-places-name', heading ? place.name : place.label);
        text.dir = 'auto';
        row.appendChild(text);
        if (!heading && place.name && place.name.toLowerCase() !== place.label.toLowerCase()) {
          const detail = make('span', 'tui-places-detail', place.name);
          detail.dir = 'auto';
          row.appendChild(detail);
        }
        // Not mouseenter: that also comes when the list scrolls under a
        // mouse that is not moving, and took the choice from the arrows.
        row.addEventListener('mousemove', () => { if (this.at !== i) this.select(i, false); });
        row.addEventListener('click', () => this.go(place));
        this.body.appendChild(row);
        return row;
      });

      if (!this.shown.length) {
        this.body.appendChild(make('div', 'tui-places-none',
          this.query ? 'Nothing by that name'
            : `This ${this.inDialog ? 'dialog' : 'page'} does not mark its parts. The arrows still reach everything.`));
      }
      this.more.textContent = !this.left ? ''
        : this.left === 1 ? '1 smaller heading: type to find it' : `${this.left} smaller headings: type to find them`;
    }

    /** Chooses a row; look also shows its place on the page. */
    select(i, look, instant) {
      this.at = i;
      this.rows.forEach((row, n) => row.classList.toggle('tui-places-selected', n === i));
      const row = this.rows[i];
      if (row) {
        // By hand: scrollIntoView would scroll the page as well.
        const first = i === 0 ? 0 : row.offsetTop - 8;
        if (first < this.body.scrollTop) this.body.scrollTop = first;
        const end = row.offsetTop + row.offsetHeight + 8 - this.body.clientHeight;
        if (end > this.body.scrollTop) this.body.scrollTop = end;
      }
      this.looking = look ? this.shown[i] : null;
      if (this.looking) this.reveal(this.looking, instant);
      this.draw();
    }

    /* The page behind it */

    /** Scrolls a place into view, its start in the upper half of the window. */
    reveal(place, instant) {
      const engine = this.engine;
      // Smooth shows which way the page went, but down a long article it takes
      // over a second a look.
      const way = place.kind === 'top' ? window.scrollY : Math.abs(place.el.getBoundingClientRect().top);
      const behavior = instant || way > window.innerHeight * FAR ? 'instant' : engine.scrollBehavior();
      for (let node = place.el; node; node = engine.composedParent(node)) {
        if (node.nodeType === 1 && !this.scrolls.has(node) &&
          (node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth)) {
          this.scrolls.set(node, [node.scrollLeft, node.scrollTop]);
        }
      }
      const page = document.scrollingElement;
      if (page && !this.scrolls.has(page)) this.scrolls.set(page, [page.scrollLeft, page.scrollTop]);
      if (place.kind === 'top') {
        window.scrollTo({ top: 0, behavior: behavior });
        return;
      }

      const el = place.el;
      const covered = engine.coveredEdges(el);
      const r = el.getBoundingClientRect();
      const small = place.kind === 'write' || place.kind === 'search';
      const lowest = small ? window.innerHeight - covered.bottom - r.height : window.innerHeight / 2;
      if (r.top >= covered.top && r.top <= lowest) return;
      const saved = el.style.scrollMarginTop;
      const styled = el.hasAttribute('style');
      el.style.scrollMarginTop = `${covered.top + GAP}px`;
      el.scrollIntoView({ behavior: behavior, block: small ? 'center' : 'start', inline: 'nearest' });
      el.style.scrollMarginTop = saved;
      // In an editor an empty style="" would be a change to the document.
      // Asked for first: Chrome writes the attribute only when it is read,
      // and removing it before that leaves it to appear later.
      if (!styled && el.hasAttribute('style')) el.removeAttribute('style');
    }

    /** The frame round the place being looked at: the part of it on screen. */
    draw() {
      if (!this.mark) return;
      const place = this.isOpen ? this.looking : null;
      const r = place && place.kind !== 'top' && place.el.isConnected ? place.el.getBoundingClientRect() : null;
      const edge = 5;
      const left = r ? Math.max(r.left, edge) : 0;
      const top = r ? Math.max(r.top, edge) : 0;
      const right = r ? Math.min(r.right, document.documentElement.clientWidth - edge) : 0;
      const bottom = r ? Math.min(r.bottom, window.innerHeight - edge) : 0;
      const seen = right > left && bottom > top;
      this.mark.classList.toggle('tui-cue-visible', seen);
      if (!seen) return;
      this.mark.style.left = `${left}px`;
      this.mark.style.top = `${top}px`;
      this.mark.style.width = `${right - left}px`;
      this.mark.style.height = `${bottom - top}px`;
    }

    close() {
      if (!this.isOpen) return;
      this.isOpen = false;
      this.looking = null;
      this.draw();
      this.panel.remove();
      if (this.mark.hidePopover && this.mark.matches(':popover-open')) this.mark.hidePopover();
    }

    /** Esc: the page and the ring as they were before the list opened. */
    cancel() {
      this.close();
      const scrolls = this.scrolls;
      const restore = () => scrolls.forEach(([left, top], node) => node.scrollTo({ left: left, top: top, behavior: 'instant' }));
      restore();
      // A smooth scroll still on its way moves the page once more after it.
      requestAnimationFrame(() => requestAnimationFrame(() => { if (!this.isOpen) restore(); }));
      const ring = this.engine.lastActiveElement;
      this.engine.isActiveMode = this.wasActive;
      if (this.wasActive && ring && ring.isConnected) this.engine.highlight(ring);
      window.TuiLog.event('places', { open: false, why: 'back' });
    }

    /** Where in a place the ring lands. */
    landing(place) {
      const engine = this.engine;
      const el = place.el;
      if (place.kind === 'top') return engine.findBestCandidate(null, 'ArrowDown', null);
      if (place.kind === 'heading') {
        // A story's headline is its link. A small link beside the text (#,
        // Edit) is not what the heading is, nor is one the page hides: BBC lays
        // a link of no size round a headline.
        const around = el.closest('a[href]');
        if (around && this.isShown(around)) return around;
        const inside = Array.from(el.querySelectorAll('a[href], button'))
          .find((a) => this.isShown(a) && squeeze(a.textContent).length >= place.name.length * 0.6);
        return inside || el;
      }
      if (place.kind === 'main') {
        const heading = this.headings.find((h) => h.level <= 2 && engine.composedContains(el, h.el));
        if (heading && engine.rectOf(heading.el).top - el.getBoundingClientRect().top < window.innerHeight / 2) {
          return this.landing(heading);
        }
      }
      if (engine.shouldTrapArrows(el)) return el;
      return engine.stopInside(el) || el;
    }

    go(place) {
      const engine = this.engine;
      this.close();
      window.TuiLog.event('places', { open: false, why: 'go', kind: place.kind });
      if (!place.el.isConnected) return;
      this.reveal(place, true);
      engine.isActiveMode = true;
      engine.userHasActed = true;
      // The arrows are the ring's now, on a page that plays a video too.
      if (engine.mainPlayer()) {
        engine.videoMode = 'out';
        engine.videoFresh = false;
      }
      engine.failedFocusElements.clear();
      engine.candidatesDirty = true;
      engine.refreshCandidates();

      if (place.kind === 'heading' && place.el.isContentEditable) {
        this.goInEditor(place);
        return;
      }
      const target = this.landing(place);
      if (place.kind === 'top') {
        // Nothing to stop on up there: the next arrow starts from what is on
        // screen, not from where the ring was.
        if (target && engine.focusElement(target)) return;
        const active = engine.deepActiveElement();
        if (active && active !== document.body) active.blur();
        engine.lastActiveElement = null;
        return;
      }
      if (!target) return;
      if (!engine.focusElement(target) && !(target !== place.el && engine.focusElement(place.el))) {
        engine.highlight(place.el);
      }
      // Picking Search or Write is asking to type.
      if ((place.kind === 'search' || place.kind === 'write') && engine.shouldTrapArrows(target)) {
        engine.arrival = null;
        engine.arrivedIn = null;
        target.focus({ preventScroll: true });
        engine.refreshEditLook();
      }
    }

    /**
     * A heading of a document being edited: into the editor, the caret at the
     * heading. The heading itself must not be made focusable, which would
     * change the document.
     */
    goInEditor(place) {
      const engine = this.engine;
      let host = place.el;
      while (host.parentElement && host.parentElement.isContentEditable) host = host.parentElement;
      engine.arrival = null;
      engine.arrivedIn = null;
      host.focus({ preventScroll: true });
      const sel = window.getSelection();
      if (sel) sel.collapse(place.el, 0);
      engine.highlight(host);
      this.reveal(place, true);
    }

    /**
     * While the list is open every key is its, but for the browser's own:
     * shortcuts with Ctrl, Cmd or Alt, and F5 and its like. AltGr, which
     * says it is Ctrl and Alt, types.
     */
    handleKey(e) {
      const types = Array.from(e.key || '').length === 1;
      const altGr = types && !!e.getModifierState && e.getModifierState('AltGraph');
      if ((e.ctrlKey || e.metaKey || e.altKey) && !altGr) return;
      if (/^F\d+$/.test(e.key) && e.key !== 'F10') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      // The page may have redrawn its body without the list.
      if (!this.panel.isConnected || !this.mark.isConnected) this.attach();
      const last = this.shown.length - 1;
      const move = (i) => { if (last >= 0) this.select(i, true, e.repeat); };
      switch (e.key) {
        case 'Escape':
        case 'F10':
          this.cancel();
          return;
        case 'Enter':
          // Held down since it opened the list, it is not a choice.
          if (!e.repeat && this.shown[this.at]) this.go(this.shown[this.at]);
          return;
        case 'ArrowDown': move(this.at >= last ? 0 : this.at + 1); return;
        case 'ArrowUp': move(this.at <= 0 ? last : this.at - 1); return;
        case 'PageDown': move(Math.min(last, this.at + PAGE_STEP)); return;
        case 'PageUp': move(Math.max(0, this.at - PAGE_STEP)); return;
        case 'Home': move(0); return;
        case 'End': move(last); return;
      }
      if (e.key === 'Backspace') {
        if (!this.query) return;
        this.query = Array.from(this.query).slice(0, -1).join('');
      } else if (types && (e.key !== ' ' || this.query)) {
        this.query += e.key;
      } else {
        return;
      }
      this.list();
      this.render();
      this.select(0, !!this.query && this.shown.length > 0);
    }
  }

  window.TuiPlaces = Places;
})();
