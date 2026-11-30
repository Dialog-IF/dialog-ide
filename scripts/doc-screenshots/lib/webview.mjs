// Drives `dgbuild open-skein` / `new-skein` (the full Skein UI served on localhost) with headless
// Chrome. This is the same page the extension shows in its webview panel, so it's the cheapest way
// to get pixel-accurate Skein/Trace screenshots with no VS Code involved.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, '..', '..', '..');
const cliJs = path.join(repoRoot, 'dist', 'cli.js');

/** Starts a standalone Skein server; resolves once it has printed its URL. */
export async function startSkein({ project, command = 'open-skein', name, seed, extraArgs = [], env = {} }) {
  const args = [cliJs, command, ...(name ? [name] : []), '--no-open', '--theme', 'light', '-p', project, ...extraArgs];
  if (seed !== undefined) args.push('--seed', String(seed));
  const proc = spawn('node', args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  let output = '';
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`dgbuild ${command} did not print a URL:\n${output}`)), 60_000);
    const onData = (chunk) => {
      output += chunk;
      const match = output.match(/https?:\/\/(?:localhost|127\.0\.0\.1):\d+\S*/);
      if (match) {
        clearTimeout(timer);
        resolve(match[0]);
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('exit', (code) => reject(new Error(`dgbuild exited early (${code}):\n${output}`)));
  });
  return {
    url,
    stop: async () => {
      proc.removeAllListeners('exit');
      proc.kill('SIGINT');
      await new Promise((resolve) => {
        proc.once('exit', resolve);
        setTimeout(() => { proc.kill('SIGKILL'); resolve(); }, 3000);
      });
    }
  };
}

let sharedBrowser;
/** Headless Chrome (the installed one - no browser download needed). */
export async function chrome() {
  sharedBrowser ??= await chromium.launch({ channel: 'chrome', headless: true });
  return sharedBrowser;
}
export async function closeChrome() {
  await sharedBrowser?.close();
  sharedBrowser = undefined;
}

/** A 2x page of the given CSS size. */
export async function newPage({ width = 1360, height = 680 } = {}) {
  const context = await (await chrome()).newContext({ viewport: { width, height }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  return page;
}
