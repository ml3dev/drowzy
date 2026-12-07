# Real-browser tests

These drive a real Chrome, or another Chromium browser such as Opera GX, through the DevTools protocol and check what Drowzy actually does to real tabs. They take minutes, not seconds, because Drowzy's timer has a one minute minimum, so they are not part of the release workflow. Run them by hand before a release. The fast regression tests in `tests/*.test.js` are the ones CI runs.

## Your normal browser is never touched

- Every run starts the browser with `--user-data-dir` pointing at a brand-new folder in your system temp folder (`drowzy-test-profile-*`). Your own profile, its tabs, history, extensions and settings are never opened, and a Chrome you already have open keeps running untouched beside it.
- Drowzy is loaded from a temporary copy of the extension (`drowzy-test-ext-*`), made from the same file list the release zip uses. The repository is never written to.
- Both folders are deleted when the browser closes. `--keep` leaves them in place for a look afterwards.
- Test windows open on screen. Leave them alone while a run is going: a click in one is a real tab switch and changes the result.

## Requirements

- Node 18 or newer. Nothing to install.
- Chrome 120 or newer, or another Chromium browser. The harness loads Drowzy with `Extensions.loadUnpacked` over `--remote-debugging-pipe`, which branded Chrome allows with `--enable-unsafe-extension-debugging` (passed for you).

## Running

```bash
node tests/browser/run.js --list                 # scenarios and roughly how long each takes
node tests/browser/run.js issue5 forms popup      # some of them
node tests/browser/run.js all --out results.json  # all of them, about an hour
```

Options:

| Option | What it does |
|---|---|
| `--browser PATH` | Browser to drive. Defaults to Chrome's usual install path on Windows, macOS or Linux, or the `BROWSER` environment variable |
| `--ext DIR` | Extension folder to test. Defaults to this repository |
| `--timer MIN` | Timer for `issue5` and `memsaver`. Defaults to 2; GitHub #5 used 10 |
| `--out FILE` | Also write every check to a JSON file |
| `--keep` | Keep the temporary profile and extension copy |

Each check prints `PASS` or `FAIL` with what was measured, or `SKIP` when the browser lacks what the check needs (split view in Opera GX). The run ends with a count of passed checks, and the exit code is 1 if any failed. To run two browsers side by side, give each its own window spot with `DROWZY_TEST_WINDOW_SLOT=1` and `=4`, so neither window covers the other.

### Comparing with an older release

Extract a release to a folder of its own and point `--ext` at it. A bug that a release fixed should fail there and pass on the current code:

```bash
mkdir ../drowzy-1.7.0 && git archive v1.7.0 | tar -x -C ../drowzy-1.7.0
node tests/browser/run.js issue5 wake split --ext ../drowzy-1.7.0
```

### Opera GX

Opera GX does not need to be installed. Download the official `Opera_GX_<version>_Autoupdate_x64.exe` from `get.geo.opera.com/pub/opera_gx/<version>/win/`, check it against the `.sha256sum` file next to it, unpack it with Windows' own `tar.exe` into an empty folder, and pass the `opera.exe` inside it:

```bash
tar.exe -xf Opera_GX_141.0.6089.56_Autoupdate_x64.exe -C C:/temp/operagx
node tests/browser/run.js forms popup issue5 race --browser C:/temp/operagx/opera.exe
```

Opera GX reports `splitViewId` but cannot create a split view from an extension, so `split` reports that and tests nothing there.

## What the scenarios do

