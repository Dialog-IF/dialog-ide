// Drives the locally installed VS Code (Electron) through its Chromium remote-debugging port, using
// Playwright's CDP client, to capture screenshots of the real workbench.
//
// Each launch is hermetic: a throwaway --user-data-dir / --extensions-dir, light theme, and every
// source of visual noise (Copilot chat, git prompts, command center, tips, update nags) switched off
// in the profile's settings.json. The extension under test is packaged into a .vsix (`vsce package`)
// and installed into that private extensions dir, so the workbench shows it exactly as a user's
// install would - not as an "Extension Development Host".
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { repoRoot } from './webview.mjs';
import { tempDir } from './fixtures.mjs';

const APP = process.env.VSCODE_APP ?? '/Applications/Visual Studio Code.app';
const CODE_BIN = path.join(APP, 'Contents', 'MacOS', 'Code');
const CODE_CLI = path.join(APP, 'Contents', 'Resources', 'app', 'bin', 'code');

/** The window size every VS Code shot is laid out at (CSS px); captured at 2x. */
export const WINDOW = { width: 1280, height: 800 };

const BASE_SETTINGS = {
  'workbench.colorTheme': 'Default Light Modern',
  'workbench.startupEditor': 'none',
  'workbench.tips.enabled': false,
  'workbench.layoutControl.enabled': false,
  'workbench.secondarySideBar.defaultVisibility': 'hidden',
  'window.commandCenter': false,
  'window.restoreWindows': 'none',
  'window.confirmSaveUntitledWorkspace': false,
  'chat.disableAIFeatures': true,
  'git.enabled': false,
  'git.openRepositoryInParentFolders': 'never',
  'telemetry.telemetryLevel': 'off',
  'update.mode': 'none',
  'extensions.autoUpdate': false,
  'extensions.autoCheckUpdates': false,
  'extensions.ignoreRecommendations': true,
  'security.workspace.trust.enabled': false,
  'editor.minimap.enabled': false,
  'editor.fontSize': 13,
  'explorer.confirmDelete': false,
  'explorer.confirmDragAndDrop': false,
  'terminal.integrated.enablePersistentSessions': false
};

