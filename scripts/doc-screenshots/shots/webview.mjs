// Skein / Trace panel shots, taken by driving `dgbuild open-skein` / `new-skein` in headless Chrome.
// The page is the same one the extension's webview panel shows (minus the panel chrome), 1360x680
// CSS px at 2x.
import fs from 'node:fs';
import path from 'node:path';
import { addDiffSkein, makeKeyInputProject, makeOrbProject, makeSlowBinDir } from '../lib/fixtures.mjs';
import { annotate, grow, rectOf, union } from '../lib/annotate.mjs';
import {
  KNOTS, blessTranscript, buildOrbSkein, openPage, press, run, save, selectInTree, settle
} from '../lib/skein.mjs';
import { closeChrome, startSkein } from '../lib/webview.mjs';

async function withSkein(options, body) {
  const project = makeOrbProject('the-orb');
  options.prepare?.(project);
  const server = await startSkein({ project, ...options.server });
  let page;
  try {
    page = await openPage(server, options.size);
    await body(page, { project, server });
  } finally {
    await page?.context().close();
    await server.stop();
  }
}

const shot = (page, file, clip) => page.screenshot({ path: file, ...(clip ? { clip } : {}) });


// ---- the shots --------------------------------------------------------------------------------

const orbSkein = { server: { command: 'new-skein', name: 'default', seed: 42 } };

/** The tree used by both nav graph shots: the orb skein, plus an unblessed `drop orb` branch and a collapsed node. */
async function buildNavGraphScene(page) {
  await buildOrbSkein(page);
  const takeOrb = await page.locator(`${KNOTS}`).filter({ hasText: 'take orb' }).first().getAttribute('id');
  await selectInTree(page, takeOrb.replace('knot-', ''));
  await run(page, 'drop orb'); // left unblessed: it tints its ancestors
  // Collapse the off-spine `x orb` branch at the root.
  const offSpine = page.locator('#tree-pane-outer [data-knot-id]').filter({ has: page.locator('[data-tree-node-id]') });
  const xOrbRoot = page.locator('#tree-pane-outer [data-tree-node-id]').filter({ hasText: /^\s*x orb/ }).last();
  const id = await xOrbRoot.getAttribute('data-tree-node-id');
  await page.locator(`#tree-pane-outer [data-knot-id="${id}"] > button`).click();
  // The three-wide tree needs more room than the default pane gives it.
  await page.evaluate(() => (document.getElementById('tree-pane-outer').style.width = '34rem'));
  await page.waitForTimeout(500);
  await settle(page);
  void offSpine;
}

