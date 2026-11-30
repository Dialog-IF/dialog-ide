---
name: regenerate-doc-screenshots
description: Use when the user asks to regenerate, refresh, update, or fix screenshots/images in the Dialog IDE manual (docs/modules/ROOT/images), e.g. after a UI change to the Skein/Trace panel, a new or renamed command, a new VS Code version, or a new manual image. Not for editing the manual's prose.
---

# Regenerate the manual's screenshots

Every `image::<slug>.png[]` in `docs/modules/ROOT/pages/*.adoc` is produced by a script in
`scripts/doc-screenshots/` - nothing is captured by hand. One command re-takes all of them (~5
minutes) or just the ones you name.

## How it works (so you can debug it)

- **webview shots** (`shots/webview.mjs`): `dgbuild new-skein`/`open-skein` serves the real Skein UI
  on localhost; headless installed Chrome drives and screenshots it (1360x680 CSS px, 2x). Callouts
  are drawn as an SVG overlay by `lib/annotate.mjs`.
- **VS Code shots** (`shots/vscode.mjs`, `lib/vscode.mjs`): the installed VS Code is launched with a
  throwaway `--user-data-dir`/`--extensions-dir`, `--remote-debugging-port`, a light theme and
  Copilot/git/command-center noise switched off; the current checkout is packaged with `vsce
  package` and installed into that private profile (so it looks like a real install, not an
  "Extension Development Host"). Playwright attaches over CDP, sends real keystrokes (F1, ⌘P...) and
  screenshots the workbench at 1280x800 CSS px, 2x.
- **browser shots** (`shots/browser.mjs`): headless Chrome on the page `dgbuild bundle` exports
  (served from a local static server) and on code.visualstudio.com.
- Projects come from `lib/fixtures.mjs`: the repo's `dgsample` fixture ("The Featureless Space"),
  or `makeScaffoldedProject()`, which runs the extension's own scaffolder from `dist/` so the
  Explorer looks exactly like a freshly initialized project. They live under `/tmp/dialog-ide-shots/`
  (short, no username) because paths show up in toasts.

## Prerequisites

- macOS with `/Applications/Visual Studio Code.app` (override with `VSCODE_APP`) and Google Chrome.
  No browser is downloaded - Playwright uses the installed ones.
- `dgdebug`, `dialogc` and `aambundle` on `PATH` (Homebrew's `dialog-if`/`aamachine`).
- Network access, for the two shots of live sites (`marketplace-extension-page`,
  `vscode-download-page`). The Marketplace shot shows whatever the Marketplace currently has, which
  can lag the repo's README/version.
- `bin/dialog-lib/` populated (`npm run fetch-dialog-binaries`) - the scaffolder copies the
  standard library from it.
- The checkout is built: `npm run build` (the scripts use `dist/cli.js`, `dist/extension.js` via the
  `.vsix`, `dist/dialog-project-init.js`). **Rebuild first if any source changed**, or the shots show
  stale behavior.
- Once: `cd scripts/doc-screenshots && npm install`.

## Steps

1. Make sure the working tree builds: `npm run build` in the repo root.
2. List what exists: `cd scripts/doc-screenshots && node shoot.mjs --list`.
3. Regenerate - everything, a group, or specific slugs:

   ```
   node shoot.mjs                                  # all (~5 min)
   node shoot.mjs --group webview                  # webview | vscode | browser
   node shoot.mjs command-palette status-bar-item  # just these
   node shoot.mjs --out /tmp/preview slug          # write elsewhere, leave docs untouched
   ```

   VS Code windows open on screen while the vscode group runs; leave the machine alone (focus
   doesn't matter, but don't resize or quit them). Output is written straight into
   `docs/modules/ROOT/images/` (the default `--out`).
4. **Look at every image you regenerated** (use `sips -Z 1700 in.png --out small.png` first - the
   image viewer rejects anything over 2000px on a side). Check for:
   - the right UI state (the thing the page's text describes is actually visible and highlighted);
   - callouts not covering the thing they label;
   - nothing personal or machine-specific: no `/Users/<name>` or `/var/folders/...` paths, no
     "Recent" folders on the Welcome page (macOS keeps its own recent-documents list *outside* the
     private profile - `vscode-first-window` deletes that DOM section for this reason), no other
     extensions' toasts.
5. If a shot fails, the error includes a path to a screenshot of the VS Code window at the moment of
   failure - look at it before changing selectors.
6. Commit the changed PNGs with the script changes that caused them (follow the repo's commit
   rules: confirm with the user first). Note in `CHANGELOG.md` only if the tooling changed.

## Adding or changing a shot

- A new `image::foo.png[]` in a page needs a matching entry in one of the `shots/*.mjs` files:
  `{ slug: 'foo', describe: '...', run: ({ out }) => ... }` - `out('foo')` is the output path.
  Add the same row to `docs/screenshot-manifest.adoc`.
- Helpers: `Workbench` (`openPalette`, `runCommand`, `openFile`, `answer`, `clearNotifications`,
  `shot(file, clip?)`) in `lib/vscode.mjs`; `annotate(page, [...])`, `rectOf`, `grow`, `union` in
  `lib/annotate.mjs`; `run`/`buildOrbSkein`/`save`/`recordSkein` in `lib/skein.mjs`.
- Annotations are drawn with the overlay, never edited in by hand, so they regenerate too.

## Gotchas learned the hard way

- **`F1` and shortcuts are swallowed when a webview (the Skein panel) has focus.** Click the editor
  tab first - `wb.focusEditor()`, which `clearNotifications()` does for you.
- **Palette fuzzy matching**: typing `Dialog IDE: Run Skein` ranks *Run Default Skein* first, and
  Enter would start a session. Type the full title including the `...`.
- **VS Code enforces Trusted Types**: no `innerHTML` in injected scripts (use `createElementNS`,
  `textContent`).
- **Native macOS context menus can't be screenshotted.** The `add-feelie-flow` shot sets
  `window.titleBarStyle`/`window.menuStyle` to `custom` so the menu is HTML. Anything else that
  relies on an OS-native menu or dialog can't be automated.
- `--skip-welcome` also suppresses the Welcome tab; the first-window shot opts back in
  (`welcome: true`).
- Mouse position matters for hover highlights: `wb.shot()` parks the pointer at the bottom edge
  unless called with `{ keepMouse: true }`.
- The standalone Skein page (`dgbuild`) never clears its "unsaved changes" dot after Save, and has a
  Quit button the extension's panel lacks; `lib/skein.mjs` reloads after saving and hides Quit.
- `replay-all-progress` slows `dgdebug` with a sleeping shim (`makeSlowBinDir`) so the progress
  dialog can be caught; it takes ~30s.
- The Skein panel is cramped when it shares the window with an editor and the Explorer. The hero
  shot (which must show an editor beside the panel) uses a 1680x900 window with the sidebar hidden;
  shots that are only about the panel (e.g. the Run Skein picker) deliberately open no editor.
- The shots exercise the real extension, so a regression shows up as a failing selector or a wrong
  picture - which is useful. Don't paper over it by loosening selectors; look at the failure image.
