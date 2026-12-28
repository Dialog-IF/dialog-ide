// Shots of the VS Code workbench itself (Explorer, Command Palette, QuickPicks, notifications, status
// bar, the Skein panel beside an editor), taken by driving the locally installed VS Code over CDP -
// see ../lib/vscode.mjs. Every shot gets a fresh, hermetic VS Code (light theme, private profile, the
// extension installed from a freshly packaged .vsix) and a throwaway project.
import fs from 'node:fs';
import path from 'node:path';
import { annotate, grow } from '../lib/annotate.mjs';
import { makeScaffoldedProject, projectParent } from '../lib/fixtures.mjs';
import { recordSkein } from '../lib/skein.mjs';
import { WINDOW, withVSCode } from '../lib/vscode.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
const bundle = path.join(repoRoot, 'resources', 'bundle');

/** An empty folder to "initialize" (named like a real project, since the name shows in the title/Explorer). */
function emptyFolder(name = 'my-story') {
  const dir = path.join(projectParent(), name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** The scaffolded orb project with a recorded `default.skein`, ready to run. */
async function projectWithSkein(extra = {}) {
  const project = makeScaffoldedProject('the-orb', extra);
  await recordSkein(project, 'default');
  return project;
}

const explorerItem = (wb, name) => wb.page.locator('.explorer-viewlet .monaco-list-row', { hasText: name }).first();

// ---- the shots --------------------------------------------------------------------------------

export const shots = [
  {
    slug: 'vscode-first-window',
    describe: 'A fresh VS Code window on the Welcome tab, Activity Bar / Explorer icon labelled',
    run: ({ out }) =>
      withVSCode({ withExtension: false, welcome: true, settings: { 'workbench.startupEditor': 'welcomePage' } }, async (wb) => {
        await wb.page.waitForSelector('.gettingStartedContainer', { timeout: 30_000 });
        // macOS keeps its own "recent documents" list outside the private profile, so the Welcome
        // page's Recent section can show folders from earlier runs (temp paths). Never publish that.
        await wb.page.evaluate(() => document.querySelectorAll('.recently-opened').forEach((e) => e.remove()));
        await wb.pause(1000);
        const bar = await wb.rect('.part.activitybar');
        const explorer = await wb.rect('.part.activitybar .action-item >> nth=0');
        await annotate(wb.page, [
          { rect: grow(bar, -1), text: 'Activity Bar', at: [bar.x + bar.width + 80, bar.y + 520], arrowTo: [bar.x + bar.width + 3, bar.y + 520] },
          { rect: grow(explorer, 0), text: 'Explorer icon', at: [bar.x + bar.width + 95, explorer.y + explorer.height + 62], arrowTo: [explorer.x + explorer.width + 2, explorer.y + explorer.height + 2] }
        ]);
        await wb.shot(out('vscode-first-window'));
      })
  },
  {
    slug: 'command-palette',
    describe: "The Command Palette with 'Dialog IDE' typed, listing the extension's commands",
    run: ({ out }) =>
      withVSCode({ folder: makeScaffoldedProject() }, async (wb) => {
        await wb.openFile('orb.dg');
        await wb.openPalette('Dialog IDE');
        await wb.shot(out('command-palette'));
      })
  },
  {
    slug: 'extensions-view',
    describe: 'The Extensions sidebar open with the search box focused',
    run: ({ out }) =>
      withVSCode({ withExtension: false }, async (wb) => {
        await wb.page.keyboard.press('Meta+Shift+KeyX');
        await wb.page.waitForSelector('.extensions-viewlet', { timeout: 15_000 });
        await wb.pause(3000);
        await wb.shot(out('extensions-view'));
      })
  },
  {
    slug: 'marketplace-extension-page',
    describe: "Dialog IDE's Marketplace page in VS Code, Install button visible (needs network)",
    run: ({ out }) =>
      withVSCode({ withExtension: false }, async (wb) => {
        await wb.page.keyboard.press('Meta+Shift+KeyX');
        await wb.page.waitForSelector('.extensions-viewlet');
        await wb.pause(1000);
        await wb.page.keyboard.type('dialog-if.dialog-ide', { delay: 20 });
        const row = wb.page.locator('.extensions-viewlet .monaco-list-row', { hasText: 'Dialog IDE' }).first();
        await row.waitFor({ timeout: 30_000 });
        await row.click();
        await wb.page.waitForSelector('.extension-editor', { timeout: 15_000 });
        await wb.pause(3000);
        await wb.shot(out('marketplace-extension-page'));
      })
  },
  {
    slug: 'status-bar-item',
    describe: "Bottom-left status bar with the idle 'Dialog Skein' item, circled",
    run: ({ out }) =>
      withVSCode({ folder: makeScaffoldedProject() }, async (wb) => {
        await wb.openFile('orb.dg');
        await wb.pause(1500);
        const item = await wb.rect('.statusbar-item:has-text("Dialog Skein")');
        await annotate(wb.page, [
          { rect: grow(item, 2), text: 'Dialog Skein item', at: [item.x + item.width + 150, item.y - 28], arrowTo: [item.x + item.width + 4, item.y + 2] }
        ]);
        await wb.shot(out('status-bar-item'), { x: 0, y: WINDOW.height - 80, width: 560, height: 80 });
      })
  },
  {
    slug: 'init-command-palette',
    describe: "Palette with 'Dialog IDE: Initialize Dialog Project' highlighted, in an empty folder",
    run: ({ out }) =>
      withVSCode({ folder: emptyFolder() }, async (wb) => {
        await wb.openPalette('Dialog IDE: Initialize');
        await wb.shot(out('init-command-palette'));
      })
  },
  {
    slug: 'scaffolded-explorer-tree',
    describe: 'Explorer after Initialize Dialog Project: main/ lib/ debug/ test/, dialog.json, cover.png, the PDFs',
    run: ({ out }) =>
      withVSCode({ folder: emptyFolder() }, async (wb) => {
        await wb.runCommand('Dialog IDE: Initialize Dialog Project');
        await wb.answer(''); // accept the default project name
        await wb.page.waitForSelector('.explorer-viewlet .monaco-list-row:has-text("cover.png")', { timeout: 20_000 });
        await wb.clearNotifications();
        await wb.pause(800);
        await wb.shot(out('scaffolded-explorer-tree'));
      })
  },
  {
    slug: 'generated-dialog-json',
    describe: 'The generated dialog.json open in the editor',
    run: ({ out }) =>
      withVSCode({ folder: emptyFolder() }, async (wb) => {
        await wb.runCommand('Dialog IDE: Initialize Dialog Project');
        await wb.answer('');
        await wb.page.waitForSelector('.explorer-viewlet .monaco-list-row:has-text("cover.png")', { timeout: 20_000 });
        await wb.clearNotifications();
        await wb.openFile('dialog.json');
        await wb.clearNotifications();
        await wb.shot(out('generated-dialog-json'));
      })
  },
  {
    slug: 'dialog-json-with-categories',
    describe: 'A realistic dialog.json with files across main / test / debug / library, plus a binDir',
    run: ({ out }) =>
      withVSCode(
        {
          folder: makeScaffoldedProject('the-orb', {
            binDir: '/opt/dialog/bin',
            sources: {
              main: ['main/meta.dg', 'main/orb.dg'],
              test: ['test', 'lib/unit.dg'],
              debug: ['debug', 'lib/stddebug.dg'],
              library: ['lib/stdlib.dg']
            }
          })
        },
        async (wb) => {
          await wb.openFile('dialog.json');
          await wb.clearNotifications();
          await wb.shot(out('dialog-json-with-categories'));
        }
      )
  },
  {
    slug: 'uncovered-source-badge-quickfix',
    describe: "Explorer badge on an uncovered .dg file, and the 'Add to dialog.json' toast action",
    run: ({ out }) => {
      const project = makeScaffoldedProject();
      return withVSCode({ folder: project }, async (wb) => {
        await wb.openFile('orb.dg');
        // A new file outside every declared source directory.
        fs.writeFileSync(path.join(project, 'ending.dg'), '#ending\n(room *)\n(name *) The End\n');
        await wb.toasts.first().waitFor({ timeout: 15_000 });
        await explorerItem(wb, 'ending.dg').waitFor();
        await wb.pause(1000);
        await wb.shot(out('uncovered-source-badge-quickfix'));
      });
    }
  },
  {
    slug: 'add-file-picker',
    describe: 'The category QuickPick from "Add File to dialog.json..."',
    run: ({ out }) => {
      const project = makeScaffoldedProject();
      fs.writeFileSync(path.join(project, 'ending.dg'), '#ending\n(room *)\n(name *) The End\n');
      return withVSCode({ folder: project }, async (wb) => {
        await wb.openFile('ending.dg');
        await wb.clearNotifications();
        await wb.runCommand('Dialog IDE: Add File to dialog.json');
        await wb.page.waitForSelector('.quick-input-list .monaco-list-row:has-text("library")');
        await wb.shot(out('add-file-picker'));
      });
    }
  },
  {
    slug: 'run-skein-picker',
    describe: 'The Run Skein... QuickPick listing several .skein files',
    run: async ({ out }) => {
      const project = await projectWithSkein();
      for (const name of ['puzzle-solutions', 'edge-cases', 'ending']) {
        fs.copyFileSync(path.join(project, 'default.skein'), path.join(project, `${name}.skein`));
      }
      await withVSCode({ folder: project }, async (wb) => {
        // Type the full title: plain "Run Skein" ranks "Run Default Skein" first and would open a session.
        // (No editor is opened, so nothing competes with the picker for the screen.)
        await wb.runCommand('Dialog IDE: Run Skein...');
        await wb.page.waitForSelector('.quick-input-list .monaco-list-row:has-text("puzzle-solutions")');
        await wb.shot(out('run-skein-picker'));
      });
    }
  },
  {
    slug: 'configure-exports-wizard',
    describe: 'The format QuickPick (zblorb / z8 / aa) inside the Configure Exports wizard',
    run: ({ out }) =>
      withVSCode({ folder: makeScaffoldedProject() }, async (wb) => {
        await wb.openFile('orb.dg');
        await wb.runCommand('Dialog IDE: Configure Exports');
        await wb.page.waitForSelector('.quick-input-list .monaco-list-row:has-text("Add new export configuration")');
        await wb.page.keyboard.press('Enter'); // Add new export configuration...
        await wb.pause(500);
        await wb.answer('Release'); // the name
        await wb.page.waitForSelector('.quick-input-list .monaco-list-row:has-text("zblorb")');
        await wb.shot(out('configure-exports-wizard'));
      })
  },
  {
    slug: 'export-success-toast',
    describe: "The 'Exported ... to ...' notification with its Reveal button",
    run: ({ out }) =>
      withVSCode(
        {
          folder: makeScaffoldedProject('the-orb', {
            exports: [{ name: 'Release', format: 'zblorb', includeDebug: false, output: 'out/the-orb.zblorb' }]
          })
        },
        async (wb) => {
          await wb.openFile('orb.dg');
          await wb.runCommand('Dialog IDE: Export Dialog Project');
          await wb.page.waitForSelector('.quick-input-list .monaco-list-row:has-text("Release")');
          await wb.page.keyboard.press('Enter');
          await wb.page.waitForSelector('.notification-toast:has-text("Exported")', { timeout: 60_000 });
          await wb.pause(800);
          await wb.shot(out('export-success-toast'));
        }
      )
  },
  {
    slug: 'add-feelie-flow',
    describe: "The Explorer right-click menu with 'Dialog IDE: Add Feelie' highlighted",
    run: ({ out }) => {
      const project = makeScaffoldedProject();
      fs.copyFileSync(path.join(bundle, 'play-if-card.pdf'), path.join(project, 'hint-card.pdf'));
      // Custom (HTML) menus, so the context menu is part of the page and can be captured.
      return withVSCode({ folder: project, settings: { 'window.titleBarStyle': 'custom', 'window.menuStyle': 'custom' } }, async (wb) => {
        await wb.openFile('orb.dg');
        await wb.clearNotifications();
        const row = explorerItem(wb, 'hint-card.pdf');
        await row.click({ button: 'right' });
        const item = wb.page.locator('.context-view .action-item', { hasText: 'Add Feelie' }).first();
        await item.waitFor({ timeout: 10_000 });
        await item.hover();
        await wb.pause(500);
        await wb.shot(out('add-feelie-flow'), undefined, { keepMouse: true });
      });
    }
  },
  {
    slug: 'hero-skein-beside-editor',
    describe: 'A .dg file in the editor with the Skein panel (nav graph + transcript + input) beside it',
    run: async ({ out }) => {
      const project = await projectWithSkein();
      // A wider window with the Explorer hidden, so the editor and the panel each get a comfortable half.
      await withVSCode({ folder: project, size: { width: 1680, height: 900 } }, async (wb) => {
        await wb.openFile('orb.dg');
        await wb.page.keyboard.press('Meta+KeyB');
        await wb.runCommand('Dialog IDE: Run Default Skein');
        await wb.page.waitForSelector('.editor-group-container >> nth=1', { timeout: 30_000 });
        await wb.pause(8000); // replay on load, then the panel settles
        await wb.clearNotifications();
        await wb.pause(1000);
        await wb.shot(out('hero-skein-beside-editor'));
      });
    }
  }
];

export async function cleanup() {}
