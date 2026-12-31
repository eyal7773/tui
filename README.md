# TUI Navigator

[![Release Extension](https://github.com/eyal7773/tui/actions/workflows/release.yml/badge.svg)](https://github.com/eyal7773/tui/actions/workflows/release.yml)

**Website:** https://eyal7773.github.io/tui/

TUI Navigator is a chrome extension that transforms the browsing experience on data-heavy websites into a **Text-based User Interface (TUI)**. Navigate search results and lists using your keyboard with high-contrast visibility.

## Installation Instructions

### Install from the Chrome Web Store (recommended)

[**Add TUI Navigator to Chrome**](https://chromewebstore.google.com/detail/tui-navigator/oomkmmphonadmacagkoadcemembddpno) — free, and Chrome keeps it up to date.

The options below are for trying a build before it reaches the store, or for working on the code.

### Option A — Download a release

Every push to `main` builds a new release automatically via GitHub Actions.

1.  Go to the [Releases page](https://github.com/eyal7773/tui/releases) and download the latest
    `tui-navigator-vX.Y.Z.zip`.
2.  Unzip it anywhere on disk.
3.  Open `chrome://extensions/` in Google Chrome.
4.  Turn **Developer mode** ON (toggle in the top right corner).
5.  Click **Load unpacked** and select the unzipped folder — the one that contains `manifest.json`.

### Option B — Load straight from the repo

1.  Clone or download this repository.
2.  Open `chrome://extensions/`, turn **Developer mode** ON.
3.  Click **Load unpacked** and select the **`src`** folder of the repo (that is where
    `manifest.json` lives), e.g. `<path-to-your-clone>/tui/src`.

    Pick the `src` folder itself, not the repository root — Chrome needs the folder that
    directly contains `manifest.json`, and loading the repo root will fail.

### Verify installation

-   You should see "TUI Navigator" in your list of extensions.
-   The icon (a keycap with a chevron) should appear in your browser toolbar.

## Ring appearance

The popup **Settings** tab sets how the ring looks: six colour swatches, a full
picker for anything else, a thickness from 1 to 8 pixels, and a switch for the
tinted interior. Reset restores all of it, motion included. Changes apply to
every open tab immediately.

This is less cosmetic than it sounds. Bright green is one of the hardest colours
to pick out with red-green colour blindness, which is common enough to matter,
and blue, orange and yellow stay distinguishable where green does not.

The swatches are the bright terminal palette, which is where the default green
already sat: pure hues at the corners of the RGB cube, which is what makes them
read as phosphor. Orange is the one exception, kept because no corner offers it
and it is one of the hues that survives colour blindness.

The settings reach the page as custom properties — `--tui-ring`,
`--tui-ring-wash` and `--tui-ring-width` — written inline on the ring element.
The rules in `styles.css` keep their `!important`, so a page still cannot
restyle the ring away, and every `var()` carries a working default as its
fallback: a missing or corrupt stored value leaves the ring green and 3px
rather than unpainted. `src/ring-style.js` does the parsing for both the page
and the popup, so the preview cannot drift from the real thing.

Turning the tint off sets the wash to `transparent` and leaves only the
outline, which keeps dense text readable underneath.

## Motion

Scrolling follows your operating system by default. The extension used to
animate every scroll regardless, which ignored the reduced-motion preference
for anyone who had set it, and made fast navigation feel sluggish for everyone
else. **Settings -> Motion** can also force smooth or instant, overriding the
system either way.

The setting covers the page scroll, the ring's own movement, and the cues for
Shift+↑↓ and Esc: with motion off they appear and go without moving.

## Home and End

**End** jumps to the far end of the line you are on, **Home** to the near end.
The last arrow you pressed decides which way a line runs: after moving sideways
it is the row you are in, after moving up or down it is the column. Before you
have moved at all the axis is horizontal, so End works on the first press.

A line is decided by overlap. On a row, anything whose vertical span covers at
least half the shorter of the two elements counts as being on it, which keeps a
tall neighbour from joining a row it merely clips.

**It reaches across the whole width of the window, not just the block you are
reading.** If a sidebar link happens to sit at the same height as the row, End
will land on it, because it genuinely is the rightmost thing at that height.
That is the rule working as intended rather than a bug, but it is worth knowing
before it surprises you.

Nothing is ever skipped over: if there is no candidate further along the line,
the ring stays where it is. Home and End never scroll, so a second press does
nothing rather than turning into a page-down.

`Ctrl+Home`, `Ctrl+End` and `Shift+Home` keep their usual meaning and are passed
to the page, and inside a text box both keys still move the caret to the start
or end of the line.

The geometry lives in `src/line-rules.js` as pure functions over rectangles, so
the awkward cases can be tested against exact coordinates.

## Typing in a box

**Enter on a text box goes in, and the ring shows it.** On arrival the ring
stands a little off the box with its tinted fill, and the arrows still move
the ring. Once the box has the keys, after Enter, a click, or a first letter
typed into a box the page put you in, the ring hugs the box, a pixel thicker
and with no fill over the text: the arrows now move the caret. Esc gives the
keys back and the ring steps out again. The same goes for a text area, an
editable area and a slider.

## Enter on a list row

**Enter activates the link in the row, not the row.** Lists are usually built
the other way round from how they look: the `<li>` owns the `tabindex` and the
link inside it is deliberately unreachable by tab, so focusing the link makes
the browser move focus up to the row instead. A click on the row lands on
nothing at all - the row has no handler, and the link never sees it - which
looked exactly like Enter being ignored.

So Enter clicks what the ring was aiming at when focus bounced up. With nothing
to aim at, because focus arrived by mouse or by the page's own doing, the row's
own action is used: the first link or button in it that carries readable text.
The overflow menu, the select checkbox and the icon-only controls at the end of
a row are skipped rather than clicked by mistake, and a row with no link or
button at all still gets its content wrapper clicked, which is the shape chat
lists use.

`src/click-rules.js` holds the decision as pure functions over a tree, so the
awkward rows can be tested without a page.

## Enter twice is a double-click

**Some rows only open on a double-click.** In Google Drive a click selects a
file and a double-click opens it, so Enter alone could never open one. A second
Enter on the same element within half a second completes a mouse double-click:
a second click, then `dblclick`. The first click goes out at once, so nothing
waits on a timer. The second click says it is click number 2 (`detail: 2`), as a
mouse's does: Drive ignores the `dblclick` without it.

When a single Enter on something that is not a link, button or form control
does nothing that shows - no navigation, no focus move, no dialog or menu,
nothing expanded or toggled - a small picture beside the ring says so: the
Enter key pressing twice, and ×2. A row that only got selected counts as
nothing.

## Scrolling

**Shift+↑ and Shift+↓ scroll, and the ring stays where it is.** Each press
scrolls 40 pixels, the browser's own step for an arrow key, and holding the
key scrolls on. What scrolls is what the mouse wheel would: the box the ring
is in when it scrolls on its own (a chat list, an open message in Gmail), and
once that box is at its end the next one out, and last the page. With nothing
left to scroll the key does nothing. The ring keeps to its element as the page
moves, even out of sight, and the next arrow goes on from what is on the
screen rather than pulling the page back. Inside a text box Shift+↑↓ select,
as usual.

A small arrow by the right edge of what scrolled, the window or the box,
nudges the way it went, and stays while the key is held. With nothing left to
scroll it bumps into a bar instead, so a press at the end of the page is still
seen to have been heard.

## Going far on a page

**Ctrl+Q opens a search line over the page** (so does **F10**, then Enter), with the
page's parts under it: the top, the main content, the
search box, the box to write in, the navigation, named lists (chats, files, mail), the
sidebar and the footer, then the headings down to level 3.

| Key | In the list |
| :--- | :--- |
| **↑ / ↓** | Look at the next part: the page scrolls to it and a frame marks it |
| **Home / End**, **Page Up / Down** | Either end, or eight at a time |
| Typing | Finds the parts whose name holds every word typed, and links and buttons too. The nearest to the start of a name comes first |
| **Enter** | Go there. On Search and Write, straight into the box |
| **Esc**, **Ctrl+Q** | Back: the page and the ring as they were |

It opens on the heading being read, marked with a dot, and the page does not move
until the first arrow. What is being looked at is scrolled to below the list. With more than 20 headings the deepest levels are left out until
something is typed. With a dialog open, only the dialog's parts are listed. Going to a
heading of a document being edited puts the caret there. Enter on a link or a button
puts the ring on it, and a second Enter clicks it.

With the keyboard in the wrong language, what the same keys type in the other one is
looked for when nothing else is found: Latin letters from any layout, and Hebrew, Arabic,
Russian, Ukrainian and Greek ones.

Only what a page says about itself is used (tags, roles, labels), so a page that marks
none of its parts has a short list or an empty one. Parts inside an iframe are not
listed, nor what the page has not loaded yet. `src/places-rules.js` holds what counts as
a place, `src/places.js` the list itself.

## Selecting text

**Shift+← and Shift+→ select text.** They start text mode from the text under the ring
(or, with no ring, from the page's main content), and the arrows move a caret
through the text instead of the ring between controls:

| Key | In text mode |
| :--- | :--- |
| **← / →** | A character (**Ctrl**: a word) |
| **↑ / ↓** | A line (**Ctrl**: a paragraph) |
| **Home / End** | The start or end of the line |
| **Shift** + any of these | Extend the selection |
| **Enter** | Copy what is selected; with nothing selected, drop an anchor so the plain arrows select |
| **Ctrl+C** | Copy, as anywhere |
| **Esc** | Leave; the ring comes back on the control nearest the caret |
| **Tab** | Leave, and move focus as usual |

The selection is the page's own, so everything that works on a selection works
on it. Enter as an anchor is for anyone who cannot hold two keys at once. A
badge in the corner shows the mode and its keys, and a copy shows a tick beside
the caret. **Select text** in the F10 menu starts it too. Text marked
`user-select: none` cannot be selected, and the caret follows the page's order,
so in a table or beside a sidebar a line step may go somewhere unexpected.

`src/text-rules.js` holds what each key means, as pure functions.

## Rows of a grid and whole-view containers

**The ring stops on each row of a grid, not on the view around it.** A file
list such as Google Drive's is a `<table role="grid">` whose rows carry the
focus, wrapped in a custom element (`<c-wiz>`) that also takes a `tabindex` and
fills most of the screen. ArrowDown used to land on that wrapper, which does
nothing, instead of on the first file.

Custom elements now get the same scrutiny as a `<div>`: with no interactive role
and no pointer cursor they are not a target, and neither is anything that large.
A `role="row"` counts as interactive when it sits in a `grid` or `treegrid`,
unless it is a header row or its cells take focus themselves; rows of a plain
table are still just layout.

**The ring reaches items whose container keeps the only tabindex.** Google
Drive's sidebar ("Home", "My Drive", ...) is a `role="tree"` with a `tabindex`,
and its items have none at all, so they were never found: ArrowDown from
"+ New" jumped over the sidebar to "Ask Gemini" in the main view. Items of a
`tree`, `listbox`, `menu`, `menubar` or `tablist` are now targets when their
container is focusable, and get a `tabindex="-1"` when the ring lands on them.
A tree item that holds a subtree is reached by its own line, so the arrows can
still step into the subtree below it.

`src/target-rules.js` holds these decisions as pure functions over a tree.

## Web components and frames

**The ring reaches links inside shadow roots.** MSN's front page is built
entirely from web components: none of its links sit in the document itself,
so the extension used to find nothing there and the arrows only scrolled.
Candidates are now gathered from every shadow root, open or closed, and focus,
hit-testing and containment are read through them. A page without shadow DOM
behaves exactly as before.

**The keys work inside a frame that has taken focus**, such as The Guardian's
cookie-consent dialog. The extension runs in every frame, but a frame only
starts navigating on the first arrow key it receives, and a frame that holds a
video keeps its own arrow keys for seeking (see Videos).

**Enter steps into a frame the ring is on**, and an arrow with nothing further
that way inside it steps back out to the page, carrying on in the same
direction.

## Videos

**On a page that plays a video, the arrows are the video's.** A YouTube watch
page opens with no ring, and every key seeks, changes the volume or does
whatever else the site has it do, as without the extension. The video works
like a text box:

| Key | In the video | On the page |
| :--- | :--- | :--- |
| **Arrows** and every other key | The site's | The ring's, as anywhere |
| **Esc** | Out: the ring goes round the whole player, and the arrows go on from there | Back into the video from anywhere, without scrolling |
| **Enter**, with the ring round the player | | Into the video |
| **Ctrl+↓**, with the ring round the player | | In among its buttons, such as Skip ad |

When the video is scrolled out of sight, Escape out of it returns the ring to
where it was, in the comments, say. The first arrow in a video shows an
Esc key and a small ring under it, until that way out has been used twice. In
full screen everything is the site's, Escape too.

A video picked with Enter starts with its own keys; one that starts by itself
while the ring is elsewhere leaves the ring there. On a page that has not put
focus in its player, the site hears the first arrow, then the player does, and if
neither does anything with it the ring takes the press, so a page whose video has no
keys works as before.

This is for the one video a page is about: a large one, starting in the first
screen. A feed, a preview, a silent background and a small embed in an article
are stepped through as before. An embedded player is entered with Enter, and Esc
now leaves it too.

`src/video-rules.js` holds the decision as pure functions over rectangles.

## Handing the keyboard back

Spatial navigation works by moving real focus, and a site that routes its own
shortcuts by focus loses them while the ring is holding one of its links. (On a
page that plays a video, Esc goes between the video and the page instead: see
Videos.)

**Esc hands the keyboard back.** The ring disappears, focus is released, and the
extension stops intercepting anything, so every shortcut the site defines behaves
exactly as it would with the extension uninstalled. **Esc again takes it back**
and navigation resumes.

A switch at the bottom of the window, beside an Esc key, slides off or on, and
the ring shrinks away as the keys are handed over. The toolbar badge clears
too while the page has the keys.
It lasts until the page is reloaded and is never saved; a fresh page always
starts out navigable. Inside a text box Escape keeps its existing meaning of
leaving the box, so the handover needs a second press there.

Escape is never swallowed: the page receives it either way. The one exception
is text mode (see Selecting text), where Escape only leaves the mode.

## Excluded sites

Open the toolbar popup and pick the **Settings** tab to switch TUI Navigator off on
individual sites.

-   **Turn off here** excludes whatever site the current tab is on.
-   The text box takes a domain by hand. Paste a full URL if it is easier; it is
    reduced to the bare domain.
-   Exclusions cover subdomains, so `google.com` also silences `mail.google.com`.
    `notgoogle.com` is untouched.

On an excluded site the extension stops handling the arrow keys, hides the focus
ring, and records no statistics. The list lives in `chrome.storage.local` under
`tuiExcludedSites` and applies immediately to tabs that are already open.

## Weekly recap

Once a week the extension offers a short note about what you got through, and
clicking it opens the dashboard. Turn it off in the popup under **Settings**, or
with the **Not this** button on the notification itself.

It only appears when all of these hold:

-   It is Thursday, Friday or Saturday. Thursday is the intended day; the other
    two are a grace window for a browser that was closed.
-   It is past 10am, local time.
-   At least seven days have passed since the extension was installed.
-   Nothing was sent already this week (ISO week, Monday to Sunday).
-   There was something to report: at least one navigation in the last seven days.

The decision lives in `src/recap-rules.js` as a pure function, away from any
Chrome API, so it can be tested against any date instead of waiting for Thursday.
The **Config** tab (admin mode: click the version on the About tab ten times) has a
test button that fires one immediately and a second that explains why one would not
fire right now.

On Windows the notification goes through the system notification centre. If Focus
Assist is on, or Chrome notifications are off in Windows settings, it is dropped
silently and the extension cannot tell.

## Icon

The artwork lives in `assets/` as SVG and the PNGs are generated from it:

```bash
npm install --no-save sharp
npm run build-icons
```

That writes every size the manifest asks for plus the favicon the site uses.
`icon.svg` covers 32px and up. `icon-16.svg` is a separate, simpler drawing for
the toolbar: at 16 pixels the keycap outline and the chevron inside it collapse
into each other, so that size drops the keycap and promotes the chevron instead.
Edit the SVG, re-run the build, commit the PNGs.

## Releases & Versioning

Every push to `main` builds the extension and publishes it as a GitHub Release —
see [`.github/workflows/release.yml`](.github/workflows/release.yml).

### What each run does

1.  Works out the next version from the **git tags** — see below.
2.  Writes that number into `src/manifest.json` inside the runner
    (`node scripts/stamp-version.js`). Nothing is committed back.
3.  Zips the **contents of `src/`** — `manifest.json` ends up at the zip root, so the
    unzipped folder is directly loadable with **Load unpacked**.
4.  Publishes the zip as release `vX.Y.Z`, twice: once as `tui-navigator-vX.Y.Z.zip`
    and once as `tui-navigator.zip`, which gives a permanent download link:

    ```
    https://github.com/eyal7773/tui/releases/latest/download/tui-navigator.zip
    ```

5.  Deletes releases older than the newest few (see below).
6.  On a run started by hand, sends the zip to the Chrome Web Store if asked to
    (see [Publishing to the Chrome Web Store](#publishing-to-the-chrome-web-store)).

### Retention — only the newest 5 releases are kept

Old builds pile up, so the workflow prunes them automatically:

```yaml
env:
  KEEP_RELEASES: "5"   # near the top of release.yml
```

After each successful release, anything beyond the newest `KEEP_RELEASES` is deleted
with `gh release delete --cleanup-tag`, which removes **the release, its zip, and its
git tag**. This is permanent — there is no undo, so raise the number before pushing if
you need to keep an old build around. Set it to `0` to disable pruning entirely.

The build is also uploaded as an Actions artifact, kept for **7 days**. Release assets
generally do not count against your storage quota, but Actions artifacts do — that
short retention is deliberate. The artifact is only a debugging convenience; the same
zip is always on the release.

### Controlling the version

**The git tags are the source of truth.** The workflow takes the newest `v*` tag and
steps it according to the commit subjects since that tag, read as conventional commits:

| Commits since the last tag | Step | `v0.1.99` becomes |
| :--- | :--- | :--- |
| `fix:`, `chore:`, `ci:`, anything else | patch | `v0.1.100` |
| any `feat:` | minor | `v0.2.0` |
| any `feat!:` / `fix!:`, or a breaking-change footer | major | `v1.0.0` |

So the way to control the number is the way you word the commit. The logic lives in
[`scripts/next-version.js`](scripts/next-version.js) and is covered by
[`tests/next-version.test.js`](tests/next-version.test.js).

### Two things a commit message can do by accident

Both of these have already happened once, which is why they are written down.

**`[skip ci]` anywhere in the message cancels the release.** GitHub reads the marker
itself, before the workflow is consulted, and skips the whole run — including when the
words appear deep in the body because you were quoting or explaining something. No run
appears in the Actions tab at all, which makes it look like nothing was pushed.

**A breaking-change footer bumps the major.** The marker counts only as a real footer:
at the start of a line, with a colon after it, as the spec defines it. Mentioning the
words mid-sentence is safe and deliberately so — the first version of this check was a
plain substring search, and a commit whose body *described* the rule published a `v1.0.0`.

The `version` field sitting in `src/manifest.json` and `package.json` is **not**
authoritative and will drift behind the releases. It is only read as a starting point
for the very first release, when there is no tag yet.

Nothing is committed back to `main`, so your local clone is never left behind after a
release and pushes are never rejected as non-fast-forward.

### Publishing to the Chrome Web Store

A push only makes a GitHub release. Sending a build to the store is a choice made by
hand, because every store version goes through Google's review:

1.  **Actions › Release Extension › Run workflow**, on `main`.
2.  Pick what **Send this build to the Chrome Web Store?** should do:
    -   `no`: a normal release, like a push.
    -   `submit, publish by itself once approved`: it goes live as soon as review passes.
    -   `submit, I press Publish after approval`: once approved it waits in the
        [Developer Dashboard](https://chrome.google.com/webstore/devconsole) until you
        press **Publish** there.

The run makes a new release as usual, then its last step,
[`scripts/chrome-store.js`](scripts/chrome-store.js), uploads that release's zip
through the store's V2 API and submits it. The step fails, and says why, when a
version is still in review (wait for it or cancel it in the dashboard first) or
when the store refuses the zip. The GitHub release stays either way.

**One-time setup.** The step needs four repository secrets
(**Settings › Secrets and variables › Actions**, or `gh secret set NAME`):

| Secret | Where it comes from |
| :--- | :--- |
| `CWS_PUBLISHER_ID` | Developer Dashboard › **Publisher › Settings** |
| `CWS_CLIENT_ID`, `CWS_CLIENT_SECRET` | the OAuth client made in steps 1–3 below |
| `CWS_REFRESH_TOKEN` | step 4 below |

1.  In the [Google Cloud console](https://console.cloud.google.com/), make a project
    and enable the **Chrome Web Store API** for it.
2.  Set up the OAuth consent screen (**Google Auth Platform**): user type **External**,
    then **publish the app** ("In production"). Left in "Testing", Google expires the
    refresh token after 7 days and the store step starts failing. An unverified app is
    fine: only you sign in to it, and you click past the "Google hasn't verified this
    app" warning once.
3.  Create an **OAuth client ID** of type **Web application**, with
    `https://developers.google.com/oauthplayground` as an authorized redirect URI.
    Its ID and secret are `CWS_CLIENT_ID` and `CWS_CLIENT_SECRET`.
4.  Open the [OAuth Playground](https://developers.google.com/oauthplayground). Under the
    gear, tick **Use your own OAuth credentials** and enter the client ID and secret.
    In step 1 type the scope `https://www.googleapis.com/auth/chromewebstore`, press
    **Authorize APIs** and sign in with the Google account that owns the extension.
    In step 2 press **Exchange authorization code for tokens** and copy the
    **refresh token**: that is `CWS_REFRESH_TOKEN`.

The extension's store id is not a secret; it sits in `CWS_ITEM_ID` near the top of
`release.yml`. The released version is always higher than the store's, since the tags
only go up, so the store's "version must be higher" rule takes care of itself.

### The website

The site in `docs/` is served by GitHub Pages, in English at the root and in eleven
more languages each under a folder of its own (`docs/he/`, `docs/es/`, `docs/zh/`, ...). Its pages are built, so edit the sources in `site/`, not `docs/`:

- `site/index.html`, `site/privacy.html` — the templates. `{{hero.title}}` is filled
  from the language's strings file, as HTML.
- `site/i18n/<lang>.json` — every text, one file per language. Every language but
  English also carries the body figure's words (`figure.strings`); the English ones
  live in `src/stats/benefit-figure.js`. `lang` is the page's language tag
  (`zh-Hans`, `pt-BR`), `dir` is `rtl` for Hebrew and Arabic.
- `site/site.json` — the languages (the first is the root page), `fonts` from Google
  Fonts for scripts the default faces draw badly, the site's address, and `storeUrl`: the Chrome Web
  Store link. The buttons link to it; while it is empty they say "coming soon" instead.

Then run `npm run build-site` (and `npm run sync-site-figure` after changing the
figure). `npm test` fails while `docs/` is stale, while a language is missing a text
the English has, or while a translation drops a `{placeholder}` or a tag.

To add a language, add `site/i18n/<lang>.json` and its code to `languages` in
`site/site.json`; a script the template's fonts do not cover also needs a `:lang()`
rule in both templates. The translations were written without a native speaker's
review. A browser set to that language is sent to its page on the first
visit; the language switch remembers the reader's own choice.

## Usage Guide

It works on any site, with no per-site setup: the ring moves between whatever can
be clicked or typed into, by where it is on the screen. Sites where you would rather
not have it can be excluded (see Excluded sites).

### Controls
| Key | Action |
| :--- | :--- |
| **Arrow Down** | Move focus to the item below |
| **Arrow Up** | Move focus to the item above |
| **Arrow Left / Right** | Move across the current row |
| **Home / End** | Jump to either end of the current line (see below) |
| **Enter** | Activate the focused item (see below); twice for a double-click |
| **Shift + ↑ / ↓** | Scroll, the ring stays put (see below) |
| **Shift + ← / →** | Select text (see below) |
| **Esc** | Leave a text box, or hand the keyboard back to the page |
| **Ctrl+Q** | Go to a heading, link or button by name (see [Going far on a page](#going-far-on-a-page)) |
| **F10** | The menu: go to a part of the page (see below), duplicate the page, go back, select text, keyboard shortcuts, report a problem |

### The popup
Click the extension icon for:
-   **Status**: how many actions you have taken, and a link to your stats page.
-   **About**: the keys, and the version.
-   **Settings**: the ring's look, scrolling, the weekly recap, turning it off on this
    site, and the list of excluded sites.

## Report a Problem

**F10** → **Report a problem** opens a small window: a text box for what happened, a box
for a copy of the page, and one button. Type, then Tab twice to **Send report**. The page's
address is taken from the tab. **What is sent**, under the button, shows the rest of the
report. No account is needed.

**Send report** posts one zip to the report server (below); nothing is sent before it is
pressed. If it fails, the window says so and the button can be pressed again. The zip holds:
- `problem.txt` — the page's address and your description
- `tui-logs-*.txt` — the log of what the extension did on that page
- `page-*.mhtml` — a copy of the page, while **Attach a copy of the page** is ticked (it is,
  from the start). It holds everything on the page, so untick it if something there is
  private. Chrome asks for the optional `pageCapture` permission the first time the button
  is pressed with it ticked.

### The report server

`server/` is a Cloudflare Worker (`tui-reports.taliandeyal.workers.dev`) that keeps each
report in the R2 bucket `tui-reports` until it is pulled. Anyone may post a zip to
`POST /reports` (up to 25 MB, five a minute from one address). Listing, downloading and
deleting (`GET /reports`, `GET` and `DELETE /reports/<id>`) need the password token,
`Authorization: Bearer <token>`; without it they answer 404.

To get the new reports:

    npm run pull-reports      # or ./pull-reports.sh

It saves each one into `examples/` (which git ignores), prints its `problem.txt`, and
deletes it from the server once it is on disk. Replay one with
`node testenv/tui.js examples/<file>.zip`. The token is read from `.reports-token` at the
repo root (git ignores it) or from `TUI_REPORTS_TOKEN`.

Setting it up again (from `server/`):

    npx wrangler r2 bucket create tui-reports
    node -e "process.stdout.write(require('crypto').randomBytes(64).toString('base64url'))" > ../.reports-token
    npx wrangler secret put PULL_TOKEN < ../.reports-token
    npx wrangler deploy

A new address goes into `REPORT_URL` in `src/report/report.js` and the default in
`scripts/pull-reports.js`. For `npx wrangler dev`, put `PULL_TOKEN=<another token>` in
`server/.dev.vars` (git ignores it).

### The log

`src/tui-log.js` keeps it; the engine only calls `TuiLog.event(...)`. It runs for
everyone, all the time, so it is built to be harmless:

- It stays in the page's memory: the last 20 events, gone on reload. Nothing is
  stored or sent.
- An element is its shape (tag, role, up to three class names, tabindex, position),
  never its text, label, link, id or data attributes. Keys are only the ones the
  engine acts on; a typed character is recorded as `other`.
- Only the top frame records.

Admin mode (click the version on the About tab ten times) makes it verbose: every
event is also printed to the page's console, `TuiLog.detail(...)` events are kept, and
an element also carries its id, label, link and its opening tag. Reports made in admin
mode say `verbose: yes` in their header.

What the extension keeps and sends is written up for users in
[docs/privacy.html](docs/privacy.html), and for the store in
[docs/store-listing.md](docs/store-listing.md).

## Development

```bash
npm test
```

runs the unit tests in `tests/`, which cover the rule files and the log. To try the
extension in a real browser, reproduce a bug report, or run the regression scenarios,
see [testenv/README.md](testenv/README.md).

## Troubleshooting
-   **"Extension invalidated"**: If you see errors in the console, refresh the extension on the `chrome://extensions` page.
-   **No Focus Ring**: The ring appears on the first arrow key. If it still does not,
    check that the site is not excluded (Settings), that the keyboard was not handed to
    the page (press Esc), and try refreshing the page.
