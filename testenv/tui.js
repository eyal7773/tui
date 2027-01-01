#!/usr/bin/env node
/**
 * Drives Chromium with the extension from ../src loaded, so a bug can be
 * reproduced and a fix confirmed without reloading anything by hand.
 *
 *   node tui.js <target> [step ...] [--headed] [--debug] [--profile name]
 *                                   [--viewport 1400x900] [--ext dir]
 *
 * <target> is a URL, a saved .mhtml page, or a tui-report-*.zip from F10 > Report a problem
 * (its problem.txt is printed and its page is opened). A saved page is replayed
 * at its original URL from the archive, with the page's own scripts blocked and
 * nothing fetched from the network. Every run starts a fresh browser, so it
 * always tests the current state of src/.
 *
 * Steps run in order:
 *   start:<what>     put the ring on an element, as if the user had got there
 *   key:<Key>[*n]    press a key, n times (ArrowDown, End, Enter, F10, ...)
 *   expect:<what>    fail unless the ring is on that element
 *   expect-not:<what> fail if it is; for pages whose right answer changes
 *   expect-ring:<what> fail unless the ring is drawn around it, focus or not
 *   expect-no-ring   fail if the page's ring is shown at all (a frame's own
 *                    ring is not looked at)
 *   expect-badge:<text> fail unless the toolbar badge for the tab reads <text>
 *                    (expect-badge: with nothing after it: no badge)
 *   click:<what>     a real mouse click
 *   type:<text>      type into whatever has focus
 *   wait:<ms>        pause
 *   page:<css>       wait, 20s at most, until the page has this element. For a
 *                    live site that may show a bot check before its page
 *   motion:<reduce|no-preference> what the page reports for
 *                    prefers-reduced-motion from now on, as the system
 *                    setting to show fewer animations would
 *   shot[:<name>]    screenshot into .work/shots/
 *   goto:<url>       navigate
 *   eval:<js>        run JS in the page and print the result
 *   eval-frames:<js> run JS in the page and in every frame, and print each
 *                    frame's address and result
 *   ring             print where the ring is
 *   timing           print how long the extension took in this run: its
 *                    scripts loading in the page and in each frame, each
 *                    key press, and all its work added up (see timing.js).
 *                    With this step the run loads a timed copy of the
 *                    extension from .work/; src/ is not changed. The numbers
 *                    are also saved to .work/last-timing.json
 *   profile:<Key>[*n] press a key as key: does, under Chrome's CPU profiler,
 *                    and print the extension's functions that took the time
 *                    and the browser calls they made (see profile.js). The
 *                    profile is saved to .work/last-profile.cpuprofile, for
 *                    DevTools. The extension runs as it is
  report           after F10 > Report a problem: read the log the report window shows
  report-has:<re>  fail unless that log matches the regular expression
  report-lacks:<re> fail if it does
  report-send:<text> after report: write <text> as the description, untick the
                   copy of the page (Chrome's question cannot be answered here)
                   and press Send report; the window's status line, then the
                   zip's file names, problem.txt and log become what report-has
                   and report-lacks check. The report server is a stand-in for
                   every run, so nothing reaches the real one
  report-server:<status> what the stand-in server answers from now on (201)
  report-closed[:<ms>] fail unless the report window closes within <ms> (3000)
  report-key:<key> press a key in the report window
  report-eval:<js> run JS in the report window; fails if it throws
  report-shot[:<name>] screenshot the report window into .work/shots/
 *   login            headed only: waits until you close the window, so you can
 *                    sign in once and keep the session in the profile
 *
 * <what> is text (aria-label, title or visible text; exact match wins over
 * contains) or css=<selector>.
 *
 * --as-chrome hides that the browser is automated (no "HeadlessChrome" in the
 * user agent, no navigator.webdriver), so sites that answer a bot with a
 * check show their real page. survey.js uses it; scenarios keep what they
 * were recorded with.
 *
 * --ext loads another build instead of ../src, e.g. an old commit checked out
 * with `git worktree add`, to see whether a bug was already there.
 *
 * Exit code is 1 when an expect fails, so runs can be scripted. It is 3 when
 * a live site did not serve the page the steps were written for: it did not
 * load, or the element of a start or page step is not on it. Sites change their pages and
 * serve other layouts at times; that says nothing about the extension.
 */

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { unpack } = require('./mhtml');
const timing = require('./timing');
const profiler = require('./profile');

