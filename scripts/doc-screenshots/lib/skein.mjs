// A small driver for the Skein page served by `dgbuild new-skein` / `open-skein`, shared by the webview
// shots and by the VS Code shots (which pre-record `.skein` files for their projects to open).
import { newPage, startSkein } from './webview.mjs';

export const KNOTS = 'div[id^="knot-"]';

export async function openPage(server, size) {
  const page = await newPage(size);
  // The standalone page has a Quit button the extension's panel doesn't - keep it out of every shot.
  await page.addInitScript(() => {
    const style = document.createElement('style');
    style.textContent = 'nav button.btn-warning { display: none !important; }';
    document.addEventListener('DOMContentLoaded', () => document.head.appendChild(style));
  });
  await page.goto(server.url);
  await page.waitForSelector(`${KNOTS}, #new-command-input`);
  await page.waitForTimeout(1500);
  return page;
}

/** Types `command` into the command field and waits for its knot to land at the end of the transcript. */
export async function run(page, command) {
  const input = page.locator('#new-command-input');
  await input.fill(command);
  await input.press('Enter');
  await page.waitForFunction(
    (cmd) => {
      // New/errored knots render whitespace visibly (· and ↵), so normalize before comparing.
      const last = [...document.querySelectorAll('div[id^="knot-"]')].at(-1);
      const text = last?.textContent.replace(/[\u200b↵]/g, '').replace(/·/g, ' ');
      return text?.includes(`> ${cmd}`);
    },
    command,
    { timeout: 20_000 }
  );
  await page.waitForTimeout(250);
}

export async function press(page, combo) {
  // Make sure keystrokes go to the page, not the command field (Alt+arrows are global accelerators).
  await page.keyboard.press(combo);
  await page.waitForTimeout(400);
}

export const blessTranscript = (page) => press(page, 'Alt+Shift+KeyB');

/** Waits for the brief "Transcript blessed"-style flash to fade so it isn't in the shot. */
export const settle = async (page) => {
  await page.waitForFunction(() => !window.sk?._flashEl, null, { timeout: 10_000 }).catch(() => {});
  await page.mouse.move(1, 400);
  await page.waitForTimeout(300);
};

/** Saves the skein (so the Save button isn't in its "unsaved changes" state, which the panel never shows). */
export const save = async (page) => {
  await page.getByRole('button', { name: 'Save' }).click();
  await page.waitForTimeout(1000);
  // The standalone page doesn't clear its "unsaved changes" marker on its own after a save, so
  // reload to get the clean state the extension's panel shows.
  await page.reload();
  await page.waitForSelector('nav[data-dirty="false"]', { state: 'attached' });
  await page.waitForTimeout(800);
  await settle(page);
};
export const toRoot = (page) => press(page, 'Alt+Shift+ArrowUp');

/**
 * The tree behind the Skein shots: a main line (i, take orb, i, a comment, x orb) plus an
 * off-spine branch from the root (x orb, hit it), all blessed. Ends with the main line's last knot active.
 */
export async function buildOrbSkein(page) {
  await run(page, 'i');
  await run(page, 'take orb');
  await run(page, 'i');
  await run(page, '* "and heavier" only outputs when held');
  await run(page, 'x orb');
  await blessTranscript(page);
  const mainLeaf = (await page.locator(KNOTS).last().getAttribute('id')).replace('knot-', '');
  await toRoot(page);
  await run(page, 'x orb');
  await run(page, 'hit it');
  await blessTranscript(page);
  // Back to the end of the main line.
  await selectInTree(page, mainLeaf);
}

/** Clicks a knot in the nav graph (by knot id), making it the active knot. */
export async function selectInTree(page, knotId) {
  await page.locator(`#tree-pane-outer [data-tree-node-id="${knotId}"]`).first().click();
  await page.waitForTimeout(600);
}

/**
 * Records a skein into `project` by driving the Skein page headlessly, then saves it as `<name>.skein`.
 * `build(page)` runs the commands (default: the standard orb tree, see buildOrbSkein).
 */
export async function recordSkein(project, name = 'default', { seed = 42, build = buildOrbSkein } = {}) {
  const server = await startSkein({ project, command: 'new-skein', name, seed });
  let page;
  try {
    page = await openPage(server);
    await build(page);
    await page.getByRole('button', { name: 'Save' }).click();
    await page.waitForTimeout(1200);
  } finally {
    await page?.context().close();
    await server.stop();
  }
}
