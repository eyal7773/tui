/**
 * TUI Spatial Navigation Engine
 * A pure geometric navigation engine that doesn't rely on site-specific configs.
 */

// What the engine did, for a bug report (see tui-log.js). If it failed to
// load, logging is skipped rather than every call site checking.
const LOG = window.TuiLog || {
    event() {}, detail() {}, error() {}, describe: () => '', verbose: false
};

// An element one can type in, not one switched off inside an editable area.
const EDITABLE = '[contenteditable]:not([contenteditable="false"])';

// A control of its own: a link, a button, a field, or anything in the tab
// order. A box around a text box that holds one is more than its wrapper.
const CONTROL = 'a[href], button, input, select, textarea, [role="button"], [role="link"], [tabindex]:not([tabindex="-1"])';

// A modal dialog, open over the page. Asked inside a try: a browser without
// the :modal selector throws.
const MODAL_DIALOG = 'dialog:modal, [aria-modal="true"]';

// How long the search for targets is trusted when nothing on the page
// changed (see discover).
const DISCOVERY_MAX_AGE_MS = 2000;

// The HTML elements attachShadow accepts, besides custom elements (a name
// with a hyphen). No other element can host a shadow root.
const HTML_NS = 'http://www.w3.org/1999/xhtml';
const SHADOW_HOSTS = new Set([
    'article', 'aside', 'blockquote', 'body', 'div', 'footer',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'main', 'nav', 'p',
    'section', 'span'
]);