let EXT = path.resolve(__dirname, '../src');
const WORK = path.join(__dirname, '.work');
// The page background.js opens on install (its LEARN_URL).
const LEARN_URL = 'https://eyal7773.github.io/tui/learn/';

function parseArgs(argv) {
    const opts = { headed: false, debug: false, profile: 'default', viewport: '1400x900', steps: [] };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--headed') opts.headed = true;
        else if (a === '--as-chrome') opts.asChrome = true;
        else if (a === '--debug') opts.debug = true;
        else if (a === '--profile') opts.profile = argv[++i];
        else if (a === '--viewport') opts.viewport = argv[++i];
        else if (a === '--ext') EXT = path.resolve(argv[++i]);
        else if (!opts.target) opts.target = a;
        else opts.steps.push(a);
    }
    return opts;
}

/** Unpacks a report (F10 > Report a problem) and returns the page inside it. */
async function openReport(zip) {
    const dir = path.join(WORK, 'reports', path.basename(zip, '.zip'));
    // Emptied first: a second zip of the same name (r.zip) found the first
    // one's page still there and replayed that.
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    // The report window builds these with the JSZip it ships, so read them with it too.
    const JSZip = require(path.join(EXT, 'lib/jszip.min.js'));
    const archive = await JSZip.loadAsync(fs.readFileSync(zip));
    for (const entry of Object.values(archive.files)) {
        if (!entry.dir) fs.writeFileSync(path.join(dir, path.basename(entry.name)), await entry.async('nodebuffer'));
    }
    const problem = path.join(dir, 'problem.txt');
    if (fs.existsSync(problem)) console.log(`problem.txt: ${fs.readFileSync(problem, 'utf8').trim()}\n`);
    const mhtml = fs.readdirSync(dir).find((f) => f.endsWith('.mhtml'));
    // The copy of the page is optional; without it there is nothing to replay.
    if (!mhtml) throw new Error(`No copy of the page in ${zip}: its log is in ${dir}`);
    return path.join(dir, mhtml);
}

/** Resolves the target to a URL, and to the archive to serve it from if it is a saved page. */
async function resolveTarget(target) {
    if (/^(https?|file|data|about):/i.test(target)) return { url: target };
    let file = path.resolve(target);
    if (file.endsWith('.zip')) file = await openReport(file);
    if (!fs.existsSync(file)) throw new Error(`Not found: ${file}`);
    if (!/\.mht(ml)?$/i.test(file)) return { url: pathToFileURL(file).href };
    const archive = unpack(file);
    return { url: archive.url, archive };
}

/** Answers every request from the archive; nothing reaches the network. */
async function replay(ctx, archive) {
    const missing = [];
    await ctx.route('**/*', (route) => {
        const url = route.request().url();
        if (!/^https?:/.test(url)) return route.continue();
        const part = archive.parts.get(url.split('#')[0]);
        if (!part) {
            missing.push(url);
            return route.fulfill({ status: 404, body: '' });
        }
        const headers = { 'content-type': part.type };
        // The capture's scripts would run against a page they never expected.
        // The extension's content scripts are not bound by the page's CSP.
        if (part.type === 'text/html') headers['content-security-policy'] = "script-src 'none'";
        return route.fulfill({ status: 200, headers, body: part.body });
    });
    return missing;
}

/**
 * Stands in for the report server (server/) for the whole run, so pressing
 * Send report never reaches the real one. Answers state.server.status (201
 * unless report-server: changes it) and keeps the zips posted.
 */
async function standInServer(ctx, state) {
    const source = fs.readFileSync(path.join(EXT, 'report/report.js'), 'utf8');
    const match = source.match(/REPORT_URL = '([^']+)'/);
    if (!match) return;
    state.server = { url: match[1], status: 201, posts: [] };
    await ctx.route(match[1], (route) => {
        const request = route.request();
        if (request.method() === 'POST') state.server.posts.push(request.postDataBuffer());
        return route.fulfill({
            status: request.method() === 'OPTIONS' ? 204 : state.server.status,
            headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'Content-Type',
                'content-type': 'application/json' },
            body: request.method() === 'OPTIONS' ? '' : '{"id":"tui-report-test.zip"}'
        });
    });
}