| Scenario | Checks |
|---|---|
| `issue5` | A tab used for longer than the timer gets the whole timer after you switch away from it (GitHub #5) |
| `memsaver` | The same, with Chrome's Memory Saver turned on in the test profile |
| `repeat` | Switching back and forth between two tabs, then staying away |
| `wake` | A sleeping tab woken by viewing it, used, then left |
| `timerchange` | Lowering and raising the timer with tabs open, and changing it while tabs sleep |
| `manual` | Suspend this tab and Suspend Others work regardless of the timer |
| `split` | Both halves of a split view stay awake while on screen, and both sleep after you leave |
| `race` | A tab woken in the background keeps its fresh timer when Chrome restarts Drowzy's worker |
| `restart` | Stand-in for a browser restart (see below) |
| `forms` | Protect tabs with forms: what holds a tab, what lets it go, drafts Chrome refills after going back or waking a tab, that only field references are kept, and how much it costs |
| `popup` | The two-press "sleep it anyway" for a tab with unsaved input, in both the popup and the side panel, with real clicks and key presses: a double-click, a key held down and a too-quick second click must not count |

Tab switches are made with `chrome.tabs.update` from a small helper extension in `observer/`, which raises the same `tabs.onActivated` event a click does. Whether Drowzy did a discard is checked against its own suspended count, which only counts its own discards, so a discard by the browser's Memory Saver cannot pass for one.

## Things that look like bugs but are not

- **A discarded tab gets a new id** in Chrome 158 (`tabs.onReplaced`). The harness finds tabs by their page, never by id.
- **`tab.lastAccessed` can change without a tab switch.** Chrome refreshes it when a hidden window is shown again, for example when another window that covered it closes. Runs give their windows different positions for this reason.
- **A form tab put to sleep within a second or two of typing can come back empty.** Chrome keeps a sleeping tab's form text only once it has saved the page's state, which takes a moment. The `forms` scenario waits before it puts a draft to sleep for this reason.
- **The worker stays alive while the harness is attached to it.** The harness attaches to Drowzy's worker only for a moment at a time, so Chrome still stops it when idle, the way it does for users.

## The browser restart, by hand

A real restart cannot be automated with branded Chrome: it ignores `--load-extension`, and an extension loaded over the DevTools protocol is gone after a restart. The `restart` scenario stands in for it (session storage cleared, the worker left to stop, the real `onStartup` handler run), and `tests/timer.test.js` covers restarts with restored tabs in the simulator. Before a release, also do this once in a real browser.

### Setup

1. Start Chrome on a throwaway profile, not your own:
   - Windows: `"C:\Program Files\Google\Chrome\Application\chrome.exe" --user-data-dir="%TEMP%\drowzy-restart-test"`
   - macOS: `open -na "Google Chrome" --args --user-data-dir=/tmp/drowzy-restart-test`
2. In Settings, set On startup to **Continue where you left off**.
3. Open `chrome://extensions`, turn on Developer mode, choose **Load unpacked** and pick the release candidate folder.
4. In Drowzy's settings: timer **1 minute**, **Suspend tabs on startup** on, **Protect tabs with forms** on (grant access when asked). Note the other settings and your whitelist.
5. Open five tabs:
   - **A**: any page. This will be the tab in front.
   - **B** and **C**: any pages you will not look at again.
   - **D**: a page with a plain text box that is not a search box. Type a sentence into it and do not send it.
   - **E**: a page with a rich-text comment box or editor. Type a sentence into it and do not send it.
6. Click back to **A** and wait two minutes. Drowzy's list should show B and C asleep, and D and E awake marked **Unsaved**. Wait another ten seconds, so Chrome has saved the pages' state, before quitting.
7. Quit Chrome completely: close every window on Windows, or press Cmd+Q on macOS. Wait two minutes, then start it again with the same command as in step 1.

### After the restart

- [ ] All five tabs came back, and **A** is in front.
- [ ] Drowzy's settings and whitelist are exactly as noted in step 4.
- [ ] Within about a minute, B and C are asleep, put there by Suspend tabs on startup.
- [ ] **A** stays awake as long as you are looking at it. Wait two minutes to be sure.
- [ ] Use **A** for at least two minutes, then switch to **B**. **A** goes to sleep one to two minutes later, not within seconds. This is GitHub #5 after a restart.
- [ ] **D** (plain text box): when you open it, the sentence is there. If Chrome had not loaded D yet, Suspend tabs on startup may have put it to sleep first, since an unloaded page has nothing to check; Chrome keeps the sentence through that. Once D is loaded, it stays awake and marked **Unsaved** until you clear the text or press its sleep button twice.
- [ ] **E** (rich-text editor): Chrome does not bring this text back after a restart. That happens before Drowzy starts and is not something it can protect; just note whether the text is there.
- [ ] Add a few words to **D**, switch away and wait two minutes: **D** is still awake and marked **Unsaved**. Double-click its sleep button in the list: it stays awake. Press it once, wait a second, press it again: it goes to sleep.
- [ ] A tab you held with **Keep this tab awake** before the restart is no longer held (holds last until the browser closes).
- [ ] `chrome://extensions` shows no errors for Drowzy.

Afterwards, close Chrome and delete the `drowzy-restart-test` folder. Doing this on macOS as well covers the platform GitHub #5 was reported on, which no test here can.
