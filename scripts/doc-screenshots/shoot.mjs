#!/usr/bin/env node
// Regenerates the manual's screenshots into docs/modules/ROOT/images/.
//
//   node shoot.mjs --list                  list every shot (slug, group, description)
//   node shoot.mjs                         regenerate every shot
//   node shoot.mjs skein-panel-annotated   regenerate just the named slug(s)
//   node shoot.mjs --group webview         regenerate one group (webview | vscode | browser)
//   node shoot.mjs --out /tmp/x            write somewhere else (to preview without touching the docs)
//
// See ../../.claude/skills/regenerate-doc-screenshots/SKILL.md for prerequisites and gotchas.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { repoRoot } from './lib/webview.mjs';
import { PROJECTS_ROOT } from './lib/fixtures.mjs';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    list: { type: 'boolean', default: false },
    group: { type: 'string' },
    out: { type: 'string', default: path.join(repoRoot, 'docs', 'modules', 'ROOT', 'images') }
  }
});

const groups = {
  webview: () => import('./shots/webview.mjs'),
  vscode: () => import('./shots/vscode.mjs'),
  browser: () => import('./shots/browser.mjs')
};

const loaded = [];
for (const [group, load] of Object.entries(groups)) {
  try {
    const mod = await load();
    loaded.push({ group, mod, shots: mod.shots.map((shot) => ({ ...shot, group })) });
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  }
}
const all = loaded.flatMap((entry) => entry.shots);

if (values.list) {
  for (const shot of all) console.log(`${shot.slug.padEnd(40)} ${shot.group.padEnd(8)} ${shot.describe}`);
  process.exit(0);
}

const unknown = positionals.filter((slug) => !all.some((shot) => shot.slug === slug));
if (unknown.length > 0) {
  console.error(`Unknown slug(s): ${unknown.join(', ')} (see --list)`);
  process.exit(2);
}

const selected = all.filter(
  (shot) => (positionals.length === 0 || positionals.includes(shot.slug)) && (!values.group || shot.group === values.group)
);

for (const dist of ['dist/cli.js', 'dist/extension.js']) {
  if (!fs.existsSync(path.join(repoRoot, dist))) {
    console.error(`${dist} is missing - run "npm run build" in the repo root first.`);
    process.exit(1);
  }
}

fs.mkdirSync(values.out, { recursive: true });
fs.rmSync(PROJECTS_ROOT, { recursive: true, force: true });
const out = (slug) => path.join(values.out, `${slug}.png`);

let failed = 0;
for (const shot of selected) {
  const started = Date.now();
  try {
    await shot.run({ out });
    console.log(`ok    ${shot.slug} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL  ${shot.slug}: ${error.stack ?? error}${error.message && !String(error.stack).includes(error.message) ? `\n${error.message}` : ''}`);
  }
}
for (const { mod } of loaded) await mod.cleanup?.();
process.exit(failed === 0 ? 0 : 1);