/** What a posted zip holds, as text: its file names, problem.txt, then the log. */
async function readSent(buffer) {
    const JSZip = require(path.join(EXT, 'lib/jszip.min.js'));
    const zip = await JSZip.loadAsync(buffer);
    const names = Object.keys(zip.files);
    const text = async (re) => { const n = names.find((x) => re.test(x)); return n ? zip.file(n).async('string') : ''; };
    return `files: ${names.join(', ')}\n\n${await text(/^problem\.txt$/)}\n\n${await text(/^tui-logs-.*\.txt$/)}`;
}

// ---- Runs inside the page -------------------------------------------------

/** Describes the element the ring is drawn around. */
function pageRing() {
    const spot = document.getElementById('tui-spotlight');
    const describe = (el) => {
        if (!el || el === document.body) return null;
        const text = (el.getAttribute('aria-label') || el.innerText || el.value || el.title || '')
            .replace(/\s+/g, ' ').trim().slice(0, 60);
        const id = el.id ? `#${el.id}` : '';
        const role = el.getAttribute('role') ? `[role=${el.getAttribute('role')}]` : '';
        const r = el.getBoundingClientRect();
        return { el: `${el.tagName.toLowerCase()}${id}${role}`, text,
            rect: `${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}` };
    };
    // The focused element inside any shadow roots, not the outer host.
    let deep = document.activeElement;
    while (deep && deep.shadowRoot && deep.shadowRoot.activeElement) deep = deep.shadowRoot.activeElement;
    const shown = spot && getComputedStyle(spot).display !== 'none';
    let ringed = null;
    if (shown) {
        // The ring is positioned in page coordinates; find what it surrounds.
        const s = spot.getBoundingClientRect();
        const same = (el) => {
            const r = el.getBoundingClientRect();
            return Math.abs(r.left - s.left) < 2 && Math.abs(r.top - s.top) < 2 &&
                Math.abs(r.width - s.width) < 2 && Math.abs(r.height - s.height) < 2;
        };
        // An inline link is ringed around the block it wraps (see rectOf).
        const holds = (el) => { const r = el.getBoundingClientRect();
            return s.left - 2 <= r.left && s.top - 2 <= r.top && s.right + 2 >= r.right && s.bottom + 2 >= r.bottom; };
        // A box that hides its overflow cuts the ring too (see cutRect).
        const cut = (el) => { const r = el.getBoundingClientRect();
            return Math.abs(r.left - s.left) < 2 && Math.abs(r.width - s.width) < 2 && s.top + 2 >= r.top && s.bottom - 2 <= r.bottom; };
        if (deep && (same(deep) || holds(deep) || cut(deep))) ringed = deep;
        else {
            const hits = document.elementsFromPoint(s.left + s.width / 2, s.top + s.height / 2);
            ringed = hits.find((el) => el !== spot && same(el)) || null;
        }
    }
    return { ring: shown ? (describe(ringed) || { el: '(unmatched)', text: '' }) : null,
        focus: describe(deep) };
}

/**
 * Finds an element by css=... or by its text and marks it data-tui-harness.
 * With focus set, walks the matches until one really takes focus, since a
 * label is often shared by a live control and a hidden or inert copy.
 */
function pageFind({ what, focus }) {
    let list = [];
    if (what.startsWith('css=')) {
        list = [...document.querySelectorAll(what.slice(4))];
    } else {
        const want = what.trim().toLowerCase();
        const visible = (e) => {
            const r = e.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden';
        };
        const label = (e) => (e.getAttribute('aria-label') || e.getAttribute('title') ||
            e.innerText || '').replace(/\s+/g, ' ').trim().toLowerCase();
        const all = [...document.querySelectorAll('body *')].filter((e) => e.id !== 'tui-spotlight' && visible(e));
        const host = (e) => e.closest('a[href],button,input,select,textarea,[tabindex],[role=button],[role=link],[role=treeitem],[role=menuitem],[role=option],[contenteditable=true]');
        const area = (e) => e.getBoundingClientRect().width * e.getBoundingClientRect().height;
        const rank = (matches) => matches
            .sort((x, y) => (!!host(y) - !!host(x)) || area(x) - area(y))
            .map((e) => host(e) || e);
        list = [...rank(all.filter((e) => label(e) === want)),
            ...rank(all.filter((e) => label(e) !== want && label(e).includes(want)))];
        list = list.filter((e, i) => list.indexOf(e) === i);
    }
    let el = list[0];
    if (focus) {
        el = list.find((e) => {
            e.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            e.focus();
            return document.activeElement === e;
        }) || null;
    }
    document.querySelectorAll('[data-tui-harness]').forEach((e) => e.removeAttribute('data-tui-harness'));
    if (!el) return null;
    el.setAttribute('data-tui-harness', '1');
    return true;
}