export const shots = [
  {
    slug: 'skein-panel-annotated',
    describe: 'Whole Skein panel, 8 knots with a side branch, labelled navbar / nav graph / transcript / command input',
    run: ({ out }) =>
      withSkein(orbSkein, async (page) => {
        await buildOrbSkein(page);
        await save(page);
        const nav = await rectOf(page.locator('nav'));
        const tree = await rectOf(page.locator('#tree-pane-outer'));
        const knots = page.locator(KNOTS);
        const transcript = union(await rectOf(knots.first()), await rectOf(knots.last()));
        const input = await rectOf(page.locator('#new-command-input').locator('..'));
        // Centre the callout in the empty stretch between the last left-hand control (Fixed Width) and
        // the Save button, so it never sits on a control however wide the navbar's left half grows.
        const fixedWidth = await rectOf(page.getByRole('button', { name: 'Fixed Width' }));
        const saveButton = await rectOf(page.getByRole('button', { name: 'Save' }));
        const spaceInNav = (fixedWidth.x + fixedWidth.width + saveButton.x) / 2;
        await annotate(page, [
          { rect: grow(nav, -3), text: 'Navigation bar', at: [spaceInNav, nav.y + nav.height / 2] },
          { rect: grow(tree, -4), text: 'Nav graph', at: [tree.x + 80, tree.y + tree.height - 40] },
          { rect: grow(transcript, 2), text: 'Transcript', at: [transcript.x + transcript.width * 0.62, transcript.y + 205] },
          { rect: grow(input, -2), text: 'Command input', at: [input.x + input.width * 0.62, input.y + input.height / 2] }
        ]);
        await page.screenshot({ path: out('skein-panel-annotated') });
      })
  },
  {
    slug: 'navgraph-closeup',
    describe: 'Nav graph crop: active node, a collapsed node, an ancestor tinted by a new descendant',
    run: ({ out }) =>
      withSkein(orbSkein, async (page) => {
        await buildNavGraphScene(page);
        await page.screenshot({ path: out('navgraph-closeup'), clip: await rectOf(page.locator('#tree-pane-outer')) });
      })
  },
  {
    slug: 'navgraph-annotated-spine-vs-branches',
    describe: 'Same nav graph, labelled: root, current spine, active knot, off-spine branch',
    run: ({ out }) =>
      withSkein(orbSkein, async (page) => {
        await buildNavGraphScene(page);
        const tree = await rectOf(page.locator('#tree-pane-outer'));
        const root = await rectOf(page.locator('#tree-pane-outer [data-tree-node-id="0"]'));
        const active = await rectOf(page.locator('#tree-pane-outer [aria-pressed="true"]'));
        const collapsed = await rectOf(
          page.locator('#tree-pane-outer [data-tree-node-id]').filter({ hasText: /^\s*x orb/ }).last()
        );
        const takeOrb = await rectOf(page.locator('#tree-pane-outer [data-tree-node-id]').filter({ hasText: /^\s*take orb/ }));
        await annotate(page, [
          { rect: grow(root, 3), text: 'Root', at: [root.x + root.width + 50, root.y + 4], arrowTo: [root.x + root.width + 4, root.y + root.height / 2] },
          { rect: grow(active, 3), text: 'Active knot', at: [active.x + active.width / 2, active.y + active.height + 34], arrowTo: [active.x + active.width / 2, active.y + active.height + 4] },
          { rect: grow(collapsed, 3), text: 'Collapsed off-spine branch', at: [collapsed.x + collapsed.width / 2, collapsed.y + collapsed.height + 72], arrowTo: [collapsed.x + collapsed.width / 2, collapsed.y + collapsed.height + 46] },
          { text: 'Current spine', at: [takeOrb.x + takeOrb.width / 2 - 95, takeOrb.y - 30], arrowTo: [takeOrb.x + takeOrb.width / 2 - 4, takeOrb.y - 30] }
        ]);
        await page.screenshot({
          path: out('navgraph-annotated-spine-vs-branches'),
          clip: tree
        });
      })
  },
  {
    slug: 'diff-rendering',
    describe: 'A transcript row in the error state: red/blue word diff with visible whitespace',
    run: ({ out }) =>
      withSkein(
        { prepare: (project) => addDiffSkein(project, 'default'), server: { command: 'open-skein', name: 'default' } },
        async (page) => {
          const row = page.locator(KNOTS).filter({ hasText: 'Endless' }).filter({ hasText: 'look' }).last();
          await row.scrollIntoViewIfNeeded();
          await page.screenshot({ path: out('diff-rendering'), clip: grow(await rectOf(row), 6) });
        }
      )
  },
  {
    slug: 'knot-menu-open',
    describe: 'The per-knot "..." menu open on a transcript knot',
    run: ({ out }) =>
      withSkein(orbSkein, async (page) => {
        await buildOrbSkein(page);
        await save(page);
        const knot = page.locator(KNOTS).filter({ hasText: 'take orb' }).first();
        await knot.locator('summary').click();
        await page.waitForTimeout(500);
        await page.screenshot({ path: out('knot-menu-open') });
      })
  },
  {
    slug: 'search-results',
    describe: 'The search dropdown with a few results and highlighted matches',
    run: ({ out }) =>
      withSkein(orbSkein, async (page) => {
        await buildOrbSkein(page);
        await save(page);
        await page.locator('#skein-search-input').fill('orb');
        await page.waitForSelector('[data-search-result]');
        await page.waitForTimeout(500);
        await page.screenshot({ path: out('search-results') });
      })
  },
  {
    slug: 'dynamic-state-chips',
    describe: 'Transcript with Dynamic State on: +/-/changed chips under a couple of knots',
    run: ({ out }) =>
      withSkein(orbSkein, async (page) => {
        await page.getByRole('button', { name: 'Dynamic State' }).click();
        await page.waitForTimeout(500);
        await run(page, 'i');
        await run(page, 'take orb');
        await run(page, 'i');
        await blessTranscript(page);
        await save(page);
        const nav = await rectOf(page.locator('nav'));
        const last = await rectOf(page.locator(KNOTS).last());
        await page.screenshot({
          path: out('dynamic-state-chips'),
          clip: { x: 0, y: 0, width: nav.width, height: last.y + last.height + 8 }
        });
      })
  },
  {
    slug: 'complete-state-dialog',
    describe: 'The "Show Complete State..." dialog at a knot: every flag/variable true there, with the entries that command changed highlighted',
    run: ({ out }) =>
      // Tall enough (the dialog is 85vh) that all of the entries fit without the list scrolling.
      withSkein({ ...orbSkein, size: { width: 1360, height: 780 } }, async (page) => {
        await run(page, 'i');
        await run(page, 'take orb');
        // Open it the way the manual describes: Option/Alt+S on the active knot.
        await press(page, 'Alt+KeyS');
        const dialog = page.getByRole('dialog', { name: 'Dynamic State' });
        await dialog.waitFor();
        await page.waitForTimeout(500);
        await page.mouse.move(1, 1);
        // Just the dialog, without the dimmed page around it.
        await page.screenshot({ path: out('complete-state-dialog'), clip: await rectOf(dialog) });
      })
  },
  {
    slug: 'trace-panel-with-source-preview',
    describe: 'Trace panel with an expanded call tree and the hover source-preview popover',
    run: ({ out }) =>
      withSkein({ ...orbSkein, size: { width: 1360, height: 760 } }, async (page) => {
        await run(page, 'x orb');
        const popup = page.context().waitForEvent('page');
        await page.locator(KNOTS).last().locator('summary').click();
        await page.getByRole('menuitem', { name: 'Trace' }).click();
        const trace = await popup;
        await trace.setViewportSize({ width: 1360, height: 760 });
        await trace.getByRole('button', { name: 'Expand All' }).waitFor({ timeout: 20_000 });
        await trace.waitForSelector('.trace-row[data-file]', { timeout: 20_000 });
        await trace.getByRole('button', { name: 'Expand All' }).click();
        await trace.waitForTimeout(1000);
        // Hover a row that points into the game's own source, so the popover shows the author's code.
        const row = trace.locator('.trace-row[data-file^="src/"]').first();
        await row.locator('.trace-text').hover();
        await trace.waitForSelector('#trace-source-popover:popover-open', { timeout: 10_000 });
        await trace.waitForTimeout(500);
        await trace.screenshot({ path: out('trace-panel-with-source-preview') });
      })
  },
  {
    slug: 'keystroke-input',
    describe: 'The keystroke variant of the command input (Key: field + Enter / Space / Backspace)',
    run: async ({ out }) => {
      const project = makeKeyInputProject();
      const server = await startSkein({ project, command: 'new-skein', name: 'default', seed: 42 });
      let page;
      try {
        page = await openPage(server, { width: 1360, height: 560 });
        await run(page, 'x table');
        await run(page, 'turn it off');
        await page.waitForSelector('input[aria-label="Enter keystroke"]');
        await save(page);
        await page.waitForSelector('input[aria-label="Enter keystroke"]');
        const last = await rectOf(page.locator(KNOTS).last());
        const keys = await rectOf(page.locator('input[aria-label="Enter keystroke"]').locator('..'));
        const clip = grow(union(last, keys), 10);
        await page.screenshot({
          path: out('keystroke-input'),
          clip: { x: Math.max(clip.x, 330), y: Math.max(clip.y, 0), width: 1360 - 330, height: clip.height }
        });
      } finally {
        await page?.context().close();
        await server.stop();
      }
    }
  },
  {
    slug: 'replay-all-progress',
    describe: 'The Replay All progress dialog with its Cancel button (dgdebug slowed by a shim so it can be caught)',
    run: async ({ out }) => {
      const project = makeOrbProject('the-orb');
      // 1. Record a skein at normal speed and save it.
      let server = await startSkein({ project, command: 'new-skein', name: 'default', seed: 42 });
      let page = await openPage(server);
      await buildOrbSkein(page);
      await page.getByRole('button', { name: 'Save' }).click();
      await page.waitForTimeout(1000);
      await page.context().close();
      await server.stop();
      // 2. Reopen it with dgdebug slowed down, and catch Replay All part-way through.
      const dialogJson = path.join(project, 'dialog.json');
      const json = JSON.parse(fs.readFileSync(dialogJson, 'utf8'));
      json.binDir = makeSlowBinDir(6);
      fs.writeFileSync(dialogJson, JSON.stringify(json, null, 2));
      server = await startSkein({ project, command: 'open-skein', name: 'default' });
      try {
        page = await openPage(server);
        await page.waitForFunction(() => !document.getElementById('progress-modal'), null, { timeout: 60_000 });
        await page.getByRole('button', { name: 'Replay All' }).click();
        await page.waitForSelector('#progress-modal', { timeout: 10_000 });
        await page.waitForTimeout(1500);
        await page.screenshot({ path: out('replay-all-progress') });
      } finally {
        await page?.context().close();
        await server.stop();
      }
    }
  },
  {
    slug: 'first-skein-session',
    describe: 'A brand-new skein after one command: root plus one child, response visible',
    run: ({ out }) =>
      withSkein(orbSkein, async (page) => {
        await run(page, 'x orb');
        await save(page);
        await page.screenshot({ path: out('first-skein-session') });
      })
  }
];

export async function cleanup() {
  await closeChrome();
}