class SpatialEngine {
    constructor(options = {}) {
        // Running inside an iframe (see the start of the engine at the bottom
        // of this file). The badge, the session count and the log belong to
        // the top page, so a frame stays quiet about them.
        this.isSubframe = !!options.subframe;
        this.candidates = [];
        this.candidatesDirty = true;
        this.isEnabled = true;

        // Excluded sites. userEnabled is the global on/off switch; isExcluded is
        // this particular site being on the list. isEnabled is derived from both,
        // so every existing `if (!this.isEnabled) return` guard covers exclusion too.
        this.userEnabled = true;
        this.isExcluded = false;
        this.excludedSites = [];
        this.currentHostname = null;
        this.hostnameResolved = false;

        // Escape hands the keyboard to the page until Escape takes it back. Per
        // page, and deliberately not persisted: a fresh load starts navigating.
        this.isSuspended = false;

        // The last arrow that actually moved the ring. Home and End read it to
        // decide which axis they run along. Starting at ArrowRight means End
        // works on the first press, before anything has moved.
        this.lastDirection = 'ArrowRight';

        // Ring appearance and motion, applied to the spotlight as custom
        // properties. Motion also decides how scrolling behaves.
        this.ringColor = null;
        this.ringWidth = null;
        this.ringFill = true;
        this.motion = null;
        this.reducedMotionQuery = null;

        // State
        this.isActiveMode = false; // "Lazy Focus": only show green ring after user actively navigates with arrows
        this.lastActiveElement = null;
        this.isNavigating = false;
        this.observer = null;
        this.focusMonitorInterval = null;
        this.failedFocusElements = new Set(); // Elements that refused focus during this key press
        this.pressedIntoDialog = false; // Pressed inside a dialog this key press (see pressIntoDialog)
        this.focusLocks = null; // Parts of the page a modal dialog keeps focus out of (see learnFocusLock)
        this.held = null; // The menu item in the ring while its button keeps focus (see heldItem)
        this.steppedTo = null; // Where the last arrow step landed, as opposed to focus the page placed
        this.leavingBar = null; // The bottom bar a step down is leaving (see belowBottomBar)
        this.leftBar = null; // The bottom bar the ring stepped down out of, passed by after
        this.pendingFrameEntry = null; // The frame asked whether its engine will take the step (see offerFrameEntry)
        this.enteringFrame = false; // While a step in from the frame's edge is searched (see stepInFromEdge)
        this.frameExitOrigin = null; // Where the ring was in the frame a step just left (see handleFrameExit)

        // A page that plays a video (see "THE PAGE'S VIDEO" below).
        this.videoMode = null;      // 'in': the arrows are the video's; 'out': the ring's; null: no key yet
        this.videoFresh = true;     // The user has not stepped or clicked elsewhere since the page came
        this.videoUrl = location.pathname + location.search;
        this.videoExits = 0;        // Times Escape was used to leave a video, kept across pages
        this.videoReturn = null;    // Where the ring was when Escape went back to the video
        this.lastPlayer = null;     // The player found last (see findMainPlayer)
        this.playerFrame = null;    // The frame of an embedded player the user was in
        this.lastAct = 0;           // When Enter or the mouse last did something on the page

        // Menu State
        this.isMenuOpen = false;
        this.menuContainer = null;
        this.menuItems = [];
        this.selectedMenuIndex = -1;
        this.places = window.TuiPlaces ? new window.TuiPlaces(this) : null; // Go to… (see places.js)

        // Initialize
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', () => this.init());
        } else {
            this.init();
        }
    }

    /**
     * Listens on the document and the window. Run again when the page
     * rewrites its document (see watchDocument): document.open() erases
     * every listener on both. The handlers are made once and kept, so a
     * second run adds nothing where the listeners are still in place.
     */
    listen() {
        const handlers = this.handlers || (this.handlers = new Map());
        let n = 0;
        const on = (target, type, fn, options) => {
            const key = n++;
            if (!handlers.has(key)) handlers.set(key, fn);
            target.addEventListener(type, handlers.get(key), options);
        };
        // Use Capture Phase to intercept events before the page traps them
        // A key whose press the engine took has its release taken too. The
        // page never saw the keydown, so it must not act on the keyup either:
        // Wikipedia toggles its menu checkbox on Enter's keyup, which undid the
        // click Enter had just made, and the menu never opened.
        on(document, 'keydown', (e) => {
            const wasPrevented = e.defaultPrevented;
            this.handleKeydown(e);
            if (!wasPrevented && e.defaultPrevented) this.swallowedKeys.add(e.key);
            // A first letter typed in a box the page put the user in makes
            // its arrows the box's (see isUntouchedBox).
            this.refreshEditLook();
        }, { capture: true });
        on(document, 'keyup', (e) => {
            if (!this.swallowedKeys.delete(e.key)) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            this.handleInteraction(e);
        }, { capture: true });
        // When focus last moved, so a key press can tell whether the page
        // moved it while hearing that same key (see isUntouchedBox).
        on(document, 'focusin', (e) => {
            this.lastFocusAt = e.timeStamp;
            this.videoFocusIn(e);
            const pulledIn = !!this.arrival && e.target === this.arrival.box && e.timeStamp - this.arrival.at < 1000;
            if (pulledIn) this.arrivedIn = e.target;
            else if (e.target !== this.arrivedIn) this.arrivedIn = null;
            this.refreshEditLook();
        }, { capture: true });
        on(document, 'focusout', () => this.refreshEditLook(), { capture: true });
        on(document, 'mousedown', (e) => {
            this.arrival = null;
            this.arrivedIn = null;
            this.modifierFrom = null;
            this.videoMouse(e);
        }, { capture: true, passive: true });
        on(document, 'fullscreenchange', () => { if (this.videoFillsScreen()) this.goInVideo('fullscreen'); });
        // NOTE: We keep scroll passive and bubbling as scroll doesn't usually get trapped like keys
        // Captured on the document rather than heard on the window: scroll does
        // not bubble, so a carousel scrolling its own box (BBC's "Recommended
        // audio") never reached a window listener and the ring was left where
        // the card had been until something else moved it.
        on(document, 'scroll', () => this.handleScroll(), { passive: true, capture: true });

        // A frame the ring stepped into hands the keyboard back (leaveFrame),
        // and a frame that holds the page is stepped into (offerFrameEntry).
        on(window, 'message', (e) => {
            const data = e.data;
            if (!data || typeof data !== 'object') return;
            if ('tuiFrameExit' in data) this.handleFrameExit(e);
            else if ('tuiFrameEnter' in data) this.acceptFrameEntry(e);
            else if ('tuiFrameAccept' in data) this.handleFrameAccept(e);
            else if ('tuiFrameStep' in data) this.stepInFromEdge(e);
            else if ('tuiFrameBack' in data) this.takeRingBack(e);
            else if ('tuiVideoExit' in data) this.handlePlayerFrame(e, true);
            else if ('tuiVideoKey' in data) this.handlePlayerFrame(e, false);
        });

        // Passive interaction listeners to sync state without interference
        on(document, 'mousedown', (e) => this.handleInteraction(e), { passive: true });
        on(document, 'click', (e) => this.handleInteraction(e), { passive: true });
        on(document, 'keyup', (e) => this.handleInteraction(e), { passive: true });

        // Handle window resize to update spotlight position if needed
        on(window, 'resize', () => {
            if (this.textMode) this.updateCaret();
            else if (this.lastActiveElement) this.highlight(this.lastActiveElement);
        });

    }

    /**
     * Picks the page back up after it rewrote its whole document. Nordstrom's
     * page does that after it loads, now and then: document.open() erases
     * every listener and the new document holds nothing of ours, so the
     * arrows only scrolled the page as if the extension were not there. The
     * document node itself stays, and an observer on it sees its root
     * element replaced.
     */
    watchDocument() {
        const pickUp = () => {
            if (this.watchedRoot === document.documentElement || !document.documentElement) return;
            // The rewritten page is still being written: wait for its body.
            if (!document.body) {
                document.addEventListener('DOMContentLoaded', pickUp, { once: true });
                return;
            }
            this.watchedRoot = document.documentElement;
            this.discoveryDirty = true;
            this.listen();
            this.observer.observe(document.body, this.observerOptions);
            this.discoveryObserver.observe(document.body, this.discoveryObserverOptions);
            if (this.bodyResizeObserver) this.bodyResizeObserver.observe(document.body);
            this.createSpotlight();
            this.injectMenu();
            this.candidatesDirty = true;
            LOG.event('document-rewritten', {});
        };
        this.watchedRoot = document.documentElement;
        this.documentObserver = new MutationObserver(pickUp);
        this.documentObserver.observe(document, { childList: true });
    }

    init() {
        console.log('[TUI Spatial] Initializing...');
        this.loadSettings();

        // Create Spotlight Element
        this.createSpotlight();

        this.swallowedKeys = new Set();
        this.lastFocusAt = -1;
        // A text box the ring arrived at whose page pulled focus into it (see
        // focusElement), until the user enters it, types or clicks.
        this.arrivedIn = null;
        this.arrival = null;
        this.listen();

        // Dynamic DOM Observer
        // Marks candidates dirty so we re-scan when DOM changes
        this.restyled = new Set();
        this.observer = new MutationObserver((records) => {
            this.candidatesDirty = true;
            // Finding the targets (see discover) is only redone when the page
            // changed, and the ring writes its own style on every move. An
            // element added or removed has the whole page searched again.
            // The attributes watched here (class, style, hidden, disabled)
            // change nothing the search looks for (discoveryObserver watches
            // those), only the cursor CSS may give an element, so only the
            // pointer scan under the element is redone (see rescanRestyled).
            // They had the whole page searched on every press: on Stack
            // Overflow, the scroll-margin scrollToReveal sets and takes back
            // on the target under its pinned header; on Microsoft's home
            // page, a class toggled on one box many times a second.
            records.forEach(r => {
                if (r.target === this.spotlight || this.isCue(r.target)) return;
                if (r.type === 'childList') this.discoveryDirty = true;
                else this.restyled.add(r.target);
            });
            // The whole search covers them, and the set holds no removed
            // element until the next key press.
            if (this.discoveryDirty) this.restyled.clear();

            // Sync with active element if it changed effectively during DOM updates
            // (e.g. "New Chat" clicked -> DOM updates -> input gets focus)
            this.monitorFocusChange(500);

            // Content that moves without a scroll leaves the ring behind: on
            // CNN an ad loads above the story after the ring is on it and
            // pushes the story 300px down. Moving the ring writes its own
            // style, so its records are ignored or this would never settle.
            // scrollToReveal's scroll-margin on the target is ours as well.
            const ours = (r) => r.target === this.spotlight || this.isCue(r.target) ||
                (r.target === this.lastActiveElement && r.attributeName === 'style');
            if (records.some(r => !ours(r))) this.scheduleRingUpdate(true);
        });
        this.observerOptions = {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['style', 'class', 'hidden', 'disabled']
        };
        this.observer.observe(document.body, this.observerOptions);

        // What makes an element a target at all, and nothing the ring or the
        // scroll care about: a page moving its tabindex from row to row
        // (roving focus) adds a target with no class or style changing. Kept
        // apart from the observer above, which also moves the ring and
        // reads the extension's own tabindex on the element it focuses.
        this.discoveryObserver = new MutationObserver(() => {
            this.discoveryDirty = true;
            this.candidatesDirty = true;
        });
        this.discoveryObserverOptions = {
            subtree: true,
            attributes: true,
            attributeFilter: ['tabindex', 'role', 'href', 'contenteditable']
        };
        this.discoveryObserver.observe(document.body, this.discoveryObserverOptions);
        this.watchDocument();

        // An image that finishes loading shifts the page without any mutation;
        // the body growing is the sign of it.
        if (typeof ResizeObserver === 'function') {
            this.bodyResizeObserver = new ResizeObserver(() => this.scheduleRingUpdate(true));
            this.bodyResizeObserver.observe(document.body);
        }

        // Listen for storage changes to update debug mode dynamically
        chrome.storage.onChanged.addListener((changes, namespace) => {
            if (namespace === 'local') {
                if (changes.tuiEnabled) {
                    this.userEnabled = changes.tuiEnabled.newValue !== false;
                    this.applyEnabledState();
                }
                if (changes.tuiRingColor || changes.tuiRingWidth ||
                    changes.tuiRingFill || changes.tuiMotion) {
                    if (changes.tuiRingColor) this.ringColor = changes.tuiRingColor.newValue || null;
                    if (changes.tuiRingWidth) this.ringWidth = changes.tuiRingWidth.newValue ?? null;
                    if (changes.tuiRingFill) this.ringFill = changes.tuiRingFill.newValue !== false;
                    if (changes.tuiMotion) this.motion = changes.tuiMotion.newValue || null;
                    this.applyRingColor();
                }
                if (changes.tuiExcludedSites) {
                    this.excludedSites = Array.isArray(changes.tuiExcludedSites.newValue)
                        ? changes.tuiExcludedSites.newValue
                        : [];
                    this.refreshExclusion();
                }
            }
        });

        // Background asks again whenever the tab finishes loading, which for a
        // slow page or a single-page app's pushState is after the broadcast
        // below; an unanswered ask clears the badge. The top page answers for
        // the tab, as it does for the broadcast.
        if (!this.isSubframe) {
            chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
                if (!message || message.type !== 'GET_STATUS') return;
                sendResponse({ supported: true, enabled: this.isEnabled });
            });
        }

        // Broadcast initial status (always supported now)
        this.broadcastStatus();

        // Inject Menu
        this.injectMenu();
    }

    createSpotlight() {
        // Check if exists
        let spot = document.getElementById('tui-spotlight');
        if (!spot) {
            spot = document.createElement('div');
            spot.id = 'tui-spotlight';
            spot.className = 'tui-focus-indicator';
            // Hidden until it has somewhere to be. Shown at once it had no
            // size yet, and its outline sat as a green square wherever the
            // body put it: MDN's top-left corner before any key was pressed.
            spot.style.display = 'none';
            document.body.appendChild(spot);
        }
        this.spotlight = spot;
        this.applyRingColor();
    }

    /**
     * Writes the ring colour onto the spotlight as custom properties. Inline
     * custom properties win over the ones in styles.css, and because the rules
     * there keep !important on the properties themselves, a page still cannot
     * override the ring.
     */
    applyRingColor() {
        if (!this.spotlight) return;

        if (!window.TuiRingStyle) {
            // Listed ahead of this file in the manifest; only reachable if that
            // entry is dropped. The stylesheet fallback keeps the ring visible.
            console.warn('[TUI] ring-style.js did not load; using the default ring style.');
            return;
        }

        const vars = window.TuiRingStyle.ringVariables({
            color: this.ringColor,
            width: this.ringWidth,
            fill: this.ringFill
        });
        vars['--tui-ring-transition'] = this.motionSettings().transition;

        for (const [name, value] of Object.entries(vars)) {
            this.spotlight.style.setProperty(name, value);
        }
    }

    /**
     * Whether to animate, and how. 'auto' defers to the operating system, which
     * the extension used to ignore: every scroll was smooth even for someone who
     * had asked their machine to stop animating things.
     */
    motionSettings() {
        if (!window.TuiRingStyle) {
            // Literals on purpose: scrollBehavior() calls back into here, so
            // anything else would recurse forever.
            return { behavior: 'smooth', transition: 'all 0.1s ease-out' };
        }
        return window.TuiRingStyle.motionSettings(this.motion, this.prefersReducedMotion());
    }

    prefersReducedMotion() {
        try {
            if (!this.reducedMotionQuery) {
                this.reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
                // Follow the system setting while the page is open.
                this.reducedMotionQuery.addEventListener('change', () => this.applyRingColor());
            }
            return this.reducedMotionQuery.matches;
        } catch (e) {
            return false;
        }
    }

    /** The value every scroll in this file passes to the browser. */
    scrollBehavior() {
        return this.motionSettings().behavior;
    }



    highlight(el) {
        this.lastActiveElement = el; // Track what we are highlighting

        // In a box, with its keys: drawn hugging it (see editBox). Before
        // the ring may be hidden below, so a hidden ring is never left
        // marked as in a box.
        this.editing = !!this.editBox();
        if (this.spotlight) this.spotlight.classList.toggle('tui-editing', this.editing);
        // Round a video: no fill over the picture.
        const onVideo = el === this.mainPlayer() || el === this.playerFrame;
        if (this.spotlight) this.spotlight.classList.toggle('tui-on-video', onVideo);

        // In text mode the caret stands in for the ring.
        if (this.textMode) {
            if (this.spotlight) this.spotlight.style.display = 'none';
            this.updateCaret();
            return;
        }

        // FEATURE: Lazy Focus
        // If the user hasn't started using arrow keys yet (isActiveMode is false),
        // we track the element internally but DO NOT show the intrusive green UI.
        // This solves the issue on Google/WhatsApp where autofocus on load creates a Visual Bug.
        if (!this.isActiveMode) {
            if (this.spotlight) this.spotlight.style.display = 'none';
            return;
        }

        // Calculate position
        const cut = this.cutRect(el);
        const whole = cut ? cut.rect : this.rectOf(el);
        // A player as wide as the window (Vimeo), or as large, would have
        // the ring's sides past the window's edges.
        const rect = onVideo && window.TuiVideoRules
            ? window.TuiVideoRules.ringInWindow(whole, { width: document.documentElement.clientWidth, height: window.innerHeight })
            : whole;
        const scrollX = window.scrollX || window.pageXOffset;
        const scrollY = window.scrollY || window.pageYOffset;

        // The element was hidden under the ring. Amazon's "Carousel next
        // slide" goes display:none once Enter reaches the last slide, and the
        // ring shrank to a dot in the corner. Hide it; the next arrow starts
        // from where the element was last seen (see navigate).
        if (rect.width === 0 && rect.height === 0) {
            if (this.spotlight) this.spotlight.style.display = 'none';
            return;
        }
        this.lastRingPlace = { el, left: rect.left + scrollX, top: rect.top + scrollY, width: rect.width, height: rect.height };

        // The page may have thrown the ring away. weather.com's React render
        // replaces what is in <body> after load, and the ring was never seen
        // again: focus moved, nothing showed.
        if (this.spotlight && !this.spotlight.isConnected && document.body) {
            document.body.appendChild(this.spotlight);
        }

        // Update Spotlight Position
        if (this.spotlight) {
            const origin = this.ringOrigin();
            this.spotlight.style.width = `${rect.width}px`;
            this.spotlight.style.height = `${rect.height}px`;
            this.spotlight.style.top = `${rect.top + scrollY - origin.top}px`;
            this.spotlight.style.left = `${rect.left + scrollX - origin.left}px`;

            // Ensure it's visible (in case it was hidden)
            this.spotlight.style.display = 'block';
        }
    }

    /**
     * The box the keys are in, when the ring is on it: a text box, a list or
     * a slider, entered with Enter, clicked, or typed into. Not one the page
     * put the user in that they have not touched yet, whose arrows still
     * step on (see isUntouchedBox). The ring then hugs the box, without its
     * gap and fill (styles.css, tui-editing): it had looked the same in and
     * out of a box, and nothing told whether the next arrow would move the
     * caret or the ring.
     */
    editBox() {
        const ring = this.lastActiveElement;
        if (!this.isActiveMode || this.textMode || !ring || !ring.isConnected) return null;
        const active = this.deepActiveElement();
        if (!active || !this.shouldTrapArrows(active)) return null;
        if (!this.userHasActed || this.arrivedIn === active) return null;
        const holds = ring === active || ring._tui_input === active ||
            this.composedContains(ring, active) || this.composedContains(active, ring);
        return holds ? active : null;
    }

    /** Redraws the ring when the keys moved into a box or out of one. */
    refreshEditLook() {
        if (!this.spotlight || !this.lastActiveElement) return;
        if (!!this.editBox() === !!this.editing) return;
        this.highlight(this.lastActiveElement);
    }

    /**
     * Where the ring's own coordinates start, in page coordinates. The ring
     * sits in the body and is placed from the page's corner, which holds
     * unless the body or the root is itself positioned or transformed: then
     * the ring is placed from that box. LG's body is position: relative with
     * top: 124px, and every ring sat 124px below its element.
     */
    ringOrigin(el = this.spotlight) {
        for (let box = el && el.parentElement; box; box = box.parentElement) {
            const style = window.getComputedStyle(box);
            if (style.position === 'static' && style.transform === 'none') continue;
            const r = box.getBoundingClientRect();
            return { left: r.left + (window.scrollX || 0) + box.clientLeft, top: r.top + (window.scrollY || 0) + box.clientTop };
        }
        return { left: 0, top: 0 };
    }

    /**
     * The hostname shown in the address bar, which is what the exclusion list is
     * written against. Inside an iframe `location.hostname` is the frame's own
     * host, so walk up to the top ancestor instead. Cross-origin frames cannot
     * read window.top, but ancestorOrigins still exposes the chain in Chrome.
     * Returns null when even that is unavailable, and the caller asks background.
     */
    getTopHostname() {
        try {
            if (window.top === window) return location.hostname || null;
        } catch (e) {
            // Cross-origin parent: the comparison itself can throw.
        }

        try {
            const origins = location.ancestorOrigins;
            if (origins && origins.length) {
                const top = origins[origins.length - 1];
                if (top && top !== 'null') return new URL(top).hostname || null;
            }
        } catch (e) {
            // Fall through to the background lookup.
        }

        return null;
    }

    /** Background knows the real tab URL; used only when ancestorOrigins is not. */
    async getTopHostnameFromBackground() {
        try {
            const response = await chrome.runtime.sendMessage({ type: 'GET_TAB_HOSTNAME' });
            return (response && response.hostname) || null;
        } catch (e) {
            return null;
        }
    }

    /**
     * True when Escape should mean "swap who owns the keyboard" rather than
     * anything else. Inside a text box Escape already means "leave the box", and
     * in the menu it means "close the menu"; both keep their meaning. A site the
     * user switched off entirely has nothing to hand over.
     */
    canToggleHandover() {
        if (!this.userEnabled || this.isExcluded) return false;
        if (this.isMenuOpen) return false;
        const active = this.deepActiveElement();
        if (this.shouldTrapArrows(active)) return false;
        // In a page's dialog, popup or menu, Escape closes it. On Jira it
        // closed an issue's popup and handed the keyboard over too, so the
        // arrows did nothing after it. Taking the keyboard back still works
        // from anywhere.
        if (!this.isSuspended) {
            const at = this.heldItem() || (active && active !== document.body ? active : this.lastActiveElement);
            if (at && at.isConnected && this.inPagePopup(at)) return false;
        }
        return true;
    }

    /** Whether el is in a modal dialog, which the page means to be used before the rest. */
    inModalDialog(el) {
        try {
            return !!this.composedClosest(el, MODAL_DIALOG);
        } catch (e) {
            // :modal unsupported; the aria-modal half is checked on its own.
            return !!this.composedClosest(el, '[aria-modal="true"]');
        }
    }

    /** Whether el is in a dialog, popup or menu of the page's, which Escape closes. */
    inPagePopup(el) {
        const popup = 'dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';
        if (this.composedClosest(el, popup)) return true;
        try {
            if (this.composedClosest(el, ':popover-open')) return true;
        } catch (e) { /* :popover-open unsupported */ }
        // One drawn over a dimmed page with no role to say what it is.
        return this.isOverCoveredPage(el);
    }

    /**
     * Hand the keyboard to the page, or take it back. While handed over the
     * engine intercepts nothing, so the site's own shortcuts work exactly as
     * they would without the extension installed.
     */
    setSuspended(suspended) {
        if (this.isSuspended === suspended) return;
        this.isSuspended = suspended;

        if (suspended) {
            // Letting go of focus is the part that matters. Sites like YouTube
            // route their shortcuts by what is focused, so hiding the ring while
            // still holding a link would not give the page its keys back.
            const active = this.deepActiveElement();
            if (active && active !== document.body && typeof active.blur === 'function') {
                active.blur();
            }
            this.lastActiveElement = null;
        }

        // Logged by applyEnabledState, as handedOver.
        this.applyEnabledState();
        this.showToggleCue(!suspended);
    }

    /** Recomputes isEnabled from its inputs and tidies up the ring if needed. */
    applyEnabledState() {
        const wasEnabled = this.isEnabled;
        this.isEnabled = this.userEnabled && !this.isExcluded && !this.isSuspended;

        if (wasEnabled === this.isEnabled) return;

        if (!this.isEnabled) {
            // Turned off while the page is open: drop the ring immediately rather
            // than leaving a stale highlight behind.
            this.isActiveMode = false;
            this.hideRingAway();
            if (this.isMenuOpen) this.closeMenu();
            if (this.places) this.places.close();
            this.exitTextMode(false);
        } else if (this.ringFade) {
            // Back on before the ring had faded: it stays hidden until an
            // arrow, as it always has.
            this.ringFade.cancel();
            this.ringFade = null;
            if (this.spotlight) this.spotlight.style.display = 'none';
        }

        console.log(`[TUI] ${this.isEnabled ? 'Enabled' : 'Disabled'}` +
            (this.isExcluded ? ' (site is on the excluded list)' : ''));
        LOG.event('enabled', { on: this.isEnabled, excluded: this.isExcluded, handedOver: this.isSuspended });

        // Deliberately not broadcastStatus(): background counts every
        // STATUS_UPDATE as a page load, and a settings flip is not one.
        if (this.isSubframe) return;
        this.safeSendMessage({
            type: 'STATUS_CHANGED',
            payload: { supported: true, enabled: this.isEnabled }
        });
    }

    /**
     * Hides the ring. Handed over with Escape, it shrinks and fades first, so
     * the eye sees where it went; any other way, or with motion off, it goes
     * at once. Scale and opacity, because styles.css pins the ring's
     * transform.
     */
    hideRingAway() {
        const spot = this.spotlight;
        if (!spot) return;
        const shown = spot.style.display !== 'none';
        if (!shown || !this.isSuspended || !this.animates() || typeof spot.animate !== 'function') {
            spot.style.display = 'none';
            return;
        }
        const fade = spot.animate([{ opacity: 1, scale: '1' }, { opacity: 0, scale: '0.85' }],
            { duration: 200, easing: 'ease-in' });
        this.ringFade = fade;
        fade.onfinish = () => {
            if (this.ringFade !== fade) return;
            this.ringFade = null;
            if (!this.isEnabled) spot.style.display = 'none';
        };
    }

    /** Whether things move: the motion setting, or the system's when it is on auto. */
    animates() {
        return this.motionSettings().behavior === 'smooth';
    }

    /*
     * THE PAGE'S VIDEO (see video-rules.js)
     *
     * On a page that plays a video, the arrows seek and set the volume while
     * the user is on it. So the video is like a text box: in it, every key is
     * the page's and there is no ring; Escape steps out, to a ring round the
     * whole player, and the arrows go on from there. Escape again goes back
     * in from anywhere, and so does Enter on the player.
     *
     * YouTube only hears its arrows while focus is in its player. Handing
     * the keyboard over with focus on nothing left them dead there, which is
     * why going in gives the player focus.
     */

    /** The box of the player the page is about, or null. Read at most every 100ms. */
    mainPlayer() {
        const now = performance.now();
        if (this.playerSeen && now - this.playerSeen.at < 100) return this.playerSeen.el;
        const el = this.findMainPlayer();
        this.playerSeen = { at: now, el: el };
        return el;
    }

    findMainPlayer() {
        const rules = window.TuiVideoRules;
        if (!rules) return null;
        const viewport = { width: window.innerWidth, height: window.innerHeight };
        const fromTop = (r) => ({ left: r.left, top: r.top + (window.scrollY || 0), width: r.width, height: r.height });

        let videos = Array.from(document.querySelectorAll('video'));
        // Then in web components, asked once for each search of the page
        // (see discover): a new video there has the page searched again.
        if (!videos.length && this.scopes && this.noVideoIn !== this.scopes) {
            videos = this.scopes.flatMap(s => s === document ? [] : Array.from(s.querySelectorAll('video')));
            if (!videos.length) this.noVideoIn = this.scopes;
        }
        const seen = [];
        for (const video of videos) {
            const style = window.getComputedStyle(video);
            if (style.display === 'none' || !video.getClientRects().length) continue;
            const player = this.playerAround(video);
            if (!player) continue;
            seen.push({
                el: player,
                box: fromTop(player.getBoundingClientRect()),
                background: video.loop && video.muted && !video.controls,
                linked: !!this.composedClosest(video, 'a[href], button, [role="button"], [role="link"]')
            });
        }
        const main = rules.pickMain(seen, viewport);
        if (main >= 0) return this.lastPlayer = seen[main].el;
        // The one there was, for as long as it holds a video where it did:
        // TED hides its video, or puts an advert's beside it, while it loads.
        const last = this.lastPlayer;
        if (last && last.isConnected && videos.some(v => this.inPlayer(last, v)) &&
            rules.isMainSize(fromTop(last.getBoundingClientRect()), viewport)) return last;

        // An embedded player: what is in the frame cannot be seen from here,
        // but the frame said it holds a video (see handlePlayerFrame).
        const frame = this.playerFrame;
        return frame && frame.isConnected && rules.isMainSize(fromTop(frame.getBoundingClientRect()), viewport) ? frame : null;
    }

    /**
     * The box of the player a video is in: the widest one round it that is
     * still in its place, with its own buttons over it (see fitsPlayer).
     */
    playerAround(video) {
        const rules = window.TuiVideoRules;
        const CONTROLS = 'button, input, a[href], [role="button"], [role="slider"], [tabindex]';
        const sized = (r) => r.width > 1 && r.height > 1;

        let best = video;
        let place = video.getBoundingClientRect();
        // Cut away by the box it plays in: YouTube keeps the video above
        // its player until it starts. The box stands for it then.
        for (let node = this.composedParent(video), up = 0; node && node !== document.body && up < 4; node = this.composedParent(node), up++) {
            const r = node.getBoundingClientRect();
            if (!sized(r) || window.getComputedStyle(node).overflowY === 'visible') continue;
            const shown = Math.max(0, Math.min(r.bottom, place.bottom) - Math.max(r.top, place.top));
            if (shown < place.height / 2) { best = node; place = r; }
            break;
        }
        if (!sized(place)) return null;

        for (let node = this.composedParent(best); node && node !== document.body && node !== document.documentElement; node = this.composedParent(node)) {
            const r = node.getBoundingClientRect();
            if (!sized(r)) continue;   // a box of no size, its content placed on its own
            if (rules.samePlace(r, best.getBoundingClientRect())) {
                best = node;
                continue;
            }
            const inner = best;
            const added = Array.from(node.querySelectorAll(CONTROLS)).filter(c => !inner.contains(c));
            if (!rules.fitsPlayer(place, r, !added.some(c => c.tagName === 'A'))) break;
            // Only wider, with nothing of the player's in it: a page's column.
            if (added.length || node.hasAttribute('tabindex')) best = node;
        }
        return best;
    }

    /** Whether el is the player or something in it. */
    inPlayer(player, el) {
        return !!player && !!el && (player === el || this.composedContains(player, el));
    }

    /**
     * Tells which stops the plain arrows may take: the player as a whole,
     * not the buttons in it, unless the ring is already among them. Then
     * the player around them is the one left out. Ctrl+ArrowDown goes in.
     */
    outsidePlayer(from) {
        const player = this.mainPlayer();
        if (!player) return () => true;
        const within = from !== player && this.inPlayer(player, from);
        return (cand) => within ? cand !== player : cand === player || !this.inPlayer(player, cand);
    }

    /** Whether a video has the whole screen: every key is its page's then, Escape with them. */
    videoFillsScreen() {
        const full = document.fullscreenElement;
        if (!full) return false;
        const deep = this.shadowRootOf(full);
        const videos = [full, ...full.querySelectorAll('video, iframe'), ...(deep ? deep.querySelectorAll('video, iframe') : [])];
        return videos.some(v => {
            if (v.tagName !== 'VIDEO' && v.tagName !== 'IFRAME') return false;
            const r = v.getBoundingClientRect();
            return r.width * r.height >= window.innerWidth * window.innerHeight / 2 || r.height >= window.innerHeight * 0.9;
        });
    }

    /** Whether the arrows are the video's at this key press. */
    videoHasKeys(player, active) {
        const url = location.pathname + location.search;
        if (url !== this.videoUrl) {
            // Another video on the same document: picked by the user it
            // starts as a page just opened, and one that came by itself
            // changes nothing.
            this.videoUrl = url;
            if (this.lastAct) {
                this.videoMode = null;
                this.videoFresh = true;
            }
        }
        const inside = this.inPlayer(player, active);
        const nowhere = !active || active === document.body || active === document.documentElement ||
            (!inside && this.composedContains(active, player));
        if (this.videoMode === null) this.videoMode = inside || (nowhere && this.videoFresh) ? 'in' : 'out';
        if (this.videoMode !== 'in') return false;
        // Focus went elsewhere: Tab, or the page's own key for its search box.
        if (!inside && !nowhere) {
            this.videoMode = 'out';
            return false;
        }
        // Behind a consent wall or a dialog over the whole window.
        const cover = this.windowCover();
        return !cover || this.composedContains(cover, player) || this.composedContains(player, cover);
    }

    /**
     * A key on a page with a video. True when that is all there is to do
     * with it: the page's, left untouched, or a step in or out.
     */
    handleVideoKey(e) {
        if (!this.userEnabled || this.isExcluded || this.isSuspended || this.isMenuOpen) return false;
        const plain = !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
        const arrow = /^Arrow/.test(e.key || '');
        if (this.videoFillsScreen()) {
            this.goInVideo('fullscreen');
            return true;
        }

        const ring = this.isActiveMode ? this.lastActiveElement : null;
        const player = this.mainPlayer() || (ring && ring === this.playerFrame ? ring : null);
        const active = this.deepActiveElement();
        const mine = !player || !this.videoHasKeys(player, active);

        if (mine) {
            // What the user did last, for a page whose video changes after it.
            if (e.key === 'Enter') this.lastAct = Date.now();
            else if (arrow) this.lastAct = 0;
            if (!player || !plain) return false;
            if (e.key === 'Escape') {
                // A box, a dialog or a menu has its own use for Escape.
                if (!this.canToggleHandover()) return false;
                this.enterVideo(player, 'escape');
                return true;
            }
            if (e.key === 'Enter' && ring === player) {
                e.preventDefault();
                e.stopImmediatePropagation();
                this.enterVideo(player, 'enter');
                return true;
            }
            return false;
        }

        if ((plain && e.key === 'F10') || this.opensPlaces(e)) return false;
        if (plain && e.key === 'Escape') {
            if (this.closesInPlayer(player)) return true;
            this.leaveVideo(player);
            return true;
        }
        const inside = this.inPlayer(player, active);
        // Shift+arrow scrolls or selects while focus is not in the player yet.
        if (arrow && !plain && !inside && this.videoFresh) return false;
        if (plain && arrow) {
            // Gone in by the user, the keys are the site's whatever it does
            // with them; on a page just opened, that is still to be seen.
            if (inside || !this.videoFresh) this.hintLeaveVideo(player);
            else this.tryPageKey(e, player);
        }
        return true;
    }

    /**
     * An open menu in the player (YouTube's settings), which this Escape
     * closes. Once each: one that stays open after it must not keep the
     * user in the video.
     */
    closesInPlayer(player) {
        const open = this.isTrapElement(player) ? null
            : Array.from(player.querySelectorAll('[role="menu"], [role="listbox"], [role="dialog"]')).find(m => {
                const r = m.getBoundingClientRect();
                const style = window.getComputedStyle(m);
                return r.width > 1 && r.height > 1 && style.visibility !== 'hidden' && parseFloat(style.opacity) > 0.05;
            });
        const again = open === this.escapedMenu;
        this.escapedMenu = open || null;
        return !!open && !again;
    }

    /**
     * An arrow with focus on nothing, on a page just opened. The page may
     * hear it there (Vimeo seeks), or only with focus in its player: YouTube
     * puts it there itself, but not every time, and then moves nothing. So
     * the page gets the key first; when it does nothing with it, the player
     * gets focus and the same key; and when that does nothing either, the
     * ring takes the press. No arrow is lost on the way.
     */
    tryPageKey(e, player) {
        if (this.tryingKey || e.repeat) return;
        const videos = this.isTrapElement(player) ? []
            : player.tagName === 'VIDEO' ? [player] : Array.from(player.querySelectorAll('video'));
        const focus = this.deepActiveElement();
        let heard = false;
        let free = false;
        // Loading alone may be the page's own doing, just then: this key is
        // taken for the video's, and the next one is asked about again.
        const onVideo = (ev) => {
            heard = true;
            if (ev.type === 'seeking' || ev.type === 'volumechange') this.videoFresh = false;
        };
        const onWindow = (ev) => {
            if (ev !== e || ev.defaultPrevented) return;
            // Nobody took it. The browser is not to scroll for it either:
            // the player or the ring is about to have it.
            free = true;
            ev.preventDefault();
        };
        // Vimeo's first press only starts loading the video, and seeks later.
        const signs = ['seeking', 'volumechange', 'emptied', 'loadstart'];
        videos.forEach(v => signs.forEach(t => v.addEventListener(t, onVideo)));
        window.addEventListener('keydown', onWindow);
        const WAIT_MS = 150;
        const WAIT_UNLOADED_MS = 400;
        this.tryingKey = setTimeout(() => {
            this.tryingKey = null;
            window.removeEventListener('keydown', onWindow);
            const ours = this.isEnabled && this.videoMode === 'in';
            const moved = this.deepActiveElement() !== focus;
            if (!free || moved) this.videoFresh = false;
            let used = !free || heard || moved;
            if (!used && ours) used = this.giveKeyToPlayer(e, player, () => heard);
            videos.forEach(v => signs.forEach(t => v.removeEventListener(t, onVideo)));
            LOG.event('video', { move: 'key', used: used });
            if (used) {
                this.hintLeaveVideo(player);
            } else if (ours) {
                this.videoMode = 'out';
                this.navigate(e.key);
            }
        }, videos.some(v => v.readyState === 0) ? WAIT_UNLOADED_MS : WAIT_MS);
    }

    /** Focus into the player and the key again, to it. False when it does nothing with it, and focus is taken back. */
    giveKeyToPlayer(e, player, heard) {
        const host = this.focusPlayer(player);
        if (!host) return false;
        // The browser's own controls, and a frame, only hear a real key: the
        // next one.
        if (this.isTrapElement(host) || (host.tagName === 'VIDEO' && host.controls)) return true;
        const again = new KeyboardEvent('keydown', {
            key: e.key, code: e.code, keyCode: e.keyCode, which: e.which,
            bubbles: true, cancelable: true, composed: true
        });
        this.replayedKey = again;
        host.dispatchEvent(again);
        this.replayedKey = null;
        if (again.defaultPrevented || heard()) return true;
        host.blur();
        return false;
    }

    /**
     * Puts focus where the player hears its keys: the box that listens for
     * them, rather than the button focus was last on, where the space bar
     * would press it. Null when nothing in the player takes focus.
     */
    focusPlayer(player) {
        let host = this.isTrapElement(player) ? player : null;
        if (!host) {
            host = [player, ...player.querySelectorAll('[tabindex], video')].find(node =>
                (node.hasAttribute('tabindex') || node.controls) && node.getClientRects().length &&
                (node.tagName === 'VIDEO' || node.querySelector('video')));
        }
        if (!host) return null;
        this.givingFocus = true;
        try {
            // Without scrolling: the user may be reading further down.
            host.focus({ preventScroll: true });
        } finally {
            this.givingFocus = false;
        }
        return this.inPlayer(player, this.deepActiveElement()) ? host : null;
    }

    /** The keys are the video's from here: no ring. */
    goInVideo(why) {
        const wasIn = this.videoMode === 'in' && !this.isActiveMode;
        this.videoMode = 'in';
        this.videoFresh = false;
        this.videoStole = null;
        this.isActiveMode = false;
        if (this.spotlight) this.spotlight.style.display = 'none';
        if (wasIn) return;
        this.hideHint();
        LOG.event('video', { move: 'in', why: why });
    }

    /** Escape from the page, or Enter on the player: focus goes in, where the page wants it for its keys. */
    enterVideo(player, why) {
        const from = this.isActiveMode ? this.lastActiveElement : null;
        this.videoReturn = from && !this.inPlayer(player, from) ? from : null;
        this.goInVideo(why);

        this.focusPlayer(player);
        const active = this.deepActiveElement();
        if (active && active !== document.body && !this.inPlayer(player, active)) active.blur();
        this.showToggleCue(false);
    }

    /** Escape out of the video: the ring goes round it, or back to where it was when the video is out of sight. */
    leaveVideo(player) {
        const active = this.deepActiveElement();
        if (active && this.inPlayer(player, active)) active.blur();
        this.hideHint();
        this.videoMode = 'out';
        this.videoFresh = false;
        this.userHasActed = true;
        this.isActiveMode = true;
        this.lastAct = 0;
        this.lastArrivalAt = 0;

        const r = player.getBoundingClientRect();
        const inSight = Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0);
        const back = this.videoReturn;
        this.videoReturn = null;
        if (inSight >= Math.min(100, r.height / 4)) {
            this.steppedTo = player;   // a place to go on from, not one to enter (see firstInside)
            this.highlight(player);
        } else if (back && back.isConnected && window.TuiViewRules && window.TuiViewRules.onScreen(this.rectOf(back))) {
            this.focusElement(back);
        } else {
            this.lastActiveElement = null;
            this.ringNear({ left: 0, right: window.innerWidth, top: 0, bottom: 0 });
        }
        LOG.event('video', { move: 'out' });
        this.showToggleCue(true);

        this.videoExits++;
        if (this.videoExits <= window.TuiVideoRules.LEARNED_AFTER && chrome.runtime && chrome.runtime.id) {
            chrome.storage.local.set({ tuiVideoExits: this.videoExits }).catch(() => {});
        }
    }

    /**
     * The way out, on the first arrow in a video: Esc and a ring. Until it
     * has been used twice, and never for someone who only watches.
     */
    hintLeaveVideo(player) {
        const url = location.pathname + location.search;
        if (this.videoExits >= window.TuiVideoRules.LEARNED_AFTER || this.hintedVideo === url) return;
        this.hintedVideo = url;
        const ring = document.createElement('span');
        ring.className = 'tui-hint-ring';
        const color = this.spotlight && this.spotlight.style.getPropertyValue('--tui-ring');
        if (color) ring.style.setProperty('--tui-ring', color);
        this.showKeyHint(player.getBoundingClientRect(), 'Press Escape to move around the page', [['Esc']], ring);
    }

    /** A real click on the video goes in, and one anywhere else goes out. */
    videoMouse(e) {
        if (!e.isTrusted || !this.isEnabled) return;
        this.lastAct = Date.now();
        const player = this.mainPlayer();
        if (this.inPlayer(player, e.composedPath()[0])) {
            this.goInVideo('mouse');
        } else {
            if (player) this.videoMode = 'out';
            this.videoFresh = false;
        }
    }

    /**
     * Focus arrived in the player, and not by the ring. After the user picked
     * a video it is where they want to be. While the ring is elsewhere on
     * the page (reading the comments as the next video starts by itself),
     * the ring keeps its place and gets focus back.
     */
    videoFocusIn(e) {
        if (this.givingFocus || !this.isEnabled) return;
        const target = e.composedPath()[0];
        const player = this.mainPlayer();
        if (!this.inPlayer(player, target) || this.videoMode === 'in') return;
        const PICKED_WITHIN_MS = 15000;
        const picked = this.lastAct && Date.now() - this.lastAct < PICKED_WITHIN_MS;
        const ring = this.lastActiveElement;
        if (!this.isActiveMode || picked) {
            this.goInVideo('focus');
            return;
        }
        if (this.tabbed || !ring || !ring.isConnected || this.inPlayer(player, ring) || ring === this.videoStole) return;
        this.videoStole = target;
        LOG.event('video', { move: 'kept-out' });
        setTimeout(() => {
            if (this.videoStole !== target || this.deepActiveElement() !== target) return;
            this.givingFocus = true;
            try { ring.focus({ preventScroll: true }); } finally { this.givingFocus = false; }
        }, 0);
    }

    /**
     * A frame that holds a video, whose keys never reach this page, says that
     * Escape was pressed in it, or its first arrow. Without this there was
     * no way out of an embedded player by the keyboard.
     */
    handlePlayerFrame(e, leaving) {
        if (!this.userEnabled || this.isExcluded) return;
        const frame = this.deepActiveElement();
        if (!frame || !this.isTrapElement(frame) || frame.contentWindow !== e.source) return;
        this.playerFrame = frame;
        this.playerSeen = null;
        this.videoMode = 'in';
        if (!leaving) {
            if (!document.fullscreenElement) this.hintLeaveVideo(frame);
            return;
        }
        if (this.isSuspended) {
            this.isSuspended = false;
            this.applyEnabledState();
        }
        window.focus();
        this.leaveVideo(frame);
    }

    /** Whether node is one of the cues (showScrollCue, showToggleCue) or in one. */
    isCue(node) {
        const places = this.places || {};
        return [this.scrollCue, this.toggleCue, places.mark, places.panel].some(cue => cue && (cue === node || cue.contains(node)));
    }

    /**
     * Makes a cue: an element of ours over the page, never in its way, in the
     * ring's colour. Made once and kept, shown and hidden by class, and the
     * observer leaves its changes out: showing it on every press must not
     * have the page searched again (see discover).
     */
    makeCue(id) {
        const cue = document.createElement('div');
        cue.id = id;
        document.body.appendChild(cue);
        return cue;
    }

    /** The ring's colour and the motion setting, onto a cue. */
    styleCue(cue) {
        const color = this.spotlight && this.spotlight.style.getPropertyValue('--tui-ring');
        if (color) cue.style.setProperty('--tui-ring', color);
        cue.classList.toggle('tui-still', !this.animates());
    }

    /**
     * Escape handed the keyboard over or took it back: Esc and a switch, at
     * the bottom of the window, the switch sliding to its new side. There
     * was no sign of it on the page; only the toolbar icon changed.
     */
    showToggleCue(on) {
        if (!document.body || window.innerWidth < 160 || window.innerHeight < 80) return;
        let cue = this.toggleCue;
        if (!cue || !cue.isConnected) {
            cue = this.toggleCue = this.makeCue('tui-toggle-cue');
            cue.setAttribute('role', 'status');
            // Words for screen readers, which announce a status by its text.
            const said = document.createElement('span');
            said.className = 'tui-cue-said';
            cue.appendChild(said);
            cue.appendChild(this.keyChord(['Esc']));
            const track = document.createElement('span');
            track.className = 'tui-switch';
            track.setAttribute('aria-hidden', 'true');
            const knob = document.createElement('span');
            knob.className = 'tui-switch-knob';
            track.appendChild(knob);
            cue.appendChild(track);
        }
        this.styleCue(cue);
        cue.querySelector('.tui-cue-said').textContent = on
            ? 'TUI Navigator on'
            : 'TUI Navigator off: Escape turns it back on';
        // Drawn on the side it leaves, then moved, so the knob slides across.
        cue.classList.toggle('tui-switch-on', !on);
        void cue.offsetWidth;
        cue.classList.toggle('tui-switch-on', on);
        cue.classList.add('tui-cue-visible');
        clearTimeout(this.toggleCueTimer);
        this.toggleCueTimer = setTimeout(() => cue.classList.remove('tui-cue-visible'), 1300);
    }

    /**
     * Shift+ArrowUp or Shift+ArrowDown scrolled: a small arrow by the right
     * edge of what scrolled, nudging the way it went. With nothing left to
     * scroll it bumps against a bar and back, so the key is seen to have
     * been heard. Held down, the cue stays until the key is let go.
     *
     * @param {Element|Window|null} scroller what scrolled; null for nothing
     */
    showScrollCue(scroller, key, repeat) {
        if (!document.body || window.innerHeight < 80) return;
        let cue = this.scrollCue;
        if (!cue || !cue.isConnected) {
            cue = this.scrollCue = this.makeCue('tui-scroll-cue');
            cue.setAttribute('aria-hidden', 'true');
            const edge = document.createElement('span');
            edge.className = 'tui-cue-edge';
            const arrow = document.createElement('span');
            arrow.className = 'tui-cue-arrow';
            cue.append(edge, arrow);
        }
        this.styleCue(cue);
        const down = key === 'ArrowDown';
        const bump = !scroller;
        cue.classList.toggle('tui-cue-down', down);
        cue.classList.toggle('tui-cue-bump', bump);

        const viewport = { width: document.documentElement.clientWidth || window.innerWidth, height: window.innerHeight };
        const rect = scroller && scroller !== window
            ? scroller.getBoundingClientRect()
            : { left: 0, top: 0, right: viewport.width, bottom: viewport.height };
        const size = { width: cue.offsetWidth, height: cue.offsetHeight };
        const spot = window.TuiViewRules
            ? window.TuiViewRules.scrollCueSpot(rect, viewport, size)
            : { left: viewport.width - size.width - 8, top: (viewport.height - size.height) / 2 };
        cue.style.left = `${spot.left}px`;
        cue.style.top = `${spot.top}px`;
        cue.classList.add('tui-cue-visible');

        // Once a press, not on every repeat of a held key. The last press's
        // nudge holds the arrow where it ended; a new press starts from the
        // middle, and with motion off stays there.
        const arrow = cue.querySelector('.tui-cue-arrow');
        if (!repeat && typeof arrow.getAnimations === 'function') arrow.getAnimations().forEach(a => a.cancel());
        if (!repeat && this.animates() && typeof arrow.animate === 'function') {
            const way = down ? 1 : -1;
            const frames = bump
                ? [{ transform: 'translateY(0)' }, { transform: `translateY(${way * 5}px)`, offset: 0.35 },
                    { transform: `translateY(${-way * 2}px)`, offset: 0.7 }, { transform: 'translateY(0)' }]
                : [{ transform: `translateY(${-way * 3}px)` }, { transform: `translateY(${way * 3}px)` }];
            arrow.animate(frames, { duration: bump ? 350 : 250, easing: 'ease-out', fill: bump ? 'none' : 'forwards' });
        }
        clearTimeout(this.scrollCueTimer);
        this.scrollCueTimer = setTimeout(() => cue.classList.remove('tui-cue-visible'), repeat ? 350 : 600);
    }

    /**
     * The address-bar hostname, resolved once. It cannot change without the
     * content script being torn down and re-injected, so caching it keeps the
     * storage listener from making a background round-trip on every edit.
     */
    async resolveHostname() {
        if (this.hostnameResolved) return this.currentHostname;

        let hostname = this.getTopHostname();
        if (!hostname) hostname = await this.getTopHostnameFromBackground();

        this.currentHostname = hostname;
        this.hostnameResolved = true;
        return hostname;
    }

    async refreshExclusion() {
        const hostname = await this.resolveHostname();

        if (!window.TuiSiteRules) {
            // site-rules.js is listed ahead of this file in the manifest, so this
            // only happens if that entry is dropped. Fail open rather than silently
            // ignoring the user's exclusions without a trace.
            console.warn('[TUI] site-rules.js did not load; excluded sites are not applied.');
            this.isExcluded = false;
        } else {
            this.isExcluded = window.TuiSiteRules.isExcluded(hostname, this.excludedSites);
        }

        this.applyEnabledState();
    }

    async loadSettings() {
        const localStorage = await chrome.storage.local.get([
            'tuiEnabled', 'tuiExcludedSites',
            'tuiRingColor', 'tuiRingWidth', 'tuiRingFill', 'tuiMotion', 'tuiVideoExits'
        ]);
        this.videoExits = Number(localStorage.tuiVideoExits) || 0;
        this.userEnabled = localStorage.tuiEnabled !== false;
        this.excludedSites = Array.isArray(localStorage.tuiExcludedSites)
            ? localStorage.tuiExcludedSites
            : [];
        this.ringColor = localStorage.tuiRingColor || null;
        this.ringWidth = localStorage.tuiRingWidth ?? null;
        this.ringFill = localStorage.tuiRingFill !== false;
        this.motion = localStorage.tuiMotion || null;
        this.applyRingColor();
        await this.refreshExclusion();
    }

    handleScroll() {
        // Candidates are chosen by how near the screen they are, so a scroll
        // changes them even when the page does not. Only a DOM change used to
        // mark them stale, and on a quiet page (NASA) ArrowDown scrolled on
        // and on past links that had come into reach. The scan itself waits
        // for the next key.
        this.candidatesDirty = true;
        this.scheduleRingUpdate();
    }

    /**
     * Scrolls the element back into view when the page pushed it out right
     * after the ring arrived. On CNN an ad loads above a story a moment after
     * ArrowDown lands on it and moves it below the fold, so the ring the user
     * just moved is out of sight. Later shifts are left alone: by then the
     * user may be scrolling with the mouse and pulling the page back would
     * fight them.
     */
    keepArrivalInView(el) {
        const ARRIVAL_WINDOW_MS = 2000;
        if (!this.lastArrivalAt || Date.now() - this.lastArrivalAt > ARRIVAL_WINDOW_MS) return;

        const rect = this.rectOf(el);
        const covered = this.coveredEdges(el);
        const outOfView = rect.bottom > window.innerHeight - covered.bottom || rect.top < covered.top;
        // Taller than the room left: it cannot fit, and 'nearest' would jitter.
        if (!outOfView || rect.height > window.innerHeight - covered.top - covered.bottom) return;
        this.scrollToReveal(el);
    }

    /**
     * Scrolls el into the part of the window that fixed bars leave free. A
     * plain scrollIntoView counts a sticky banner as visible space, so the
     * target could land behind it. The room is reserved with scroll-margin,
     * which the browser reads when the scroll starts, so it is set only for
     * the call.
     */
    scrollToReveal(el) {
        // Ctrl+ArrowUp out to an item bigger than the window, which it
        // already shows a part of: scrolling to its edge would lose the place
        // the user came out from.
        if (this.keepView) {
            const r = el.getBoundingClientRect();
            if (r.height > window.innerHeight && r.bottom > 0 && r.top < window.innerHeight) return;
        }
        const covered = this.coveredEdges(el);
        const cut = this.cutRect(el);
        if (cut) {
            this.revealShown(cut, covered);
            return;
        }
        const style = el.style;
        const saved = [style.scrollMarginTop, style.scrollMarginBottom];
        if (covered.top) style.scrollMarginTop = `${covered.top}px`;
        if (covered.bottom) style.scrollMarginBottom = `${covered.bottom}px`;

        el.scrollIntoView({ behavior: this.scrollBehavior(), block: 'nearest' });

        if (covered.top || covered.bottom) {
            style.scrollMarginTop = saved[0];
            style.scrollMarginBottom = saved[1];
        }
    }

    /**
     * What shows of el when a box around it that hides its overflow cuts it
     * at the top or the bottom: { rect, box, below }, below for a cut at the
     * bottom. Null when nothing cuts it, or too little of it shows.
     *
     * A script can scroll such a box, and so do focus() and scrollIntoView,
     * but the user cannot scroll it back. Jira cuts a long description off,
     * with "Show full description" pinned over its end. The ring stepped to
     * the picture that is cut there, the box scrolled to show the rest of
     * it, and took the button up into the middle of the picture, where no
     * arrow reached it, and the start of the text out of sight for good.
     * With enough of el in view the box is left as the page shows it.
     *
     * The search ends at a box that scrolls on its own: that one brings
     * whatever is in it into view.
     */
    cutRect(el) {
        if (!window.TuiViewRules || !el || !el.isConnected) return null;
        let full = null;
        let top = 0;
        let bottom = 0;
        let box = null;
        let below = false;
        for (let node = this.composedParent(el); node && node !== document.body && node !== document.documentElement; node = this.composedParent(node)) {
            if (node.nodeType !== 1 || node.scrollHeight <= node.clientHeight + 1) continue;
            const overflow = window.getComputedStyle(node).overflowY;
            if (/auto|scroll|overlay/.test(overflow)) break;
            if (overflow !== 'hidden') continue;
            if (!full) {
                if (window.getComputedStyle(el).position === 'fixed') return null;
                full = this.rectOf(el);
                top = full.top;
                bottom = full.bottom;
            }
            const edge = node.getBoundingClientRect();
            if (edge.top <= top + 1 && edge.bottom >= bottom - 1) continue;
            below = below || edge.bottom < bottom - 1;
            top = Math.max(top, edge.top);
            bottom = Math.min(bottom, edge.bottom);
            box = node;
        }
        if (!box || !window.TuiViewRules.enoughShown(bottom - top, full.height)) return null;
        return { rect: this.slice(full, top, bottom), box, below };
    }

    /** rect from top to bottom only, as wide as it is. */
    slice(rect, top, bottom) {
        return { left: rect.left, right: rect.right, width: rect.width, top, bottom, height: bottom - top };
    }

    /**
     * Where the arrows measure a cut element from (see cutRect), or null for
     * any other: what shows of it, down to the first stop drawn over its end.
     * That is where a "Show more" sits, and measured from the element's own
     * end, hidden below it, ArrowDown passed it.
     */
    shownRect(el) {
        const cut = this.cutRect(el);
        if (!cut) return null;
        const { rect, box, below } = cut;
        if (!below) return rect;
        let bottom = rect.bottom;
        this.candidates.forEach(c => {
            if (c === el || this.composedContains(el, c) || this.composedContains(c, el) || !this.composedContains(box, c)) return;
            const r = this.rectOf(c);
            if (r.top <= rect.top + 5 || r.top >= bottom || r.left >= rect.right || r.right <= rect.left) return;
            const hit = this.deepElementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            if (hit && this.composedContains(c, hit)) bottom = r.top;
        });
        return this.slice(rect, rect.top, bottom);
    }

    /**
     * Brings what shows of a cut element into view, scrolling the boxes
     * around the one that cuts it, and the page, but not that one.
     */
    revealShown(cut, covered) {
        const rules = window.TuiViewRules;
        const behavior = this.scrollBehavior();
        let { top, bottom } = cut.rect;
        for (let node = this.composedParent(cut.box); node && node !== document.body && node !== document.documentElement; node = this.composedParent(node)) {
            if (node.nodeType !== 1 || node.scrollHeight <= node.clientHeight + 1) continue;
            if (!/auto|scroll|overlay/.test(window.getComputedStyle(node).overflowY)) continue;
            const edge = node.getBoundingClientRect();
            const low = Math.max(edge.top, covered.top);
            const high = Math.min(edge.bottom, window.innerHeight - covered.bottom);
            const wanted = rules.nearestScroll(top, bottom, low, high);
            const by = Math.max(-node.scrollTop, Math.min(wanted, node.scrollHeight - node.clientHeight - node.scrollTop));
            if (!by) continue;
            node.scrollBy({ top: by, behavior });
            top -= by;
            bottom -= by;
        }
        const by = rules.nearestScroll(top, bottom, covered.top, window.innerHeight - covered.bottom);
        if (by) window.scrollBy({ top: by, behavior });
    }

    /** el.focus(), without the browser scrolling a box that cuts el (see cutRect). */
    giveFocus(el) {
        // Said to be ours, so a player that gets it is not taken for one the
        // page put the user in (see videoFocusIn).
        this.givingFocus = true;
        try {
            if (this.cutRect(el)) el.focus({ preventScroll: true });
            else el.focus();
        } finally {
            this.givingFocus = false;
        }
    }

    /**
     * Pixels of the top and bottom edges that fixed or sticky bars cover in
     * el's column, read from whatever is topmost there (see coveredEdges in
     * view-rules.js). A bar that holds el is where el lives, not a cover.
     */
    coveredEdges(el) {
        const none = { top: 0, bottom: 0 };
        if (!window.TuiViewRules || typeof document.elementFromPoint !== 'function') return none;

        const rect = el.getBoundingClientRect();
        const x = Math.min(Math.max(rect.left + rect.width / 2, 0), window.innerWidth - 1);
        const bars = [];
        for (const y of [1, window.innerHeight - 2]) {
            const bar = this.pinnedAncestor(this.deepElementFromPoint(x, y));
            if (bar && bar !== this.spotlight && !this.composedContains(bar, el)) bars.push(bar.getBoundingClientRect());
        }
        return window.TuiViewRules.coveredEdges(window.innerHeight, bars);
    }

    /**
     * Is el inside a bar pinned along the top or bottom edge, such as a cookie
     * strip, rather than in the page or in a dialog?
     *
     * ESPN's cookie banner focuses its "Cookie Policy" link on load, at the
     * bottom of the window. The first ArrowDown started from there, so it went
     * "below" it: halfway down the page to "Create Account", scrolling 483px.
     * On the first press such a focus is not taken as the starting point and
     * the ring starts at the top instead. A modal dialog does keep its focus:
     * there the page means it. role="dialog" alone is not enough to tell,
     * since OneTrust puts it on that same non-modal strip.
     */
    isInEdgeBar(el) {
        const bar = this.pinnedAncestor(el);
        if (!bar || !window.TuiViewRules || this.inModalDialog(el)) return false;

        // A floating card counts too. Stack Overflow's OneTrust box sits 16px
        // above the bottom edge, and the first ArrowDown from its focus went
        // 1000px down the question to a code block's Copy button.
        const FLOATING_SLACK = 40;
        const covered = window.TuiViewRules.coveredEdges(window.innerHeight, [bar.getBoundingClientRect()], FLOATING_SLACK);
        return covered.top > 0 || covered.bottom > 0;
    }

    /**
     * A fixed box over the whole window, such as the dimmed backdrop behind
     * a consent dialog, or null. Reuters dims the page behind its OneTrust
     * banner, and ArrowDown from the banner went on to stories below the
     * fold: they were not on screen to be found covered, and scrolling them
     * in put them under the backdrop, where a click cannot reach them.
     *
     * It looks down through what is stacked at the middle of the window: AP
     * News puts its consent dialog there, in a box of its own above the
     * backdrop. The first thing that is part of the page itself ends the
     * search, so a fixed background under the content is no cover.
     */
    windowCover() {
        const stack = document.elementsFromPoint(window.innerWidth / 2, window.innerHeight / 2);
        for (const hit of stack) {
            if (hit === document.body || hit === document.documentElement) return null;
            let fixed = null;
            for (let node = hit; node && node !== document.body && node !== document.documentElement; node = this.composedParent(node)) {
                if (window.getComputedStyle(node).position === 'fixed') { fixed = node; break; }
            }
            if (!fixed) return null;   // the page itself is on top here
            const style = window.getComputedStyle(fixed);
            const box = fixed.getBoundingClientRect();
            const whole = box.width >= window.innerWidth * 0.9 && box.height >= window.innerHeight * 0.9;
            if (whole && parseFloat(style.opacity) >= 0.05 && style.pointerEvents !== 'none') return fixed;
        }
        return null;
    }

    /**
     * Is el in a box pinned over a page that a backdrop covers? Scrolling
     * the page then moves nothing the user can reach: the box stays where it
     * is and the page slides by under the backdrop. The Independent's
     * membership offer sits fixed over its dimmed front page, and each
     * ArrowDown past its last link scrolled the page behind 300px.
     */
    isOverCoveredPage(el) {
        // Any fixed box up the chain: Yahoo's consent dialog keeps its
        // buttons in a sticky row inside the fixed one.
        for (let node = el; node && node !== document.body && node !== document.documentElement; node = this.composedParent(node)) {
            if (node.nodeType === 1 && window.getComputedStyle(node).position === 'fixed') return !!this.windowCover();
        }
        return false;
    }

    /**
     * Is el somewhere the user cannot see? Forbes focuses a link parked off
     * the right edge of the window as it loads, and the first ArrowDown
     * started from there, landing on its moving headline ticker instead of
     * the top of the page. Like a cookie strip's focus (isInEdgeBar), the
     * first press does not start from it.
     */
    isOutOfSight(el) {
        const rect = this.rectOf(el);
        return !!window.TuiViewRules && !!rect && (rect.width > 0 || rect.height > 0) &&
            !window.TuiViewRules.onScreen(rect);
    }

    /**
     * Is the focused text box one the page put the user in, rather than one
     * they entered? A box the ring arrives at is only entered with Enter. A
     * portal that focused its search box as it loaded kept every arrow inside
     * it, and so did one whose own script hears the arrows before the
     * extension: ArrowUp from its tab bar moved focus into the search box,
     * and from there the header and the profile menu could not be reached.
     * A plain arrow before the user has done anything, or one whose own
     * press moved focus, steps out instead, from where the ring stands. Any
     * other key is typing, and from then on the box keeps its arrows.
     */
    isUntouchedBox(e) {
        const plainArrow = !!e.key && e.key.startsWith('Arrow') &&
            !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey;
        if (!plainArrow) {
            this.userHasActed = true;
            this.arrival = null;
            this.arrivedIn = null;
            return false;
        }
        return !this.userHasActed || this.lastFocusAt >= e.timeStamp ||
            (!!this.arrivedIn && this.deepActiveElement() === this.arrivedIn);
    }

    /**
     * Is cand inside a pinned box that lies right against the ring's box? A
     * menu opened from a button is placed fixed under it, and it is that
     * button's next step, not a floating widget to be passed over. On Argo CD
     * ArrowDown from the three dots skipped the open menu's first item for a
     * button further down the page.
     */
    adjoinsRing(cand, ringRect) {
        const pinned = this.pinnedAncestor(cand);
        // Fixed, not sticky: a sticky bar belongs to the box it sticks in.
        if (!pinned || !ringRect || getComputedStyle(pinned).position !== 'fixed') return false;
        const box = pinned.getBoundingClientRect();
        const gap = 8;
        const across = box.left < ringRect.right && box.right > ringRect.left;
        const along = box.top < ringRect.bottom && box.bottom > ringRect.top;
        return (across && box.top >= ringRect.bottom - gap && box.top <= ringRect.bottom + gap) ||
            (across && box.bottom <= ringRect.top + gap && box.bottom >= ringRect.top - gap) ||
            (along && box.left >= ringRect.right - gap && box.left <= ringRect.right + gap) ||
            (along && box.right <= ringRect.left + gap && box.right >= ringRect.left - gap);
    }

    /**
     * Is el in the page's own header or navigation? A <header> inside an
     * article, aside, main or section is only the heading of that card, not
     * the page's banner. Axios puts each story's headline in one, and taken
     * for the masthead it let ArrowRight from a headline with nothing beside
     * it climb 400px up into the pinned header's Search button.
     */
    inPageBar(el) {
        if (this.composedClosest(el, 'nav, [role="banner"], [role="navigation"]')) return true;
        const header = this.composedClosest(el, 'header');
        if (!header) return false;
        const parent = this.composedParent(header);
        return !(parent && this.composedClosest(parent, 'article, aside, main, section'));
    }

    /**
     * Is cand in a small box pinned at the foot of the window, such as a chat
     * widget or a Back to Top button, apart from where the ring is? Neither
     * a bar across the window nor a column down it.
     */
    isFootWidget(cand, currentEl) {
        const floating = this.pinnedAncestor(cand);
        if (!floating || this.composedContains(floating, currentEl)) return false;
        const fb = floating.getBoundingClientRect();
        const bar = fb.width >= window.innerWidth * 0.5;
        const col = fb.height >= fb.width * 1.5 && fb.height >= window.innerHeight * 0.3;
        return !bar && !col && fb.bottom >= window.innerHeight - 80 && fb.top > window.innerHeight * 0.3;
    }

    /**
     * On an up or down step, is cand in a pinned column that the ring is
     * neither in nor above or below? Such a column runs beside the page, so
     * it is the next line over, whatever bar the ring is on. One right next
     * to the ring is still reached the plain way (see adjoinsRing).
     */
    besidePinnedColumn(cand, currentEl, currentRect, rect, key) {
        if (key !== 'ArrowUp' && key !== 'ArrowDown') return false;
        if (!window.TuiLineRules || window.TuiLineRules.sameLine(currentRect, rect, window.TuiLineRules.VERTICAL)) return false;
        const pinned = this.pinnedAncestor(cand);
        if (!pinned || this.composedContains(pinned, currentEl) || this.adjoinsRing(cand, currentRect)) return false;
        const box = pinned.getBoundingClientRect();
        return box.height >= box.width * 1.5 && box.height >= window.innerHeight * 0.3;
    }

    /** The nearest ancestor-or-self that is position fixed or sticky, or null. */
    pinnedAncestor(node) {
        for (; node && node !== document.body && node !== document.documentElement; node = this.composedParent(node)) {
            const style = window.getComputedStyle(node);
            if (style.position === 'fixed' || (style.position === 'sticky' && this.hasRoomToStick(node, style))) return node;
        }
        return null;
    }

    /**
     * Can this position: sticky box move at all? It moves only within its
     * parent, so one as big as its parent stays where it is, plain content
     * whatever the CSS says. Jira's "Add a comment" is such a box, under the
     * tabs of an issue, and ArrowDown from the tabs passed it, for a bar
     * pinned inside the box at first and for a widget at the window's foot
     * when it lay near there.
     */
    hasRoomToStick(node, style) {
        const parent = this.composedParent(node);
        if (!parent || parent.nodeType !== 1) return true;
        const outer = parent.getBoundingClientRect();
        // No box of its own (display: contents): what it sticks in is further up.
        if (!outer.height && !outer.width) return true;
        const inner = node.getBoundingClientRect();
        const room = 1;
        return ((style.top !== 'auto' || style.bottom !== 'auto') && outer.height > inner.height + room) ||
            ((style.left !== 'auto' || style.right !== 'auto') && outer.width > inner.width + room);
    }

    /**
     * Is cand, for a step up or down, in a sticky box that is not stuck now
     * and lies in the ring's own column? Until the page scrolls it to its
     * edge, such a box is plain content in its place. GitHub makes the header
     * of every file in a diff sticky, and ArrowDown from the file above went
     * past the header to the file's first line, and ArrowUp back past it.
     * Nor is one stuck before anything has scrolled under it: Gmail's
     * toolbar tops the list of messages, and ArrowUp from the first message
     * went past Select, Refresh and More to the page's header.
     */
    restsInColumn(cand, ringRect, key) {
        if (key !== 'ArrowDown' && key !== 'ArrowUp') return false;
        const pinned = this.pinnedAncestor(cand);
        if (!pinned || !ringRect) return false;
        const box = pinned.getBoundingClientRect();
        if (box.left >= ringRect.right || box.right <= ringRect.left) return false;
        // A box stuck, or fixed, further up carries this one with it.
        for (let node = pinned; node; node = this.pinnedAncestor(this.composedParent(node))) {
            if (!this.isUnstuck(node) && !(key === 'ArrowUp' && this.sticksAtStart(node))) return false;
        }
        return true;
    }

    /**
     * Is this a box sticky to the top of something not scrolled at all? It is
     * then where the page laid it out, with nothing hidden under it. A box
     * laid out from its foot, as chats are, has a scrollTop of 0 there, and
     * where <body> is what scrolls the window's own scroll is always 0.
     */
    sticksAtStart(node) {
        const style = window.getComputedStyle(node);
        if (style.position !== 'sticky' || style.top === 'auto') return false;
        for (let box = this.composedParent(node); box && box !== document.body && box !== document.documentElement;
            box = this.composedParent(box)) {
            if (box.nodeType !== 1) continue;
            const own = window.getComputedStyle(box);
            if (!/auto|scroll|hidden/.test(own.overflowY)) continue;
            const fromFoot = /flex/.test(own.display) && own.flexDirection === 'column-reverse';
            return fromFoot ? box.scrollHeight - box.clientHeight + box.scrollTop <= 1 : box.scrollTop === 0;
        }
        return !window.scrollY && !document.body.scrollTop && !document.documentElement.scrollTop;
    }

    /** Is this pinned box a sticky one, clear of the edges it sticks to? */
    isUnstuck(node) {
        const style = window.getComputedStyle(node);
        if (style.position !== 'sticky' || (style.top === 'auto' && style.bottom === 'auto')) return false;
        let top = 0;
        let bottom = window.innerHeight;
        for (let box = this.composedParent(node); box && box !== document.body && box !== document.documentElement;
            box = this.composedParent(box)) {
            if (box.nodeType !== 1 || !/auto|scroll|hidden/.test(window.getComputedStyle(box).overflowY)) continue;
            top = box.getBoundingClientRect().top + box.clientTop;
            bottom = top + box.clientHeight;
            break;
        }
        const rect = node.getBoundingClientRect();
        return (style.top === 'auto' || rect.top > top + parseFloat(style.top) + 1) &&
            (style.bottom === 'auto' || rect.bottom < bottom - parseFloat(style.bottom) - 1);
    }

    /**
     * Puts the ring back on its element, at most once a frame. layoutShifted
     * is false for a scroll, which moves the ring but never re-scrolls:
     * a smooth scroll in progress would otherwise be restarted every frame.
     */
    scheduleRingUpdate(layoutShifted = false) {
        if (layoutShifted) this._layoutShifted = true;
        if (!this.isEnabled) return;

        // Throttled update using requestAnimationFrame to avoid performance hits during scroll
        if (!this._scrollFrameLocked) {
            this._scrollFrameLocked = true;
            requestAnimationFrame(() => {
                this._scrollFrameLocked = false;
                const shifted = this._layoutShifted;
                this._layoutShifted = false;
                // The caret stands in for the ring, and there may be no ring
                // at all (text mode started from the menu). Nor is the page
                // pulled back to the ring's element under the caret.
                if (this.textMode) {
                    this.updateCaret();
                    return;
                }
                // The frame round the place being looked at stands in for the
                // ring as well.
                if (this.places && this.places.isOpen) {
                    this.places.draw();
                    return;
                }
                // A menu that closed gives the ring back to its button.
                this.heldItem();
                // Only update visual position if we are in "Active Mode" and have a target
                // that is still on the page (a removed one would put the ring at 0,0).
                if (this.isActiveMode && this.lastActiveElement && this.lastActiveElement.isConnected) {
                    this.highlight(this.lastActiveElement);
                    if (shifted) this.keepArrivalInView(this.lastActiveElement);
                }
            });
        }
    }

    /** Is this key Ctrl+Q, straight to Go to… (see places.js)? */
    opensPlaces(e) {
        return !!this.places && !!window.TuiPlacesRules && window.TuiPlacesRules.opensPlaces(e);
    }

    handleKeydown(e) {
        // Ours, on its way to the page's player (see giveKeyToPlayer).
        if (e === this.replayedKey) return;
        this.tabbed = e.key === 'Tab';
        // Text mode takes the keys it has a use for, Escape among them: there
        // it leaves the mode rather than handing the keyboard over.
        if (this.textMode) {
            this.handleTextKey(e);
            return;
        }

        // The help window takes every key until it closes, Escape among them:
        // there it closes the window rather than handing the keyboard over.
        if (this.isHelpOpen) {
            this.handleHelpKey(e);
            return;
        }

        // So does the list of places.
        if (this.places && this.places.isOpen) {
            this.places.handleKey(e);
            return;
        }

        // The Escape after a right-click menu opened closes it, as it would
        // after a mouse's: the page hears it, and the keyboard stays.
        const menu = this.contextMenu;
        if (e.key === 'Escape' && menu && !this.isSuspended &&
            (menu.seen || this.deepActiveElement() !== menu.focus)) {
            this.closeContextMenu(e.key);
            return;
        }

        // On a video its own keys work, and Escape goes between it and the
        // page (see "THE PAGE'S VIDEO").
        if (this.handleVideoKey(e)) return;

        // Escape hands the keyboard back to the page, and takes it again. Read
        // before the enabled check, because once the keyboard is handed over the
        // engine is disabled and would otherwise have no way to hear the key that
        // takes it back. Never preventDefault here: Escape belongs to the page
        // too, and swallowing it would trade one stolen key for another.
        if (e.key === 'Escape' && this.canToggleHandover()) {
            this.setSuspended(!this.isSuspended);
            return;
        }

        if (!this.isEnabled) return;

        // User is interacting, stop any pending focus monitoring to avoid conflicts/lag
        this.stopFocusMonitor();

        // A key after Enter means the user has moved on: the hint that Enter
        // twice is a double-click is no longer wanted, nor the wait for it.
        this.endClickWatch();
        this.hideHint();

        // Enter picks an item of a right-click menu, and the menu closes;
        // Tab and F10 leave it. Escape is no longer the menu's after them.
        if (this.contextMenu && e.key === 'Enter') this.closeContextMenu(e.key);
        else if (this.contextMenu && (e.key === 'Tab' || e.key === 'F10' || this.opensPlaces(e))) this.endContextMenu();

        if (e.key === 'F10' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
            e.preventDefault();
            e.stopPropagation();
            this.toggleMenu();
            return;
        }

        if (this.opensPlaces(e)) {
            e.preventDefault();
            e.stopImmediatePropagation();
            if (e.repeat) return;
            if (this.isMenuOpen) this.executeMenuAction('places');
            else this.places.open(this.isActiveMode);
            return;
        }

        if (this.isMenuOpen) {
            this.handleMenuNavigation(e);
            return;
        }

        // Ignore if user is typing in an input
        this.undoModifierPull(e);
        const active = this.deepActiveElement();

        // Shift+F10 or the menu key: the right-click menu of what is in the
        // ring. In a text box the browser's own, with Paste, is the one
        // wanted, and the key is left to it.
        if (window.TuiClickRules && window.TuiClickRules.opensContextMenu(e)) {
            if (!this.shouldTrapArrows(active)) this.openContextMenu(e);
            return;
        }

        // BUG FIX: Only trap navigation if the input actually USES arrow keys (Text, Select, etc.)
        // Simple buttons (submit, reset, button) should NOT trap navigation.
        // A box out of sight keeps its arrows once the user is in it: a
        // spreadsheet types into an editor parked far above the window, and
        // its arrows move between the cells. One the page focused by itself
        // (Merriam-Webster's search box above the window) is left by
        // isUntouchedBox.
        if (this.shouldTrapArrows(active) && !this.isUntouchedBox(e)) {
            if (e.key === 'Escape') {
                // The page may put focus straight back in the box, as it may
                // when the ring arrives (see focusElement): ASOS focuses its
                // search box whenever the wrapper gets focus, and Escape
                // could never leave it. Back in so soon, the box is taken as
                // untouched, and the arrows step on (see isUntouchedBox).
                this.arrival = { box: active, at: performance.now() };
                // Return focus to wrapper if possible, otherwise blur. The
                // wrapper may be further up, round the field (see fieldFaceOf).
                let parent = active.parentElement;
                for (let up = parent; up && up !== document.body; up = up.parentElement) {
                    if (up._tui_input === active) { parent = up; break; }
                }
                if (parent && parent.hasAttribute('tabindex')) {
                    parent.focus();
                } else {
                    active.blur();
                }
                e.preventDefault();
                e.stopImmediatePropagation(); // Ensure page doesn't do anything else with Escape
            }
            return;
        }

        if (e.key === 'Home' || e.key === 'End') {
            // Ctrl+End is "end of document" and Shift+Home selects. Those belong
            // to the page, so anything with a modifier passes straight through.
            if (e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) return;
            if (!window.TuiLineRules) return;

            const direction = window.TuiLineRules.directionFor(e.key, this.lastDirection);
            if (!direction) return;

            e.preventDefault();
            e.stopImmediatePropagation();
            this.navigate(direction, 'extreme');
            return;
        }

        // Shift+ArrowUp and Shift+ArrowDown scroll, and the ring stays where
        // it is. Inside a text box they never get here: they select there.
        const step = window.TuiTextRules ? window.TuiTextRules.scrollStep(e) : 0;
        if (step) {
            e.preventDefault();
            e.stopImmediatePropagation();
            this.scrollByKey(e, step);
            return;
        }

        // Shift+ArrowLeft or Shift+ArrowRight selects, as in any editor: it
        // starts text mode from the text under the ring.
        if (window.TuiTextRules && window.TuiTextRules.startsTextMode(e)) {
            e.preventDefault();
            e.stopImmediatePropagation();
            this.enterTextMode(e);
            return;
        }

        if (e.key && e.key.startsWith('Arrow')) {
            // We handle this navigation action
            e.preventDefault();
            e.stopImmediatePropagation(); // CRITICAL: Stop the page from seeing this key
            // Ctrl+ArrowDown goes into the item in the ring, Ctrl+ArrowUp out
            // of it (see inside-rules.js).
            const move = window.TuiInsideRules ? window.TuiInsideRules.insideMove(e) : null;
            if (!this.stepIntoContextMenu(e.key)) this.navigate(e.key, move || undefined);
        } else if (e.key === 'Enter') {
            const active = this.deepActiveElement();

            // Enter steps into a frame. The ring only marks an iframe and
            // keeps the keys up here (see focusElement), so without this
            // there was no way in: on NYTimes a full-page bot check in a
            // captcha-delivery frame was ringed, and Enter clicked <body>.
            // Focused, the frame gets the keys and its own engine takes the
            // next arrow.
            const frame = this.lastActiveElement;
            if (frame && frame.isConnected && this.isTrapElement(frame) && active !== frame) {
                e.preventDefault();
                e.stopImmediatePropagation();
                LOG.event('frame-enter', { frame: LOG.describe(frame) });
                frame.focus();
                // The frame draws its own ring; this one waits for the way back.
                this.isActiveMode = false;
                if (this.spotlight) this.spotlight.style.display = 'none';
                return;
            }

            // Check if we are on a wrapper that has a stashed input
            // CRITICAL: Also check lastActiveElement in case focus is on body (contenteditable fix)
            const wrapper = (active && active._tui_input) ? active :
                (this.lastActiveElement && this.lastActiveElement._tui_input) ? this.lastActiveElement :
                    null;
            const held = wrapper ? wrapper._tui_input : this.editableHeldBy(active);

            if (held) {
                e.preventDefault();
                e.stopImmediatePropagation();

                const input = held;
                this.arrival = null;
                this.arrivedIn = null;
                LOG.event('enter-input', { input: LOG.describe(input) });
                input.focus();

                // Special handling for SELECT elements
                // Open the dropdown immediately and exit navigation mode
                // so arrow keys work naturally inside the dropdown
                if (input.tagName === 'SELECT') {
                    // Open the dropdown
                    input.click();

                    // Exit navigation mode so the green ring disappears
                    // and arrow keys are passed through to the SELECT
                    this.isActiveMode = false;
                    if (this.spotlight) this.spotlight.style.display = 'none';
                }

                return;
            }

            // ROBUST CLICK SIMULATION
            // Many modern web apps (React, etc) listen to mousedown/mouseup or require the full event chain.
            // Simple .click() often fails on div/span elements acting as buttons.
            e.preventDefault();
            e.stopImmediatePropagation();
            // What the ring is on, when focus stayed on its menu's button.
            const pressed = this.heldItem() || active;
            if (pressed) {
                // Enter twice on the same element is a double-click, which is
                // how a file opens in Drive; one click only selects it. The
                // first press has already clicked, so the second completes
                // the pair, as a mouse would, and nothing waits on a timer.
                const rules = window.TuiClickRules;
                const last = this.lastEnter;
                const now = Date.now();
                const second = !!rules && !e.repeat && !!last && last.el === pressed &&
                    now - last.at <= rules.DOUBLE_ENTER_MS;
                this.lastEnter = second ? null : { el: pressed, at: now };
                LOG.event('enter', { on: LOG.describe(pressed), second: second, afterMs: last ? now - last.at : undefined });
                if (second) {
                    this.simulateClick(pressed, 2);
                } else {
                    // Watching from before the click: the page's handler runs
                    // inside it, and a dialog it opens is already there after.
                    this.watchClickEffect(pressed);
                    this.simulateClick(pressed);
                }
                this.safeSendMessage({ type: 'METRIC_EVENT', payload: { action: 'ENTER', key: 'Enter' } });
            }
        }
    }

    /**
     * Shift or Ctrl alone is the start of a key of ours, not of typing, but
     * a page may answer it by going into its text box, as for a letter.
     * Telegram does: with the ring on a chat, the Shift of Shift+F10 moved
     * focus to the message box, and the F10 after it was the box's. When the
     * key that follows, while it is held, is one of the ring's, the ring goes
     * back first. Shift+A types in the box, as the page meant.
     */
    undoModifierPull(e) {
        if (e.key === 'Shift' || e.key === 'Control') {
            if (e.repeat) return;
            const el = this.lastActiveElement;
            const focus = this.deepActiveElement();
            this.modifierFrom = this.isActiveMode && el && el === focus && !this.shouldTrapArrows(focus)
                ? { el: el, at: e.timeStamp } : null;
            return;
        }
        const from = this.modifierFrom;
        this.modifierFrom = null;
        if (!from || !(e.shiftKey || e.ctrlKey) || !from.el.isConnected) return;
        const ours = (e.key && e.key.startsWith('Arrow')) ||
            (window.TuiClickRules && window.TuiClickRules.opensContextMenu(e));
        const active = this.deepActiveElement();
        if (!ours || active === from.el || !this.shouldTrapArrows(active) || !(this.lastFocusAt >= from.at)) return;
        LOG.event('focus', { result: 'pulled-by-modifier', el: LOG.describe(from.el), focused: LOG.describe(active) });
        this.focusElement(from.el);
    }

    /**
     * SMART TARGETING: the focused element is often not the element that
     * does the work. A list row keeps the tabindex while the link inside it
     * carries the href, and clicking the row does nothing at all.
     * click-rules.js decides; _tui_activate is the element navigation was
     * aiming at when the browser bounced focus up to this container.
     */
    clickTargetOf(el) {
        const intended = (el._tui_activate && el._tui_activate.isConnected)
            ? el._tui_activate : null;
        if (!window.TuiClickRules) return { target: el, intended: intended };
        const target = window.TuiClickRules.resolveClickTarget(el, intended, (node) => {
            const style = getComputedStyle(node);
            if (style.pointerEvents === 'none' || style.visibility === 'hidden') return null;
            return node.getBoundingClientRect();
        }) || el;
        return { target: target, intended: intended };
    }

    simulateClick(el, clickCount = 1) {
        const { target, intended } = this.clickTargetOf(el);

        // At the middle of the element, where a mouse would press. Gmail's
        // menus drop a press on an item at the very point the menu was opened
        // from, and with every press at 0,0 the first one did nothing.
        const box = target.getBoundingClientRect();
        const options = {
            clientX: box.left + box.width / 2,
            clientY: box.top + box.height / 2,
            view: window,
            bubbles: true,
            cancelable: true,
            composed: true,  // Allow events to cross shadow DOM boundaries
            buttons: 1,
            detail: clickCount,
            pointerType: 'mouse'  // Explicitly mark as mouse event (not pen/touch)
        };

        // 1. A mouse is over the element before it presses. Some menus open
        // on that alone and ignore the click: Yahoo's More opens on hover,
        // and Enter on it did nothing. The second click of a pair is
        // already there.
        if (clickCount === 1) this.hoverOnto(target);

        // 2. Dispatch generic Down/Up events first (required for some UI frameworks)
        // Standard sequence: pointerdown -> mousedown -> pointerup -> mouseup -> click
        target.dispatchEvent(new PointerEvent('pointerdown', options));
        target.dispatchEvent(new MouseEvent('mousedown', options));
        target.dispatchEvent(new PointerEvent('pointerup', options));
        target.dispatchEvent(new MouseEvent('mouseup', options));

        // A mouse puts the second click of a pair, and the dblclick after it,
        // at the middle of the element.
        const r = clickCount === 2 ? target.getBoundingClientRect() : null;
        const pair = r ? { ...options, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 } : null;

        // 3. Perform the Click
        // Use native click() if available as it effectively triggers the 'click' event
        // AND handles default behaviors (like navigation for <a> tags).
        // Not for the second click of a pair: native click() always has
        // detail 0, and Drive opens a file only when that click says 2.
        const native = !pair && typeof target.click === 'function';
        LOG.event('click', {
            on: LOG.describe(target),
            from: target !== el ? LOG.describe(el) : undefined,
            why: target === el ? undefined
                : intended === target ? 'aimed-at'
                    : /^(IMG|VIDEO|CANVAS)$/.test(target.tagName) ? 'picture' : 'container-action',
            count: clickCount,
            dblclick: !!pair,
            via: native ? 'click()' : 'dispatchEvent'
        });
        if (pair) {
            target.dispatchEvent(new MouseEvent('click', pair));
        } else if (native) {
            target.click();
        } else {
            // Fallback for elements without .click() (e.g., SVG in some contexts)
            target.dispatchEvent(new MouseEvent('click', options));
        }

        // 4. The second click of a pair is followed by dblclick.
        if (pair) target.dispatchEvent(new MouseEvent('dblclick', pair));
    }

    /**
     * The events Chrome sends when the mouse comes onto an element, in its
     * order, at the element's middle: over bubbles, enter goes to the
     * element and each parent it is inside, outermost first. React's
     * onMouseEnter listens for the over; a plain listener on the menu's
     * container for its enter.
     */
    hoverOnto(target) {
        const r = target.getBoundingClientRect();
        const at = {
            view: window, bubbles: true, cancelable: true, composed: true,
            clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
            pointerType: 'mouse', isPrimary: true
        };
        const entered = [];
        for (let node = target; node && node !== document.body;) {
            if (node.nodeType === 1) entered.unshift(node);
            node = node.parentNode && node.parentNode.nodeType === 11 ? node.parentNode.host : node.parentNode;
        }
        const enter = { ...at, bubbles: false, cancelable: false };
        target.dispatchEvent(new PointerEvent('pointerover', at));
        for (const node of entered) node.dispatchEvent(new PointerEvent('pointerenter', enter));
        target.dispatchEvent(new MouseEvent('mouseover', at));
        for (const node of entered) node.dispatchEvent(new MouseEvent('mouseenter', enter));
    }

    /**
     * Shift+F10 or the menu key: right-clicks what is in the ring, where
     * Enter would click. A page with a menu of its own opens it and says so
     * by cancelling the contextmenu event; the key is then taken, so Chrome
     * opens no menu of its own as well. Otherwise the key goes on to Chrome,
     * which opens its own menu on what has focus. A page that heeds only
     * real events hears Chrome's then: Chrome sends one after the key
     * (button -1, which a page waiting for the right button passes over).
     */
    openContextMenu(e) {
        const el = this.lastActiveElement;
        // No ring: the key is the browser's, on whatever has focus.
        if (!this.isActiveMode || !el || !el.isConnected) return;

        // A frame the ring only marks: its page is not this one, and a menu
        // of this page's body is not what the user is looking at. Enter goes
        // in first, and the frame's own engine takes the key there.
        if (this.isTrapElement(el) && this.deepActiveElement() !== el) {
            e.preventDefault();
            e.stopImmediatePropagation();
            LOG.event('context-menu', { on: LOG.describe(el), by: 'none', why: 'frame' });
            return;
        }

        // A text box the ring stands on, not in, is right-clicked itself.
        const box = el._tui_input && el._tui_input.isConnected ? el._tui_input : null;
        const target = box || this.clickTargetOf(el).target;
        const point = window.TuiClickRules.menuPoint(target.getBoundingClientRect(), window.innerWidth, window.innerHeight);
        const down = {
            view: window, bubbles: true, cancelable: true, composed: true,
            button: 2, buttons: 2, clientX: point.x, clientY: point.y, pointerType: 'mouse'
        };
        const up = { ...down, buttons: 0 };

        // Watching from before the right-click: the menu the page opens
        // inside it is already there after.
        this.watchContextMenu(el);
        // The order Chrome gives a right-click on Windows. Some pages open
        // their menu on the right button's mousedown.
        target.dispatchEvent(new PointerEvent('pointerdown', down));
        target.dispatchEvent(new MouseEvent('mousedown', down));
        target.dispatchEvent(new PointerEvent('pointerup', up));
        target.dispatchEvent(new MouseEvent('mouseup', up));
        const byPage = !target.dispatchEvent(new MouseEvent('contextmenu', up));

        LOG.event('context-menu', {
            key: e.key,
            on: LOG.describe(target),
            from: target !== el ? LOG.describe(el) : undefined,
            by: byPage ? 'page' : 'browser'
        });
        if (byPage) {
            e.preventDefault();
            e.stopImmediatePropagation();
            return;
        }

        // Nothing of the page's to close.
        this.endContextMenu();
        // Chrome's menu goes to what has focus: the box, for Paste. Its menu
        // in a box is one to type with, so the box is gone into, as Enter does.
        if (box) {
            this.arrival = null;
            this.arrivedIn = null;
            box.focus();
        }
    }

    /**
     * After the page took a right-click, watches CLICK_EFFECT_MS for the
     * menu it opens: something of the page's added, shown or restyled. Only
     * then, or once focus has moved, is the next Escape the menu's (see
     * handleKeydown). A page that only blocks the right-click opens nothing,
     * and Escape there hands the keyboard over as anywhere. What was added
     * or shown, outside the element, is where the menu may be (see
     * stepIntoContextMenu).
     */
    watchContextMenu(from) {
        this.endContextMenu();
        const rules = window.TuiClickRules;
        const menu = { from: from, focus: this.deepActiveElement(), seen: false, shown: [], stop: null };
        const ours = (node) => node === this.spotlight || node === this.hint || this.isCue(node) ||
            node.id === 'tui-menu-container' || node.id === 'tui-help';
        // The menu comes first, in the page's handler; a feed loading in the
        // same moment adds far more, and each is searched on an arrow.
        const MAX_SHOWN = 50;
        const observer = new MutationObserver((records) => {
            for (const r of records) {
                if (menu.shown.length >= MAX_SHOWN) break;
                if (r.type === 'attributes') {
                    // The ring's element takes our scroll-margin (see scrollToReveal).
                    if (ours(r.target) || (r.target === from && r.attributeName === 'style')) continue;
                    menu.seen = true;
                    // A class on <body> that shows the menu holds the element too.
                    if (!this.composedContains(r.target, from)) menu.shown.push(r.target);
                } else {
                    for (const node of r.addedNodes) {
                        if (node.nodeType !== 1 || ours(node)) continue;
                        menu.seen = true;
                        menu.shown.push(node);
                    }
                }
            }
        });
        observer.observe(document.documentElement, {
            subtree: true, childList: true, attributes: true,
            attributeFilter: ['style', 'class', 'hidden', 'open', 'aria-expanded']
        });
        const timer = setTimeout(() => stop(), rules.CLICK_EFFECT_MS);
        const stop = () => {
            clearTimeout(timer);
            observer.disconnect();
        };
        menu.stop = stop;
        this.contextMenu = menu;
    }

    /**
     * ArrowDown or ArrowUp while a right-click menu that took no focus is
     * open, the ring still on what it was opened from: into the menu, to its
     * first stop or its last. The menu opens where the click was, in the
     * middle of the element, and lies over it, so no step from the element
     * finds it below or above. Of what the page added or showed, only the
     * stops of something by the element are the menu's: a carousel turning
     * at the same moment elsewhere is not. Their own boxes are measured, as
     * a menu put in a portal sits in a wrapper with no size.
     */
    stepIntoContextMenu(key) {
        const menu = this.contextMenu;
        if (!menu || !menu.shown.length || this.lastActiveElement !== menu.from) return false;
        if (key !== 'ArrowDown' && key !== 'ArrowUp') return false;
        const rules = window.TuiClickRules;
        this.refreshCandidates();
        const fromRect = menu.from.getBoundingClientRect();
        const kept = new Set();
        for (const node of menu.shown) {
            if (!node.isConnected) continue;
            const inside = this.candidates.filter(c => c !== menu.from && c.getClientRects().length &&
                this.composedContains(node, c));
            if (!inside.length) continue;
            const rects = inside.map(c => c.getBoundingClientRect());
            const box = {
                left: Math.min(...rects.map(r => r.left)), right: Math.max(...rects.map(r => r.right)),
                top: Math.min(...rects.map(r => r.top)), bottom: Math.max(...rects.map(r => r.bottom))
            };
            if (rules.rectGap(box, fromRect) <= rules.MENU_REACH_PX) inside.forEach(c => kept.add(c));
        }
        const stops = this.candidates.filter(c => kept.has(c));
        if (!stops.length) return false;
        const stop = key === 'ArrowDown' ? stops[0] : stops[stops.length - 1];
        LOG.event('context-menu-step', { key: key, to: LOG.describe(stop) });
        return this.focusElement(stop);
    }

    /**
     * What a step left or right from el can still scroll that way: the
     * nearest box around it, or the page's own scroller, or null at the edge.
     * Only what el moves with: a fixed bar stays where it is as the page
     * scrolls, and so does a column stuck to a side. Not a page that hides
     * what is past its side, where closed drawers are parked, nor the page
     * behind what covers it. A few pixels too wide is no room: many pages
     * are, by accident.
     */
    acrossScroller(el, key) {
        const ROOM = 20;
        const hasRoom = (node, style) => {
            const most = node.scrollWidth - node.clientWidth;
            // Laid out from the right, scrollLeft runs from -most to 0.
            const reversed = node.scrollLeft < 0 ||
                (style.direction === 'rtl') !== (/flex/.test(style.display) && style.flexDirection === 'row-reverse');
            const at = reversed ? node.scrollLeft + most : node.scrollLeft;
            return (key === 'ArrowRight' ? most - at : at) >= ROOM;
        };
        const root = document.documentElement;
        const rootStyle = getComputedStyle(root);
        // <body> scrolls as a box of its own only when <html> has an overflow.
        const last = rootStyle.overflowX === 'visible' ? document.body : root;
        let stuck = false;
        for (let node = el; node && node !== last && node !== root; node = this.composedParent(node)) {
            if (node.nodeType !== 1) continue;
            const style = getComputedStyle(node);
            if (style.overflowX !== 'visible' && node !== el) {
                if (!stuck && node.clientWidth && /auto|scroll|overlay/.test(style.overflowX) && hasRoom(node, style)) return node;
                stuck = false;
            }
            if (style.position === 'fixed') return null;
            if (style.position === 'sticky' && (style.left !== 'auto' || style.right !== 'auto')) stuck = true;
        }
        const bodyStyle = document.body ? getComputedStyle(document.body) : rootStyle;
        if (stuck || [rootStyle, bodyStyle].some(st => /hidden|clip/.test(st.overflowX)) || this.isOverCoveredPage(el)) return null;
        // The window takes its direction from <body>.
        const page = document.scrollingElement || root;
        return hasRoom(page, { direction: bodyStyle.direction, display: 'block' }) ? page : null;
    }

    /**
     * The left and right edges of what shows of the box el scrolls sideways
     * in, or of the window.
     */
    visibleSpan(el) {
        for (let node = el && this.composedParent(el); node && node !== document.body && node !== document.documentElement; node = this.composedParent(node)) {
            if (node.nodeType !== 1) continue;
            const style = getComputedStyle(node);
            if (node.scrollWidth > node.clientWidth + 1 && /auto|scroll|overlay/.test(style.overflowX)) {
                const box = node.getBoundingClientRect();
                return { left: Math.max(0, box.left), right: Math.min(window.innerWidth, box.right) };
            }
            if (style.position === 'fixed') break;
        }
        return { left: 0, right: window.innerWidth };
    }

    /** The open menu, list or dialog that el is in, or null. */
    popupAround(el) {
        if (!el || el === document.body) return null;
        const menu = this.openMenuAt(el);
        if (menu) return menu;
        const popup = 'dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';
        const found = this.composedClosest(el, popup);
        if (found) return found;
        try {
            return this.composedClosest(el, ':popover-open') || null;
        } catch (e) {
            return null; // :popover-open unsupported
        }
    }

    /** Forgets the right-click menu: Escape is the handover's again. */
    endContextMenu() {
        const menu = this.contextMenu;
        this.contextMenu = null;
        if (menu) menu.stop();
    }

    /**
     * Escape after a right-click menu opened, or Enter on one of its items.
     * The page closes its menu as it hears the key, after this. When that
     * took the ring's element away and left focus nowhere, the ring goes
     * back to what the menu was opened from, where a mouse user is left
     * too. An item that opened something, a dialog to rename in, keeps
     * focus there.
     */
    closeContextMenu(key) {
        const menu = this.contextMenu;
        this.endContextMenu();
        LOG.event('context-menu-close', { key: key, from: LOG.describe(menu.from) });
        const shown = (el) => !!el && el.isConnected && el !== document.body && el.getClientRects().length > 0;
        // A page may close its menu a moment later than the key: React does.
        setTimeout(() => {
            const at = this.lastActiveElement;
            if (!this.isEnabled || !menu.from.isConnected || at === menu.from || shown(at)) return;
            const focus = this.deepActiveElement();
            if (shown(focus) && focus !== menu.from) return;
            this.focusElement(menu.from);
        }, 100);
    }

    /**
     * After Enter clicked el, waits CLICK_EFFECT_MS for a sign that the click
     * did something: the page navigated or was left, focus moved, el went
     * away, a dialog or menu came up, or something opened, expanded or
     * toggled. With none, the hint says that Enter twice is a double-click.
     * Only for elements that may want one (see mayWantDoubleClick); a row
     * that only got selected counts as nothing.
     */
    watchClickEffect(el) {
        const rules = window.TuiClickRules;
        if (!rules || !rules.mayWantDoubleClick(el) || !document.body) return;
        this.endClickWatch();

        const href = location.href;
        const ours = (node) => node === this.spotlight || node === this.hint ||
            node.id === 'tui-menu-container' || node.id === 'tui-help';
        const overlayInside = (node) => rules.isOverlay(node) || (!!node.querySelector && !!node.querySelector(
            'dialog, [popover], [aria-modal="true"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'));
        const observer = new MutationObserver((records) => {
            const acted = records.some(r => r.type === 'attributes'
                ? !ours(r.target)
                : Array.from(r.addedNodes).some(n => n.nodeType === 1 && !ours(n) && overlayInside(n)));
            if (acted) this.endClickWatch();
        });
        observer.observe(document.body, {
            subtree: true, childList: true, attributes: true, attributeFilter: rules.EFFECT_ATTRIBUTES
        });

        // Leaving the page, or a new tab taking the window, ends it too.
        const left = () => this.endClickWatch();
        const nav = window.navigation;
        window.addEventListener('pagehide', left);
        window.addEventListener('blur', left);
        if (nav) nav.addEventListener('navigate', left);

        const timer = setTimeout(() => {
            const moved = location.href !== href || document.hidden || !el.isConnected ||
                this.deepActiveElement() !== el || this.lastActiveElement !== el;
            this.endClickWatch();
            LOG.event('click-effect', { seen: moved, hint: !moved });
            if (!moved) this.showDoubleClickHint(el);
        }, rules.CLICK_EFFECT_MS);

        this.clickWatch = () => {
            clearTimeout(timer);
            observer.disconnect();
            window.removeEventListener('pagehide', left);
            window.removeEventListener('blur', left);
            if (nav) nav.removeEventListener('navigate', left);
        };
    }

    endClickWatch() {
        const stop = this.clickWatch;
        this.clickWatch = null;
        if (stop) stop();
    }

    /** Enter twice as a picture: the key pressing down twice, and x2. */
    showDoubleClickHint(el) {
        const rect = this.rectOf(el);
        if (rect.width === 0 && rect.height === 0) return;
        this.showKeyHint(rect, 'Press Enter twice to double-click', [['Enter \u21B5']], '\u00D72', true);
    }

    /**
     * A note beside rect, under it or above when there is no room below: key
     * caps, then a mark such as x2. A picture rather than a sentence, so
     * there is nothing to read; label keeps the words for screen readers.
     * The mark is text or an element.
     * keys is a list of chords, each a list of keys drawn joined.
     */
    showKeyHint(rect, label, keys, mark, press = false) {
        this.hideHint();
        if (!document.body) return;

        const hint = document.createElement('div');
        hint.id = 'tui-hint';
        hint.setAttribute('role', 'status');
        hint.setAttribute('aria-label', label);
        keys.forEach(chord => hint.appendChild(this.keyChord(chord, press)));
        if (mark) {
            const tail = document.createElement('span');
            tail.className = 'tui-hint-mark';
            tail.setAttribute('aria-hidden', 'true');
            tail.append(mark);
            hint.appendChild(tail);
        }
        document.body.appendChild(hint);
        this.hint = hint;

        const gap = 6;
        const below = rect.bottom + gap + hint.offsetHeight <= window.innerHeight;
        const top = below ? rect.bottom + gap : rect.top - gap - hint.offsetHeight;
        const left = Math.max(gap, Math.min(rect.left, window.innerWidth - hint.offsetWidth - gap));
        const origin = this.ringOrigin(hint);
        hint.style.top = `${Math.max(gap, top) + (window.scrollY || 0) - origin.top}px`;
        hint.style.left = `${left + (window.scrollX || 0) - origin.left}px`;
        requestAnimationFrame(() => hint.classList.add('tui-hint-visible'));

        this.hintTimer = setTimeout(() => this.hideHint(), 3000);
    }

    /** Key caps side by side, as a chord such as Ctrl C is drawn. */
    keyChord(keys, press = false) {
        const chord = document.createElement('span');
        chord.className = 'tui-hint-chord';
        chord.setAttribute('aria-hidden', 'true');
        keys.forEach(name => {
            const key = document.createElement('span');
            key.className = press ? 'tui-hint-key tui-hint-press' : 'tui-hint-key';
            key.textContent = name;
            chord.appendChild(key);
        });
        return chord;
    }

    hideHint() {
        clearTimeout(this.hintTimer);
        if (this.hint) this.hint.remove();
        this.hint = null;
    }

    /*
     * TEXT MODE (see text-rules.js)
     *
     * The arrows move a caret through the page's text rather than the ring
     * between controls. The selection is the page's own, made with
     * Selection.modify, so Ctrl+C and everything else that works on a
     * selection works on it too.
     */
    enterTextMode(e) {
        const rules = window.TuiTextRules;
        const sel = window.getSelection();
        if (!rules || !sel || !document.body) return;
        this.endClickWatch();
        this.hideHint();

        const start = this.textStartPoint();
        if (start) {
            try {
                sel.collapse(start.node, start.offset);
            } catch (err) {
                sel.removeAllRanges();
            }
        }
        if (!start || !sel.rangeCount) {
            // Nothing on screen can be selected (a page of pictures, or text
            // marked user-select: none).
            const at = this.lastActiveElement && this.lastActiveElement.isConnected
                ? this.rectOf(this.lastActiveElement)
                : { left: 16, top: 16, right: 16, bottom: 16, width: 0, height: 0 };
            LOG.event('text-mode', { on: false, why: 'no-text-here' });
            this.showKeyHint(at, 'There is no text here to select', [['\u21E7', '\u2190\u2192']], '\u2715');
            return;
        }

        this.textMode = { marking: false };
        LOG.event('text-mode', { on: true, from: e ? 'shift-arrow' : 'menu' });
        this.isActiveMode = true;
        this.userHasActed = true;
        if (this.spotlight) this.spotlight.style.display = 'none';
        this.onTextCopy = () => this.showCopied();
        document.addEventListener('copy', this.onTextCopy, true);
        this.showTextBadge();

        // The Shift+arrow that started it counts: it selects its first step.
        const action = e ? rules.textAction(e, false) : null;
        if (action && action.type === 'move') {
            this.moveCaret(action);
        } else {
            this.updateCaret(true);
        }
    }

    /** Leaves text mode; ringBack puts the ring on the control nearest the caret. */
    exitTextMode(ringBack) {
        if (!this.textMode) return;
        const sel = window.getSelection();
        const at = sel && sel.rangeCount ? this.caretRect(sel.focusNode, sel.focusOffset) : null;

        this.textMode = null;
        LOG.event('text-mode', { on: false, ringBack: !!ringBack });
        document.removeEventListener('copy', this.onTextCopy, true);
        this.onTextCopy = null;
        if (this.caret) this.caret.remove();
        this.caret = null;
        if (this.textBadge) this.textBadge.remove();
        this.textBadge = null;
        this.hideHint();
        if (sel) sel.removeAllRanges();

        if (ringBack) this.ringNear(at);
    }

    handleTextKey(e) {
        this.hideHint();
        const action = window.TuiTextRules.textAction(e, this.textMode.marking);
        // Not ours: the page has it. Ctrl+C copies the selection that way.
        if (!action) return;
        // Tab moves focus, and the ring should follow it rather than a caret
        // stay behind; the page still gets the key.
        if (action.type === 'leave') {
            this.exitTextMode(false);
            return;
        }

        e.preventDefault();
        e.stopImmediatePropagation();
        if (action.type === 'exit') {
            this.exitTextMode(true);
        } else if (action.type === 'mark') {
            this.markText();
        } else {
            this.moveCaret(action);
        }
    }

    moveCaret(action) {
        const sel = window.getSelection();
        if (!sel || !sel.rangeCount) {
            this.exitTextMode(true);
            return;
        }
        sel.modify(action.alter, action.direction, action.granularity);
        this.updateCaret(true);
    }

    /**
     * Enter: with something selected, copies it and lets go of the anchor.
     * With nothing selected, drops an anchor, so the plain arrows select
     * from here as if Shift were held; Enter again without having moved
     * picks it up.
     */
    markText() {
        const sel = window.getSelection();
        if (!sel || !sel.rangeCount) return;
        // What was selected is never logged, only that it was copied.
        if (!sel.isCollapsed) {
            this.textMode.marking = false;
            LOG.event('text-copy', {});
            this.copySelection(sel);
        } else {
            this.textMode.marking = !this.textMode.marking;
            LOG.event('text-anchor', { set: this.textMode.marking });
        }
        this.updateTextBadge();
        this.updateCaret();
    }

    copySelection(sel) {
        // execCommand runs inside the key press, which is what lets a page
        // copy, and fires the copy event that shows the tick (onTextCopy).
        let copied = false;
        try {
            copied = document.execCommand('copy');
        } catch (err) {
            copied = false;
        }
        if (!copied && navigator.clipboard) {
            navigator.clipboard.writeText(sel.toString()).then(() => this.showCopied(), () => {});
        }
    }

    showCopied() {
        const sel = window.getSelection();
        const at = sel && sel.rangeCount ? this.caretRect(sel.focusNode, sel.focusOffset) : null;
        if (!at) return;
        this.showKeyHint(at, 'Copied', [['Ctrl', 'C']], '\u2713');
    }

    /**
     * Where the caret starts: the first text under the ring, otherwise the
     * first text on screen from the ring's top down (from the top of the
     * window when there is no ring).
     */
    textStartPoint() {
        const rules = window.TuiTextRules;
        const ring = this.lastActiveElement && this.lastActiveElement.isConnected &&
            this.lastActiveElement !== document.body ? this.lastActiveElement : null;
        const point = (node) => node ? { node, offset: rules.firstCharOffset(node) } : null;

        if (ring) {
            const inside = this.firstText(ring, () => true);
            if (inside) return point(inside);
        }
        const top = ring ? Math.max(0, this.rectOf(ring).top) : 0;
        const onScreen = (r) =>
            r.bottom > top && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;
        // With no ring, the page's main content rather than whatever is first
        // on screen: on Wikipedia that was the search button, and the caret
        // then went down the contents sidebar, which comes first in the page.
        const main = !ring && document.querySelector('main, [role="main"]');
        const inMain = main ? this.firstText(main, onScreen) : null;
        return point(inMain || this.firstText(document.body, onScreen));
    }

    /** The first text node under root that can be selected, is drawn, and whose box passes where. */
    firstText(root, where) {
        const rules = window.TuiTextRules;
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        const MAX_NODES = 20000;
        for (let i = 0, node = walker.nextNode(); node && i < MAX_NODES; i++, node = walker.nextNode()) {
            if (!rules.isReadableText(node)) continue;
            const style = window.getComputedStyle(node.parentElement);
            if (style.userSelect === 'none' || style.visibility === 'hidden') continue;
            range.selectNodeContents(node);
            const rect = range.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0 && where(rect)) return node;
        }
        return null;
    }

    /**
     * The box of a caret at (node, offset), in the window. A collapsed range
     * often has no box at the edge of a line, so the character beside it is
     * measured instead.
     */
    caretRect(node, offset) {
        if (!node) return null;
        const range = document.createRange();
        const box = (r, x) => ({ left: x, right: x, top: r.top, bottom: r.bottom, width: 0, height: r.height });
        try {
            range.setStart(node, offset);
            range.collapse(true);
            const own = range.getClientRects()[0];
            if (own && own.height > 0) return box(own, own.left);

            if (node.nodeType === Node.TEXT_NODE) {
                const length = node.nodeValue.length;
                if (offset < length) {
                    range.setEnd(node, offset + 1);
                    const next = range.getClientRects()[0];
                    if (next && next.height > 0) return box(next, next.left);
                }
                if (offset > 0) {
                    range.setStart(node, offset - 1);
                    range.setEnd(node, offset);
                    const prev = range.getClientRects()[0];
                    if (prev && prev.height > 0) return box(prev, prev.right);
                }
            } else if (node.getBoundingClientRect) {
                const r = node.getBoundingClientRect();
                if (r.height > 0) return box(r, r.left);
            }
        } catch (err) {
            return null;
        }
        return null;
    }

    /** Draws the caret where the selection's moving end is; scroll brings it into view. */
    updateCaret(scroll = false) {
        const sel = window.getSelection();
        if (!this.textMode || !sel || !sel.rangeCount) {
            if (this.caret) this.caret.style.display = 'none';
            return;
        }

        let rect = this.caretRect(sel.focusNode, sel.focusOffset);
        const outOfView = (r) => r.top < 0 || r.bottom > window.innerHeight;
        if (scroll && rect && outOfView(rect)) {
            // Its own box first, in case it scrolls inside one; then the page.
            const holder = sel.focusNode.nodeType === Node.ELEMENT_NODE ? sel.focusNode : sel.focusNode.parentElement;
            if (holder) holder.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            rect = this.caretRect(sel.focusNode, sel.focusOffset);
            if (rect && outOfView(rect)) {
                window.scrollBy(0, rect.top - window.innerHeight / 2);
                rect = this.caretRect(sel.focusNode, sel.focusOffset);
            }
        }

        if (!this.caret || !this.caret.isConnected) {
            this.caret = document.createElement('div');
            this.caret.id = 'tui-caret';
            document.body.appendChild(this.caret);
        }
        if (!rect) {
            this.caret.style.display = 'none';
            return;
        }
        const color = this.spotlight && this.spotlight.style.getPropertyValue('--tui-ring');
        if (color) this.caret.style.setProperty('--tui-ring', color);
        this.caret.classList.toggle('tui-caret-marking', this.textMode.marking);
        const origin = this.ringOrigin(this.caret);
        this.caret.style.left = `${rect.left + (window.scrollX || 0) - 1 - origin.left}px`;
        this.caret.style.top = `${rect.top + (window.scrollY || 0) - origin.top}px`;
        this.caret.style.height = `${rect.height}px`;
        this.caret.style.display = 'block';
    }

    /** The mode's sign in the corner, which is also its key list, drawn as keys. */
    showTextBadge() {
        if (!this.textBadge || !this.textBadge.isConnected) {
            this.textBadge = document.createElement('div');
            this.textBadge.id = 'tui-text-badge';
            this.textBadge.setAttribute('role', 'status');
            document.body.appendChild(this.textBadge);
        }
        this.updateTextBadge();
    }

    updateTextBadge() {
        const badge = this.textBadge;
        if (!badge || !this.textMode) return;
        const marking = this.textMode.marking;
        badge.textContent = '';
        badge.classList.toggle('tui-text-marking', marking);
        badge.setAttribute('aria-label', marking
            ? 'Text mode, selecting: arrows select, Enter copies, Escape leaves'
            : 'Text mode: Shift and arrows select, Enter starts selecting, Ctrl C copies, Escape leaves');

        const title = document.createElement('span');
        title.className = 'tui-text-title';
        title.setAttribute('aria-hidden', 'true');
        title.textContent = marking ? '\u25CF TEXT' : 'TEXT';
        badge.appendChild(title);

        const item = (keys, what) => {
            const group = document.createElement('span');
            group.className = 'tui-text-item';
            group.appendChild(this.keyChord(keys));
            const label = document.createElement('span');
            label.setAttribute('aria-hidden', 'true');
            label.textContent = what;
            group.appendChild(label);
            badge.appendChild(group);
        };
        if (marking) {
            item(['\u2190\u2191\u2193\u2192'], 'select');
            item(['Enter \u21B5'], 'copy');
        } else {
            item(['\u21E7', '\u2190\u2192'], 'select');
            item(['Enter \u21B5'], 'mark');
            item(['Ctrl', 'C'], 'copy');
        }
        item(['Esc'], 'exit');
    }

    /** Back from text mode: the ring goes on the control on screen nearest to where the caret was. */
    ringNear(at) {
        this.candidatesDirty = true;
        this.refreshCandidates();
        let target = null;
        if (at) {
            let best = Infinity;
            this.candidates.forEach(c => {
                const r = this.rectOf(c);
                if (window.TuiViewRules && !window.TuiViewRules.onScreen(r)) return;
                const dx = Math.max(r.left - at.left, 0, at.left - r.right);
                const dy = Math.max(r.top - at.bottom, 0, at.top - r.bottom);
                const d = dx * dx + dy * dy;
                if (d < best) {
                    best = d;
                    target = c;
                }
            });
        }
        if (!target && this.lastActiveElement && this.lastActiveElement.isConnected) {
            target = this.lastActiveElement;
        }
        this.isActiveMode = true;
        if (target) this.focusElement(target);
    }

    handleInteraction(e) {
        // Sync internal state with system focus on user interactions
        if (!this.isEnabled) return;

        // Disable "Active Mode" on mouse interaction so the green ring doesn't annoy mouse users
        // Only a real mouse. Enter clicks through simulateClick, whose events
        // are untrusted, and picking a radio with Enter hid the ring it was
        // pressed from.
        if ((e.type === 'mousedown' || e.type === 'click') && e.isTrusted) {
            // The mouse selects for itself; a caret left behind would only
            // fight it.
            this.exitTextMode(false);
            // Nor is the list of places left open (its own clicks stay in it).
            if (this.places) this.places.close();
            // A click closes a right-click menu, or is in it.
            this.endContextMenu();
            this.isActiveMode = false;
            this.userHasActed = true;   // the focus is theirs now, see isInEdgeBar
            // Immediate update to hide the ring
            if (this.lastActiveElement) this.highlight(this.lastActiveElement);
        }

        // Use the monitor to catch immediate or slightly delayed focus changes
        this.monitorFocusChange(500);
    }

    stopFocusMonitor() {
        if (this.focusMonitorInterval) {
            clearInterval(this.focusMonitorInterval);
            this.focusMonitorInterval = null;
        }
    }

    monitorFocusChange(duration = 500) {
        this.stopFocusMonitor(); // Reset existing to prevent overlap

        let elapsed = 0;
        const interval = 50;

        this.focusMonitorInterval = setInterval(() => {
            elapsed += interval;
            if (elapsed >= duration) {
                this.stopFocusMonitor();
                return;
            }

            const active = this.deepActiveElement();
            // The page's video took focus from the ring by itself: the ring
            // stays (see videoFocusIn).
            if (active && active === this.videoStole) return;
            // Check if focus has moved to a new meaningful element
            // A label that stands in for its own tiny control (see the label
            // redirect in focusElement) is where the ring belongs.
            // So is a menu's item while the menu's button has focus.
            const standIn = !!this.heldItem() || (this.lastActiveElement && this.lastActiveElement.control === active);
            if (active && active !== this.lastActiveElement && active !== document.body && !standIn) {
                // Ignore large layout wrappers that just confuse the user (e.g. WhatsApp Web background)
                if (this.isLayoutWrapper(active)) {
                    return;
                }

                // The page took focus back to a box around the ring's
                // element, one holding other stops too: the ring stays on
                // the element, and Enter still clicks it. On Jira, ArrowUp
                // reached an issue dialog's "Key details" heading, the page
                // moved focus to the dialog's whole scrolling column, and the
                // ring went round the column. A box around this one element
                // alone is its wrapper, which focusElement rings instead.
                // So is the wrapper round a text box, which Escape gives
                // focus back to, with the box's label beside it.
                const ring = this.lastActiveElement;
                if (this.isActiveMode && ring && ring.isConnected && ring !== active && !active._tui_input &&
                    this.composedContains(active, ring) &&
                    this.stopsInside(active).some(c => c !== ring && !this.composedContains(ring, c) && !this.composedContains(c, ring))) {
                    active._tui_activate = ring;
                    LOG.event('focus', { result: 'kept-inside', el: LOG.describe(ring), focused: LOG.describe(active) });
                    this.stopFocusMonitor();
                    return;
                }

                // Focus went into a frame, which draws its own ring: one
                // round the whole frame out here shows nothing of where it
                // is. On Jira, closing an issue dialog gave focus back to the
                // board's frame, and the ring went round all of it.
                if (this.isTrapElement(active)) {
                    this.lastActiveElement = active;
                    this.isActiveMode = false;
                    if (this.spotlight) this.spotlight.style.display = 'none';
                    LOG.event('focus', { result: 'into-frame', el: LOG.describe(active) });
                    this.stopFocusMonitor();
                    return;
                }

                // An aim left from a bounce long ago is not this focus's.
                active._tui_activate = null;
                this.lastActiveElement = active;
                this.highlight(active);
                // Once found, we can stop polling to save resources
                this.stopFocusMonitor();
            }
        }, interval);
    }

    /**
     * Main Navigation Logic
     */
    navigate(key, mode) {
        if (this.isNavigating) return;
        this.isNavigating = true;

        // ENABLE Active Mode: The user clearly wants to use the plugin now.
        // This will allow highlight() to actually render the green ring.
        // Before any click or arrow, focus is wherever the page put it.
        const firstPress = !this.userHasActed;
        this.userHasActed = true;
        this.isActiveMode = true;
        this.videoFresh = false;
        this.videoStole = null;
        this.videoMode = 'out';

        LOG.event('navigate', {
            key: key,
            mode: mode,
            from: LOG.describe(this.lastActiveElement || this.deepActiveElement()),
            firstPress: firstPress || undefined
        });

        // What refused focus is skipped for the rest of this press only. A
        // button refuses while it is disabled, and a form's Deploy button,
        // disabled for a moment, was never reached again once enabled.
        this.failedFocusElements.clear();
        this.pressedIntoDialog = false;

        try {
            this.stepUntilFocused(key, mode, firstPress);
        } catch (err) {
            // Into the report, then on to the console as before.
            LOG.error('navigate', err);
            throw err;
        } finally {
            // Reset lock, even when a step threw: a lock left on stops every arrow.
            requestAnimationFrame(() => this.isNavigating = false);
        }
    }

    /** navigate()'s search: the best candidate that way, retried when focus refuses it. */
    stepUntilFocused(key, mode, firstPress) {
        // AUTO-RETRY LOOP
        // If focus fails (phantom element), we try again immediately with the next best candidate.
        // Limit to 5 attempts to prevent infinite loops or performance issues.
        let attempts = 0;
        const maxAttempts = 5;
        let success = false;
        // A step that just left a frame starts from where its ring was (handleFrameExit).
        const exitOrigin = this.frameExitOrigin;
        this.frameExitOrigin = null;

        while (attempts < maxAttempts && !success) {
            attempts++;
            if (attempts > 1) LOG.event('retry', { attempt: attempts });

            // 1. Discovery
            // Only strictly needed on first attempt or if we want to be very safe,
            // but refreshing candidates is relatively cheap if dirty flag is managed.
            this.refreshCandidates();

            // 2. Current Position - PREFER internal tracking
            this.heldItem();   // back to its button, if its menu closed
            let current = this.lastActiveElement;
            if (!current || !current.isConnected) {
                current = this.deepActiveElement();
            }

            // Clear stale wrapper state if the wrapper is no longer focused.
            // This handles popup close/reopen: _tui_input persists on the DOM node,
            // causing SELECT to be wrongly excluded on the next navigation.
            if (current && current._tui_input && current !== this.deepActiveElement()) {
                current._tui_input = null;
                current = this.deepActiveElement();
            }

            let currentRect = null;
            if (exitOrigin && exitOrigin.el === current) {
                currentRect = exitOrigin.rect;
            } else if (current && current !== document.body && !this.isLayoutWrapper(current) &&
                !(firstPress && (this.isInEdgeBar(current) || this.isOutOfSight(current)))) {
                // A wrapper that took focus for its text box is stepped from
                // where the ring is drawn: round the box, not the wrapper.
                // GitHub's clone URL shares its wrapper with a copy button,
                // and ArrowRight from the box went past the button, which
                // lay inside the wrapper's edge.
                const box = current._tui_input;
                const from = box && box.isConnected && this.composedContains(current, box) ? box : current;
                currentRect = this.shownRect(from) || this.rectOf(from);
            }

            // The element under the ring was hidden or removed since it got
            // there. Start from where it was drawn rather than from the corner
            // of the page, or from the top as if nothing had been focused.
            const place = this.lastRingPlace;
            const emptyRect = !currentRect || (currentRect.width === 0 && currentRect.height === 0);
            if (place && emptyRect && !firstPress &&
                (!place.el.isConnected || place.el === current || current === document.body)) {
                const left = place.left - (window.scrollX || 0);
                const top = place.top - (window.scrollY || 0);
                currentRect = { left, top, right: left + place.width, bottom: top + place.height, width: place.width, height: place.height };
            } else if (emptyRect) {
                // Focus on something with no size, and no ring drawn there
                // before, is nowhere to start from. The LA Times focuses an
                // empty "Legal Terms" dialog at the foot of the page as it
                // loads, and every ArrowDown looked below the page's end.
                currentRect = null;
            }

            // The ring's element was scrolled out of the window, above it for
            // ArrowDown or below it for ArrowUp: the step carries on from the
            // window's edge, from what the user can see. On Cloudflare, after
            // a few presses scrolled past its hero, ArrowDown went from the
            // hero's button, 300px above the window, to a link of the header
            // that had slid out of sight, and the page jumped back up.
            // In a box that scrolls on its own, the edge is the box's: Gmail
            // scrolls an open message inside the page, not the page itself.
            // A bar pinned over the window's edge hides what is under it,
            // so the edge is the bar's: on Zendesk, ArrowDown from a button
            // scrolled up behind the pinned header went to the header's
            // menu, as if that were below it.
            if (currentRect && mode !== 'extreme') {
                const view = this.visibleBand(current);
                if (current && current !== document.body) {
                    const covered = this.coveredEdges(current);
                    view.top = Math.max(view.top, covered.top);
                    view.bottom = Math.min(view.bottom, window.innerHeight - covered.bottom);
                }
                const edge = key === 'ArrowDown' && currentRect.bottom <= view.top ? view.top
                    : key === 'ArrowUp' && currentRect.top >= view.bottom ? view.bottom : null;
                if (edge !== null) {
                    currentRect = { left: currentRect.left, right: currentRect.right, width: currentRect.width,
                        top: edge - 1, bottom: edge, height: 1 };
                }
                // The same to the side. ArrowRight scrolls a carousel on with
                // the ring's card in it, and measured from the card, out of
                // sight at the left, the next press went to the button before
                // the carousel, not to the card that had come into view.
                if (key === 'ArrowRight' || key === 'ArrowLeft') {
                    const span = this.visibleSpan(current);
                    const side = key === 'ArrowRight' && currentRect.right <= span.left ? span.left
                        : key === 'ArrowLeft' && currentRect.left >= span.right ? span.right : null;
                    if (side !== null) {
                        currentRect = { top: currentRect.top, bottom: currentRect.bottom, height: currentRect.height,
                            left: side - 1, right: side, width: 1 };
                    }
                }
            }

            // 3. Find Best Candidate
            // Note: findBestCandidate automatically filters out elements in this.failedFocusElements
            // A wrapper that took focus for the element stepped to is that
            // step's too (Microsoft's chat box focuses the div around it).
            // Not the body, which focus falls back to when the page removes
            // the ring's element (Walmart re-renders a carousel's links):
            // the step goes on from where the ring was, not from the top.
            const placed = current && current !== document.body && !emptyRect &&
                (!this.steppedTo || !this.composedContains(current, this.steppedTo));
            // Ctrl+ArrowDown into the ring's item, Ctrl+ArrowUp out of it;
            // with nowhere to go they are plain arrows.
            let direct = null;
            if (mode === 'in' || mode === 'out') {
                const from = current && current !== document.body ? current : null;
                direct = from && (mode === 'in' ? this.stopInside(from) : this.stopAround(from));
                if (direct) LOG.event('inside', { move: mode, to: LOG.describe(direct) });
                else mode = undefined;
            }
            let target = direct || (mode !== 'extreme' && placed ? this.firstInside(current) : null);
            if (target) this.lastRanking = undefined;
            else target = this.findBestCandidate(currentRect, key, current, mode);
            let leftBar = false;
            if (!target && mode !== 'extreme') {
                const below = this.belowBottomBar(current, currentRect, key);
                if (below) {
                    this.leavingBar = below.bar;
                    // The page's next item is often past the usual reach,
                    // since the bar sits at the bottom edge of the window.
                    try { target = this.withWiderReach(() => this.findBestCandidate(below.rect, key, current, mode)); }
                    finally { this.leavingBar = null; }
                    if (target) { currentRect = below.rect; leftBar = true; this.leftBar = below.bar; }
                }
            }
            let ranking = this.lastRanking;
            let widened;
            // Already searched as wide as it goes, and without the bar.
            if (target && !direct && mode !== 'extreme' && !leftBar && this.leavesColumnUnseen(currentRect, target, key)) {
                const wider = this.withWiderReach(() => this.findBestCandidate(currentRect, key, current, mode));
                widened = !!wider && (this.besideOrBefore(this.rectOf(wider), this.rectOf(target), key) ||
                              this.sharesColumn(current, wider, target));
                if (widened) {
                    target = wider;
                    ranking = this.lastRanking;
                }
            }
            LOG.event('candidates', { count: this.candidates.length, widened: widened, top: ranking });

            // Up or down out of a box that scrolls on its own, while it can
            // still scroll that way, stays in the box: its next item that
            // way, or else the box scrolls, since what lies further on in it
            // is not in reach yet. In Gmail, ArrowDown from a message's first
            // link went to the folders on the left, and the rest of the
            // message could not be read. A bar pinned inside the box, such as
            // the message's Reply bar, waits for the box's end too.
            // Only when the ring's element scrolls with the box: from a menu
            // pinned inside it, the box's scrolling moves nothing the ring is
            // in. On Jira the issue's "..." menu lies in the side panel, and
            // ArrowDown from its first item was kept to the panel's buttons
            // behind it, which the open menu would not let take focus.
            let scrollBox = null;
            if (target && !direct && mode !== 'extreme' && current && current !== document.body &&
                (key === 'ArrowDown' || key === 'ArrowUp')) {
                const box = this.scrollBoxOf(current, key);
                // Not for the menu the ring's element opened, which lies outside
                // the box, against it (see adjoinsRing).
                if (box && this.inScrollBox(box, current) &&
                    !this.inScrollBox(box, target) && !this.adjoinsRing(target, currentRect)) {
                    this.keepInside = box;
                    try { target = this.findBestCandidate(currentRect, key, current, mode); }
                    finally { this.keepInside = null; }
                    if (target) ranking = this.lastRanking;
                    else scrollBox = box;
                }
            }

            // Nothing that way, and the ring was left on the page behind a
            // modal dialog, under what covers it: the arrow goes into the
            // dialog, at its start, rather than scrolling the page behind.
            // On Jira, Enter on "2 branches" in the side panel opens the
            // Development dialog and leaves the ring on the link, low on the
            // right, with the whole dialog above it: ArrowDown found nothing
            // below but the panel behind, and scrolled it.
            if (!target && mode !== 'extreme') {
                const dialog = this.modalOver(current);
                target = dialog && this.firstInside(dialog);
                if (target) {
                    scrollBox = null;
                    LOG.event('inside', { move: 'dialog', to: LOG.describe(target) });
                }
            }

            // Left or right with nothing that way by the usual rules: the ring
            // stays only at the edge. What scrolls that way scrolls first;
            // then the nearest thing in sight that way is it, though it is
            // almost straight up or down. On GitHub's list of issues,
            // ArrowRight from the last button of a row did nothing at all,
            // with the page's menu further right. Not in a frame, whose edge
            // leads out to the page around it (see leaveFrame). In an open
            // menu or a dialog the edge is its own: out of it, a menu that
            // closes as it loses focus would be lost for a stray press.
            let across = null;
            if (!target && mode !== 'extreme' && currentRect && (key === 'ArrowLeft' || key === 'ArrowRight')) {
                const popup = this.popupAround(current);
                across = this.acrossScroller(current, key);
                if (across && popup && !this.composedContains(popup, across)) across = null;
                if (!across && (popup || !this.isSubframe)) {
                    this.anyRow = true;
                    this.keepInside = popup;
                    try { target = this.findBestCandidate(currentRect, key, current, mode); }
                    finally { this.anyRow = false; this.keepInside = null; }
                    if (target) LOG.event('any-row', { top: this.lastRanking });
                }
            }

            // 4. Action
            if (target) {
                // Try to focus. access result to see if we should stop or retry.
                // Out to an item bigger than the window, the page stays where it is.
                this.keepView = !!direct && mode === 'out';
                let focusResult;
                try { focusResult = this.focusElement(target, attempts); }
                finally { this.keepView = false; }

                if (focusResult) {
                    success = true;
                    this.noteArrival(!!direct);
                    this.steppedTo = target;   // see firstInside
                    if (this.isTrapElement(target) && mode !== 'extreme') this.offerFrameEntry(target, key, currentRect);
                    if (this.leftBar && (!this.leftBar.isConnected || this.composedContains(this.leftBar, target))) this.leftBar = null;
                    // Remember the axis for Home/End. A jump counts the same as a
                    // step: both leave the ring travelling in that direction.
                    this.lastDirection = key;
                    this.lastArrivalAt = Date.now();
                    // Metric Tracking
                    this.safeSendMessage({
                        type: 'METRIC_EVENT',
                        payload: { action: 'NAVIGATE', key: key }
                    });
                }
                // Otherwise focus failed. The element was added to failedFocusElements inside
                // focusElement(), so the loop's next pass skips it.
            } else if (mode === 'extreme') {
                // Home/End stop at the end of the line rather than scrolling on.
                // Scrolling here would turn a second press into a page-down,
                // which is not what the key was asked to do.
                LOG.event('stay', { why: 'end-of-line' });
                success = true;
            } else {
                // 5. Off-screen handling (scroll) - Only if NO candidate found
                this.handleOffScreen(key, scrollBox || across || (current && this.scrollBoxOf(current, key)), current);
                success = true; // Treat scroll as "success" to stop retrying
                // Metric Tracking
                this.safeSendMessage({
                    type: 'METRIC_EVENT',
                    payload: { action: 'SCROLL', key: key }
                });
            }
        }
    }

    /**
     * Whether an up/down step is about to leave the column for something out
     * of sight. Candidates reach only half a window past the edge (see
     * view-rules.js), so from a tall card the link straight below can be out
     * of reach while a picture in the next column is in it: on NASA's home
     * page ArrowDown left the Earth Observatory card for the Image of the Day,
     * off-screen to the right, over Browse Image Archive below the card.
     */
    leavesColumnUnseen(currentRect, target, key) {
        if ((key !== 'ArrowDown' && key !== 'ArrowUp') || !currentRect || !window.TuiLineRules) return false;
        const rect = this.rectOf(target);
        if (window.TuiLineRules.crossGap(currentRect, rect, window.TuiLineRules.VERTICAL) === 0) return false;
        return key === 'ArrowDown' ? rect.top >= window.innerHeight : rect.bottom <= 0;
    }

    /**
     * Whether the column's own next item, found further out, belongs before
     * the unseen one in the other column: beside it, or nearer. On NASA the
     * picture sits beside Browse Image Archive, in the same section, so the
     * column wins. Microsoft stacks full-width panels with their text on
     * alternate sides, and there the other column's panel comes first: the
     * column's next item is a whole panel further, and it would skip one.
     */
    besideOrBefore(column, other, key) {
        return key === 'ArrowDown' ? column.top < other.bottom : column.bottom > other.top;
    }

    /**
     * Whether a and b sit in a container of their own that other is not in:
     * a column in the markup as well as on screen. The Verge's story stream
     * is one, down the right of the page, and its next card was further off
     * than the main column's next story; ArrowDown left the stream for it.
     * Microsoft's panels share nothing narrower than the page.
     */
    sharesColumn(a, b, other) {
        if (!a || !b || !other) return false;
        const around = new Set();
        for (let node = a; node; node = this.composedParent(node)) around.add(node);
        let common = b;
        while (common && !around.has(common)) common = this.composedParent(common);
        return !!common && common !== document.body && common !== document.documentElement &&
            !this.composedContains(common, other);
    }

    /**
     * Runs a search over candidates gathered two windows past the edges
     * instead of half of one, then goes back to the usual reach. Used when the
     * usual reach offers only something out of sight in another column, so
     * the column's own next item can compete on the same score.
     */
    withWiderReach(search) {
        this.reachRatio = 2;
        this.candidatesDirty = true;
        try {
            this.refreshCandidates();
            return search();
        } finally {
            this.reachRatio = undefined;
            this.candidatesDirty = true;
        }
    }

    /**
     * Checks if an element is likely a layout wrapper (full screen, often inadvertent target).
     */
    isLayoutWrapper(el) {
        if (!el || el === document.body || el === document.documentElement) return false;

        const rect = el.getBoundingClientRect();
        const viewportWidth = window.innerWidth;
        const viewportHeight = window.innerHeight;

        // If it covers almost the entire screen (>95% width AND >95% height)
        // AND it doesn't have semantic importance (like a video player or main text area might,
        // but typically those focus internal controls or are contenteditable).
        if (rect.width >= viewportWidth * 0.95 && rect.height >= viewportHeight * 0.95) {
            return true;
        }
        return false;
    }

    /**
     * Where el is drawn. Usually its own box; for an inline element whose box
     * collapsed around block children, the box of those children (see
     * unionRect in view-rules.js).
     */
    rectOf(el) {
        const box = this.wrappedBoxRect(el);
        if (box) return box;
        const rect = el.getBoundingClientRect();
        if (el.tagName === 'INPUT' && (rect.width < 10 || el._tui_face)) {
            const face = this.fieldFaceOf(el);
            if (face) return face.getBoundingClientRect();
        }
        if (rect.width < 4 || rect.height < 4) {
            const stretched = this.stretchedRect(el);
            if (stretched) return stretched;
        }
        // firstElementChild, not children: rectOf runs on every element of
        // the page on every key press, and a children list made for each
        // was a few ms of it.
        if (!el.firstElementChild || !window.TuiViewRules) return rect;
        const head = this.headRect(el, rect);
        if (head) return head;
        const display = window.getComputedStyle(el).display;
        if (display !== 'inline' && display !== 'contents') return rect;
        // Not only when the box is empty. ynet wraps each lead photo in an
        // inline <a> whose own box is the 11px line under the block <img>,
        // so the ring was a strip below the picture and the arrows measured
        // from it. Children taken out of the flow are left out: a
        // screen-reader label parked at -9999px would stretch the box.
        const empty = rect.width < 4 || rect.height < 4;
        const parts = [];
        for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
            if (!/absolute|fixed/.test(window.getComputedStyle(c).position)) parts.push(c.getBoundingClientRect());
        }
        if (!empty) parts.push(rect);
        return window.TuiViewRules.unionRect(rect, parts);
    }

    /**
     * A text box is reached through its parent (see focusElement), and the
     * ring is drawn round that parent. When the parent also holds other
     * controls, it is drawn round the box alone, and the arrows measure from
     * it: a form group held a label, a Copy button and the box, the ring took
     * in all three after ArrowDown from Copy, so it seemed not to have moved,
     * and ArrowUp, measured from the group's top, skipped Copy.
     */
    wrappedBoxRect(el) {
        const input = el._tui_input;
        if (!input || input === el || !input.isConnected || !el.contains(input)) return null;
        const others = el.querySelectorAll(CONTROL);
        for (const other of others) {
            if (other === input || input.contains(other)) continue;
            const r = other.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) return input.getBoundingClientRect();
        }
        return null;
    }

    /**
     * An item with stops of its own below its content is drawn as that
     * content alone, its head, and the arrows measure from it.
     *
     * A grid cell: GitHub's diff puts a review thread in the cell of the
     * line it is on. The cell grew around it, the ring took in the whole
     * thread, and ArrowDown, measured from the cell's bottom, jumped past
     * the replies and "Write a reply" to the next line.
     *
     * A tree item: an open folder holds its files in a group under its own
     * row, as trees are made. GitHub's file tree in a pull request ringed a
     * folder with every file in it, and ArrowDown, measured from the bottom
     * of all of them, went to the diff, so no file under it was reached.
     */
    headRect(el, rect) {
        const role = el.getAttribute('role');
        let below = null;
        if (role === 'gridcell') {
            const flow = Array.from(el.children)
                .filter(c => !/absolute|fixed/.test(window.getComputedStyle(c).position));
            const i = flow.findIndex(c => c.querySelector('a, button, input, select, textarea, ' + EDITABLE));
            if (i < 1) return null;
            below = flow[i];
        } else if (role === 'treeitem') {
            // Its own group, not one of an item inside it.
            const group = el.querySelector('[role="group"]');
            if (!group || group.closest('[role="treeitem"]') !== el) return null;
            below = group;
        } else {
            return null;
        }
        const bottom = below.getBoundingClientRect().top;
        if (bottom - rect.top < 4) return null;
        return { left: rect.left, top: rect.top, right: rect.right, bottom, width: rect.width, height: bottom - rect.top, x: rect.x, y: rect.y };
    }

    /**
     * The box of an empty link that is clicked through a pseudo-element laid
     * over something bigger: the "stretched link" (Bootstrap and many news
     * sites). The Verge draws every story in its stream so, an empty <a>
     * whose ::after covers the card, and with its own 0x0 box each was
     * dropped as a 1px helper; ArrowDown from LATEST passed the whole stream
     * for the privacy banner. The pseudo-element's offsets and size come
     * resolved in pixels, relative to the padding box of its containing block.
     */
    stretchedRect(el) {
        for (const which of ['::after', '::before']) {
            const ps = window.getComputedStyle(el, which);
            if (ps.content === 'none' || ps.content === 'normal' || ps.display === 'none') continue;
            if (ps.position !== 'absolute' || ps.visibility === 'hidden' || ps.pointerEvents === 'none') continue;

            const px = (v) => parseFloat(v) || 0;
            let width = parseFloat(ps.width);
            let height = parseFloat(ps.height);
            const left = parseFloat(ps.left);
            const top = parseFloat(ps.top);
            if (!(width >= 4 && height >= 4) || isNaN(left) || isNaN(top)) continue;
            if (ps.boxSizing !== 'border-box') {
                width += px(ps.paddingLeft) + px(ps.paddingRight) + px(ps.borderLeftWidth) + px(ps.borderRightWidth);
                height += px(ps.paddingTop) + px(ps.paddingBottom) + px(ps.borderTopWidth) + px(ps.borderBottomWidth);
            }

            // The nearest positioned box, the element itself included.
            let block = el;
            while (block && block !== document.documentElement && window.getComputedStyle(block).position === 'static') {
                block = this.composedParent(block);
            }
            if (!block || block === document.documentElement) continue;

            const box = block.getBoundingClientRect();
            const x = box.left + block.clientLeft + left + px(ps.marginLeft);
            const y = box.top + block.clientTop + top + px(ps.marginTop);
            return { left: x, top: y, right: x + width, bottom: y + height, width, height, x, y };
        }
        return null;
    }

    /**
     * Whether a box around el that hides or scrolls its overflow keeps el out
     * of sight: 'clipped' when it is drawn nowhere the ring could go,
     * 'scrollable' when it is out of view inside a box the ring is also in,
     * and 'visible' otherwise.
     *
     * A box that hides its overflow clips for good. A box that scrolls clips
     * only for a ring outside it: from inside, the next card of a carousel
     * that scrolls its own box is one step away and scrolls in (BBC, and
     * weather.com's hourly forecast); from outside, those hours scrolled off
     * to the left pulled ArrowLeft 700px up from a daily row. A scrollable
     * one is not "covered" by what the window shows at its place either,
     * which on weather.com was the column beside the carousel.
     */
    clipState(el, rect, currentEl) {
        // A sliver at the edge is not something to step to.
        const SLIVER = 8;
        const hides = /hidden|clip/;
        const scrolls = /auto|scroll/;
        for (let node = this.composedParent(el); node && node !== document.body && node !== document.documentElement; node = this.composedParent(node)) {
            if (node.nodeType !== 1) continue;
            const style = window.getComputedStyle(node);
            const inside = !!currentEl && this.composedContains(node, currentEl);
            const clipsX = hides.test(style.overflowX) || scrolls.test(style.overflowX);
            const clipsY = hides.test(style.overflowY) || scrolls.test(style.overflowY);
            if (!clipsX && !clipsY) continue;

            const box = node.getBoundingClientRect();
            const out = (clipsX && Math.min(rect.right, box.right) - Math.max(rect.left, box.left) < SLIVER) ||
                        (clipsY && Math.min(rect.bottom, box.bottom) - Math.max(rect.top, box.top) < SLIVER);
            const scrollable = scrolls.test(style.overflowX + ' ' + style.overflowY);

            if (scrollable && inside) {
                // Scrolling this box brings el in, whatever hides past it.
                return out ? 'scrollable' : 'visible';
            }
            if (out) return 'clipped';
        }
        return 'visible';
    }

    /**
     * Checks if an element or its ancestors are fixed/sticky.
     */
    isSticky(el) {
        let iter = el;
        while (iter && iter !== document.body) {
            const style = window.getComputedStyle(iter);
            if (style.position === 'fixed' || (style.position === 'sticky' && this.hasRoomToStick(iter, style))) {
                return true;
            }
            iter = this.composedParent(iter);
        }
        return false;
    }

    /*
     * Shadow DOM. MSN builds its whole front page from web components: of 185
     * links, none sits in the document itself, all are inside shadow roots. A
     * search of the document found nothing, so the ring never appeared and the
     * arrows only scrolled. The helpers below see through shadow roots where
     * the plain DOM APIs stop at the host. On a page without shadow DOM each
     * one behaves exactly like the API it replaces.
     */

    /** The shadow root hosted by el, open or closed, or null. */
    shadowRootOf(el) {
        if (el.shadowRoot) return el.shadowRoot;
        // Asking the extension API is the costly part of a refresh: it was
        // asked about each of Wikipedia's thousands of elements on every
        // press. Only a custom element or one of a few tags can host a root
        // (attachShadow throws on the rest), so the rest are not asked.
        if (el.namespaceURI !== HTML_NS ||
            (!el.localName.includes('-') && !SHADOW_HOSTS.has(el.localName))) return null;
        try {
            // Content scripts may read closed roots too (Cloudflare's
            // challenge checkbox lives in one).
            if (chrome.dom && typeof chrome.dom.openOrClosedShadowRoot === 'function') {
                return chrome.dom.openOrClosedShadowRoot(el) || null;
            }
        } catch (e) {
            // Not an element that can host one.
        }
        return null;
    }

    /**
     * Rows and cards that a page makes clickable with a script alone: no
     * link, no button, no tabindex, no role, only the pointer cursor that
     * says a click does something. A list of results whose rows were <tr>
     * elements like that was never reached: ArrowDown from the search box
     * above it went to the side menu. The element the pointer cursor starts
     * on is the target, unless a control inside or around it already is one.
     * focusElement gives it a tabindex on arrival, and Enter clicks it.
     *
     * Reading every element's style is costly, so the scan is part of what
     * discover keeps until the page changes. What it kept is checked again
     * on each refresh: still on the page, not already a candidate, shown,
     * not a whole region.
     */
    pointerTargets(known) {
        const viewportArea = window.innerWidth * window.innerHeight;
        const found = [];
        for (const el of this.pointerScan) {
            if (!el.isConnected || known.has(el)) continue;
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0 || rect.width * rect.height > viewportArea * 0.2) continue;
            el._tui_pointer_target = true;
            known.add(el);
            found.push(el);
        }
        return found;
    }

    /** Every element the pointer cursor starts on, with nothing clickable in or around it. */
    scanPointerTargets(scopes) {
        const rules = window.TuiTargetRules;
        const controls = 'a[href], button, input, select, textarea, label, summary, iframe, ' +
            '[role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="option"], ' +
            '[role="treeitem"], [role="checkbox"], [role="radio"], [role="switch"], ' +
            EDITABLE;
        // The extension's own menu has pointer rows too.
        const ours = '#tui-menu-container, #tui-hint, #tui-text-badge, #tui-help, #tui-scroll-cue, #tui-toggle-cue';
        const found = [];
        const cursorOf = new Map();
        const cursor = (el) => {
            if (!cursorOf.has(el)) cursorOf.set(el, window.getComputedStyle(el).cursor);
            return cursorOf.get(el);
        };
        // Inside a control nothing else is a target, so its subtree is passed over.
        const skip = (el) => {
            if (el.matches(controls) || el.matches(ours)) return NodeFilter.FILTER_REJECT;
            if (!rules.isGenericTag(el)) return NodeFilter.FILTER_SKIP;
            return cursor(el) === 'pointer' ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
        };
        // A pointer box with a control inside is no target. When the page's
        // own style gives the pointer to something in it, it is looked into
        // instead: there each part the page itself gives the pointer is one,
        // and a part with none in it is one whole. Telegram's contact card
        // holds a button that opens the contact, and under it MESSAGE and
        // ADD, which the pointer alone marks; none was reached. Only then:
        // looking into every such box (Microsoft's cards, each with links
        // in it) made a key press there a third slower.
        const opened = new Set();
        const consider = (el) => {
            const parent = this.composedParent(el);
            const inOpened = !!parent && opened.has(parent);
            if (parent && parent.nodeType === 1 && cursor(parent) === 'pointer' && !inOpened) return;
            if (el.querySelector(controls)) {
                if (this.hasOwnPointerInside(el, controls)) opened.add(el);
                return;
            }
            if (!el.textContent.trim() && !el.querySelector('img, svg')) return;
            if (inOpened && !this.ownPointer(el) && this.hasOwnPointerInside(el, controls)) {
                opened.add(el);
                return;
            }
            found.push(el);
        };
        for (const scope of scopes) {
            // A shadow root inside a control or our UI belongs to it.
            if (scope.host && this.composedClosest(scope.host, controls + ', ' + ours)) continue;
            // An element (see rescanRestyled) is looked at itself as well,
            // unless it is in a control or our UI.
            if (scope.nodeType === 1) {
                if (this.composedClosest(scope, controls + ', ' + ours)) continue;
                if (skip(scope) === NodeFilter.FILTER_ACCEPT) consider(scope);
            }
            const walker = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT, skip);
            for (let el = walker.nextNode(); el; el = walker.nextNode()) consider(el);
        }
        return found;
    }

    /**
     * The selectors of the page's style rules that give the pointer cursor,
     * as one list, or '' when none can be read. Sheets from another origin
     * cannot be. Put together once a discovery, and only when a pointer box
     * with a control inside is met (see scanPointerTargets). Each sheet is
     * read again only when its number of rules changed: reading them all
     * took 67ms on Yahoo, at each change of the page.
     */
    pointerRuleSelector() {
        if (this.pointerRules !== undefined) return this.pointerRules;
        if (!this.sheetPointers) this.sheetPointers = new WeakMap();
        const selectors = [];
        for (const sheet of [...document.styleSheets, ...(document.adoptedStyleSheets || [])]) {
            let rules;
            try { rules = sheet.cssRules; } catch (e) { continue; /* another origin's */ }
            let kept = this.sheetPointers.get(sheet);
            if (!kept || kept.count !== rules.length) {
                kept = { count: rules.length, selectors: this.pointerSelectorsIn(rules) };
                this.sheetPointers.set(sheet, kept);
            }
            selectors.push(...kept.selectors);
        }
        this.pointerRules = selectors.join(', ');
        return this.pointerRules;
    }

    /** The selectors of the rules in a sheet that give the pointer cursor. */
    pointerSelectorsIn(rules) {
        const selectors = [];
        const walk = (list) => {
            for (const rule of list) {
                if (rule.selectorText && rule.style && rule.style.cursor === 'pointer') {
                    // A pseudo-element is never an element to match.
                    rule.selectorText.split(',').forEach(s => { if (!s.includes('::')) selectors.push(s.trim()); });
                } else if (rule.cssRules) {
                    walk(rule.cssRules);
                }
            }
        };
        walk(rules);
        // One that matches cannot raise; an odd one would spoil the list.
        return selectors.filter(s => {
            try { document.documentElement.matches(s); return true; } catch (e) { return false; }
        });
    }

    /** Whether the page gives el the pointer cursor itself, not only by inheritance. */
    ownPointer(el) {
        if (el.style && el.style.cursor === 'pointer') return true;
        const rules = this.pointerRuleSelector();
        return !!rules && el.matches(rules);
    }

    /**
     * Whether a plain element inside el has a pointer cursor of its own
     * (see ownPointer), with no control in it or around it. The pointer of
     * a control, or of a box holding one, says nothing: Microsoft gives it
     * to its button elements, each with a real button in its shadow root,
     * and every card was looked into, its heading and picture taken as
     * targets, and a key press there was a third slower.
     */
    hasOwnPointerInside(el, controls) {
        const rules = this.pointerRuleSelector();
        const own = '[style*="cursor: pointer"], [style*="cursor:pointer"]' + (rules ? ', ' + rules : '');
        for (const part of el.querySelectorAll(own)) {
            if (!window.TuiTargetRules.isGenericTag(part) || part.closest(controls) || part.querySelector(controls)) continue;
            const root = this.shadowRootOf(part);
            if (root && root.querySelector(controls)) continue;
            return true;
        }
        return false;
    }

    /**
     * The pointer scan again, under the elements whose class, style, hidden
     * or disabled changed since (restyled), instead of a search of the whole
     * page. What the scan kept under them, in shadow roots too, is dropped
     * and they are scanned anew. A rule reaching further, a sibling's
     * (a + b) or a parent's (:has), waits for the next whole search, at most
     * DISCOVERY_MAX_AGE_MS away.
     *
     * @returns {boolean} false when the whole search is needed after all: a
     *   shadow root under them that the search has not met, whose targets
     *   are on no list yet (a component that rendered itself into one).
     */
    rescanRestyled() {
        if (!this.restyled || !this.restyled.size) return true;
        const changed = new Set([...this.restyled].filter(el => el.isConnected));
        this.restyled.clear();
        if (!window.TuiTargetRules || !this.pointerScan || !this.scopes || !changed.size) return true;

        // Only the outermost: a box under another changed box is scanned with it.
        const under = (el) => {
            for (let node = this.composedParent(el); node; node = this.composedParent(node)) {
                if (changed.has(node)) return true;
            }
            return false;
        };
        const roots = [...changed].filter(el => !under(el));

        const known = new Set(this.scopes);
        for (const root of roots) {
            const shadow = this.shadowRootOf(root);
            if (shadow && !known.has(shadow)) return false;
            for (const el of root.querySelectorAll('*')) {
                const inner = this.shadowRootOf(el);
                if (inner && !known.has(inner)) return false;
            }
        }
        const shadows = this.scopes.filter(scope => scope.host && roots.some(root => this.composedContains(root, scope.host)));

        this.pointerScan = this.pointerScan.filter(el => !changed.has(el) && !under(el));
        this.scanPointerTargets([...roots, ...shadows]).forEach(el => this.pointerScan.push(el));

        // In the order the whole search gives (each scope in turn, in the
        // order of the page): of two targets that score the same, the first
        // one wins.
        const order = new Map(this.scopes.map((scope, i) => [scope, i]));
        const scopeOf = (el) => {
            const root = el.getRootNode();
            return order.has(root) ? order.get(root) : order.size;
        };
        this.pointerScan.sort((x, y) => {
            const byScope = scopeOf(x) - scopeOf(y);
            if (byScope) return byScope;
            return x.compareDocumentPosition(y) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
        });
        return true;
    }

    /** Starts watching shadow roots the observer does not cover yet. */
    observeShadowRoots(scopes) {
        if (!this.observer) return;
        if (!this.observedRoots) this.observedRoots = new WeakSet();
        scopes.forEach(scope => {
            if (scope === document || this.observedRoots.has(scope)) return;
            this.observedRoots.add(scope);
            this.observer.observe(scope, this.observerOptions);
            if (this.discoveryObserver) this.discoveryObserver.observe(scope, this.discoveryObserverOptions);
        });
    }

    /** Every shadow root on the page, nested ones included. */
    shadowRoots() {
        const roots = [];
        const visit = (scope) => {
            scope.querySelectorAll('*').forEach(el => {
                const root = this.shadowRootOf(el);
                if (root) {
                    roots.push(root);
                    visit(root);
                }
            });
        };
        visit(document);
        return roots;
    }

    /** The element that really has focus, inside whatever shadow roots hold it. */
    deepActiveElement() {
        let active = document.activeElement;
        while (active) {
            const root = this.shadowRootOf(active);
            if (!root || !root.activeElement) break;
            active = root.activeElement;
        }
        return active;
    }

    /** elementFromPoint that does not stop at a shadow host. */
    deepElementFromPoint(x, y) {
        let el = document.elementFromPoint(x, y);
        while (el) {
            const root = this.shadowRootOf(el);
            const inner = root && typeof root.elementFromPoint === 'function' ? root.elementFromPoint(x, y) : null;
            if (!inner || inner === el) break;
            el = inner;
        }
        return el;
    }

    /**
     * A modal dialog that took focus straight back from el, the moment el got
     * it, keeps the part of the page el is in out of reach while it is open.
     * On Jira a pull request's card, opened from the panel behind the
     * Development dialog, stays open beside it, over the dimmed page. Every arrow tried the
     * card's links first; the dialog sent focus back to its own first button
     * and the page then dropped it, so the ring never moved. The part locked
     * out is the widest box around el that holds nothing of the dialog: a
     * menu the dialog opens is put outside it too, beside it, and still
     * takes focus.
     */
    learnFocusLock(el, moves) {
        const back = moves.find(m => m && m !== el && !this.composedContains(el, m));
        if (!back || !moves.some(m => m === el || this.composedContains(el, m))) return;
        let modal;
        try {
            modal = this.composedClosest(back, MODAL_DIALOG);
        } catch (e) {
            modal = this.composedClosest(back, '[aria-modal="true"]'); // :modal unsupported
        }
        if (!modal || this.composedContains(modal, el)) return;
        let branch = el;
        for (let up = this.composedParent(branch); up && up !== document.documentElement &&
            !this.composedContains(up, modal); up = this.composedParent(branch)) {
            branch = up;
        }
        if (!this.focusLocks) this.focusLocks = new Map();
        this.focusLocks.set(branch, modal);
        LOG.event('focus-lock', { dialog: LOG.describe(modal), out: LOG.describe(branch) });
    }

    /**
     * The open modal dialog whose backdrop lies over el, which is on the page
     * behind it. Only when something else is drawn over el's middle: a menu
     * the dialog put outside its own box is in sight, and is stepped from as
     * usual, and so is a page beside a dialog marked modal that covers
     * nothing.
     */
    modalOver(el) {
        if (!el || el === document.body || el === document.documentElement || !el.isConnected) return null;
        let dialogs;
        try {
            dialogs = document.querySelectorAll(MODAL_DIALOG);
        } catch (e) {
            dialogs = document.querySelectorAll('[aria-modal="true"]'); // :modal unsupported
        }
        // The last one opened is on top.
        let dialog = null;
        for (let i = dialogs.length - 1; i >= 0 && !dialog; i--) {
            const d = dialogs[i];
            if (d.getClientRects().length && !this.composedContains(d, el)) dialog = d;
        }
        if (!dialog || !window.TuiViewRules) return null;
        const r = this.rectOf(el);
        if (!r || !window.TuiViewRules.onScreen(r)) return null;
        const x = (Math.max(r.left, 0) + Math.min(r.right, window.innerWidth)) / 2;
        const y = (Math.max(r.top, 0) + Math.min(r.bottom, window.innerHeight)) / 2;
        const hit = this.deepElementFromPoint(x, y);
        if (!hit || hit === el || this.composedContains(el, hit) || this.composedContains(hit, el)) return null;
        return dialog;
    }

    /** Whether el refused focus this press, or a dialog keeps it out of reach (see learnFocusLock). */
    refusedFocus(el) {
        if (this.failedFocusElements.has(el)) return true;
        if (!this.focusLocks) return false;
        for (const [branch, modal] of this.focusLocks) {
            // Only while that dialog is open and the part still on the page.
            if (!modal.isConnected || !branch.isConnected || !modal.getClientRects().length) {
                this.focusLocks.delete(branch);
                continue;
            }
            if (this.composedContains(branch, el)) return true;
        }
        return false;
    }

    /**
     * A popup left open outside a modal dialog can keep focus with a trap of
     * its own, which blurs whatever else takes it. On Jira a panel's popup
     * stayed open under the Create dialog: every target in the dialog was
     * blurred the moment it got focus, and the ring never got in. A mouse
     * user gets in by pressing inside the dialog, and such a trap takes that
     * as a press outside it and lets go. So the ring presses too, once a key
     * press, when what refused is in the dialog and the ring is not. Down
     * and up, never a click; on the element around the target, not the
     * target, which a press may set off, and not the dialog's own box,
     * which may be its backdrop, closed by a press on it.
     */
    pressIntoDialog(el) {
        if (this.pressedIntoDialog) return false;
        let dialog;
        try {
            dialog = this.composedClosest(el, MODAL_DIALOG);
        } catch (e) {
            dialog = this.composedClosest(el, '[aria-modal="true"]'); // :modal unsupported
        }
        if (!dialog) return false;
        const from = this.lastActiveElement;
        if (from && from.isConnected && this.composedContains(dialog, from)) return false;
        const spot = this.composedParent(el);
        if (!spot || spot === dialog || !this.composedContains(dialog, spot)) return false;
        this.pressedIntoDialog = true;
        const r = spot.getBoundingClientRect();
        const options = {
            view: window, bubbles: true, cancelable: true, composed: true,
            buttons: 1, detail: 1, pointerType: 'mouse',
            clientX: r.left + r.width / 2, clientY: r.top + r.height / 2
        };
        LOG.event('press-into-dialog', { dialog: LOG.describe(dialog), on: LOG.describe(spot) });
        spot.dispatchEvent(new PointerEvent('pointerdown', options));
        spot.dispatchEvent(new MouseEvent('mousedown', options));
        const up = { ...options, buttons: 0 };
        spot.dispatchEvent(new PointerEvent('pointerup', up));
        spot.dispatchEvent(new MouseEvent('mouseup', up));
        return true;
    }

    /** parentElement, stepping from a shadow root's top out to its host. */
    composedParent(node) {
        if (!node) return null;
        if (node.parentElement) return node.parentElement;
        const parent = node.parentNode;
        return parent && parent.host ? parent.host : null;
    }

    /** a.contains(b), counting what sits in shadow roots under a. */
    composedContains(a, b) {
        for (let node = b; node; node = this.composedParent(node)) {
            if (node === a) return true;
        }
        return false;
    }

    /** el.closest(selector), continuing past shadow roots. */
    composedClosest(el, selector) {
        for (let node = el; node; node = this.composedParent(node)) {
            if (node.matches && node.matches(selector)) return node;
        }
        return null;
    }

    /**
     * Determines if an element should "trap" arrow keys, preventing TUI navigation.
     * Returns TRUE for inputs where arrows stick/move cursor (Text, Select, Range).
     * Returns FALSE for inputs that act like buttons (Submit, Button, Checkbox).
     */
    shouldTrapArrows(el) {
        if (!el) return false;

        const tagName = el.tagName;
        if (tagName === 'TEXTAREA' || tagName === 'SELECT') return true;
        if (el.isContentEditable) return true;

        if (tagName === 'INPUT') {
            const type = el.type ? el.type.toLowerCase() : 'text';

            // These types use arrows for internal logic (cursor movement, value change)
            // Not radio: there an arrow picks the next option, so stepping onto
            // Wikipedia's theme radios and pressing Up to leave switched the
            // page to another theme, and the arrows never left the group.
            // The ring steps between them instead, and Enter picks one.
            const trapTypes = [
                'text', 'search', 'password', 'email', 'url', 'tel',
                'number', 'date', 'month', 'week', 'time', 'datetime-local',
                'color', 'range'
            ];

            return trapTypes.includes(type);
        }

        return false;
    }

    /**
     * The field a text box too narrow to see is drawn as, or null. A
     * dropdown one can type in (react-select) sizes its input to the text in
     * it, 2px wide while empty, inside a field as wide as a column. Measured
     * by itself, the input was dropped as a hidden helper, and the arrows
     * went past every such dropdown: ArrowLeft along a row of filters went
     * over three of them to a button below. The field is the nearest box
     * around the input drawn with a border, a background or a shadow, and
     * holding no other control. The input is measured as it, and the ring is
     * drawn round it (see focusElement), also once typing has widened the
     * input: the field found is kept.
     */
    fieldFaceOf(el) {
        if (!el || el.tagName !== 'INPUT') return null;
        const kept = el._tui_face;
        if (kept && kept.isConnected && kept.contains(el)) return kept;
        if (!['text', 'search', 'email', 'url', 'tel', 'password', 'number'].includes((el.type || 'text').toLowerCase())) return null;
        if (el.getBoundingClientRect().width >= 10) return null;
        let box = el.parentElement;
        for (let depth = 0; box && box !== document.body && depth < 6; depth++, box = box.parentElement) {
            for (const other of box.querySelectorAll(CONTROL)) {
                if (other !== el && !(other.tagName === 'INPUT' && other.type === 'hidden')) return null;
            }
            const r = box.getBoundingClientRect();
            if (r.width < 10 || r.height < 10) continue;
            const s = window.getComputedStyle(box);
            const border = ['Top', 'Right', 'Bottom', 'Left'].some(side =>
                parseFloat(s['border' + side + 'Width']) > 0 && s['border' + side + 'Style'] !== 'none');
            const fill = !/^(transparent|rgba\(\d+, \d+, \d+, 0\))$/.test(s.backgroundColor);
            if (!border && !fill && s.boxShadow === 'none') continue;
            // A field, not a panel with one box in it.
            if (r.height > 150) return null;
            el._tui_face = box;
            return box;
        }
        return null;
    }

    /**
     * The editable area a box the page made focusable is there for, or null.
     * The candidate filter keeps a plain box with a tabindex, neither a
     * control nor drawn to be clicked, when it holds one (Telegram's message
     * box). Enter on it goes into that area, as on a wrapper the engine
     * focused for its text box: a click() puts no caret anywhere. A code
     * editor's scroller (CodeMirror) holds its editable content at the same
     * size, the ring went round the scroller, and Enter clicked it again and
     * again while nothing could be typed.
     */
    editableHeldBy(el) {
        if (!el || !el.isConnected || el.isContentEditable || !el.hasAttribute('tabindex')) return null;
        const targetRules = window.TuiTargetRules;
        if (!targetRules || !targetRules.isGenericTag(el) || targetRules.hasInteractiveRole(el)) return null;
        if (getComputedStyle(el).cursor === 'pointer') return null;
        const editable = el.querySelector(EDITABLE);
        return editable && editable.isContentEditable ? editable : null;
    }

    /**
     * Detects auxiliary UI elements that shouldn't be navigation targets.
     * These are elements added by UI frameworks for visual/accessibility purposes
     * but aren't meant for direct keyboard navigation.
     */
    isAuxiliaryElement(el) {
        // BUG FIX: Semantic interactive elements should NEVER be treated as auxiliary,
        // even if they contain classes like "ripple" or "focus-indicator".
        // This fixes issues where buttons with visual effects (e.g. Gemini New Chat) were ignored.
        // A frame always looks empty from outside: what it holds is another
        // document. Target's bot check, a fixed frame placed after a link, was
        // taken for a touch target over that link.
        const semanticInteractive = ['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY', 'IFRAME', 'FRAME'];
        if (semanticInteractive.includes(el.tagName)) {
            return false;
        }

        const classNames = el.className;

        // Check 1: Common auxiliary class name patterns
        const auxiliaryPatterns = [
            'touch-target',
            'ripple',
            'overlay',
            'focus-indicator',
            'persistent-ripple',
            'button-ripple',
            'mat-ripple',
            'backdrop',
            'underlay',
            'highlight'
        ];

        if (typeof classNames === 'string') {
            const lowerClass = classNames.toLowerCase();
            if (auxiliaryPatterns.some(pattern => lowerClass.includes(pattern))) {
                return true;
            }
        }

        // Check 2: Element with no meaningful content
        const hasText = el.textContent && el.textContent.trim().length > 0;
        const hasAriaLabel = el.hasAttribute('aria-label') && el.getAttribute('aria-label').trim().length > 0;
        const hasVisibleChildren = el.querySelectorAll('img, svg, mat-icon, [role="img"]').length > 0;

        if (!hasText && !hasAriaLabel && !hasVisibleChildren) {
            // Empty element - check if it's positioned over a focusable parent/sibling
            const style = window.getComputedStyle(el);
            const position = style.position;

            if (position === 'absolute' || position === 'fixed') {
                // Check if parent or previous sibling is also focusable
                const focusable = 'a, button, input, select, textarea, [tabindex]:not([tabindex="-1"])';
                const parent = el.parentElement;
                if (parent) {
                    const parentIsFocusable = parent.matches(focusable);
                    if (parentIsFocusable) {
                        return true; // Likely a touch target over the parent
                    }

                    // Check previous sibling
                    const prevSibling = el.previousElementSibling;
                    if (prevSibling) {
                        const siblingIsFocusable = prevSibling.matches(focusable);
                        if (siblingIsFocusable) {
                            return true; // Likely a touch target near the sibling
                        }
                    }
                }
            }
        }

        return false;
    }

    /**
     * Step A of refreshCandidates: every element that could be a target. It
     * depends on the DOM alone, so it is kept until the page changes
     * (discoveryDirty, set by the observers for any change but the ring's
     * own style). Whether each one is shown, how big and where is up to the
     * CSS, which can change with no element changing (a submenu opened by
     * :focus-within), so the filter that reads it runs on every refresh.
     *
     * Moving the ring used to count as a change, and the whole page was
     * searched again on every press: on a long Wikipedia article that was
     * most of the time a press took. A shadow root attached with no change
     * around it is not seen by the observers, so the search is also redone
     * once it is DISCOVERY_MAX_AGE_MS old.
     */
    discover() {
        const fresh = this.discoveryDirty === false && this.discovered &&
            performance.now() - this.discoveredAt < DISCOVERY_MAX_AGE_MS;
        if (fresh && this.rescanRestyled()) return this.discovered;

        // NOTE: We MUST include tabindex="-1" because many modern apps (like WhatsApp) manage focus programmatically
        // on list items using roving tabindex, usually setting them to -1 when not active.
        // NOTE: We include 'label' because modern UIs use labels as interactive controls (dropdowns, custom checkboxes, toggles)
        const selector = 'a, button, input, select, textarea, label, iframe, frame, object, embed, summary, [tabindex], ' + EDITABLE;
        // The document and every shadow root in it (see shadowRoots). The
        // observer only watches the document, so each root is watched too,
        // or a feed filling in inside a component would never mark us dirty.
        const scopes = [document, ...this.shadowRoots()];
        this.observeShadowRoots(scopes);
        let all = scopes.flatMap(scope => Array.from(scope.querySelectorAll(selector)));

        // Items of a tree, listbox or menu whose container keeps the only
        // tabindex (Google Drive's sidebar). They have no tabindex, so the
        // search above misses them. focusElement gives them one on arrival.
        const targetRules = window.TuiTargetRules;
        if (targetRules) {
            const known = new Set(all);
            scopes.flatMap(scope => Array.from(scope.querySelectorAll(targetRules.OWNED_ITEM_SELECTOR))).forEach(item => {
                // Or of a menu that takes no focus at all.
                const unfocused = targetRules.isUnfocusedMenuItem(item);
                const target = unfocused ? item : targetRules.ownedItemTarget(item);
                if (!target || known.has(target)) return;
                target._tui_owned_item = true;
                if (unfocused) target._tui_menu_item = true;
                known.add(target);
                all.push(target);
            });
            // A button or link by its role alone, with no tabindex: the
            // mouse clicks it, but Tab and the search above never meet it.
            // Telegram draws a shared contact's card as one. Not one inside
            // another control, which is the stop already.
            const roleOnly = '[role="button"]:not([tabindex]), [role="link"]:not([tabindex])';
            const inControl = 'a[href], button, [role="button"], [role="link"]';
            scopes.flatMap(scope => Array.from(scope.querySelectorAll(roleOnly))).forEach(el => {
                if (known.has(el) || !targetRules.isGenericTag(el)) return;
                const parent = this.composedParent(el);
                if (parent && parent.nodeType === 1 && this.composedClosest(parent, inControl)) return;
                el._tui_pointer_target = true;
                known.add(el);
                all.push(el);
            });
        }
        // The page's style rules are read anew, as sheets come and go.
        this.pointerRules = undefined;
        this.pointerScan = targetRules ? this.scanPointerTargets(scopes) : [];
        this.scopes = scopes;
        if (this.restyled) this.restyled.clear();

        this.discovered = all;
        this.discoveredAt = performance.now();
        this.discoveryDirty = false;
        return all;
    }

    refreshCandidates() {
        if (!this.candidatesDirty) return;
        this.linkGroups = new Map();

        // Step A: what could be a target (see discover), kept while the page
        // does not change; then what it kept, checked against the page as
        // it is drawn now.
        const targetRules = window.TuiTargetRules;
        let all = this.discover().filter(el => el.isConnected);
        if (targetRules) {
            this.pointerTargets(new Set(all)).forEach(target => all.push(target));
        }

        // 2. Filter candidates
        // The window's size, read once: read for each of thousands of
        // elements it was 6ms a key press on Wikipedia.
        const viewport = { width: window.innerWidth, height: window.innerHeight };
        this.candidates = all.filter(el => {
            const rect = this.rectOf(el);

            // Near enough to the screen to be worth navigating to?
            // Not the viewport exactly: the next row down a column usually sits
            // just past the bottom edge, and clipping it there made ArrowDown
            // leave the column for whatever sidebar item happened to be visible.
            // See view-rules.js for why the band reaches past top and bottom but
            // not past the sides.
            // First, because it is the cheapest check and drops the most: on
            // Wikipedia 226 of 6698 elements are within reach, and running
            // the checks below (styles, text, ancestors) on all of them took
            // 140ms a key press.
            if (window.TuiViewRules) {
                if (!window.TuiViewRules.withinReach(rect, viewport, this.reachRatio)) return false;
            } else if (rect.bottom < 0 || rect.top > viewport.height ||
                       rect.right < 0 || rect.left > viewport.width) {
                return false;
            }

            // Visibility Check
            // Hidden parent. A fixed element has no offsetParent either,
            // however visible: Target's full-window bot check is a fixed
            // <iframe>, and with it dropped there was no way to reach it.
            // Whether it is really shown is checked below.
            if (el.offsetParent === null && window.getComputedStyle(el).position !== 'fixed') {
                return false;
            }

            // FILTER: Negative Tabindex on native controls (unless part of a widget)
            // This excludes helper inputs used by libraries (e.g. Jira, React-Select)
            // A -1 the engine gave the element itself (see focusElement) says
            // nothing about the page hiding it.
            if (el.getAttribute('tabindex') === '-1' && !el._tui_tabindex) {
                // Allow if currently focused (user is already there)
                if (this.deepActiveElement() !== el) {
                    const tagName = el.tagName;
                    if (['INPUT', 'BUTTON', 'SELECT', 'TEXTAREA', 'A'].includes(tagName)) {
                        // Check for Roving Tabindex roles that SHOULD be reachable via arrow keys
                        const role = el.getAttribute('role');
                        const rovingRoles = ['menuitem', 'menuitemradio', 'menuitemcheckbox', 'option', 'gridcell', 'tab', 'treeitem', 'listitem'];
                        if (!role || !rovingRoles.includes(role)) {
                            // Also allow if this element is part of a roving tabindex group
                            // (e.g. WhatsApp navbar buttons inside <header tabindex="0">)
                            // or a button of a message box (see isEditorButton).
                            if (!this.isRovingTabindexMember(el) && !this.isEditorButton(el)) {
                                return false;
                            }
                        }
                    }
                }
            }

            // FILTER: Tiny elements (1px spacing hacks, etc.)
            // Skip links are often 1x1 pixels. We require a minimum interactive size.
            if (rect.width < 4 || rect.height < 4) {
                return false;
            }

            // Computed style check (expensive, maybe optimize later if slow)
            const style = window.getComputedStyle(el);
            const opacity = parseFloat(style.opacity);
            if (style.display === 'none' || style.visibility === 'hidden') {
                return false;
            }
            // A see-through input is how custom controls are drawn: the real
            // input sits invisible over or beside a styled box, and Tab
            // reaches it. Wikipedia's Appearance radios are all of these, and
            // Amazon draws every button that way, the product thumbnails and
            // "Add to Cart" included, at opacity 0.01.
            if (opacity < 0.05 && !(el.tagName === 'INPUT' && el.type !== 'hidden' && !el.disabled)) {
                return false;
            }

            // FILTER: Parent explicitly marked as non-focusable (often hides internal inputs)
            // This fixes Jira resize handles where a SPAN[tabindex="-1"] wraps a hidden INPUT
            if (el.parentElement && el.parentElement.getAttribute('tabindex') === '-1') {
                // Exception: TUI itself set this wrapper (shouldTrapArrows pattern).
                // parent._tui_input === el means we own this tabindex, so never filter it.
                if (el.parentElement._tui_input === el) {
                    // allow through
                } else if (el.parentElement._tui_tabindex) {
                    // The -1 is the engine's, given when a text box beside
                    // this control took the ring. GitHub's clone URL shares
                    // its wrapper with a copy button, and from the first
                    // visit to the box on, the button could not be reached.
                } else if (el.getAttribute('tabindex') === '0') {
                    // It put itself in the tab order, so it is no hidden
                    // helper. YouTube's sidebar entries are paper-items with
                    // tabindex=0 inside an <a tabindex=-1>, and every one was
                    // dropped: ArrowDown went from the menu to the footer.
                } else if (this.isGridCellControl(el)) {
                    // The wrapper's -1 is the grid's doing.
                } else if (!el.isContentEditable) {
                    // Exception: contenteditable elements inside a tabindex=-1 wrapper are REAL
                    // interactive inputs (e.g. Telegram's message box). The wrapper uses tabindex=-1
                    // purely for programmatic focus management — not to hide the element.
                    // Never filter these out; they are valid navigation targets.
                    // Nor are items of a widget whose container keeps the -1
                    // (see target-rules.js).
                    const widgetItem = targetRules
                        ? targetRules.isWidgetItem(el)
                        : ['row', 'grid', 'list', 'menu', 'menubar', 'tablist', 'treegrid'].includes(el.parentElement.getAttribute('role'));
                    if (!widgetItem) {
                        return false;
                    }
                }
            }

            // FILTER: Tiny inputs (often used for focus traps or file uploads)
            if (el.tagName === 'INPUT') {
                const type = el.type ? el.type.toLowerCase() : 'text';
                // Removed 'range' from specific exclusions - visible sliders should be > 10px
                if (type !== 'checkbox' && type !== 'radio') {
                    if (rect.width < 10 || rect.height < 10) {
                        return false;
                    }
                }
            }

            // FILTER: Clipped elements (Accessibly Hidden pattern)
            // Many sites use clip: rect(0 0 0 0) or clip-path to hide skip links visually
            if (style.clip === 'rect(0px, 0px, 0px, 0px)' ||
                style.clip === 'rect(0 0 0 0)' ||
                style.clipPath === 'inset(50%)' ||
                (style.width === '1px' && style.height === '1px' && style.overflow === 'hidden')) {
                return false;
            }

            // FILTER: "Skip to Content" text check
            // If the element text explicitly says "Skip to", it's likely a hidden navigation aid.
            // These should only be candidates if they are ALREADY focused (i.e. user Tabbed to them).
            if (this.deepActiveElement() !== el) {
                const text = (el.textContent || '').toLowerCase().trim();
                if (text.startsWith('skip to ') || text === 'skip navigation' || text === 'skip main navigation') {
                    return false;
                }
            }

            // Details/Summary Check
            const details = el.closest('details');
            if (details && !details.open) {
                // If details is closed, only the summary (and elements inside it) should be visible
                const summary = details.querySelector('summary');
                if (summary && (el === summary || summary.contains(el))) {
                    // It's the summary or inside it -> OK
                } else {
                    return false; // Hidden content inside closed details
                }
            }

            // Nothing inside an inert subtree can take focus. Healthline keeps
            // its closed menu laid over the page as an inert box, and ArrowDown
            // from the logo spent every try on its buttons, each refused, so
            // the ring never moved.
            if (this.composedClosest(el, '[inert]')) return false;

            // Exclude aria-hidden elements (decorative dividers, spacers, etc.)
            // EXCEPTION: Allow LABELs with aria-hidden since they often control inputs
            // in modern accessibility patterns (prevents duplicate screen reader announcements)
            if (el.getAttribute('aria-hidden') === 'true') {
                // Labels with 'for' attribute are functional, not decorative
                if (el.tagName === 'LABEL' && el.hasAttribute('for')) {
                    // Keep this label - it controls an input
                } else if (this.isHiddenFromReadersOnly(el)) {
                    // A control the page hides from screen readers, not from
                    // the eye or the mouse.
                } else {
                    return false;  // Filter out other aria-hidden elements
                }
            }

            // Exclude "show-on-focus" skip links (accessibility pattern)
            // These elements are only visible when focused via Tab key and should not be
            // part of spatial navigation candidates
            const classNames = el.className;
            if (typeof classNames === 'string') {
                const lowerClass = classNames.toLowerCase();
                if (lowerClass.includes('show-on-focus') ||
                    lowerClass.includes('skip-to') ||
                    lowerClass.includes('skip-link') ||
                    lowerClass.includes('jump-link') ||      // Wikipedia pattern
                    lowerClass.includes('jump-to') ||        // Variation
                    lowerClass.includes('sr-only-focusable')) {
                    return false;
                }
            }

            // Filter out auxiliary UI elements (touch targets, ripples, overlays, etc.)
            if (this.isAuxiliaryElement(el)) {
                return false;
            }

            // Ad slots on news sites (see target-rules.js).
            if (targetRules && targetRules.isAdFrame(el)) {
                return false;
            }

            // CRITICAL FIX: Stricter LABEL filtering
            // Labels are only interactive if:
            // 1. They have a tabindex (custom implementation)
            // 2. They point to a valid, focusable input (native behavior)
            if (el.tagName === 'LABEL') {
                const hasTabindex = el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1';
                if (hasTabindex) return true; // Explicitly interactive

                const forId = el.getAttribute('for');
                if (forId) {
                    const targetInput = document.getElementById(forId);
                    if (targetInput) {
                        // Check if target is focusable
                        const targetStyle = window.getComputedStyle(targetInput);
                        const targetRect = targetInput.getBoundingClientRect();

                        // If target is hidden, disabled, or not focusable, the label is useless
                        if (targetInput.disabled ||
                            targetStyle.display === 'none' ||
                            targetStyle.visibility === 'hidden' ||
                            targetInput.getAttribute('type') === 'hidden' ||
                            targetInput.getAttribute('aria-hidden') === 'true' ||
                            targetRect.width === 0 || targetRect.height === 0 ||
                            targetInput.getAttribute('tabindex') === '-1') {
                            return false;
                        }
                        // Target is valid -> Keep label (it will redirect focus)
                        return true;
                    }
                }
                // No tabindex and no valid target -> Skip (it's just text)
                return false;
            }

            // NOTE: BUTTON[tabindex="-1"] is already handled by Filter 1 above
            // (which now also detects roving tabindex group members via isRovingTabindexMember).

            // FILTER: Elements that are explicitly aria-hidden
            // (Unless they are labels, which we handled above)
            if (el.getAttribute('aria-hidden') === 'true' && !this.isHiddenFromReadersOnly(el)) {
                return false;
            }


            // NEW: Interactive Validation for Generic Elements
            // Many web apps use tabindex on wrapper divs for focus management,
            // but these aren't actually clickable. We need to validate them.
            // Custom elements count as generic too (see target-rules.js).
            const isGenericElement = targetRules
                ? targetRules.isGenericTag(el)
                : ['DIV', 'SPAN', 'LI', 'TR', 'TD', 'UL', 'OL', 'NAV', 'SECTION', 'ARTICLE', 'ASIDE', 'HEADER', 'FOOTER', 'MAIN'].includes(el.tagName);

            if (isGenericElement && el.hasAttribute('tabindex')) {
                // If it's a semantic interactive element, always keep it
                if (['INPUT', 'TEXTAREA', 'IFRAME', 'BUTTON', 'A', 'SELECT', 'SUMMARY'].includes(el.tagName)) {
                    // Keep native interactive elements
                } else {
                    // It's a generic element with tabindex.
                    // Check if it LOOKS clickable or has interactive role
                    // Includes a row of a grid, such as a file in Drive's list.
                    const hasInteractiveRole = targetRules
                        ? targetRules.hasInteractiveRole(el)
                        : ['button', 'link', 'menuitem', 'tab', 'option', 'treeitem', 'gridcell', 'listitem'].includes(el.getAttribute('role'));
                    const looksClickable = style.cursor === 'pointer';

                    // Exception: allow wrapper divs that contain a contenteditable (e.g. Telegram's
                    // div.input-message-container[tabindex="-1"]).  These are genuine text-input containers
                    // whose cursor is 'text', not 'pointer', so they'd be wrongly rejected by the checks
                    // above.  Enter on such a wrapper goes into the contenteditable (see editableHeldBy),
                    // so the user can type.
                    const containsEditable = !hasInteractiveRole && !looksClickable &&
                        !!el.querySelector(EDITABLE);

                    if (!hasInteractiveRole && !looksClickable && !el.isContentEditable && !containsEditable) {
                        // It's a generic wrapper with tabindex but no interactive indicators.
                        // REJECT IT to avoid noise (large containers, focus traps, etc.)
                        return false;
                    }

                    // Reject large containers regardless of which indicator let them through
                    // (cursor:pointer inheritance OR containsEditable deep inside).
                    // The containsEditable exception was designed for small wrappers like Telegram's
                    // message input div — NOT for whole-column containers that happen to have a
                    // compose box buried inside. Real interactive widgets fit well within 20% of the
                    // viewport; full-column/page containers (Twitter timeline, feed sections) do not.
                    if (!hasInteractiveRole && !el.isContentEditable) {
                        const viewportArea = window.innerWidth * window.innerHeight;
                        if (rect.width * rect.height > viewportArea * 0.2) {
                            return false;
                        }
                    }
                }
            }

            return true;
        });

        // The page's video is one stop as a whole, and its buttons are
        // inside it (see outsidePlayer).
        const player = this.mainPlayer();
        if (player) {
            const place = player.getBoundingClientRect();
            const rules = window.TuiVideoRules;
            // Not again as the box inside it that takes focus, or the picture.
            this.candidates = this.candidates.filter(c => c !== player &&
                !(this.composedContains(player, c) && (c.tagName === 'VIDEO' || rules.samePlace(c.getBoundingClientRect(), place))));
            if (!window.TuiViewRules || window.TuiViewRules.withinReach(this.rectOf(player), viewport, this.reachRatio)) {
                this.candidates.push(player);
            }
        }

        this.linkGroups = null;
        this.candidatesDirty = false;
        LOG.detail('candidates-refreshed', { count: this.candidates.length });
    }

    findBestCandidate(currentRect, key, currentEl, mode) {
        // The closest few, for the log; set only when there was a contest.
        this.lastRanking = undefined;
        const reachable = this.outsidePlayer(currentEl);
        if (!currentRect) {
            // Corner case: No focus. Pick top-left most visible element or first one.
            // If we have no origin, we can't do directional relative navigation effectively.
            // Fallback: Pick the first candidate in the list (usually top-left in DOM order).
            // Candidates now reach past the fold, so prefer one the user can see
            // before falling back to the first of them.
            // And one nothing lies over: with a dialog or a bot check over
            // the page (Target), the first press went to the page's first
            // button, out of sight behind it.
            // Without the ones that just refused focus, or a retry picks the
            // same one again.
            const onScreen = window.TuiViewRules
                ? this.candidates.filter(c => reachable(c) && !this.refusedFocus(c) && window.TuiViewRules.onScreen(this.rectOf(c)))
                : [];
            // Tested at the middle of the part on screen: a carousel card
            // half past the left edge has its middle off the window, where
            // nothing is hit, and it passed as uncovered. On Rotten Tomatoes
            // the first press went to one, behind the cookie wall's backdrop.
            const uncovered = onScreen.filter(c => {
                const r = this.rectOf(c);
                const x = (Math.max(r.left, 0) + Math.min(r.right, window.innerWidth)) / 2;
                const y = (Math.max(r.top, 0) + Math.min(r.bottom, window.innerHeight)) / 2;
                const hit = this.deepElementFromPoint(x, y);
                return !!hit && (hit === c || this.composedContains(c, hit) || this.composedContains(hit, c));
            });
            // By where it is drawn, not where it is in the markup: a card
            // pinned to a corner often comes before the header (LinkedIn).
            if (uncovered.length) {
                const rtl = getComputedStyle(document.documentElement).direction === 'rtl';
                return uncovered[window.TuiViewRules.firstInReadingOrder(uncovered.map(c => this.rectOf(c)), rtl)];
            }
            return onScreen[0] || (this.candidates.length > 0 ? this.candidates[0] : null);
        }

        // Special case: ArrowDown from an open SUMMARY → enter popup in DOM order
        if (key === 'ArrowDown' && currentEl && currentEl.tagName === 'SUMMARY') {
            const details = currentEl.parentElement;
            if (details && details.tagName === 'DETAILS' && details.open) {
                const firstDescendant = this.candidates.find(
                    c => c !== currentEl && details.contains(c)
                );
                if (firstDescendant) return firstDescendant;
            }
        }

        const scored = [];

        // Determine if we are currently starting from a sticky/fixed context (e.g. Header)
        // BUG FIX: Also treat semantic navigation regions (HEADER, NAV) as "Sticky/Anchor" regions.
        // This ensures that navigating FROM a header (even if not CSS sticky) to a sticky sidebar doesn't incur a penalty.
        // A step in by the frame's edge comes from outside the page (see
        // stepInFromEdge), as from a header: a pinned toolbar along that edge
        // is the first thing it meets. Penalised, ArrowDown from AWS's header
        // passed the frame's own toolbar for a table heading below it.
        const currentIsSticky = this.enteringFrame ||
            (currentEl ? (this.isSticky(currentEl) || this.inPageBar(currentEl)) : false);

        const cover = this.windowCover();
        const focused = this.deepActiveElement();

        this.candidates.forEach(cand => {
            if (!reachable(cand)) return;
            // Staying in the box the ring scrolls in (see stepUntilFocused).
            if (this.keepInside && !this.inScrollBox(this.keepInside, cand)) return;
            // Stepping down out of a bar pinned to the bottom: not back into it.
            if (this.leavingBar && this.composedContains(this.leavingBar, cand)) return;
            // Nor, once left, on the next steps down the page: on PayPal
            // ArrowDown went back and forth between the page and its cookie
            // strip, which lies below everything on screen. Up still reaches
            // it, and so does Down at the end of the page.
            if (this.leftBar && key === 'ArrowDown' && this.composedContains(this.leftBar, cand) &&
                this.canScrollPage(key)) return;

            // Skip self - ENHANCED to prevent navigation loops
            // Check multiple conditions:
            // 1. Don't select lastActiveElement (tracked wrapper)
            if (cand === this.lastActiveElement) {
                return;
            }

            // 2. Don't select the actual DOM focused element, when it is
            //    where the ring stands or inside it. Focus anywhere else was
            //    put there by the page: an app portal's grid of tiles moves
            //    focus to the next tile on the same arrow press, before the
            //    engine hears it, and skipping that tile as "self" sent the
            //    ring to the tile two along, every time.
            if (cand === focused && (!currentEl || this.composedContains(currentEl, focused))) {
                return;
            }

            // 3. If lastActiveElement is a wrapper with a child input, skip both wrapper AND child
            if (this.lastActiveElement && this.lastActiveElement._tui_input) {
                if (cand === this.lastActiveElement._tui_input) {
                    return;
                }
            }

            // 4. Don't select currentEl if it was passed explicitly
            if (currentEl) {
                if (cand === currentEl) return;

                // CRITICAL FIX: Don't select ANCESTORS of the current element
                // Navigating from Input -> Parent Div/Label is almost never desired and causes loops
                // Unless it is drawn as its head, clear of the current
                // element (see headRect): an open folder's row lies above
                // its files, and ArrowUp from the first file went past it,
                // and past every folder above, out of the tree.
                if (this.composedContains(cand, currentEl)) {
                    const head = currentRect && this.headRect(cand, cand.getBoundingClientRect());
                    if (!head || (head.bottom > currentRect.top && head.top < currentRect.bottom &&
                        head.right > currentRect.left && head.left < currentRect.right)) return;
                }

                // CRITICAL FIX: Don't select LABELs that control the current input
                if (cand.tagName === 'LABEL' && cand.getAttribute('for') === currentEl.id) return;
                // Nor, on a wrapper, the label of the input it holds: it leads
                // straight back to the same field (Booking.com's destination).
                if (cand.tagName === 'LABEL' && cand.control &&
                    (cand.control === currentEl || cand.control === currentEl._tui_input)) return;
            }

            // 5. Skip elements that recently failed to receive focus
            if (this.refusedFocus(cand)) {
                return;
            }

            let rect = this.rectOf(cand);
            // Up to a cut element, from what is drawn over its end or lies
            // below the cut: it ends where it is cut (see shownRect).
            if (key === 'ArrowUp' && rect.top < currentRect.top && rect.bottom > currentRect.top + 5 &&
                rect.left < currentRect.right && rect.right > currentRect.left) {
                rect = this.shownRect(cand) || rect;
            }

            // Step B: Spatial Filtering (Cone of Vision / Quarter Plane)
            let isValid = false;

            switch (key) {
                case 'ArrowRight':
                    isValid = rect.left >= currentRect.right - 5;
                    break;
                case 'ArrowLeft':
                    isValid = rect.right <= currentRect.left + 5;
                    break;
                case 'ArrowDown':
                    isValid = rect.top >= currentRect.bottom - 5;
                    break;
                case 'ArrowUp':
                    isValid = rect.bottom <= currentRect.top + 5;
                    break;
            }

            if (!isValid) return;

            const targetIsSticky = this.isSticky(cand);
            let score;

            if (mode === 'extreme') {
                // Home/End: stay on the line and take the furthest one. The cone
                // above already guaranteed the direction, so all that is left is
                // membership of the line and reach along it.
                if (!window.TuiLineRules) return;

                const axis = window.TuiLineRules.axisOf(key);
                if (!window.TuiLineRules.sameLine(currentRect, rect, axis)) return;

                // Negated, so the furthest element wins the lowest-score contest
                // this loop already runs.
                score = -window.TuiLineRules.reach(rect, key);

                // No sticky penalty here on purpose. "The last one on this row"
                // should mean exactly that; a hidden weighting would make the
                // key land somewhere the user cannot predict from the layout.
            } else {
                // Nearly straight up or down is not left or right. See strays.
                // Unless nothing else is that way (see stepUntilFocused).
                if (!this.anyRow && window.TuiLineRules && window.TuiLineRules.strays(currentRect, rect, key)) return;

                // Nor does left or right scroll the page to another row. On
                // Walmart ArrowRight at the end of a row went 330px up to a
                // carousel arrow above the window, and on Pinterest ArrowLeft
                // from a form field scrolled 500px down to the footer's logo.
                // A pinned column beside the page (Wikipedia) is on screen.
                if ((key === 'ArrowLeft' || key === 'ArrowRight') && window.TuiLineRules && window.TuiViewRules &&
                    !window.TuiLineRules.sameLine(currentRect, rect, window.TuiLineRules.HORIZONTAL) &&
                    !window.TuiViewRules.onScreen(rect)) return;

                // Step C: The Distance/Priority Formula
                score = this.getDistance(currentRect, rect, key);

                // Penalize FIXED/STICKY elements to prevent them from hijacking navigation
                // when they visually overlap or are geometrically closer than the scrolling content.
                // BUG FIX: Only apply penalty if we are moving FROM non-sticky TO sticky.
                // If we are already in a sticky container (like Header), we should be able to move to other sticky containers (Sidebar) freely.
                // Nor is a modal dialog: it is open over the page to be used.
                // Google Calendar draws an event's details in a fixed layer,
                // with no backdrop, and ArrowRight from the side menu passed
                // the whole dialog for an event behind it.
                if (targetIsSticky && !currentIsSticky && !this.adjoinsRing(cand, currentRect) &&
                    !this.inModalDialog(cand) && !this.restsInColumn(cand, currentRect, key)) {
                    score += 500;

                    // A sideways step never leaves its row for a pinned bar. On
                    // USA Today, ArrowRight from the end of a sidebar row went
                    // 307px up into the masthead, because that was the only
                    // thing further right on the page, penalty or not.
                    // A pinned side column is still a column, though: on
                    // Wikipedia the sticky Appearance menu is what lies to the
                    // right of the article, and skipping it sent ArrowRight
                    // 700px up to Donate. A floating button is no column,
                    // though: Microsoft's Back to Top, pinned in the corner,
                    // took ArrowRight 420px down from a button mid-page.
                    const sideways = key === 'ArrowLeft' || key === 'ArrowRight';
                    if (sideways && !this.anyRow && window.TuiLineRules &&
                        !window.TuiLineRules.sameLine(currentRect, rect, window.TuiLineRules.axisOf(key))) {
                        const pinned = this.pinnedAncestor(cand);
                        const box = pinned ? pinned.getBoundingClientRect() : null;
                        const column = !!box && box.height >= box.width * 1.5 && box.height >= window.innerHeight * 0.3;
                        if (!column) return;
                    }

                    // A widget floating in a corner, neither a bar across the
                    // page nor a column down it, costs more again. It is always
                    // on screen, so it was always "near": ArrowDown on
                    // Microsoft's home page left a panel for Back to Top rather
                    // than the next panel's link. With nothing else that way it
                    // is still reached, but only once the page cannot scroll
                    // on: Walmart's Sparky button took ArrowDown whenever the
                    // next row was out of reach, and from a pinned button
                    // every further ArrowDown only scrolled the page under it.
                    const floating = this.pinnedAncestor(cand);
                    if (floating) {
                        const fb = floating.getBoundingClientRect();
                        const bar = fb.width >= window.innerWidth * 0.5;
                        const col = fb.height >= fb.width * 1.5 && fb.height >= window.innerHeight * 0.3;
                        if (!bar && !col) {
                            if (this.canScrollPage(key)) return;
                            score += 1000;
                        }
                    }
                } else if (targetIsSticky && currentIsSticky && currentEl && this.isFootWidget(cand, currentEl) &&
                           !this.adjoinsRing(cand, currentRect)) {
                    // The same widget is no nearer from a pinned header. On
                    // HubSpot the chat window floats in the bottom right
                    // corner, straight below the header's "Get started"
                    // button, and ArrowDown from there went to the chat
                    // rather than down the page. Only a widget at the foot
                    // of the window: a header's menus hang from the top.
                    if (this.canScrollPage(key)) return;
                    score += 1000;
                }

                // Neither penalty above says a side column off the ring's own
                // line is further than what lies straight ahead. On YouTube
                // the video below a filter chip lay past its tall thumbnail,
                // which takes no focus, and ArrowDown left the page for the
                // side menu, one step across and just below. ArrowUp from that
                // video went the same way, not back to the chip: both are
                // pinned, so both paid the penalty above.
                if (targetIsSticky && currentEl && !this.enteringFrame &&
                    this.besidePinnedColumn(cand, currentEl, currentRect, rect, key)) {
                    score += 500;
                }
            }

            scored.push({ cand, rect, score });
        });

        // Nearest first, then the first one nothing hides (isBlocked). Asked
        // of every candidate that way, the check was 11ms a key press on
        // Wikipedia. The sort is stable, so of equal scores the first in the
        // page still wins; a score that is no number, or Infinity, never does.
        const rank = (s) => (s.score < Infinity ? s.score : Infinity);
        scored.sort((a, b) => rank(a) - rank(b));
        const clear = (s) => {
            if (s.clear === undefined) s.clear = !this.isBlocked(s.cand, s.rect, currentEl, cover);
            return s.clear;
        };
        // Up and down keep to an open menu that takes no focus (see
        // isUnfocusedMenuItem), from its button or from an item, to its end.
        // Gmail's lies over the messages, and where a message began level
        // with the next item, ArrowDown left the menu for the message.
        const menu = mode !== 'extreme' && (key === 'ArrowDown' || key === 'ArrowUp') ? this.openMenuAt(currentEl) : null;
        const inMenu = menu && scored.find(s => s.score < Infinity && menu.contains(s.cand) && clear(s));
        let best = inMenu || scored.find(s => s.score < Infinity && clear(s));
        // A button alone on the row the step would pass over (see isPassedOver).
        // Not a link: in running text each line may hold one off to the side,
        // and on MDN ArrowDown went from link to link across a paragraph
        // rather than on to the example below it.
        const isButton = (el) => el.matches('button, input[type="submit"], input[type="button"], [role="button"]');
        if (best && !inMenu && mode !== 'extreme' && (key === 'ArrowDown' || key === 'ArrowUp') && window.TuiLineRules) {
            const down = key === 'ArrowDown';
            const upper = down ? currentRect : best.rect;
            const lower = down ? best.rect : currentRect;
            const between = scored.filter(s => s !== best && s.score < Infinity &&
                s.rect.top >= upper.bottom && s.rect.bottom <= lower.top && isButton(s.cand));
            if (between.length) {
                const rects = this.candidates.map(c => this.rectOf(c));
                best = between.find(s => window.TuiLineRules.isPassedOver(s.rect, upper, lower, rects) && clear(s)) || best;
            }
        }
        if (best && !inMenu && mode !== 'extreme') {
            best = this.restOfItem(scored, best, currentEl, key, clear) ||
                this.straightAhead(scored, best, currentRect, key, clear) ||
                this.restOfColumn(scored, best, currentEl, currentRect, key, clear) ||
                this.restOfBar(scored, best, currentEl, currentRect, key, clear) || best;
        }
        let bestCandidate = best ? best.cand : null;

        // A box taller than the window, with stops of its own, is entered
        // rather than stopped on: the ring around it shows nothing of where
        // it is. Gmail makes an open message one focusable list item, and
        // ArrowLeft from the side panel ringed the whole message, never the
        // link inside it level with the start.
        // So is a list item that does nothing itself, whatever its size: a
        // shorter Gmail message took the ring as a whole, and the next
        // ArrowDown stepped past it to Reply, never reaching its links.
        // What it holds then competes with what lies beyond it: the box came
        // first only because it reached the ring's line, and what it holds
        // may be far from it. Google Calendar's day column runs the whole
        // height of the week, and ArrowRight from the side menu went to an
        // event 260px down it, past the event's details open level with it.
        if (bestCandidate && mode !== 'extreme') {
            const box = scored.find(s => s.cand === bestCandidate).rect;
            if (box.height > window.innerHeight || this.isPlainListItem(bestCandidate)) {
                const inside = scored.filter(s => s.cand !== bestCandidate && s.score < Infinity &&
                    this.composedContains(bestCandidate, s.cand) && clear(s));
                if (inside.length) {
                    const held = inside.reduce((a, b) => (b.score < a.score ? b : a));
                    const beyond = scored.find(s => s.cand !== bestCandidate && s.score < held.score &&
                        !this.composedContains(bestCandidate, s.cand) && clear(s));
                    bestCandidate = (beyond || held).cand;
                }
            }
        }

        // Only the five nearest are described, so a long list costs a sort, not a log line each.
        const nearest = [];
        for (const s of scored) {
            if (nearest.length === 5) break;
            if (clear(s)) nearest.push(s);
        }
        this.lastRanking = nearest
            .map(s => `${LOG.describe(s.cand, s.rect)} =${Math.round(s.score)}`).join(' | ') || 'none that way';

        return bestCandidate;
    }

    /**
     * The stop of the ring's own item that a step up or down out of the item
     * would pass over, or null.
     *
     * Inside an item, the next item is as wide as the list and always
     * straight ahead, while the item's own next stop may lie a little to the
     * side. In Slack a message's "5 replies" starts 10px right of the link
     * above it, and ArrowDown from the link went one pixel's score past it
     * to the next message. In Jira "Show full description" is left of the
     * link above it, and the arrow left the description without it.
     *
     * Only one about as near as what lies beyond: in a wide panel, a link
     * far across in another column is not what comes next.
     */
    restOfItem(scored, best, currentEl, key, clear) {
        if (!currentEl || (key !== 'ArrowDown' && key !== 'ArrowUp')) return null;
        const ABOUT_AS_NEAR = 1.5;
        const stops = new Set(this.candidates);
        let item = this.composedParent(currentEl);
        while (item && !stops.has(item)) item = this.composedParent(item);
        if (!item || this.composedContains(item, best.cand)) return null;
        return scored.find(s => s.score <= best.score * ABOUT_AS_NEAR && this.composedContains(item, s.cand) &&
            (key === 'ArrowDown' ? s.rect.bottom <= best.rect.top + 5 : s.rect.top >= best.rect.bottom - 5) &&
            clear(s)) || null;
    }

    /**
     * On a step up or down about to leave the line: the stop straight ahead
     * that is about as near as best (see winsTie in line-rules.js), or null.
     * Not one inside best: the ring stops on an item before what it holds.
     */
    straightAhead(scored, best, currentRect, key, clear) {
        const rules = window.TuiLineRules;
        if (!rules) return null;
        return scored.find(s => s !== best && rules.winsTie(currentRect, s.score, best.rect, key) &&
            rules.sameLine(currentRect, s.rect, rules.VERTICAL) &&
            !this.composedContains(best.cand, s.cand) && clear(s)) || null;
    }

    /**
     * On a step up or down with nothing straight ahead: the stop of the
     * ring's own side column that is about as near as best, which lies in
     * another one, or null. In Gmail the arrow that opens Categories stands
     * left of the folders' names, and ArrowUp from it went to Meet, in the
     * bar of apps beside the folders, and not to Drafts just above.
     */
    restOfColumn(scored, best, currentEl, currentRect, key, clear) {
        if (!currentEl || (key !== 'ArrowDown' && key !== 'ArrowUp') || !window.TuiLineRules) return null;
        const ABOUT_AS_NEAR = 1.5;
        const COLUMN_RATIO = 1 / 3;
        if (window.TuiLineRules.sameLine(currentRect, best.rect, window.TuiLineRules.VERTICAL)) return null;
        // The widest box around the ring that best is not in, a column wide at most.
        let column = null;
        for (let node = this.composedParent(currentEl); node && node !== document.body; node = this.composedParent(node)) {
            if (node.nodeType !== 1) continue;
            if (this.composedContains(node, best.cand) ||
                node.getBoundingClientRect().width > window.innerWidth * COLUMN_RATIO) break;
            column = node;
        }
        if (!column) return null;
        const box = column.getBoundingClientRect();
        if (best.rect.right > box.left && best.rect.left < box.right) return null;
        return scored.find(s => s.score <= best.score * ABOUT_AS_NEAR && this.composedContains(column, s.cand) &&
            clear(s)) || null;
    }

    /**
     * On a step left or right about to leave the ring's row: the next stop
     * on that row in the ring's own pinned bar, or null. Gmail's toolbar has
     * its buttons at both ends, and ArrowLeft from the right end climbed to
     * the page's header, which was nearer than the buttons at the left.
     */
    restOfBar(scored, best, currentEl, currentRect, key, clear) {
        if (!currentEl || (key !== 'ArrowLeft' && key !== 'ArrowRight') || !window.TuiLineRules) return null;
        const inRow = (rect) => window.TuiLineRules.sameLine(currentRect, rect, window.TuiLineRules.HORIZONTAL);
        if (inRow(best.rect)) return null;
        const bar = this.pinnedAncestor(currentEl);
        if (!bar || this.composedContains(bar, best.cand)) return null;
        return scored.find(s => s.score < Infinity && inRow(s.rect) && this.composedContains(bar, s.cand) && clear(s)) || null;
    }

    /**
     * Is a candidate hidden where it stands: under something else (asked of
     * the browser with elementFromPoint), cut away by a box that clips it, or
     * behind a cover over the window? The costliest check of a step, so
     * findBestCandidate asks it of the nearest candidates only.
     */
    isBlocked(cand, rect, currentEl, cover) {
        // Check for Overlapping Elements (Visual Obstruction)
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;
        const topEl = this.deepElementFromPoint(centerX, centerY);

        // The hit missed the candidate: it may have been cut away by a box
        // that hides its overflow. weather.com parks its hourly carousel's
        // back button just outside the carousel, where it cannot be seen,
        // and ArrowLeft from a daily row went 660px up to it. See
        // clipState. Nothing is hit when the middle is off the window.
        const hitSelf = topEl && (topEl === cand || this.composedContains(cand, topEl));

        // Under a cover over the whole window, only what is in it or drawn
        // above it can be used. That also rules out what is off screen,
        // where there is nothing to hit, and what sits behind a bar on
        // top of the cover, such as Reuters' consent banner.
        if (cover && !hitSelf && !this.composedContains(cover, cand)) return true;
        const clip = hitSelf ? 'visible' : this.clipState(cand, rect, currentEl);
        if (clip === 'clipped') return true;

        if (clip !== 'scrollable' && topEl && !this.composedContains(cand, topEl) && !this.composedContains(topEl, cand)) {
            // FIX: Allow Label <-> Input obstruction
            // If the candidate is a label and it's obscured by its target input (or vice versa), that's fine.
            // This happens with custom checkboxes/radios where the input is on top of the label.
            let isRelatedControl = false;
            if (cand.tagName === 'LABEL' && cand.getAttribute('for') === topEl.id) {
                isRelatedControl = true;
            } else if (topEl.tagName === 'LABEL' && topEl.getAttribute('for') === cand.id) {
                isRelatedControl = true;
            }

            if (isRelatedControl) {
                // Valid obstruction by related control -> Allow
            } else if (this.isSeeThroughLayer(topEl, cand)) {
                // An empty layer drawn over its own box shows what is under it.
            } else if (this.spillsFromRing(currentEl, topEl, centerX, centerY)) {
                // Drawn by the ring's own element, and gone once the ring leaves it.
            } else {
                // BUG FIX: Allow navigation to elements obscured by fixed/sticky containers (headers/footers)
                // We must traverse up the tree because elementFromPoint might return a child of the fixed element.
                // A hover card that says it is not there does not hide what
                // is under it either. Wikipedia's page previews stay open
                // over the next paragraph after focus has moved on, marked
                // aria-hidden, and every link under them was skipped.
                // Only the whole card, though: an icon marked so inside a
                // dialog still has the dialog around it. Google Calendar's
                // event details hide their icons that way, and the arrows
                // went to the buttons behind the dialog instead of its links.
                let isObstructingFixed = false;
                let obstacle = topEl;
                while (obstacle && obstacle !== document.body) {
                    const hidden = obstacle.getAttribute && obstacle.getAttribute('aria-hidden');
                    if ((hidden === '' || hidden === 'true' ||
                        (obstacle.getAttribute && obstacle.getAttribute('role') === 'tooltip')) &&
                        !this.drawnAround(obstacle, cand)) {
                        isObstructingFixed = true;
                        break;
                    }
                    const style = window.getComputedStyle(obstacle);
                    // Nor does a cover that cannot be seen. eBay hides a
                    // carousel's disabled back arrow at opacity 0, right
                    // over the first chip, and ArrowDown passed the chip
                    // for the sidebar. Only up to the box they share: a
                    // transparent ancestor of both hides the candidate too.
                    if (parseFloat(style.opacity) < 0.05 && !this.composedContains(obstacle, cand)) {
                        isObstructingFixed = true;
                        break;
                    }
                    if (style.position === 'fixed' || style.position === 'sticky') {
                        // A bar or banner, which the page scrolls out from
                        // under. Not a cover over most of the window: on
                        // Target a bot check fills it, and ArrowDown went
                        // to a button behind it. Taller than an edge bar
                        // can be (see coveredEdges), it hides what it
                        // covers, unless the candidate is inside it.
                        // Nor a box floating in the middle of the window:
                        // the LA Times' terms dialog is one, and ArrowDown
                        // from its Privacy Policy link went to a page link
                        // behind it rather than to its Continue button.
                        // A bar lies along the top or bottom edge; a column
                        // down the side is let through as before.
                        const box = obstacle.getBoundingClientRect();
                        const maxBar = window.innerHeight * (window.TuiViewRules ? window.TuiViewRules.MAX_EDGE_OVERLAY_RATIO : 0.6);
                        const edges = window.TuiViewRules
                            ? window.TuiViewRules.coveredEdges(window.innerHeight, [box], 40) : { top: 1 };
                        const column = box.height >= box.width * 1.5;
                        const bar = box.height <= maxBar && (edges.top > 0 || edges.bottom > 0 || column);
                        isObstructingFixed = bar || this.composedContains(obstacle, cand);
                        break;
                    }
                    obstacle = this.composedParent(obstacle);
                }

                if (!isObstructingFixed) {
                    // Obscured by something unrelated (not a fixed/sticky header)
                    return true;
                }
            }
        }

        return false;
    }

    /**
     * Is layer an empty, see-through layer laid over a small box that holds
     * cand too? Such a layer hides nothing: Telegram lays one over a shared
     * contact's card for the ripple a click draws, and the card's button
     * under it was taken as covered. A dimmed backdrop has a colour, and a
     * click-catcher over the window lies in a box far bigger than this.
     */
    isSeeThroughLayer(layer, cand) {
        if (!layer || layer.nodeType !== 1 || layer.textContent.trim() ||
            layer.querySelector('img, svg, video, canvas, iframe, input, button, a, [role]')) return false;
        const style = window.getComputedStyle(layer);
        if (style.backgroundImage !== 'none') return false;
        const color = style.backgroundColor;
        const alpha = color === 'transparent' ? 0 : /^rgba\(/.test(color) ? parseFloat(color.split(',')[3]) : 1;
        if (alpha > 0.05) return false;
        const box = this.composedParent(layer);
        if (!box || box.nodeType !== 1 || !this.composedContains(box, cand)) return false;
        const rect = box.getBoundingClientRect();
        return rect.width * rect.height <= window.innerWidth * window.innerHeight * 0.2;
    }

    /**
     * Is the cover at (x, y) something the ring's element draws past its own
     * box? A tile lifted on focus, with a part reaching over its neighbours,
     * lies over their middles only while it has focus, and every tile beside
     * the focused one would be taken as covered. The cover counts as spilled when
     * the smallest box holding both it and the ring's element does not reach
     * (x, y): a dialog or a menu over the page holds what it covers.
     */
    spillsFromRing(currentEl, cover, x, y) {
        if (!currentEl || !cover || !currentEl.isConnected) return false;
        let common = currentEl;
        while (common && !this.composedContains(common, cover)) common = this.composedParent(common);
        if (!common || common === document.body || common === document.documentElement) return false;
        // A cover holding stops of its own is no spill but a menu the ring
        // opened, there to be stepped into, and it hides what lies under it.
        // Udemy's "My learning" opens its course list over the row of topics
        // below, and ArrowDown went to the topic hidden under the first course.
        if (cover === common) return false;
        let branch = cover;
        while (this.composedParent(branch) !== common) branch = this.composedParent(branch);
        if (this.candidates.some(c => this.composedContains(branch, c))) return false;
        const box = common.getBoundingClientRect();
        return x < box.left || x > box.right || y < box.top || y > box.bottom;
    }

    /**
     * Does a box above hidden, and not holding cand, paint a background? Then
     * hidden is a part of something drawn over cand, not the whole of it.
     * Only a box above the outermost aria-hidden counts: one inside it is
     * hidden too. Google's icons sit in two nested hidden boxes.
     */
    drawnAround(hidden, cand) {
        let drawn = false;
        for (let node = this.composedParent(hidden); node && node !== document.body && node !== document.documentElement &&
            !this.composedContains(node, cand); node = this.composedParent(node)) {
            if (node.nodeType !== 1) continue;
            const flag = node.getAttribute('aria-hidden');
            if (flag === '' || flag === 'true') {
                drawn = false;
                continue;
            }
            const style = window.getComputedStyle(node);
            const alpha = style.backgroundColor.match(/rgba\([^)]*,\s*([\d.]+)\s*\)/);
            if (style.backgroundImage !== 'none' ||
                (style.backgroundColor !== 'transparent' && !(alpha && parseFloat(alpha[1]) === 0))) drawn = true;
        }
        return drawn;
    }

    getDistance(currentRect, targetRect, direction) {
        // Distance along the direction plus a penalty for leaving the current
        // line. See stepScore in line-rules.js, which is tested against exact
        // coordinates.
        if (!window.TuiLineRules) return Infinity;
        return window.TuiLineRules.stepScore(currentRect, targetRect, direction);
    }

    isTrapElement(el) {
        // Elements that swallow focus and prevent bubbling
        return ['IFRAME', 'FRAME', 'OBJECT', 'EMBED'].includes(el.tagName);
    }

    /**
     * Detects if an element is a member of a roving tabindex group.
     * Roving tabindex is a pattern where a composite widget (toolbar, navbar, etc.)
     * owns the tab stop (tabindex="0" on the container) while child items have
     * tabindex="-1" and are navigated via arrow keys.
     * This allows TUI to include those children as spatial navigation candidates.
     */
    /**
     * A list item that is no control: not drawn to be clicked, not
     * editable. Its tabindex is for the page's own focus handling, so what
     * the user can act on is inside it.
     */
    isPlainListItem(el) {
        const targetRules = window.TuiTargetRules;
        if (!targetRules || !targetRules.isGenericTag(el) || el.isContentEditable) return false;
        const role = el.getAttribute('role');
        if (role ? role !== 'listitem' : el.tagName !== 'LI') return false;
        return getComputedStyle(el).cursor !== 'pointer';
    }

    isRovingTabindexMember(el) {
        // A grid takes every control inside its cells out of the tab order
        // until the cell is entered. GitHub's diff does this, so a review
        // thread's "Write a reply" and the comments' buttons, many levels
        // below the cell, were never reached: ArrowDown skipped the thread.
        if (this.isInGridCell(el)) return true;

        // So does a list that hands one tab stop from item to item, however
        // deep in the item the control lies. In Slack a message's "5 replies"
        // is seven levels down when a picture stands beside the text, and it
        // could be reached only while its message was the one with the stop.
        const item = el.parentElement && el.parentElement.closest('[role="listitem"][tabindex], li[tabindex]');
        if (item && this.rowOfRovingList(item)) return true;

        // Walk up ancestors (limit depth to avoid perf issues)
        let ancestor = el.parentElement;
        let depth = 0;
        while (ancestor && ancestor !== document.body && depth < 6) {
            const ati = ancestor.getAttribute('tabindex');
            if (ati === '0') {
                // Container owns the tab stop; children use roving tabindex
                return true;
            }
            // A row of a list that hands its one tab stop from row to row:
            // the row with the ring has 0 and the others -1. On GitHub's
            // workflow runs every link below the first row was dropped,
            // and ArrowDown left the list for the sidebar.
            if (ati === '-1' && this.rowOfRovingList(ancestor)) {
                return true;
            }
            const role = ancestor.getAttribute('role');
            const tag = ancestor.tagName;
            // Composite widget roles and semantic elements that imply roving tabindex
            if (['toolbar', 'tablist', 'menubar', 'menu', 'listbox', 'tree', 'grid', 'radiogroup'].includes(role) ||
                ['NAV', 'HEADER'].includes(tag)) {
                return true;
            }
            ancestor = ancestor.parentElement;
            depth++;
        }

        // Sibling heuristic: if siblings share the same tag and also have tabindex,
        // they are likely part of a roving group (e.g. multiple buttons in a navbar).
        const parent = el.parentElement;
        if (parent) {
            const siblings = Array.from(parent.children);
            const sameTagSiblings = siblings.filter(s => s !== el && s.tagName === el.tagName);
            const hasRovingSiblings = sameTagSiblings.some(s =>
                s.getAttribute('tabindex') === '-1' || s.getAttribute('tabindex') === '0'
            );
            if (hasRovingSiblings) return true;
        }

        return this.isRovingLink(el);
    }

    /**
     * Is el one of a menu's links that share one tab stop, however deep each
     * lies in boxes of its own? Gmail's folders do: Inbox has the 0, and
     * Starred, Snoozed, Sent and Drafts have -1, each seven boxes down and
     * not all in the same group. ArrowLeft from the messages passed them all
     * for the bar of apps beyond. The links look the same (one class), lead
     * to different places, and exactly one of them has the stop. A card's
     * picture that repeats its title's link leads where the title does, and
     * a list of cards has a stop in every card.
     */
    isRovingLink(el) {
        if (el.tagName !== 'A' || !el.classList.length || !el.getAttribute('href') || !el.textContent.trim()) return false;
        const LEVELS = 10;
        let box = el.parentElement;
        for (let depth = 0; box && box !== document.body && depth < LEVELS; depth++, box = box.parentElement) {
            const group = this.linksAlike(box, el.className, el.classList[0]);
            if (!group.stops) continue;
            return group.stops === 1 && group.stop === '0' && group.places.get(el.href) === 1;
        }
        return false;
    }

    /**
     * The links in box with exactly this class: how many have a tab stop, the
     * tabindex of the last of those, and how many links lead to each place.
     * Kept for one search of the page (see refreshCandidates): a shop's page
     * may hold a thousand picture links, all asking about the same boxes.
     */
    linksAlike(box, className, firstClass) {
        const kept = this.linkGroups;
        let groups = kept && kept.get(box);
        if (kept && !groups) kept.set(box, groups = new Map());
        let group = groups && groups.get(className);
        if (group) return group;
        group = { stops: 0, stop: null, places: new Map() };
        for (const a of box.querySelectorAll(`a[href].${CSS.escape(firstClass)}`)) {
            if (a.className !== className) continue;
            group.places.set(a.href, (group.places.get(a.href) || 0) + 1);
            if (a.getAttribute('tabindex') === '-1') continue;
            group.stops++;
            group.stop = a.getAttribute('tabindex');
        }
        if (groups) groups.set(className, group);
        return group;
    }

    /**
     * Is el a named button beside the text area it serves, such as Send?
     * Telegram keeps the buttons of its message box out of the tab order.
     * Send stands in a box of its own, with no such button next to it, and
     * was taken for a hidden helper. Not beside a one-line input: a dropdown's
     * own arrow and clear buttons are helpers, and the input does their work.
     */
    isEditorButton(el) {
        if (el.tagName !== 'BUTTON' || el.disabled) return false;
        if (!(el.getAttribute('aria-label') || el.title || el.textContent).trim()) return false;
        if (window.getComputedStyle(el).pointerEvents === 'none') return false;
        const LEVELS = 3;
        let box = el.parentElement;
        for (let depth = 0; box && box !== document.body && depth < LEVELS; depth++, box = box.parentElement) {
            const editors = box.querySelectorAll('textarea, [contenteditable="true"], [contenteditable=""]');
            if (Array.from(editors).some(editor => editor.offsetParent !== null && !el.contains(editor))) return true;
        }
        return false;
    }

    /**
     * Whether row, which holds -1, is one of a list's rows that share one
     * tab stop: the 0 is on another row, or on something inside a row. The
     * page may leave the stop on a link in a row: on GitHub's workflow runs
     * it sat on a run's author, every row held -1, and so did every run's
     * own link. Only the author was left to reach, and Enter on the row
     * opened the author's page, not the run.
     */
    rowOfRovingList(row) {
        const list = row.parentElement;
        if (!list) return false;
        const rows = Array.from(list.children).filter(s => s !== row && s.tagName === row.tagName);
        if (!rows.length) {
            // The only row of its list, with the stop on something inside it.
            // GitHub's pull requests, filtered down to one, moved the stop to
            // the row's checkbox once the ring was there, and the title that
            // opens the pull request could not be reached any more.
            return (row.tagName === 'LI' || row.getAttribute('role') === 'listitem') && !row._tui_tabindex &&
                row.getAttribute('tabindex') === '-1' && !!row.querySelector('[tabindex="0"]');
        }
        if (rows.some(s => s.getAttribute('tabindex') === '0')) return true;
        let stopRow = list.querySelector('[tabindex="0"]');
        while (stopRow && stopRow.parentElement !== list) stopRow = stopRow.parentElement;
        return !!stopRow && stopRow.tagName === row.tagName;
    }

    isInGridCell(el) {
        const parent = el.parentElement;
        if (!parent) return false;
        if (parent.closest('[role="gridcell"]')) return true;
        // A table made a grid has cells by its <td> and <th> alone. AWS's
        // access portal lists accounts in a treegrid, and an opened account's
        // role links (tabindex=-1 in a plain <th>) were skipped by ArrowDown.
        const cell = parent.closest('td, th, [role="rowheader"]');
        return !!(cell && cell.closest('[role="grid"], [role="treegrid"]'));
    }

    /**
     * A control inside a grid cell, which the grid has hidden from Tab and
     * from screen readers (tabindex=-1 and aria-hidden on it or on its
     * wrapper) while it is drawn and clickable. See isRovingTabindexMember.
     */
    isGridCellControl(el) {
        return ['BUTTON', 'A', 'INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) && this.isInGridCell(el);
    }

    /**
     * Is el, marked aria-hidden, a control hidden from screen readers only?
     * GitHub hides a review thread's buttons that way (see isGridCellControl).
     * So does Argo CD the X that closes its side panel: a button in the tab
     * order, on screen above the panel's DELETE, which the arrows never
     * reached. A button the page keeps out of the tab order is left out.
     */
    isHiddenFromReadersOnly(el) {
        if (this.isGridCellControl(el)) return true;
        return el.tagName === 'BUTTON' && !el.disabled && el.getAttribute('tabindex') !== '-1';
    }

    /** Is el a button that opens a menu or a list, or one that is open now? */
    opensPopup(el) {
        if (!el || typeof el.getAttribute !== 'function') return false;
        const popup = el.getAttribute('aria-haspopup');
        return (!!popup && popup !== 'false') || el.getAttribute('aria-expanded') === 'true';
    }

    /**
     * The menu item in the ring while focus is on the button that opened the
     * menu (see focusElement), or null. Once the menu has closed, the ring
     * goes back to the button, where focus still is.
     */
    heldItem() {
        const held = this.held;
        if (!held) return null;
        if (this.lastActiveElement !== held.item || this.deepActiveElement() !== held.opener) {
            this.held = null;
            return null;
        }
        if (held.item.getClientRects().length && window.getComputedStyle(held.item).visibility !== 'hidden') return held.item;
        this.held = null;
        this.lastActiveElement = held.opener;
        return null;
    }

    /**
     * The open menu that takes no focus which el is an item of, or which lies
     * against el, the button with focus that opened it. Null with none.
     */
    openMenuAt(el) {
        if (!el || el.nodeType !== 1) return null;
        const menuOf = (item) => item.closest('[role="menu"], [role="listbox"]');
        if (el._tui_menu_item) return menuOf(el);
        if (!this.opensPopup(el) || !window.TuiClickRules) return null;
        const { rectGap, MENU_REACH_PX } = window.TuiClickRules;
        const rect = this.rectOf(el);
        for (const menu of new Set(this.candidates.filter(c => c._tui_menu_item).map(menuOf))) {
            if (menu && rectGap(rect, menu.getBoundingClientRect()) <= MENU_REACH_PX) return menu;
        }
        return null;
    }

    focusElement(el, attempt = 1) {
        // A label passes focus to its control. For a text box that put the
        // arrows inside it without Enter: on Booking.com ArrowDown reached
        // the destination field's label, and from then on every arrow moved
        // the caret. Such a label is reached the way its control is: the
        // wrapper takes the ring, and Enter goes in.
        if (el.tagName === 'LABEL' && el.control && el.control !== el && this.shouldTrapArrows(el.control)) {
            return this.focusElement(el.control, attempt);
        }

        LOG.detail('focus-try', { attempt: attempt, el: LOG.describe(el) });

        // The page's video: the ring goes round it and focus stays out, or
        // the player would have the keys. Enter goes in (see handleVideoKey).
        if (el === this.mainPlayer()) {
            this.videoMode = 'out';
            this.deepActiveElement().blur();
            this.scrollToReveal(el);
            this.highlight(el);
            LOG.event('focus', { result: 'ring-only', el: LOG.describe(el) });
            return true;
        }

        // 1. Handle Virtual Focus for Trap Elements
        if (this.isTrapElement(el)) {
            // We DO NOT call el.focus() because that surrenders control to the iframe.
            // Instead, we just highlight it and keep system focus on the body (or blur current).
            this.deepActiveElement().blur();
            this.scrollToReveal(el);
            this.highlight(el);
            LOG.event('focus', { result: 'ring-only', el: LOG.describe(el) });
            return true; // Success (Virtual)
        }

        // 2. Handle Inputs (Wrapper Focus)
        // Improvement: Only wrap inputs that need arrow keys (Text, Select).
        // Buttons, checkboxes, etc. can be focused directly.
        if (this.shouldTrapArrows(el)) {
            // A box too narrow to see is reached through the field it is
            // drawn as (see fieldFaceOf), so the ring goes round the field.
            const parent = this.fieldFaceOf(el) || el.parentElement;
            if (parent) {
                // Make parent focusable if not already
                if (!parent.hasAttribute('tabindex')) {
                    parent.setAttribute('tabindex', '-1');
                    parent._tui_tabindex = true;
                }

                // Link them so Enter key knows where to go
                parent._tui_input = el;

                // The page may answer the wrapper's focus by focusing the box
                // itself, at once or a moment later: ASOS does, and every
                // arrow after that stayed in its search box, as if the user
                // had entered it. The ring only arrived there, so the arrows
                // still step on until Enter (see the focusin listener).
                this.arrival = { box: el, at: performance.now() };

                this.giveFocus(parent);

                // CRITICAL FIX: Verify wrapper focus success
                // If focus didn't move to parent (or inside it), it means parent refused focus.
                if (this.deepActiveElement() !== parent && !parent.contains(this.deepActiveElement())) {
                    if (this.pressIntoDialog(el)) return this.focusElement(el, attempt);
                    this.failedFocusElements.add(el);
                    LOG.event('focus', { result: 'wrapper-refused', el: LOG.describe(el) });
                    return false; // Failed
                }

                // CRITICAL FIX: Ensure contenteditable elements don't auto-activate
                // Some browsers/sites may still try to focus the contenteditable
                // when its parent wrapper is focused. Explicitly blur it.
                if (el.isContentEditable && this.deepActiveElement() === el) {
                    el.blur();
                }

                this.scrollToReveal(parent);
                this.highlight(parent);
                LOG.event('focus', { result: 'wrapper', el: LOG.describe(el), wrapper: LOG.describe(parent) });
                return true; // Success
            }
            // No parent to wrap it in: fall through to normal focus.
        }

        // An item of a menu that takes no focus, with focus on the button
        // that opened it: the ring goes there and focus stays. Gmail closes
        // its Select menu as soon as the button loses focus.
        const opener = this.deepActiveElement();
        if (el._tui_menu_item && this.opensPopup(opener)) {
            this.held = { item: el, opener: opener };
            this.lastActiveElement = el;
            this.scrollToReveal(el);
            this.highlight(el);
            LOG.event('focus', { result: 'ring-only', el: LOG.describe(el), focused: LOG.describe(opener) });
            return true;
        }

        // 3. Normal Focus
        // An item whose container owns focus has no tabindex, and focus() on it
        // would do nothing. Give it one, the way the widget itself would.
        if ((el._tui_owned_item || el._tui_pointer_target) && !el.hasAttribute('tabindex')) {
            el.setAttribute('tabindex', '-1');
            el._tui_tabindex = true;
        }
        const focusBefore = this.deepActiveElement();
        // Where focus went while el.focus() ran, to see a modal dialog take
        // it back (see learnFocusLock). Also where it was headed as it left
        // an element: Jira drops it on the dialog's button before anyone
        // hears that the button got it.
        const moves = [];
        const seen = (e) => {
            if (e.type === 'focusin') moves.push(e.composedPath ? e.composedPath()[0] : e.target);
            else if (e.relatedTarget) moves.push(e.relatedTarget);
        };
        document.addEventListener('focusin', seen, true);
        document.addEventListener('focusout', seen, true);
        try {
            this.giveFocus(el);

            // Nor can a link without an href, which pages drive from a click
            // handler: Le Monde's consent wall is made of them, focus stayed on
            // the body, and the ring went round the whole page. Given a
            // tabindex, it takes focus like the control it stands for.
            // (Chrome reports tabIndex 0 for such a link, so the attribute decides.)
            // Only when focus went nowhere at all: a label hands it to its input.
            // Nor for a disabled control, which refuses focus for that alone,
            // and would keep the -1 once enabled (see the candidate filter).
            if (this.deepActiveElement() === focusBefore && focusBefore !== el &&
                el.tagName !== 'LABEL' && !el.disabled && !el.hasAttribute('tabindex')) {
                el.setAttribute('tabindex', '-1');
                el._tui_tabindex = true;
                this.giveFocus(el);
            }
        } finally {
            document.removeEventListener('focusin', seen, true);
            document.removeEventListener('focusout', seen, true);
        }
        this.learnFocusLock(el, moves);

        // CRITICAL FIX: Check if focusing this element caused a DIFFERENT element to get focus
        // This can happen with:
        // - LABELs that redirect focus to their associated INPUT (checkbox, radio)
        // - Contenteditable elements (YouTube comments, etc.)
        // - Parent wrappers that intercept focus (GitHub autocomplete, etc.)
        // - Autocomplete widgets
        // - Custom focus management in web apps
        const actualFocus = this.deepActiveElement();

        // Simple check: did focus move at all?
        // Note: actualFocus could be body if focus failed completely

        if (actualFocus !== el) {
            // SPECIAL CASE: Focus returned to the element we started from,
            // or fell back to the page itself, which is no place for the ring
            if (actualFocus === this.lastActiveElement || !actualFocus ||
                actualFocus === document.body || actualFocus === document.documentElement) {
                if (this.pressIntoDialog(el)) return this.focusElement(el, attempt);
                this.failedFocusElements.add(el);
                LOG.event('focus', { result: 'refused', el: LOG.describe(el) });
                return false; // Failed
            }

            // SPECIAL CASE: LABEL → INPUT focus redirect
            const isLabelRedirect = (el.tagName === 'LABEL' &&
                (actualFocus.tagName === 'INPUT' || actualFocus.tagName === 'TEXTAREA' || actualFocus.tagName === 'SELECT'));

            if (isLabelRedirect) {
                // Track the INPUT as lastActiveElement so we can navigate back to it,
                // unless it is too small to see. Booking.com's "travelling for
                // work" checkbox is a 1x1 input behind its label, and the ring
                // shrank to a dot: the label is what the user sees, so it keeps
                // the ring while the input keeps focus for Enter.
                const inputRect = actualFocus.getBoundingClientRect();
                const shown = (inputRect.width < 4 || inputRect.height < 4) ? el : actualFocus;
                this.lastActiveElement = shown;

                // Highlight the INPUT (the actual focused element)
                this.scrollToReveal(shown);
                this.highlight(shown);

                LOG.event('focus', { result: 'label-to-input', el: LOG.describe(el), focused: LOG.describe(actualFocus) });
                return true;
            }

            // SPECIAL CASE: focus bounced up to an ancestor.
            // Lists do this: the row owns the tabindex and the link inside it is
            // tab-unreachable, so focusing the link focuses the row. The row has
            // no click handler, so Enter on it would do nothing - remember what
            // we were actually aiming at so Enter can click that instead.
            const bounced = this.composedContains(actualFocus, el);
            actualFocus._tui_activate = bounced ? el : null;

            // Trust the browser focus (it moved somewhere valid)
            this.lastActiveElement = actualFocus;
            this.highlight(actualFocus);

            LOG.event('focus', {
                result: bounced ? 'bounced-to-container' : 'moved-elsewhere',
                el: LOG.describe(el),
                focused: LOG.describe(actualFocus)
            });
            return true;
        }

        // Focus succeeded as expected (actualFocus === el)
        // Drop any stale aim from an earlier bounce: this element is the target now.
        el._tui_activate = null;
        this.lastActiveElement = el;
        this.scrollToReveal(el);
        this.highlight(el);

        LOG.event('focus', { result: 'ok', el: LOG.describe(el) });
        return true;
    }

    handleOffScreen(key, box, current) {
        if (!box && this.isSubframe && this.leaveFrame(key)) return;
        if (!box && this.isOverCoveredPage(current)) {
            LOG.event('stay', { why: 'over-covered-page' });
            this.stepStayed = true;
            // The ring shows where it stays. Olympics.com's consent card
            // focuses its own link as it loads, and the press that stayed on
            // it was the first: no ring was ever drawn.
            if (current && current !== document.body && current.isConnected) {
                this.lastActiveElement = current;
                this.highlight(current);
            }
            return;
        }
        // Left and right scroll only what acrossScroller found. The window
        // slides under a script even where the page hides what is past its
        // side, and a closed drawer came into view.
        if (!box && (key === 'ArrowLeft' || key === 'ArrowRight')) {
            LOG.event('stay', { why: 'edge' });
            // Shown where it stays, also when no ring was drawn yet.
            if (current && current !== document.body && current.isConnected && !this.isLayoutWrapper(current)) {
                this.lastActiveElement = current;
                this.highlight(current);
            }
            return;
        }
        // The user is scrolling on, away from where the ring arrived: a
        // layout shift must not pull the page back to it (keepArrivalInView).
        // Cloudflare's animated hero shifts the layout all the time, and
        // quick presses of ArrowDown past its button scrolled 300px and
        // were pulled straight back.
        this.lastArrivalAt = 0;
        const scrollAmount = 300;
        LOG.event('scroll', { key: key, why: box ? 'box-first' : 'nothing-that-way' });
        // The box the ring is in when it scrolls on its own (see scrollBoxOf).
        const scroller = box || window;
        if (key === 'ArrowDown') scroller.scrollBy({ top: scrollAmount, behavior: this.scrollBehavior() });
        if (key === 'ArrowUp') scroller.scrollBy({ top: -scrollAmount, behavior: this.scrollBehavior() });
        if (key === 'ArrowRight') scroller.scrollBy({ left: scrollAmount, behavior: this.scrollBehavior() });
        if (key === 'ArrowLeft') scroller.scrollBy({ left: -scrollAmount, behavior: this.scrollBehavior() });
        // NOTE: A re-scan happens on the NEXT keypress because scroll creates a new geometric state.
    }



    /**
     * The first thing to step to inside a box the page focused, or null.
     *
     * AP News' consent dialog focuses its own box when it opens, as dialogs
     * are meant to. Everything in it lies inside that box, so no arrow found
     * anything above, below or beside it, and the ring never got in: each
     * press scrolled the page behind instead. Focus the page put on a box
     * around other controls is somewhere to enter, at the start of its top
     * row, whichever arrow is pressed. A box an arrow stepped to is a place
     * to leave as before, so a card with buttons inside is stepped past
     * rather than into.
     */
    firstInside(box) {
        if (!box || !window.TuiViewRules) return null;
        const inside = this.candidates.filter(c => c !== box && this.composedContains(box, c) &&
            !this.refusedFocus(c) && window.TuiViewRules.onScreen(this.rectOf(c)));
        // A box around one control is a wrapper that took focus for it,
        // not a place to enter. Booking re-renders its destination field, so
        // the wrapper's input is not the one stepped to, and the ring went
        // back into the field on every press. A dialog around one button is
        // still entered: that button is the way out of it. YouTube's "Video
        // paused. Continue watching?" holds only "Yes", the dialog focused
        // itself, and no arrow ever reached the button.
        if (inside.length === 1) {
            const only = inside[0];
            if (this.shouldTrapArrows(only) || !this.composedClosest(box, '[role="dialog"], [role="alertdialog"], dialog, [aria-modal="true"]')) return null;
        }
        if (!inside.length) return null;
        const rtl = getComputedStyle(document.documentElement).direction === 'rtl';
        return inside[window.TuiViewRules.firstInReadingOrder(inside.map(c => this.rectOf(c)), rtl)];
    }

    /** The stops inside el, el itself left out. */
    stopsInside(el) {
        return this.candidates.filter(c => c !== el && this.composedContains(el, c) && !this.refusedFocus(c));
    }

    /**
     * Ctrl+ArrowDown: the first stop inside the ring's item, at the start of
     * its top row, of those on screen if any are. None in a wrapper round a
     * text box, which Enter goes into, nor in a frame, which Enter steps
     * into and whose stops are its own engine's.
     */
    stopInside(el) {
        if (!el || el._tui_input || this.isTrapElement(el) || !window.TuiViewRules) return null;
        const inside = this.stopsInside(el);
        if (!inside.length) return null;
        const shown = inside.filter(c => window.TuiViewRules.onScreen(this.rectOf(c)));
        const pool = shown.length ? shown : inside;
        const rtl = getComputedStyle(document.documentElement).direction === 'rtl';
        return pool[window.TuiViewRules.firstInReadingOrder(pool.map(c => this.rectOf(c)), rtl)];
    }

    /**
     * Ctrl+ArrowUp: the nearest stop around the ring's item. From a file,
     * its folder; from a link in an open message, the message, from which
     * the next ArrowDown goes on past it. A folder that is no stop itself,
     * whose row holds the stop instead (GitHub's file tree, signed out, has
     * a button in each folder's row), is that stop.
     */
    stopAround(el) {
        const stops = new Set(this.candidates);
        for (let node = this.composedParent(el); node && node !== document.body && node !== document.documentElement;
            node = this.composedParent(node)) {
            if (stops.has(node) && !this.refusedFocus(node)) return node;
            const head = this.headRect(node, node.getBoundingClientRect());
            if (!head) continue;
            const inHead = this.stopsInside(node).filter(c => {
                const r = c.getBoundingClientRect();
                return !this.composedContains(c, el) && r.top >= head.top - 1 && r.bottom <= head.bottom + 1;
            });
            if (inHead.length) {
                const rtl = getComputedStyle(document.documentElement).direction === 'rtl';
                return inHead[window.TuiViewRules.firstInReadingOrder(inHead.map(c => this.rectOf(c)), rtl)];
            }
        }
        return null;
    }

    /**
     * After a step: keeps the trail of where the ring arrived, and shows the
     * way into an item with stops inside that the arrows brought the ring to
     * (see inside-rules.js). Not after Ctrl+ArrowDown or Ctrl+ArrowUp, whose
     * user knows the keys. The candidates are the ones the step was chosen
     * from: searching the page again on every press would double its work.
     */
    noteArrival(viaInside) {
        const rules = window.TuiInsideRules;
        const at = this.lastActiveElement;
        if (!rules || !at) return;
        const trail = this.ringTrail || (this.ringTrail = []);
        const back = rules.cameBack(trail, at);
        trail.push(at);
        if (trail.length > rules.BACK_WITHIN) trail.shift();
        if (at === this.mainPlayer()) {
            const told = this.toldEnter || (this.toldEnter = new WeakSet());
            if (told.has(at)) return;
            told.add(at);
            // Back and forward rather than a play sign: Enter does not play it.
            const skip = '\u25C0\uFE0E\u25C0\uFE0E \u25B6\uFE0E\u25B6\uFE0E';
            this.showKeyHint(this.rectOf(at), 'Press Enter to give the arrows to the video', [['Enter \u21B5']], skip);
            return;
        }
        if (viaInside || at._tui_input || this.isTrapElement(at)) return;
        // An open folder is drawn as its row, and ArrowDown goes on into
        // it: no way in to show (see headRect).
        if (this.headRect(at, at.getBoundingClientRect())) return;
        const hinted = this.hintedInside || (this.hintedInside = new WeakSet());
        const stops = this.stopsInside(at).length;
        if (!rules.shouldHint(stops, hinted.has(at), back)) return;
        hinted.add(at);
        LOG.event('hint-inside', { on: LOG.describe(at), stops: stops, back: back || undefined });
        this.showKeyHint(this.rectOf(at), 'Press Ctrl and the down arrow to go inside', [['Ctrl', '↓']], null);
    }

    /**
     * Where ArrowDown goes on from, out of a bar pinned along the bottom of
     * the window with nothing further down in it: the bar's top edge, under
     * the ring. PayPal's cookie strip sits there without covering the page,
     * and once the ring was in it every ArrowDown only scrolled the page, as
     * whatever came into view was above the bar, never below it. From the
     * bar's top edge, the page's next item scrolls into view above it.
     * Null for anything else, and for a modal dialog, which keeps the ring.
     */
    belowBottomBar(current, currentRect, key) {
        if (key !== 'ArrowDown' || !current || !currentRect || !window.TuiViewRules || this.windowCover()) return null;
        const bar = this.pinnedAncestor(current);
        if (!bar || this.inModalDialog(current)) return null;
        const box = bar.getBoundingClientRect();
        if (!(window.TuiViewRules.coveredEdges(window.innerHeight, [box], 40).bottom > 0)) return null;
        return {
            bar,
            rect: { left: currentRect.left, right: currentRect.right, width: currentRect.width,
                top: box.top - 1, bottom: box.top, height: 1 }
        };
    }

    /**
     * The nearest box around el that scrolls on its own, short of the page,
     * and has further to go this way (up or down), or null. Gmail scrolls
     * an open message in such a box while the page stays put.
     */
    scrollBoxOf(el, key) {
        for (let node = this.composedParent(el); node && node !== document.body && node !== document.documentElement; node = this.composedParent(node)) {
            if (this.scrollsOnItsOwn(node, key)) return node;
        }
        return null;
    }

    /** Whether node is a box that scrolls on its own and has further to go this way. */
    scrollsOnItsOwn(node, key) {
        if (node.nodeType !== 1 || node.scrollHeight <= node.clientHeight + 1) return false;
        if (!/auto|scroll|overlay/.test(window.getComputedStyle(node).overflowY)) return false;
        if (key === 'ArrowDown') return node.scrollTop + node.clientHeight < node.scrollHeight - 1;
        if (key === 'ArrowUp') return node.scrollTop > 0;
        return false;
    }

    /**
     * Shift+ArrowUp or Shift+ArrowDown: scrolls by step pixels what the
     * mouse wheel would, without moving the ring. That is the box the ring
     * is in when it scrolls on its own (a chat list, an open message in
     * Gmail), or the ring's element itself when it is such a box; once that
     * box is at its end, the next one out, and last the page, unless the
     * page is locked. With nothing left to scroll the key does nothing,
     * rather than reaching the page, where Shift and an arrow would select
     * text.
     */
    scrollByKey(e, step) {
        const key = step > 0 ? 'ArrowDown' : 'ArrowUp';
        const at = this.isActiveMode && this.lastActiveElement && this.lastActiveElement.isConnected
            ? this.lastActiveElement : this.deepActiveElement();
        const own = at && at !== document.body && at !== document.documentElement && this.scrollsOnItsOwn(at, key);
        const box = own ? at : at && this.scrollBoxOf(at, key);
        const scroller = box || (this.canScrollPage(key) && !this.isPageScrollLocked() ? window : null);
        LOG.event('scroll', { key: key, why: 'shift', box: box ? LOG.describe(box) : undefined, none: !scroller || undefined });
        this.showScrollCue(scroller, key, e.repeat);
        if (!scroller) return;
        // Scrolling away from where the ring arrived: a layout shift must
        // not pull the page back to it (keepArrivalInView).
        this.lastArrivalAt = 0;
        // A held key repeats faster than a smooth scroll ends, and each new
        // one would restart it from where it had got to.
        scroller.scrollBy({ top: step, behavior: e.repeat ? 'instant' : this.scrollBehavior() });
    }

    /**
     * Whether the page has been locked against scrolling, as sites do while
     * a dialog is open: overflow hidden or clip on <html>, or on <body> when
     * <html> leaves it visible (the browser takes the window's overflow from
     * there). The mouse wheel does not scroll such a page, but scrollBy from
     * a script does, so Shift+ArrowDown moved the page behind the dialog.
     */
    isPageScrollLocked() {
        const locked = (el) => !!el && /hidden|clip/.test(window.getComputedStyle(el).overflowY);
        const root = document.documentElement;
        if (window.getComputedStyle(root).overflowY !== 'visible') return locked(root);
        return locked(document.body);
    }

    /** Whether el scrolls with box: inside it, and not in a bar pinned inside it. */
    inScrollBox(box, el) {
        if (!this.composedContains(box, el)) return false;
        const pinned = this.pinnedAncestor(el);
        return !pinned || !this.composedContains(box, pinned) || pinned === box;
    }

    /**
     * The band of the window el can be seen in: the window, narrowed to the
     * nearest box around el that scrolls on its own.
     */
    visibleBand(el) {
        let top = 0;
        let bottom = window.innerHeight;
        for (let node = el && this.composedParent(el); node && node !== document.body && node !== document.documentElement; node = this.composedParent(node)) {
            if (node.nodeType !== 1 || node.scrollHeight <= node.clientHeight + 1) continue;
            if (!/auto|scroll|overlay/.test(window.getComputedStyle(node).overflowY)) continue;
            const box = node.getBoundingClientRect();
            top = Math.max(top, box.top);
            bottom = Math.min(bottom, box.bottom);
            break;
        }
        return { top, bottom };
    }

    /** Whether the page itself has further to scroll this way. Sideways never counts. */
    canScrollPage(key) {
        const doc = document.scrollingElement || document.documentElement;
        if (key === 'ArrowDown') return window.scrollY + window.innerHeight < doc.scrollHeight - 1;
        if (key === 'ArrowUp') return window.scrollY > 0;
        return false;
    }

    /**
     * Hands the keyboard back to the page around this frame when there is
     * nothing further this way and nothing left to scroll. Enter steps into a
     * frame (see handleKeydown), and without a way back out the arrows were
     * shut inside it: MDN's live examples, a consent dialog, a bot check.
     * The parent's engine hears the message, puts the ring on this frame and
     * carries on in the same direction (see handleFrameExit).
     */
    leaveFrame(key) {
        if (this.canScrollPage(key)) return false;

        // Where the ring was, so the step goes on level with it outside.
        const last = this.lastActiveElement;
        let from = null;
        if (last && last.isConnected) {
            const r = this.rectOf(last);
            if (r.width || r.height) from = { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
        }
        try {
            window.parent.postMessage({ tuiFrameExit: key, from }, '*');
            window.parent.focus();   // allowed across origins while a key is down
        } catch (e) {
            return false;
        }
        if (this.spotlight) this.spotlight.style.display = 'none';
        this.isActiveMode = false;
        return true;
    }

    /**
     * An arrow that lands on a frame holding the page (see holdsPage in
     * view-rules.js) goes on into it. On AWS's console everything under the
     * header is one frame, and the arrows stopped on it as a whole: there was
     * no way to the search box or the buttons without knowing to press Enter.
     *
     * The frame is only asked here. Its engine answers (acceptFrameEntry), and
     * only then does it get focus, so a frame the extension does not run in
     * keeps the ring and the keys stay up here.
     */
    offerFrameEntry(frame, key, fromRect) {
        this.pendingFrameEntry = null;
        if (!/^Arrow(Up|Down|Left|Right)$/.test(key) || !frame.contentWindow || frame.tagName !== 'IFRAME' && frame.tagName !== 'FRAME') return;
        if (!window.TuiViewRules || !window.TuiViewRules.holdsPage(frame.getBoundingClientRect())) return;

        // Where the step came from, in the frame's own coordinates.
        const box = frame.getBoundingClientRect();
        const x = box.left + frame.clientLeft;
        const y = box.top + frame.clientTop;
        const from = fromRect ? { left: fromRect.left - x, right: fromRect.right - x,
            top: fromRect.top - y, bottom: fromRect.bottom - y } : null;
        this.pendingFrameEntry = { frame, key, from };
        try {
            frame.contentWindow.postMessage({ tuiFrameEnter: key }, '*');
        } catch (e) {
            this.pendingFrameEntry = null;
        }
    }

    /** The frame's answer to offerFrameEntry: its engine is here and on. */
    acceptFrameEntry(e) {
        // Not before the frame has loaded and can draw a ring: until then the
        // parent keeps it, and Enter still goes in.
        if (!this.isEnabled || !this.spotlight || e.source !== window.parent || window.parent === window) return;
        try {
            e.source.postMessage({ tuiFrameAccept: e.data.tuiFrameEnter }, '*');
        } catch (err) { /* the parent went away */ }
    }

    /** The parent hands over: the frame takes focus, then the step that reached it goes on inside. */
    handleFrameAccept(e) {
        const pending = this.pendingFrameEntry;
        this.pendingFrameEntry = null;
        if (!pending || e.data.tuiFrameAccept !== pending.key) return;
        const frame = pending.frame;
        // The ring has moved on since, or the frame is gone.
        if (!frame.isConnected || frame.contentWindow !== e.source || this.lastActiveElement !== frame) return;

        LOG.event('frame-enter', { frame: LOG.describe(frame), key: pending.key });
        frame.focus();
        // The frame draws its own ring; this one waits for the way back.
        this.isActiveMode = false;
        if (this.spotlight) this.spotlight.style.display = 'none';
        try {
            frame.contentWindow.postMessage({ tuiFrameStep: pending.key, from: pending.from }, '*');
        } catch (err) { /* the frame went away */ }
    }

    /**
     * Inside the frame: the step goes on from the edge it came in by, level
     * with where it started outside, so ArrowDown from the right of the header
     * lands on the right of the page below, not on its first link.
     */
    stepInFromEdge(e) {
        const key = e.data.tuiFrameStep;
        if (!this.isEnabled || e.source !== window.parent || !/^Arrow(Up|Down|Left|Right)$/.test(key || '')) return;

        const w = window.innerWidth;
        const h = window.innerHeight;
        const from = e.data.from;
        const valid = from && [from.left, from.right, from.top, from.bottom].every(n => typeof n === 'number' && isFinite(n));
        const across = valid ? from : { left: 0, right: w, top: 0, bottom: h };
        let rect;
        if (key === 'ArrowDown') rect = { left: across.left, right: across.right, top: -1, bottom: 0 };
        else if (key === 'ArrowUp') rect = { left: across.left, right: across.right, top: h, bottom: h + 1 };
        else if (key === 'ArrowRight') rect = { left: -1, right: 0, top: across.top, bottom: across.bottom };
        else rect = { left: w, right: w + 1, top: across.top, bottom: across.bottom };
        rect.width = rect.right - rect.left;
        rect.height = rect.bottom - rect.top;

        this.userHasActed = true;
        this.isActiveMode = true;
        this.candidatesDirty = true;
        this.refreshCandidates();
        let target;
        this.enteringFrame = true;
        try {
            target = this.findBestCandidate(rect, key, null) || this.findBestCandidate(null, key, null);
        } finally {
            this.enteringFrame = false;
        }
        LOG.event('frame-step-in', { key: key, to: LOG.describe(target) });
        if (target) this.focusElement(target);
    }

    /** The parent's half of leaveFrame: the frame that sent it takes the ring, then the step goes on. */
    handleFrameExit(e) {
        this.pendingFrameEntry = null;
        const key = e.data && e.data.tuiFrameExit;
        if (!this.isEnabled || !/^Arrow(Up|Down|Left|Right)$/.test(key || '')) return;

        const scopes = [document, ...this.shadowRoots()];
        const frame = scopes.flatMap(s => Array.from(s.querySelectorAll('iframe, frame')))
            .find(f => f.contentWindow === e.source);
        if (!frame) return;

        const active = this.deepActiveElement();
        if (active === frame) frame.blur();
        LOG.event('frame-exit', { key: key, frame: LOG.describe(frame) });
        this.lastActiveElement = frame;
        // The step goes on from where the ring was in the frame, not from the
        // frame's middle: on AWS ArrowLeft out of the page's first row went
        // to Dashboard at the top of the sidebar rather than Instances beside it.
        const from = e.data.from;
        if (from && ['left', 'right', 'top', 'bottom'].every(k => typeof from[k] === 'number' && isFinite(from[k]))) {
            const box = frame.getBoundingClientRect();
            const x = box.left + frame.clientLeft;
            const y = box.top + frame.clientTop;
            // Clamped to the frame: what it reports cannot reach outside it.
            const left = Math.min(Math.max(from.left + x, box.left), box.right);
            const right = Math.min(Math.max(from.right + x, box.left), box.right);
            const top = Math.min(Math.max(from.top + y, box.top), box.bottom);
            const bottom = Math.min(Math.max(from.bottom + y, box.top), box.bottom);
            this.frameExitOrigin = { el: frame, rect: { left, right, top, bottom, width: right - left, height: bottom - top } };
        }
        this.userHasActed = true;
        this.stepStayed = false;
        this.navigate(key);
        // Nothing out here either, and the page is covered: the ring goes
        // back to where it was in the frame. Formula 1's consent dialog is a
        // frame over the whole window, and ArrowDown past its last button
        // left no ring anywhere.
        if (this.stepStayed && this.lastActiveElement === frame && frame.contentWindow) {
            frame.focus();
            if (this.spotlight) this.spotlight.style.display = 'none';
            this.isActiveMode = false;
            frame.contentWindow.postMessage({ tuiFrameBack: key }, '*');
            LOG.event('frame-back', { key: key, frame: LOG.describe(frame) });
        }
    }

    /** The frame's half of a step its parent could not take: the ring comes back. */
    takeRingBack(e) {
        if (e.source !== window.parent || !this.isEnabled) return;
        const last = this.lastActiveElement;
        if (!last || !last.isConnected) return;
        this.isActiveMode = true;
        try { last.focus({ preventScroll: true }); } catch (err) { /* the ring still shows */ }
        this.highlight(last);
    }

    broadcastStatus() {
        if (this.isSubframe) return;
        this.safeSendMessage({
            type: 'STATUS_UPDATE',
            payload: { supported: true, enabled: this.isEnabled }
        });
    }

    /**
     * Safely sends a message to the runtime, handling context invalidation errors.
     * This prevents errors when the extension is updated/reloaded but the page isn't.
     */
    safeSendMessage(message) {
        if (!chrome.runtime || !chrome.runtime.id) {
            // Context is already invalidated, do nothing.
            return;
        }

        try {
            chrome.runtime.sendMessage(message).catch(() => {
                // Catch promise rejections (receiver closed, etc)
            });
        } catch (e) {
            // Catch synchronous errors (context invalidated)
        }
    }


    /*
     * MENU SYSTEM
     */
    injectMenu() {
        if (document.getElementById('tui-menu-container')) return;
        if (!document.body) return;

        // Built here rather than fetched from menu.html: a frame inside a
        // chrome:// page (YouTube's frame on the New Tab page) may not load
        // extension URLs, and every fetch there was logged as an error on
        // chrome://extensions.
        const container = document.createElement('div');
        container.id = 'tui-menu-container';
        container.className = 'tui-menu-hidden';

        const header = document.createElement('div');
        header.className = 'tui-menu-header';
        header.textContent = 'Menu';
        container.appendChild(header);

        const list = document.createElement('ul');
        list.className = 'tui-menu-list';
        // Report a problem is last, under a line: it is about the extension,
        // not the page. F10 then ArrowUp reaches it, the selection going
        // round from the first item. The line is no item, so the arrows
        // pass over it.
        for (const [action, label] of [
            ['places', 'Go to…'],
            ['duplicate', 'Duplicate page'],
            ['back', 'Go to previous page'],
            ['select-text', 'Select text'],
            ['help', 'Keyboard shortcuts'],
            ['-'],
            ['report', 'Report a problem']
        ]) {
            if (action === '-') {
                const line = document.createElement('li');
                line.className = 'tui-menu-separator';
                line.setAttribute('role', 'separator');
                list.appendChild(line);
                continue;
            }
            const item = document.createElement('li');
            item.className = 'tui-menu-item';
            item.dataset.action = action;
            item.textContent = label;
            if (action === 'places') item.dataset.key = 'Ctrl+Q'; // drawn by the stylesheet
            list.appendChild(item);
        }
        container.appendChild(list);

        const footer = document.createElement('div');
        footer.className = 'tui-menu-footer';
        footer.textContent = 'Press ESC to close';
        container.appendChild(footer);

        this.menuContainer = container;
        document.body.appendChild(this.menuContainer);

        // Cache menu items
        this.menuItems = Array.from(this.menuContainer.querySelectorAll('.tui-menu-item'));

        // Add click listeners for mouse support
        this.menuItems.forEach((item, index) => {
            item.addEventListener('click', () => {
                this.executeMenuAction(item.dataset.action);
            });
            item.addEventListener('mouseenter', () => {
                this.selectedMenuIndex = index;
                this.updateMenuSelection();
            });
        });
    }

    toggleMenu() {
        if (this.isMenuOpen) {
            this.closeMenu();
        } else {
            this.openMenu();
        }
    }

    openMenu() {
        if (!this.menuContainer) return;
        this.isMenuOpen = true;
        this.activeBeforeMenu = this.isActiveMode;
        this.menuContainer.classList.add('tui-menu-visible');
        this.selectedMenuIndex = 0; // Select first item by default
        this.updateMenuSelection();
        this.isActiveMode = false; // Disable navigation ring while in menu
        if (this.spotlight) this.spotlight.style.display = 'none';
    }

    closeMenu() {
        if (!this.menuContainer) return;
        this.isMenuOpen = false;
        this.menuContainer.classList.remove('tui-menu-visible');
    }

    handleMenuNavigation(e) {
        e.preventDefault();
        e.stopPropagation();

        if (e.key === 'Escape') {
            this.closeMenu();
            return;
        }

        if (e.key === 'ArrowDown') {
            this.selectedMenuIndex = (this.selectedMenuIndex + 1) % this.menuItems.length;
            this.updateMenuSelection();
        } else if (e.key === 'ArrowUp') {
            this.selectedMenuIndex = (this.selectedMenuIndex - 1 + this.menuItems.length) % this.menuItems.length;
            this.updateMenuSelection();
        } else if (e.key === 'Enter') {
            const selectedItem = this.menuItems[this.selectedMenuIndex];
            if (selectedItem) {
                this.executeMenuAction(selectedItem.dataset.action);
            }
        }
    }

    updateMenuSelection() {
        this.menuItems.forEach((item, index) => {
            if (index === this.selectedMenuIndex) {
                item.classList.add('selected');
            } else {
                item.classList.remove('selected');
            }
        });
    }

    executeMenuAction(action) {
        LOG.event('menu-action', { action: action });
        this.closeMenu();

        if (action === 'report') {
            // Background asks the top frame for its log and opens the report
            // window, which shows the user all of it before anything is saved.
            this.safeSendMessage({ type: 'OPEN_REPORT' });
        } else if (action === 'places') {
            if (this.places) this.places.open(this.activeBeforeMenu);
        } else if (action === 'duplicate') {
            window.open(window.location.href, '_blank');
        } else if (action === 'back') {
            window.history.back();
        } else if (action === 'select-text') {
            this.enterTextMode(null);
        } else if (action === 'help') {
            this.openHelp();
        }
    }

    /*
     * HELP: every key, in a window over the page, from F10 > Keyboard shortcuts.
     */
    buildHelp() {
        const box = document.createElement('div');
        box.id = 'tui-help';
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-modal', 'true');
        box.setAttribute('aria-labelledby', 'tui-help-title');

        const card = document.createElement('div');
        card.className = 'tui-help-card';
        box.appendChild(card);

        const header = document.createElement('div');
        header.className = 'tui-help-header';
        const title = document.createElement('h2');
        title.id = 'tui-help-title';
        title.textContent = 'Keyboard shortcuts';
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'tui-help-close';
        close.setAttribute('aria-label', 'Close');
        close.textContent = '×';
        close.addEventListener('click', () => this.closeHelp());
        header.append(title, close);
        card.appendChild(header);

        const body = document.createElement('div');
        body.className = 'tui-help-body';
        card.appendChild(body);
        this.helpBody = body;

        // [keys, what they do]. A key list is chords joined by "or"; a
        // chord is keys pressed together (joined by +) or one after the
        // other (joined by a space).
        const sections = [
            ['Moving', [
                [['↑', '↓'], 'The item above or below'],
                [['←', '→'], 'Along the row you are on'],
                [['Home', 'End'], 'Either end of the line. The last arrow decides: after a sideways step the row, after up or down the column'],
                [['Ctrl+↓', 'Ctrl+↑'], 'Into the item in the ring (a folder, a message, a card), or back out to the one around it'],
                [['Shift+↑↓'], 'Scroll the page, or the box the ring is in. The ring stays where it is']
            ]],
            ['Acting', [
                [['Enter'], 'Click the item in the ring'],
                [['Enter Enter'], 'Twice, quickly: a double-click'],
                [['Shift+F10', 'Menu'], 'Right-click the item in the ring: the site’s menu, or else the browser’s. Esc closes it'],
                [['Enter'], 'On a text box or a list: go in, to type or pick. The ring then hugs it'],
                [['Esc'], 'Leave a text box']
            ]],
            ['The page’s own keys', [
                [['Esc'], 'Hand the keyboard to the site, so its shortcuts work'],
                [['Esc'], 'Again: take it back and carry on'],
                [['Esc'], 'On a video, whose arrows are its own: out to the page, and back in from anywhere'],
                [['Enter'], 'With the ring round a video: go in']
            ]],
            ['Selecting text', [
                [['Shift+←→'], 'Start, from the text in the ring'],
                [['←→↑↓'], 'By character or line'],
                [['Ctrl+←→↑↓'], 'By word or paragraph'],
                [['Enter'], 'Copy what is selected. With nothing selected: drop an anchor, so the arrows select'],
                [['Esc'], 'Leave text mode']
            ]],
            ['Menu', [
                [['F10'], 'Open the menu: go to a part of the page, duplicate the page, go back, select text, these keys, report a problem'],
                [['Esc'], 'Close it']
            ]],
            ['Going far', [
                [['Ctrl+Q', 'F10 Enter'], 'Go to…: the page’s parts and headings'],
                [['↑', '↓'], 'Look at each one. Type to find one, or any link or button'],
                [['Enter'], 'Go there. On Search and Write: go in, to type'],
                [['Esc'], 'Back to where you were']
            ]]
        ];

        for (const [name, rows] of sections) {
            const section = document.createElement('section');
            const heading = document.createElement('h3');
            heading.textContent = name;
            section.appendChild(heading);
            const list = document.createElement('dl');
            for (const [keys, text] of rows) {
                const dt = document.createElement('dt');
                keys.forEach((chord, i) => {
                    if (i) dt.appendChild(document.createTextNode(' '));
                    chord.split(' ').forEach((step, j) => {
                        if (j) dt.appendChild(document.createTextNode(' '));
                        step.split('+').forEach((key, k) => {
                            if (k) dt.appendChild(document.createTextNode('+'));
                            const kbd = document.createElement('kbd');
                            kbd.textContent = key;
                            dt.appendChild(kbd);
                        });
                    });
                });
                const dd = document.createElement('dd');
                dd.textContent = text;
                list.append(dt, dd);
            }
            section.appendChild(list);
            body.appendChild(section);
        }

        const footer = document.createElement('div');
        footer.className = 'tui-help-footer';
        footer.textContent = 'Esc to close  ·  ↑ ↓ to scroll';
        card.appendChild(footer);

        // A click on the dimmed page around the card closes it.
        box.addEventListener('click', (e) => {
            if (e.target === box) this.closeHelp();
        });
        return box;
    }

    openHelp() {
        if (!document.body) return;
        if (!this.helpBox || !this.helpBox.isConnected) {
            this.helpBox = this.buildHelp();
            document.body.appendChild(this.helpBox);
        }
        this.helpBody.scrollTop = 0;
        this.isHelpOpen = true;
        this.isActiveMode = false;
        if (this.spotlight) this.spotlight.style.display = 'none';
        // Drawn hidden first, so the fade has somewhere to start from.
        requestAnimationFrame(() => {
            if (this.isHelpOpen && this.helpBox) this.helpBox.classList.add('tui-help-visible');
        });
    }

    closeHelp() {
        this.isHelpOpen = false;
        if (this.helpBox) this.helpBox.classList.remove('tui-help-visible');
    }

    /**
     * While the help is open every key is its: Esc, F10 or Enter close it,
     * the arrows and page keys scroll it, and nothing reaches the page.
     * Ctrl and Cmd shortcuts still do, so the user can copy from it.
     */
    handleHelpKey(e) {
        if (e.ctrlKey || e.metaKey) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        const body = this.helpBody;
        const page = body ? body.clientHeight * 0.9 : 0;
        switch (e.key) {
            case 'Escape':
            case 'F10':
            case 'Enter':
                this.closeHelp();
                break;
            case 'ArrowDown': if (body) body.scrollTop += 60; break;
            case 'ArrowUp': if (body) body.scrollTop -= 60; break;
            case 'PageDown': case ' ': if (body) body.scrollTop += page; break;
            case 'PageUp': if (body) body.scrollTop -= page; break;
            case 'Home': if (body) body.scrollTop = 0; break;
            case 'End': if (body) body.scrollTop = body.scrollHeight; break;
        }
    }
}

/**
 * Consent dialogs on news sites (The Guardian's Sourcepoint banner) live in a
 * cross-origin iframe that takes focus on load. Keys then go to the frame, and
 * with the engine running in the top page only, the arrows did nothing at all:
 * no ring and no way to reach "Yes, I accept". So the engine runs in frames too.
 *
 * A page can hold dozens of frames, mostly ads, and keys only ever reach the
 * one with focus. A frame therefore starts its engine on the first arrow key
 * it receives rather than on load. A frame with a video is a player, whose
 * arrows seek and change the volume, and is left alone but for Escape: the
 * page around it is told, and puts its ring round the frame (see
 * handlePlayerFrame).
 */
function isSubframe() {
    try {
        return window.top !== window;
    } catch (e) {
        return true; // A cross-origin parent can make the comparison throw.
    }
}

// Start
if (!isSubframe()) {
    new SpatialEngine();
} else {
    const ARROWS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
    const isPlayer = () => !!document.querySelector('video');
    const tellParent = (message) => {
        try { window.parent.postMessage(message, '*'); } catch (e) { /* the parent went away */ }
    };
    const start = () => {
        if (isPlayer()) return null;
        document.removeEventListener('keydown', startOnFirstArrow, true);
        window.removeEventListener('message', startOnEntry);
        window.removeEventListener('message', passUp);
        return new SpatialEngine({ subframe: true });
    };
    const startOnFirstArrow = (e) => {
        const plain = !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
        if (plain && isPlayer() && !document.fullscreenElement) {
            // An open menu in the player closes on it first.
            const at = document.activeElement;
            const inMenu = at && at.closest && at.closest('[role="menu"], [role="listbox"], [role="dialog"]');
            if (e.key === 'Escape' && !inMenu) tellParent({ tuiVideoExit: true });
            else if (ARROWS.has(e.key)) tellParent({ tuiVideoKey: true });
        }
        if (!ARROWS.has(e.key)) return;
        const engine = start();
        // The engine's own listener was not there for this key yet.
        if (engine && engine.spotlight) engine.handleKeydown(e);
    };
    // A player in a frame of this frame (an embed is often two deep).
    const passUp = (e) => {
        const at = document.activeElement;
        if (!e.data || typeof e.data !== 'object' || !at || at.contentWindow !== e.source) return;
        if ('tuiVideoExit' in e.data) tellParent({ tuiVideoExit: true });
        else if ('tuiVideoKey' in e.data) tellParent({ tuiVideoKey: true });
    };
    // Or when the parent's ring steps into this frame (offerFrameEntry),
    // which has had no key yet to start it.
    const startOnEntry = (e) => {
        if (e.source !== window.parent || !e.data || typeof e.data !== 'object' || !('tuiFrameEnter' in e.data)) return;
        const engine = start();
        if (engine) engine.acceptFrameEntry(e);
    };
    document.addEventListener('keydown', startOnFirstArrow, true);
    window.addEventListener('message', startOnEntry);
    window.addEventListener('message', passUp);
}
