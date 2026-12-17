# testenv

A local harness for trying the extension in a real browser. It is not part of
the extension: the release zips `src/` only.

    cd testenv
    npm install                       # once; Playwright's Chromium is fetched with
    npx playwright install chromium   # the second command if it is missing

## Reproduce a bug report

Reports sent from F10 > Report a problem wait on the report server (`server/`);
`npm run pull-reports` at the repo root downloads them into `examples/` and
deletes them from the server. Then:

    node tui.js ../examples/tui-report-....zip start:New key:ArrowDown expect:Home shot

The report's `problem.txt` is printed, and its page is replayed at its original
URL from the saved `.mhtml`. The page is not opened as an archive file, because
Chrome disables every form control inside one, so buttons could not take focus.
The capture's own scripts are blocked, which means a menu that only exists
after the site's JavaScript runs will not be there. A report saved without a
copy of the page cannot be replayed; its log is still unpacked under
`.work/reports/`.

Once the ring steps into a frame, `ring` and the steps' output show it there
(`frame> button#launch ...`), and `expect` looks for its element in that frame.
A frame a script filled in has no `src` in the saved page; it is replayed from
the saved frame meant for it, matched by order.

## Check the report's log

After `key:F10 key:ArrowUp key:Enter` (Report a problem, the last item), the `report` step
reads the log the report window shows, and `report-has:<regex>` and
`report-lacks:<regex>` check it. `scenarios/report-log.tui` uses them to make
sure the log says what Enter did and holds nothing from the page.

`report-send:<text>` writes `<text>` as the description and presses **Send
report**; from then on `report-has` and `report-lacks` check what was sent: the
window's status line, then the zip's file names, its `problem.txt` and its log,
also saved to `.work/last-report-sent.txt`. Every run answers the report
server's address with a stand-in, so a scenario never posts to the real one;
`report-server:<status>` sets what it answers (201 unless changed).
`scenarios/report-send.tui` checks the zip carries the address and the
description, `scenarios/report-send-fails.tui` an error answer. `report-shot`
screenshots the report window, and `report-closed` checks that it closes
itself after a report is sent.

## Try a live site

    node tui.js https://example.com key:ArrowDown*3 ring shot --debug

For a site that needs signing in, sign in once in a visible window; the session
stays in the named profile under `.work/profiles/`:

    node tui.js https://mail.google.com login --headed --profile google
    node tui.js https://mail.google.com key:ArrowDown --profile google

Each run clears the profile's cached service worker, so a change to
`background.js` is always the one tested; the sign-in stays.

`node tui.js` with no arguments lists every step and option.

Chrome counts every run's fresh load of the extension as an install, and an
install opens the lesson page (`docs/learn/`, see `background.js`). tui.js
closes that tab when it appears, unless it is the page under test;
`scenarios/learn-lesson.tui` runs the lesson from `docs/learn/index.html`.

## Regression suite

Each fixed bug can be kept as a `scenarios/*.tui` file (the target, then one
step per line). `node suite.js` runs them all; `--ext <dir>` runs them against
another build, such as an older commit checked out with `git worktree add`.

A live site is not always the page a scenario was written for: it changes,
or serves another layout now and then. When it did not load, or a `start`
step's element is not on it, tui.js exits 3 and the suite shows SKIP with
the reason, not FAIL. `node suite.js --local` runs only the scenarios on
local pages and reports, whose result depends on the extension alone.

## Measure how long the extension takes

    node tui.js https://en.wikipedia.org/wiki/United_States key:ArrowDown*5 timing
    node perf.js

The `timing` step prints how long the extension's scripts took to load in
the page and in each frame, its work for each key press, and all its work in
the run added up. A run with this step loads a copy of the extension made
under `.work/`, with a script before the extension's own that times its
listeners, observers and timers. Content scripts have their own JavaScript
world, so only the extension's work is timed, never the page's. `src/` is
not changed. The numbers match the long tasks Chrome itself reports for the
same key presses.

To see where the time goes, `profile:<Key>[*n]` presses a key under
Chrome's CPU profiler, on the extension as it is, and prints the extension's
functions that took the time and the browser calls they made
(`getBoundingClientRect`, `getComputedStyle`, ...). The profile is saved to
`.work/last-profile.cpuprofile`, which DevTools opens (Performance, Load
profile):

    node tui.js https://en.wikipedia.org/wiki/United_States key:ArrowDown profile:ArrowDown*10

`perf.js` opens ten heavy live sites (Amazon, YouTube, CNN, Wikipedia, ...),
presses the same keys on each, and prints a table. A number over its budget
is marked `!` and the exit code is 1. `--runs n` keeps each site's best of n
runs, and `--ext <dir>` measures an older build checked out with
`git worktree add`, to see whether a change made the extension slower.

Everything generated (unpacked reports, screenshots, profiles, the last
console log) goes to `.work/`, which git ignores.
