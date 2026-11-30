// Throwaway projects and directories the screenshots are taken against. Nothing here touches the
// repo: everything is copied into a fresh temp directory per run.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { repoRoot } from './webview.mjs';

const fixtures = path.join(repoRoot, 'src', 'dialoged', 'skein', '__fixtures__');

export function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dialog-ide-shots-${prefix}-`));
}

// Project folders live under a short, fixed, personal-info-free prefix instead of $TMPDIR (a long
// /var/folders/... path), because paths surface in screenshots (e.g. the "Exported ... to <path>" toast).
export const PROJECTS_ROOT = '/tmp/dialog-ide-shots';
let projectCounter = 0;
/** A fresh, empty directory under PROJECTS_ROOT to hold one project folder. */
export function projectParent() {
  const dir = path.join(PROJECTS_ROOT, String(++projectCounter));
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * A copy of the repo's `dgsample` fixture ("The Featureless Space"), the same game the existing
 * screenshots show. `name` becomes both the folder name (shown in the VS Code title bar/Explorer)
 * and dialog.json's project name. `extra` is merged into dialog.json.
 */
export function makeOrbProject(name = 'the-orb', extra = {}) {
  const root = path.join(projectParent(), name);
  fs.cpSync(path.join(fixtures, 'project', 'dgsample'), root, { recursive: true });
  fs.rmSync(path.join(root, 'demo-diff.skein'), { force: true });
  const dialogJson = path.join(root, 'dialog.json');
  const json = JSON.parse(fs.readFileSync(dialogJson, 'utf8'));
  delete json.target;
  Object.assign(json, { name }, extra);
  fs.writeFileSync(dialogJson, `${JSON.stringify(json, null, 2)}\n`);
  return root;
}

/**
 * A project laid out exactly as "Dialog IDE: Initialize Dialog Project" leaves it (main/ lib/ debug/
 * test/, dialog.json, cover.png, the two PDFs) - produced by the extension's own scaffolder from
 * `dist/` - but holding the orb game instead of the empty starter story, so a skein can run against it.
 * `extra` is merged into dialog.json.
 */
export function makeScaffoldedProject(name = 'the-orb', extra = {}) {
  const root = path.join(projectParent(), name);
  fs.mkdirSync(root, { recursive: true });
  const { scaffoldProject } = createRequire(import.meta.url)(path.join(repoRoot, 'dist', 'dialog-project-init.js'));
  const bundle = path.join(repoRoot, 'resources', 'bundle');
  scaffoldProject(root, { name }, path.join(repoRoot, 'bin', 'dialog-lib'), path.join(bundle, 'default-cover.png'), bundle);

  const orbSrc = path.join(fixtures, 'project', 'dgsample', 'src');
  fs.rmSync(path.join(root, 'main', 'story.dg'));
  fs.copyFileSync(path.join(orbSrc, 'meta.dg'), path.join(root, 'main', 'meta.dg'));
  fs.copyFileSync(path.join(orbSrc, 'orb.dg'), path.join(root, 'main', 'orb.dg'));

  if (Object.keys(extra).length > 0) {
    const dialogJson = path.join(root, 'dialog.json');
    const json = { ...JSON.parse(fs.readFileSync(dialogJson, 'utf8')), ...extra };
    fs.writeFileSync(dialogJson, `${JSON.stringify(json, null, 2)}\n`);
  }
  return root;
}

/** The repo's deliberately-stale diff demo skein (a few errors and unblessed knots), as `<name>.skein`. */
export function addDiffSkein(root, name = 'demo-diff') {
  fs.copyFileSync(path.join(fixtures, 'project', 'dgsample', 'demo-diff.skein'), path.join(root, `${name}.skein`));
}

/** A tiny game that asks for a single keystroke ("yes or no"), for the keystroke-input shot. */
export function makeKeyInputProject() {
  const root = makeOrbProject('keyinput');
  const src = path.join(root, 'src');
  fs.rmSync(src, { recursive: true });
  fs.mkdirSync(src);
  fs.writeFileSync(
    path.join(src, 'game.dg'),
    `(story title)
    The Featureless Space
(story author)
    The Intrepid Author
(story blurb)
    A short description of the work.
(story noun)
    An interactive fiction
(story release 0)
(story ifid) 3EDA887D-EBB9-4B89-890C-38342BE2FF23

#featureless-space
(room *)
(name *) Endless Featureless Space
(look *)
    You are in an endless, featureless space. The only break from the monotony is a small circular table in front of you.

#player
(current player *)
(descr *)
    As undefined as the space you inhabit.
(* is #in #featureless-space)

#table
(name *) circular table
(descr *)
    A medium sized table, circular, made of a milky-white, almost translucent, material.
    (list objects #on *)
(supporter *)
(* is #in #featureless-space)

#switch
(name *) red toggle switch
(switchable *)
(* is on)
(* is #on #table)
(descr *) A red toggle switch.
(prevent [switch off *])
    A pleasant voice announces "This switch deactivates the universe. Are you sure you want to proceed?"
    You intuit that you merely need to think your response.
    \\(yes or no\\)
    (space)
    (get key $Char)
    (if) ($Char = @y)
    (then)
        (fail)
    (else)
        Oh, thank heavens!
    (endif)
(perform [switch off *])
    (game over { The light dims to blackness. })
`
  );
  return root;
}

/**
 * Writes `dgdebug`/`dialogc` shims into a fresh directory that sleep `seconds` and then exec the real
 * tool, and returns that directory (point dialog.json's `binDir` at it). Used to stretch "Replay All"
 * out long enough to screenshot its progress dialog - a real replay of a small skein is over in
 * milliseconds.
 */
export function makeSlowBinDir(seconds, tools = ['dgdebug']) {
  const dir = tempDir('slowbin');
  for (const tool of tools) {
    const real = realToolPath(tool);
    const shim = path.join(dir, tool);
    fs.writeFileSync(shim, `#!/bin/sh\nsleep ${seconds}\nexec "${real}" "$@"\n`);
    fs.chmodSync(shim, 0o755);
  }
  return dir;
}

function realToolPath(tool) {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.join(dir, tool);
    if (dir && fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`${tool} not found on PATH - install the Dialog toolchain first`);
}