// ---- Steps ----------------------------------------------------------------

const fmt = (d) => d ? `${d.el} "${d.text}" @${d.rect || ''}` : '(none)';

/**
 * The frame the keys go to: down through every focused <iframe>. Once the
 * ring steps into a frame, that frame's engine draws it, so ring and expect
 * look there.
 */
async function keyFrame(page) {
    let frame = page.mainFrame();
    for (let depth = 0; depth < 5; depth++) {
        const handle = await frame.evaluateHandle(() => document.activeElement);
        const el = handle.asElement();
        const inner = el && /^i?frame$/i.test(await el.evaluate((e) => e.tagName)) ? await el.contentFrame() : null;
        await handle.dispose();
        if (!inner) break;
        frame = inner;
    }
    return frame;
}

async function ring(page) {
    const frame = await keyFrame(page);
    const r = await frame.evaluate(pageRing);
    if (frame !== page.mainFrame()) {
        if (r.ring) r.ring.el = `frame> ${r.ring.el}`;
        if (r.focus) r.focus.el = `frame> ${r.focus.el}`;
    }
    return r;
}

async function find(page, what, focus = false, frame = page.mainFrame()) {
    const ok = await frame.evaluate(pageFind, { what, focus });
    if (!ok) throw new Error(`No element matches "${what}"${focus ? ' that can take focus' : ''}`);
    return frame.locator('[data-tui-harness]').first();
}

/** A live site served another page than the one the steps were written for. */
class SiteChanged extends Error {}
const SITE_CHANGED = 3;