let vsixPath;
/** Packages the current checkout into a .vsix once per run. Needs `npm run build` to have been run. */
export function packageExtension() {
  if (vsixPath) return vsixPath;
  const out = path.join(tempDir('vsix'), 'dialog-ide.vsix');
  execFileSync('npx', ['--no-install', 'vsce', 'package', '--out', out], { cwd: repoRoot, stdio: 'pipe' });
  vsixPath = out;
  return out;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

/**
 * Launches VS Code and hands `body` a Playwright page for the workbench.
 *
 *   folder        directory to open (omit for an empty window)
 *   settings      extra settings.json entries
 *   withExtension install Dialog IDE (default true)
 *   welcome       show the Welcome tab (off by default: --skip-welcome)
 *   size          window size in CSS px (default WINDOW)
 *   env           extra environment for VS Code (and so for the extension's child processes)
 */
export async function withVSCode(
  { folder, settings = {}, withExtension = true, welcome = false, size = WINDOW, env = {} },
  body
) {
  const userData = tempDir('vscode-user');
  const extensions = tempDir('vscode-ext');
  fs.mkdirSync(path.join(userData, 'User'), { recursive: true });
  fs.writeFileSync(path.join(userData, 'User', 'settings.json'), JSON.stringify({ ...BASE_SETTINGS, ...settings }, null, 2));

  const common = [`--user-data-dir=${userData}`, `--extensions-dir=${extensions}`];
  if (withExtension) {
    execFileSync(CODE_CLI, [...common, '--install-extension', packageExtension(), '--force'], {
      stdio: 'pipe',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined }
    });
  }

  const port = await freePort();
  const proc = spawn(
    CODE_BIN,
    [
      ...common,
      `--remote-debugging-port=${port}`,
      ...(welcome ? [] : ['--skip-welcome']),
      '--skip-release-notes',
      '--disable-workspace-trust',
      '--disable-telemetry',
      '--disable-updates',
      '--new-window',
      ...(folder ? [folder] : [])
    ],
    { stdio: 'ignore', env: { ...process.env, ...env } }
  );

  let browser;
  try {
    for (let attempt = 0; attempt < 90 && !browser; attempt++) {
      try {
        browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    if (!browser) throw new Error('Could not connect to VS Code over CDP');

    let page;
    for (let attempt = 0; attempt < 60 && !page; attempt++) {
      page = browser.contexts().flatMap((context) => context.pages()).find((p) => p.url().includes('workbench'));
      if (!page) await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!page) throw new Error('No workbench page found');

    // Lay the workbench out at WINDOW CSS px, rendered at 2x (Retina) for crisp screenshots.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: 2, mobile: false });
    await page.waitForSelector('.monaco-workbench', { timeout: 60_000 });
    await page.waitForSelector('.statusbar', { timeout: 60_000 });
    await page.waitForTimeout(2500);
    const workbench = new Workbench(page, folder, size);
    try {
      await body(workbench);
    } catch (error) {
      // Leave a picture of what the window looked like, so a failed selector is easy to diagnose.
      const file = path.join(tempDir('failure'), 'failure.png');
      await page.screenshot({ path: file, scale: 'css' }).catch(() => {});
      error.message += `\n(screenshot of the VS Code window at the time of failure: ${file})`;
      throw error;
    }
  } finally {
    await browser?.close().catch(() => {});
    proc.kill('SIGKILL');
    // Child processes (the extension host, dgdebug...) die with the parent; give them a moment.
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** Thin helpers over a workbench page. `page` is exposed for anything bespoke. */
export class Workbench {
  constructor(page, folder, size) {
    this.page = page;
    this.folder = folder;
    this.size = size;
  }

  get quickInput() {
    return this.page.locator('.quick-input-widget');
  }

  async pause(ms = 500) {
    await this.page.waitForTimeout(ms);
  }

  /** Opens the Command Palette (F1) and types `text` after the ">" prefix. */
  async openPalette(text = '') {
    await this.page.keyboard.press('F1');
    await this.quickInput.waitFor({ state: 'visible' });
    if (text) await this.page.keyboard.type(text, { delay: 15 });
    await this.pause(700);
  }

  /** Runs a command by its palette title, leaving whatever UI it opens on screen. */
  async runCommand(title) {
    await this.openPalette(title);
    await this.page.keyboard.press('Enter');
    await this.pause(700);
  }

  /** Quick Open (⌘P) a file by name. */
  async openFile(name) {
    await this.page.keyboard.press('Meta+KeyP');
    await this.quickInput.waitFor({ state: 'visible' });
    await this.page.keyboard.type(name, { delay: 15 });
    await this.pause(500);
    await this.page.keyboard.press('Enter');
    await this.pause(800);
  }

  async escape() {
    await this.page.keyboard.press('Escape');
    await this.pause(300);
  }

  /** Types into the currently focused quick input and accepts it. */
  async answer(text) {
    await this.quickInput.waitFor({ state: 'visible' });
    if (text) await this.page.keyboard.type(text, { delay: 10 });
    await this.page.keyboard.press('Enter');
    await this.pause(600);
  }

  /** Moves keyboard focus out of a webview (which swallows F1 and friends) and back into the editor. */
  async focusEditor() {
    const tab = this.page.locator('.tabs-container .tab.active').first();
    if (await tab.count()) await tab.click();
    await this.pause(300);
  }

  async clearNotifications() {
    await this.focusEditor();
    await this.page.keyboard.press('F1');
    await this.quickInput.waitFor({ state: 'visible' });
    await this.page.keyboard.type('Notifications: Clear All Notifications', { delay: 5 });
    await this.pause(300);
    await this.page.keyboard.press('Enter');
    await this.pause(400);
  }

  /** Notification toasts currently shown. */
  get toasts() {
    return this.page.locator('.notifications-toasts .notification-toast');
  }

  rect(selector) {
    return this.page.locator(selector).first().boundingBox();
  }

  /** Full-window screenshot (2x), or of `clip` (CSS px). The mouse is parked off to the side unless `keepMouse`. */
  async shot(file, clip, { keepMouse = false } = {}) {
    if (!keepMouse) {
      await this.page.mouse.move(this.size.width / 2, this.size.height - 2);
      await this.pause(200);
    }
    await this.page.screenshot({ path: file, scale: 'device', ...(clip ? { clip } : {}) });
  }
}