async function runStep(page, step, state) {
    const i = step.indexOf(':');
    const cmd = i < 0 ? step : step.slice(0, i);
    const arg = i < 0 ? '' : step.slice(i + 1);

    switch (cmd) {
        case 'start': {
            // The engine picks up focus it sees after a pointer interaction.
            try {
                await find(page, arg, true);
            } catch (e) {
                throw state.live ? new SiteChanged(`${e.message}: the live page is not the one the steps were written for`) : e;
            }
            await page.waitForTimeout(200);
            // A throwaway arrow would move the ring, so show it without one.
            const r = await ring(page);
            console.log(`  start  focus → ${fmt(r.focus)}`);
            break;
        }
        case 'key': {
            const [key, times] = arg.split('*');
            for (let n = 0; n < (Number(times) || 1); n++) {
                await page.keyboard.press(key);
                await page.waitForTimeout(state.settle);
            }
            const r = await ring(page);
            console.log(`  ${key}${times ? '*' + times : ''}  ring → ${fmt(r.ring)}${r.ring && r.focus && r.focus.el !== r.ring.el ? `   (focus: ${fmt(r.focus)})` : ''}`);
            break;
        }
        case 'expect':
        case 'expect-not':
        case 'expect-ring': {
            const want = cmd !== 'expect-not';
            const frame = await keyFrame(page);
            await find(page, arg, false, frame);
            const hit = await frame.evaluate((drawnOnly) => {
                const want = document.querySelector('[data-tui-harness]');
                const spot = document.getElementById('tui-spotlight');
                if (!spot || getComputedStyle(spot).display === 'none') return false;
                const s = spot.getBoundingClientRect();
                const w = want.getBoundingClientRect();
                const inside = s.left - 2 <= w.left && s.top - 2 <= w.top &&
                    s.right + 2 >= w.right && s.bottom + 2 >= w.bottom;
                const around = w.left - 2 <= s.left && w.top - 2 <= s.top &&
                    w.right + 2 >= s.right && w.bottom + 2 >= s.bottom;
                if (drawnOnly) return inside && around;
                return inside && around || document.activeElement === want ||
                    want.contains(document.activeElement) && inside;
            }, cmd === 'expect-ring');
            const r = await ring(page);
            if (hit === want) console.log(`  PASS   ring is ${want ? '' : 'not '}on "${arg}"`);
            else { console.log(`  FAIL   expected ${want ? '' : 'anything but '}"${arg}", ring is on ${fmt(r.ring)}`); state.failed++; }
            break;
        }
        case 'expect-no-ring': {
            const shown = await page.evaluate(() => {
                const spot = document.getElementById('tui-spotlight');
                if (!spot || getComputedStyle(spot).display === 'none') return null;
                const s = spot.getBoundingClientRect();
                return `@${Math.round(s.left)},${Math.round(s.top)} ${Math.round(s.width)}x${Math.round(s.height)}`;
            });
            if (!shown) console.log('  PASS   no ring on the page');
            else { console.log(`  FAIL   expected no ring, a ring is drawn ${shown}`); state.failed++; }
            break;
        }
        case 'expect-badge': {
            // The page's tab is the active one: the harness opens no other.
            const text = await state.sw.evaluate(async () => {
                const [tab] = await chrome.tabs.query({ active: true });
                return tab ? chrome.action.getBadgeText({ tabId: tab.id }) : null;
            });
            if (text === arg) console.log(`  PASS   badge is "${arg}"`);
            else { console.log(`  FAIL   expected badge "${arg}", it is "${text}"`); state.failed++; }
            break;
        }
        case 'click': (await find(page, arg)).click(); await page.waitForTimeout(500); break;
        case 'type': await page.keyboard.type(arg); break;
        case 'wait': await page.waitForTimeout(Number(arg) || 500); break;
        case 'page': {
            try {
                await page.waitForSelector(arg, { state: 'attached', timeout: 20000 });
            } catch (e) {
                const why = `No ${arg} on the page`;
                throw state.live ? new SiteChanged(`${why}: the site did not serve the page the steps were written for`) : new Error(why);
            }
            console.log(`  page   has ${arg}`);
            break;
        }
        case 'motion': await page.emulateMedia({ reducedMotion: arg || 'reduce' }); console.log(`  motion ${arg || 'reduce'}`); break;
        case 'goto': await page.goto(arg, { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(1500); break;
        case 'eval': console.log('  eval  ', await page.evaluate(arg)); break;
        case 'eval-frames':
            for (const frame of page.frames()) {
                let result;
                try { result = await frame.evaluate(arg); } catch (e) { result = `(${e.message.split('\n')[0]})`; }
                console.log(`  eval   ${frame.url().slice(0, 80)}\n         ${result}`);
            }
            break;
        case 'profile': {
            const [key, times] = arg.split('*');
            const presses = Number(times) || 1;
            const stop = await profiler.startProfile(page);
            for (let n = 0; n < presses; n++) {
                await page.keyboard.press(key);
                await page.waitForTimeout(state.settle);
            }
            const profile = await stop();
            const file = path.join(WORK, `last-profile${state.suffix}.cpuprofile`);
            fs.writeFileSync(file, JSON.stringify(profile));
            const r = await ring(page);
            console.log(`  ${arg}  ring → ${fmt(r.ring)}`);
            for (const l of profiler.describe(profiler.analyse(profile), presses)) console.log(`  ${l}`);
            console.log(`  saved  ${file}`);
            break;
        }
        case 'timing': {
            const frames = await timing.readTiming(page);
            const { summary, lines } = timing.describe(frames);
            for (const l of lines) console.log(`  ${l}`);
            fs.writeFileSync(state.timingFile, JSON.stringify({ summary, frames }, null, 2));
            break;
        }
        case 'ring': { const r = await ring(page); console.log(`  ring → ${fmt(r.ring)}  focus → ${fmt(r.focus)}`); break; }
        case 'shot': {
            const dir = path.join(WORK, 'shots');
            fs.mkdirSync(dir, { recursive: true });
            const file = path.join(dir, `${arg || 'shot-' + (++state.shots)}.png`);
            await page.screenshot({ path: file });
            console.log(`  shot   ${file}`);
            break;
        }
        case 'report': {
            // F10 > Report a problem opens a window; this reads the log it shows.
            // A new window is about:blank when it first appears, so look again until it has loaded.
            let win = null;
            for (let tries = 0; !win && tries < 25; tries++) {
                win = state.ctx.pages().find((p) => p.url().includes('/report/report.html'));
                if (!win) await new Promise((r) => setTimeout(r, 200));
            }
            if (!win) throw new Error(`The report window did not open; pages: ${state.ctx.pages().map((p) => p.url()).join(', ')}`);
            // Asking again brings the open window forward rather than opening another.
            await new Promise((r) => setTimeout(r, 500));
            const open = state.ctx.pages().filter((p) => p.url().includes('/report/report.html')).length;
            if (open > 1) { console.log(`  FAIL   ${open} report windows are open`); state.failed++; }
            await win.waitForFunction(() => !/^Reading/.test(document.getElementById('log').textContent), null, { timeout: 5000 });
            state.reportWin = win;
            state.report = await win.evaluate(() => document.getElementById('log').textContent);
            const file = path.join(WORK, 'last-report-log.txt');
            fs.writeFileSync(file, state.report);
            console.log(`  report ${state.report.split('\n').length} lines, saved to ${file}`);
            break;
        }
        case 'report-server':
            if (!state.server) throw new Error('report.js has no REPORT_URL to stand in for');
            state.server.status = Number(arg);
            break;
        case 'report-send': {
            // The stand-in server keeps what was posted; the real one is never reached.
            const win = state.reportWin;
            if (!win) throw new Error('report-send needs a report step before it');
            await win.fill('#description', arg);
            await win.uncheck('#include-page');
            const before = state.server.posts.length;
            // Emptied, so a status left from an earlier send is not read as this one's.
            await win.evaluate(() => { document.getElementById('status').textContent = ''; });
            await win.click('#send');
            await win.waitForFunction(() => !/^Sending|^$/.test(document.getElementById('status').textContent),
                null, { timeout: 10000 });
            const status = await win.evaluate(() => document.getElementById('status').textContent);
            const posted = state.server.posts.slice(before);
            console.log(`  sent   ${posted.length} post(s), server answered ${state.server.status}: ${status}`);
            state.report = `status: ${status}\n` +
                (posted.length ? await readSent(posted[posted.length - 1]) : '(nothing posted)');
            fs.writeFileSync(path.join(WORK, 'last-report-sent.txt'), state.report);
            break;
        }
        case 'report-closed': {
            // The window closes itself once a report is sent.
            if (!state.reportWin) throw new Error('report-closed needs a report step before it');
            const closed = state.reportWin.isClosed() ||
                await state.reportWin.waitForEvent('close', { timeout: Number(arg) || 3000 }).then(() => true, () => false);
            if (closed) console.log('  PASS   the report window closed');
            else { console.log('  FAIL   the report window is still open'); state.failed++; }
            break;
        }
        case 'report-key':
            if (!state.reportWin) throw new Error('report-key needs a report step before it');
            await state.reportWin.keyboard.press(arg);
            break;
        case 'report-eval':
            if (!state.reportWin) throw new Error('report-eval needs a report step before it');
            console.log('  eval  ', await state.reportWin.evaluate(arg));
            break;
        case 'report-shot': {
            if (!state.reportWin) throw new Error('report-shot needs a report step before it');
            const dir = path.join(WORK, 'shots');
            fs.mkdirSync(dir, { recursive: true });
            const file = path.join(dir, `${arg || 'report-' + (++state.shots)}.png`);
            await state.reportWin.screenshot({ path: file, fullPage: true });
            console.log(`  shot   ${file}`);
            break;
        }
        case 'report-has':
        case 'report-lacks': {
            if (state.report === undefined) throw new Error(`${cmd} needs a report step before it`);
            const has = new RegExp(arg, 'm').test(state.report);   // ^ and $ are per line
            if (has === (cmd === 'report-has')) console.log(`  PASS   report ${cmd === 'report-has' ? 'has' : 'lacks'} /${arg}/`);
            else { console.log(`  FAIL   report ${cmd === 'report-has' ? 'lacks' : 'has'} /${arg}/`); state.failed++; }
            break;
        }
        case 'login': {
            if (!state.headed) throw new Error('login needs --headed');
            console.log('  Sign in, then close the browser window to continue.');
            await page.waitForEvent('close', { timeout: 0 });
            break;
        }
        default: throw new Error(`Unknown step "${step}"`);
    }
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (!opts.target) {
        console.log(fs.readFileSync(__filename, 'utf8').match(/\/\*\*([\s\S]*?)\*\//)[1].replace(/^ \* ?/gm, ''));
        process.exit(2);
    }
    const { url, archive } = await resolveTarget(opts.target);
    const [w, h] = opts.viewport.split('x').map(Number);

    const profile = path.join(WORK, 'profiles', opts.profile);
    // One per profile, so runs in parallel (perf.js) keep their own.
    const suffix = opts.profile === 'default' ? '' : `-${opts.profile}`;
    if (opts.steps.includes('timing')) EXT = timing.timedBuild(EXT, path.join(WORK, `timed-ext${suffix}`));
    // Chrome keeps the extension's service worker from the last run in the
    // profile and starts that one, so a change to background.js went untested.
    // Only the cached worker goes; sign-ins and cookies stay.
    fs.rmSync(path.join(profile, 'Default', 'Service Worker'), { recursive: true, force: true });
    const ctx = await chromium.launchPersistentContext(profile, {
        channel: 'chromium',
        headless: !opts.headed,
        viewport: { width: w, height: h },
        args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`,
            // Sites turn away navigator.webdriver with a bot check before the page is seen.
            ...(opts.asChrome ? ['--disable-blink-features=AutomationControlled'] : [])],
    });
    const missing = archive ? await replay(ctx, archive) : [];
    const state = { failed: 0, shots: 0, settle: 250, headed: opts.headed, ctx: ctx,
        live: /^https?:/i.test(url) && !archive, timingFile: path.join(WORK, `last-timing${suffix}.json`), suffix };
    // Routed after replay, so it is the one that answers the report's address.
    await standInServer(ctx, state);
    try {
        let [sw] = ctx.serviceWorkers();
        if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 10000 });
        const version = await sw.evaluate(() => chrome.runtime.getManifest().version);
        state.sw = sw;
        // Admin mode is what the popup's switch sets; it makes the log verbose and prints it.
        await sw.evaluate((on) => chrome.storage.session.set({ tuiAdminMode: on }), opts.debug);
        // Learned across pages, so a run that comes after others would not
        // show the hint of the way out of a video.
        await sw.evaluate(() => chrome.storage.local.remove('tuiVideoExits'));
        console.log(`TUI Navigator ${version} from ${EXT}\nopen ${url}` +
            (archive ? ` (replayed from ${archive.parts.size} saved parts)` : ''));

        // Each run loads the extension afresh, which Chrome counts as an
        // install, and the first install opens the lesson (background.js).
        // That tab is not the page under test: it is closed once it gets
        // there, which may be after this point, from about:blank.
        const isLesson = (p) => p.url().startsWith(LEARN_URL);
        const page = ctx.pages().find((p) => !isLesson(p)) || await ctx.newPage();
        const closeLesson = (p) => { if (p !== page && isLesson(p)) p.close().catch(() => {}); };
        const watchLesson = (p) => {
            closeLesson(p);
            p.on('framenavigated', (f) => { if (f === p.mainFrame()) closeLesson(p); });
        };
        ctx.pages().forEach(watchLesson);
        ctx.on('page', watchLesson);
        if (opts.asChrome && !opts.headed) {
            // "HeadlessChrome" in the user agent gets a bot check instead of the page.
            const cdp = await ctx.newCDPSession(page);
            const ua = await page.evaluate(() => navigator.userAgent);
            await cdp.send('Emulation.setUserAgentOverride', { userAgent: ua.replace('HeadlessChrome', 'Chrome') });
        }
        // One per profile, so runs in parallel (survey.js) keep their own.
        const logFile = path.join(WORK, `last-console${suffix}.log`);
        const log = fs.createWriteStream(logFile);
        page.on('console', (m) => {
            const t = m.text();
            log.write(`[${m.type()}] ${t}\n`);
            if (opts.debug && t.includes('[TUI')) console.log(`    · ${t.slice(0, 200)}`);
        });
        page.on('pageerror', (e) => log.write(`[pageerror] ${e.message}\n`));

        try {
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        } catch (e) {
            throw state.live ? new SiteChanged(`${url} did not load: ${e.message.split('\n')[0]}`) : e;
        }
        await page.waitForTimeout(1500);

        for (const step of opts.steps) await runStep(page, step, state);

        log.end();
        if (missing.length) console.log(`\n${missing.length} request(s) not in the archive were answered 404`);
        console.log(`\nconsole log: ${logFile}`);
        if (opts.headed && !opts.steps.includes('login')) {
            console.log('Browser left open; close it to finish.');
            await page.waitForEvent('close', { timeout: 0 }).catch(() => {});
        }
    } finally {
        await ctx.close().catch(() => {});
    }
    if (state.failed) { console.log(`\n${state.failed} expectation(s) failed`); process.exit(1); }
}

main().catch((e) => { console.error(e.message); process.exit(e instanceof SiteChanged ? SITE_CHANGED : 1); });
