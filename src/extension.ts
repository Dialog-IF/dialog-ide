/**
 * VS Code extension entry point.
 * Owns the SkeinService lifecycle, the skein webview, and the run-configuration commands that
 * start/stop a SkeinSession against a Dialog project (see session-runner.ts for the pure logic
 * behind those commands).
 */

import * as path from 'path';
import * as vscode from 'vscode';
import {
  DialogCompileError,
  DialogProject,
  EngineType,
  ExportConfig,
  FeelieConfig,
  PersistenceManager,
  readProject,
  expandSources,
  findDuplicateSourceFiles,
  isFileCoveredBySource,
  resolveBundledBinDir,
  resolveBundledLibraryDir,
  resolveCommandPath,
  SkeinService,
  SkeinSession
} from './dialoged/skein';
import { DialogDocumentSymbolProvider } from './dialog-symbol-provider';
import { DialogWorkspaceWatcher } from './dialog-workspace-watcher';
import { DialogWorkspaceSymbolProvider } from './dialog-workspace-symbol-provider';
import { DialogSourceDecorationProvider } from './dialog-source-decoration-provider';
import { addSourceToDialogJson, toDialogJsonPath, SOURCE_CATEGORIES } from './dialog-source-coverage';
import { scaffoldProject } from './dialog-project-init';
import {
  addExportConfig,
  defaultOutputPath,
  parseDialogcOptionsInput,
  removeExportConfig,
  runDialogcExport,
  setProjectDialogcOptions
} from './dialog-export';
import { bundleWebExport, WebExportPaths } from './dialog-web-export';
import { addFeelie, removeFeelie } from './dialog-feelies';
import {
  DEFAULT_SESSION_ID,
  EngineChoice,
  ENGINE_CHOICES,
  debugTerminalShellArgs,
  testTerminalShellArgs,
  isAambundleAvailable,
  isDgdebugAvailable,
  isDialogcAvailable,
  isValidSessionId,
  listSkeinFiles,
  sessionIdFromSkeinPath,
  parseSeed,
  randomSeed,
  resolveProjectRoot,
  sessionConfigFromTree,
  toSessionId
} from './session-runner';

const EXPORT_FORMATS: ReadonlyArray<ExportConfig['format']> = ['zblorb', 'z8', 'aa'];

let skeinService: SkeinService | undefined;
let skeinPanel: vscode.WebviewPanel | undefined;
// Set only when skeinPanel is a custom-editor tab (SkeinEditorProvider - "Open With... > Dialog IDE
// Skein" on a .skein file) rather than a plain panel created by ensureSkeinPanel: the session id
// (file name without ".skein") of the document that tab belongs to. Such a tab is tied to its file
// by VS Code, so it must never be re-pointed at a different session (see ensureSkeinPanel) and
// keeps VS Code's own tab title (see refreshSkeinPanel).
let skeinPanelFile: string | undefined;
// Held only so onDidChangeActiveColorTheme can re-render this webview's html (see
// refreshWebviewThemes) - resolveWebviewView otherwise never needs to be reached again after the
// view is first created, unlike skeinPanel above (already held for reveal/dispose).
let traceWebviewView: vscode.WebviewView | undefined;
let statusBarItem: vscode.StatusBarItem;

let activeSession: SkeinSession | undefined;
let activeSessionId: string | undefined;
let activeProjectRoot: string | undefined;

// Set just before saveActiveSession writes the .skein file, so its own change doesn't re-trigger
// handleSkeinFileChangedOnDisk's reload prompt - see saveActiveSession's comment.
let suppressReloadPromptUntil = 0;

// The terminal from the most recent "Run Tests" invocation, if it's still open - disposed of (see
// runTestsInTerminal) before opening a new one, so re-running the command replaces its terminal
// rather than piling up a fresh tab each time. Disposing an already-closed Terminal (the user
// closed it themselves) is a safe no-op, so this is never explicitly cleared on close.
let testTerminal: vscode.Terminal | undefined;

// This extension's own bundled dgdebug/dialogc directory, if this particular installed package
// was built for the current platform/arch (see scripts/fetch-dialog-binaries.js) - undefined for
// the universal package or an unsupported platform/arch. Computed once in activate() from
// context.extensionPath, which is fixed for the lifetime of the extension host. A dialog.json
// binDir always takes priority over this - see resolveCommandPath's precedence.
let bundledBinDir: string | undefined;

// This extension's own bundled standard-library directory (bin/dialog-lib/), if this build was
// packaged for the current platform/arch (see scripts/fetch-dialog-binaries.js) - undefined only
// in local dev before that script has ever been run. Used by "Initialize Dialog Project" to seed
// a new project's lib/ folder.
let bundledLibraryDir: string | undefined;

// resources/dfrotz-skein-patch.dg's absolute path - always present (a static asset shipped with
// every build, unlike bundledBinDir/bundledLibraryDir), needed by frotz/frotz-release sessions
// (see frotz-build.ts's buildFrotzGame). Fixed for the lifetime of the extension host, like the
// two above.
let patchSourcePath: string;

// Set once deactivate() starts. By the time it runs, VS Code has already begun tearing down this
// extension's UI contributions (statusBarItem included, despite it being disposed via
// context.subscriptions rather than here) - touching them past that point throws "Trying to add a
// disposable to a DisposableStore that has already been disposed of" from deep inside the
// extension host. refreshStatusBar/refreshSkeinPanel check this and no-op, since nothing is left
// to see the update anyway.
let deactivating = false;

// Squiggly + Problems-panel entry for the source location of the most recent DialogCompileError
// (see session.ts's throw sites) - dialog-tool's equivalent was a modal dialog; a real editor
// diagnostic is the more native way to surface "here's what's wrong and where" in VS Code.
// Cleared by clearCompileErrorDiagnostics whenever anything about the session succeeds again
// (session.ts's onChange only ever fires on a successful mutation - see setActiveSession).
let compileErrorDiagnostics: vscode.DiagnosticCollection;

function clearCompileErrorDiagnostics(): void {
  compileErrorDiagnostics?.clear();
}

/**
 * Preflight for starting a session with `engine`: dgdebug interprets source directly, so a
 * missing dgdebug binary is the thing to check; frotz/frotz-release instead need dialogc (the
 * pre-flight compile-to-zblorb step - see frotz-build.ts) - dfrotz itself isn't preflighted here,
 * same as dgdebug isn't preflighted separately from dialogc for an Export. A missing binary
 * otherwise only surfaces as SkeinProcess's generic "Process closed before a response was
 * received", which this turns into an actionable message instead - matching isDgdebugAvailable's
 * own doc comment.
 */
async function isEngineAvailable(engine: EngineType, binDir: string | undefined): Promise<boolean> {
  return engine === 'dgdebug' ? isDgdebugAvailable(binDir, bundledBinDir) : isDialogcAvailable(binDir, bundledBinDir);
}

function engineUnavailableMessage(engine: EngineType): string {
  const command = engine === 'dgdebug' ? 'dgdebug' : 'dialogc';
  return `${command} was not found on PATH, in binDir, or bundled with this extension. Install the Dialog toolchain or set "binDir" in dialog.json.`;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  bundledBinDir = resolveBundledBinDir(context.extensionPath);
  bundledLibraryDir = resolveBundledLibraryDir(context.extensionPath);
  patchSourcePath = path.join(context.extensionPath, 'resources', 'dfrotz-skein-patch.dg');

  compileErrorDiagnostics = vscode.languages.createDiagnosticCollection('dialog-compile-error');
  context.subscriptions.push(compileErrorDiagnostics);

  skeinService = new SkeinService({
    port: 0,
    host: 'localhost',
    mediaRoot: path.join(context.extensionPath, 'media'),
    grammarPath: resolveDialogGrammarPath(context),
    onCompileError: (error) => {
      handleCompileError(error).catch((handlerError) => {
        console.error('Failed to report compile error:', handlerError);
      });
    },
    // VS Code doesn't auto-show a newly contributed panel-area view - without this, a user has
    // to discover it manually (via the panel's own "Views" menu) the first time. Revealing it
    // whenever a trace is actually requested means it just appears exactly when it becomes
    // useful, not on every activation (which would fight with however the user has their panel
    // laid out on every reload). '<viewId>.focus' is VS Code's own auto-generated command for
    // any contributed view - if this ever rejects, the view contribution itself is broken, so
    // that's worth logging rather than swallowing silently.
    onTraceRequested: () => {
      vscode.commands.executeCommand('dialogIdeTraceView.focus').then(undefined, (error) => {
        console.error('Failed to reveal the Trace view:', error);
      });
    }
  });
  await skeinService.start();

  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  refreshStatusBar();
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('dialogIdeTraceView', new TraceViewProvider(), {
      webviewOptions: { retainContextWhenHidden: true }
    })
  );

  context.subscriptions.push(vscode.window.onDidChangeActiveColorTheme(refreshWebviewThemes));

  context.subscriptions.push(
    vscode.languages.registerDocumentSymbolProvider(
      { language: 'dialog' },
      new DialogDocumentSymbolProvider()
    )
  );

  // Shared across every feature that needs to react to Dialog source changes (see
  // DialogWorkspaceWatcher's own doc comment) - the workspace symbol provider below and the
  // dgdebug-restart wiring further down both subscribe to this one instance rather than each
  // standing up their own vscode.FileSystemWatcher.
  const workspaceWatcher = new DialogWorkspaceWatcher(getWorkspaceRoot());
  const workspaceSymbolProvider = new DialogWorkspaceSymbolProvider(workspaceWatcher);
  context.subscriptions.push(
    workspaceWatcher,
    workspaceSymbolProvider,
    vscode.languages.registerWorkspaceSymbolProvider(workspaceSymbolProvider)
  );

  const sourceDecorationProvider = new DialogSourceDecorationProvider(getWorkspaceRoot);
  context.subscriptions.push(
    sourceDecorationProvider,
    vscode.window.registerFileDecorationProvider(sourceDecorationProvider)
  );

  // A .dg source file or dialog.json changing on disk means the active session's live dgdebug
  // process may now be running against stale sources - mark it so runCommand forces a restart
  // before its next command (see SkeinSession.markSourcesChanged's doc comment). Reads the
  // module-level `activeSession` at call time, not capture time, so this is a no-op whenever no
  // session is running and always targets whichever session is active when a file changes.
  context.subscriptions.push(
    workspaceWatcher.onDidChangeFiles((event) => {
      activeSession?.markSourcesChanged();
      if (event.type === 'create' || event.type === 'delete') {
        sourceDecorationProvider.refresh([event.filePath]);
      }
      if (event.type === 'create') {
        warnIfUncoveredSource(getWorkspaceRoot(), event.filePath).catch((error) => {
          console.error('Failed to check dialog.json source coverage:', error);
        });
      }
    }),
    workspaceWatcher.onDidChangeProjectConfig(() => {
      activeSession?.markSourcesChanged();
      sourceDecorationProvider.refresh(workspaceWatcher.listFiles());
      warnIfDuplicateSources(getWorkspaceRoot()).catch((error) => {
        console.error('Failed to check dialog.json for duplicate sources:', error);
      });
    })
  );

  // Prompts to reload the active session's .skein file if it changes on disk outside Dialog IDE
  // (e.g. hand-edited, or written by another tool/instance) - see handleSkeinFileChangedOnDisk.
  const workspaceRoot = getWorkspaceRoot();
  if (workspaceRoot) {
    const skeinFileWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(workspaceRoot, '**/*.skein')
    );
    context.subscriptions.push(skeinFileWatcher, skeinFileWatcher.onDidChange(handleSkeinFileChangedOnDisk));
  }

  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider('dialog-ide.skeinEditor', new SkeinEditorProvider(), {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: false
    }),
    vscode.commands.registerCommand('dialog-ide.openSkein', () => ensureSkeinPanel()),
    vscode.commands.registerCommand(
      'dialog-ide.runDefaultSkein',
      withErrorHandling(() => runDefaultSkein(resolveProjectRoot(getWorkspaceRoot())))
    ),
    vscode.commands.registerCommand(
      'dialog-ide.runSkein',
      withErrorHandling(() => runSkeinPicker(resolveProjectRoot(getWorkspaceRoot())))
    ),
    vscode.commands.registerCommand(
      'dialog-ide.runSkeinFile',
      withErrorHandling((uri?: vscode.Uri) => runSkeinFile(resolveProjectRoot(getWorkspaceRoot()), uri))
    ),
    vscode.commands.registerCommand(
      'dialog-ide.newSkein',
      withErrorHandling(() => newSkeinSession(resolveProjectRoot(getWorkspaceRoot())))
    ),
    vscode.commands.registerCommand('dialog-ide.stopSkein', withErrorHandling(stopSkeinCommand)),
    vscode.commands.registerCommand('dialog-ide.saveSkein', withErrorHandling(saveActiveSession)),
    vscode.commands.registerCommand(
      'dialog-ide.debugInTerminal',
      withErrorHandling(() => debugInTerminal(resolveProjectRoot(getWorkspaceRoot())))
    ),
    vscode.commands.registerCommand(
      'dialog-ide.runTests',
      withErrorHandling(() => runTestsInTerminal(resolveProjectRoot(getWorkspaceRoot())))
    ),
    vscode.commands.registerCommand(
      'dialog-ide.addSourceToProject',
      withErrorHandling((filePath?: string) =>
        addSourceToProject(resolveProjectRoot(getWorkspaceRoot()), filePath ?? activeEditorDgFilePath())
      )
    ),
    vscode.commands.registerCommand(
      'dialog-ide.initProject',
      withErrorHandling(() =>
        initDialogProject(
          resolveProjectRoot(getWorkspaceRoot()),
          bundledLibraryDir,
          path.join(context.extensionPath, 'resources', 'bundle', 'default-cover.png'),
          path.join(context.extensionPath, 'resources', 'bundle')
        )
      )
    ),
    vscode.commands.registerCommand(
      'dialog-ide.configureExports',
      withErrorHandling(() => configureExports(resolveProjectRoot(getWorkspaceRoot())))
    ),
    vscode.commands.registerCommand(
      'dialog-ide.exportProject',
      withErrorHandling(() => exportDialogProject(resolveProjectRoot(getWorkspaceRoot())))
    ),
    vscode.commands.registerCommand(
      'dialog-ide.exportWebPage',
      withErrorHandling(() =>
        exportWebPage(
          resolveProjectRoot(getWorkspaceRoot()),
          path.join(context.extensionPath, 'resources', 'bundle')
        )
      )
    ),
    vscode.commands.registerCommand(
      'dialog-ide.addFeelie',
      withErrorHandling((uri?: vscode.Uri) => addFeelieWizard(resolveProjectRoot(getWorkspaceRoot()), uri?.fsPath))
    ),
    vscode.commands.registerCommand(
      'dialog-ide.removeFeelie',
      withErrorHandling(() => removeFeelieWizard(resolveProjectRoot(getWorkspaceRoot())))
    )
  );

  warnAboutConflictingLanguageExtension(context);
}

export async function deactivate(): Promise<void> {
  deactivating = true;
  await stopActiveSession();
  await skeinService?.stop();
  skeinService = undefined;
}

function withErrorHandling<Args extends unknown[]>(
  action: (...args: Args) => Promise<void>
): (...args: Args) => Promise<void> {
  return async (...args: Args) => {
    try {
      await action(...args);
    } catch (error) {
      vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    }
  };
}

function getWorkspaceRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

/**
 * "Run Default Skein" - only ever runs an already-existing default.skein, matching dialog-tool's
 * own `dgt skein run` (which aborts rather than creating one implicitly).
 */
async function runDefaultSkein(projectRoot: string): Promise<void> {
  const manager = new PersistenceManager(projectRoot);
  if (!(await manager.sessionExists(DEFAULT_SESSION_ID))) {
    throw new Error(`${DEFAULT_SESSION_ID}.skein does not exist - use "New Skein..." instead.`);
  }
  await runLoadedSession(projectRoot, DEFAULT_SESSION_ID);
}

/**
 * "Run Skein..." - QuickPick among existing .skein files in the project.
 */
async function runSkeinPicker(projectRoot: string): Promise<void> {
  const ids = await listSkeinFiles(projectRoot);
  if (ids.length === 0) {
    throw new Error('No .skein files found in this project - use "New Skein..." to create one.');
  }

  const picked = await vscode.window.showQuickPick(
    ids.map((id) => `${id}.skein`),
    { placeHolder: 'Choose a skein file to run' }
  );
  if (!picked) {
    return;
  }

  await runLoadedSession(projectRoot, toSessionId(picked));
}

/**
 * "Run Skein" from a `.skein` file's Explorer context menu or editor title button - the file was
 * already picked, so skip the QuickPick. Falls back to the active editor's file if invoked
 * without a URI (e.g. via a keybinding).
 */
async function runSkeinFile(projectRoot: string, uri?: vscode.Uri): Promise<void> {
  const filePath = uri?.fsPath ?? vscode.window.activeTextEditor?.document.uri.fsPath;
  if (!filePath) {
    throw new Error('Select a .skein file to run.');
  }
  await runLoadedSession(projectRoot, sessionIdFromSkeinPath(projectRoot, filePath));
}

async function runLoadedSession(projectRoot: string, sessionId: string): Promise<void> {
  if (!(await confirmStopIfRunning())) {
    return;
  }

  await loadAndActivateSession(projectRoot, sessionId, 'Running');
}

/**
 * Shared by runLoadedSession and reloadActiveSessionFromDisk - loads a .skein file, starts a
 * process against it, and makes it the active session. Callers are responsible for dealing with
 * whatever session is currently active (confirming/stopping it) before calling this.
 */
async function loadAndActivateSession(projectRoot: string, sessionId: string, verb: string): Promise<void> {
  const project = readProject(projectRoot);
  const manager = new PersistenceManager(projectRoot);
  const tree = await manager.loadSession(sessionId);
  if (!(await isEngineAvailable(tree.getEngine(), project.binDir))) {
    throw new Error(engineUnavailableMessage(tree.getEngine()));
  }

  const session = SkeinSession.createLoaded(
    tree,
    sessionConfigFromTree(tree, projectRoot, bundledBinDir, patchSourcePath),
    skeinService
  );
  if (!(await runSessionStep(() => session.start()))) {
    return;
  }

  // Wire up the panel/status bar before replaying so the loaded transcript is on screen right
  // away, with the replay's progress notification and subsequent SSE updates layering on top of
  // an already-visible window - rather than leaving the user staring at nothing (or the previous
  // session) until the replay finishes.
  setActiveSession(session, sessionId, projectRoot);
  vscode.window.showInformationMessage(`${verb} ${sessionId}.skein (${tree.getEngine()})`);

  // start() only ever validates knot 0's banner - the process otherwise sits at the root even
  // though the transcript immediately shows the loaded active spine, so without this the process
  // wouldn't actually catch up until the user manually clicked Replay All or typed a command. This
  // is a full replayAll (every leaf in the tree, not just the active spine) - a fresh load is
  // exactly when picking up .dg source edits across every explored branch matters most, before the
  // user has looked at any of them. Skip it entirely when the loaded skein never went past the
  // root - nothing to replay, and replayAll would otherwise force a pointless extra process
  // restart.
  const activeKnotId = session.getTree().getActiveKnotId();
  if (activeKnotId !== null && activeKnotId !== 0) {
    // A compile error here (the session is already active, just possibly stale/behind) is left
    // for the user to fix and retry via Replay All - not fatal to the session the way one during
    // start() is, so this deliberately doesn't tear anything down on failure.
    await runSessionStep(() => session.replayAll());
  }
}

/**
 * Reacts to the active session's .skein file changing on disk outside Dialog IDE (e.g. hand
 * editing labels/locks, or another tool/instance writing it) - reloads the tree fresh from disk,
 * discarding the in-memory session. Called only after the user confirms via
 * handleSkeinFileChangedOnDisk's prompt.
 */
async function reloadActiveSessionFromDisk(): Promise<void> {
  if (!activeSession || !activeSessionId || !activeProjectRoot) {
    return;
  }
  const sessionId = activeSessionId;
  const projectRoot = activeProjectRoot;

  await stopActiveSession();
  await loadAndActivateSession(projectRoot, sessionId, 'Reloaded');
}

/**
 * Fires on every change to any *.skein file in the workspace; ignores everything except the
 * active session's own file, and (via suppressReloadPromptUntil) the write saveActiveSession just
 * made itself.
 */
function handleSkeinFileChangedOnDisk(uri: vscode.Uri): void {
  if (!activeSession || !activeSessionId || !activeProjectRoot) {
    return;
  }
  if (Date.now() < suppressReloadPromptUntil) {
    return;
  }
  if (uri.fsPath !== path.join(activeProjectRoot, `${activeSessionId}.skein`)) {
    return;
  }

  vscode.window
    .showWarningMessage(
      `"${activeSessionId}.skein" was changed on disk outside Dialog IDE. Reload it? This discards any unsaved changes in the running session.`,
      { modal: true },
      'Reload'
    )
    .then((choice) => {
      if (choice === 'Reload') {
        reloadActiveSessionFromDisk().catch((error) => {
          vscode.window.showErrorMessage(`Failed to reload skein: ${(error as Error).message}`);
        });
      }
    });
}

/**
 * "New Skein..." - prompts for engine (dgdebug only, for now), seed, and a file name, then
 * creates and immediately persists the new skein, matching dialog-tool's `dgt skein new`.
 */
async function newSkeinSession(projectRoot: string): Promise<void> {
  if (!(await confirmStopIfRunning())) {
    return;
  }

  const engineChoice = await pickEngine();
  if (!engineChoice) {
    return;
  }

  const seedInput = await vscode.window.showInputBox({
    prompt: 'Random seed (leave blank for a random one)',
    validateInput: (value) => {
      if (value.trim() === '') {
        return undefined;
      }
      try {
        parseSeed(value);
        return undefined;
      } catch (error) {
        return (error as Error).message;
      }
    }
  });
  if (seedInput === undefined) {
    return;
  }
  const seed = seedInput.trim() === '' ? randomSeed() : parseSeed(seedInput);

  const filenameInput = await vscode.window.showInputBox({
    prompt: 'Skein file name',
    value: `${DEFAULT_SESSION_ID}.skein`,
    validateInput: (value) => (isValidSessionId(toSessionId(value)) ? undefined : 'Enter a plain file name, not a path.')
  });
  if (filenameInput === undefined) {
    return;
  }
  const sessionId = toSessionId(filenameInput);

  const manager = new PersistenceManager(projectRoot);
  if (await manager.sessionExists(sessionId)) {
    throw new Error(`${sessionId}.skein already exists - use "Run Skein..." to open it instead.`);
  }

  const project = readProject(projectRoot);
  if (!(await isEngineAvailable(engineChoice.engine, project.binDir))) {
    throw new Error(engineUnavailableMessage(engineChoice.engine));
  }

  const session = SkeinSession.createNew(
    { engine: engineChoice.engine, seed, projectRoot, bundledBinDir, patchSourcePath },
    skeinService
  );
  if (!(await runSessionStep(() => session.start()))) {
    return;
  }
  await manager.saveSession(session.getTree(), sessionId);

  setActiveSession(session, sessionId, projectRoot);
  vscode.window.showInformationMessage(`Started ${sessionId}.skein (${engineChoice.engine}, seed ${seed})`);
}

async function pickEngine(): Promise<EngineChoice | undefined> {
  for (;;) {
    const picked = await vscode.window.showQuickPick(
      ENGINE_CHOICES.map((choice) => ({
        label: choice.label,
        description: choice.supported ? undefined : 'not yet implemented',
        choice
      })),
      { placeHolder: 'Choose an engine' }
    );
    if (!picked) {
      return undefined;
    }
    if (!picked.choice.supported) {
      vscode.window.showInformationMessage(`${picked.choice.label} isn't implemented yet - choose dgdebug.`);
      continue;
    }
    return picked.choice;
  }
}

async function stopSkeinCommand(): Promise<void> {
  if (!activeSession) {
    vscode.window.showInformationMessage('No skein session is running.');
    return;
  }
  await stopActiveSession();
  vscode.window.showInformationMessage('Skein session stopped.');
}

/**
 * Explicit save - the only way a session's tree is ever written to its .skein file. Matches
 * dialog-tool's own model (an explicit Save action, not autosave-on-stop): stopActiveSession
 * never persists on its own, so switching/stopping sessions without saving first discards
 * in-memory changes, same as dialog-tool. Reachable from the Command Palette and from the
 * webview's navbar Save button (service.ts's POST /actions/save, wired via the onSave callback
 * passed to skeinService.setActiveSession).
 */
async function saveActiveSession(): Promise<void> {
  if (!activeSession || !activeSessionId || !activeProjectRoot) {
    vscode.window.showInformationMessage('No skein session is running.');
    return;
  }
  // Our own write is about to trigger the .skein file watcher below - suppress the "changed on
  // disk" reload prompt for a moment so it doesn't fire on a save the user just made themselves.
  suppressReloadPromptUntil = Date.now() + 2000;
  await new PersistenceManager(activeProjectRoot).saveSession(activeSession.getTree(), activeSessionId);
  vscode.window.showInformationMessage(`Saved ${activeSessionId}.skein`);
}

/**
 * Opens a real, unmanaged interactive dgdebug session in a VS Code terminal - not tied to any
 * tracked skein session or tree, matching dialog-tool's own `dgt debug` command. No --tag-lines,
 * since nothing here needs to parse the output - VS Code's terminal owns a real PTY and dgdebug
 * behaves exactly as it would in any other terminal.
 */
async function debugInTerminal(projectRoot: string): Promise<void> {
  const project = readProject(projectRoot);
  if (!(await isDgdebugAvailable(project.binDir, bundledBinDir))) {
    throw new Error(
      'dgdebug was not found on PATH, in binDir, or bundled with this extension. Install the Dialog toolchain or set "binDir" in dialog.json.'
    );
  }

  const sourceFiles = expandSources(project, { debug: true, target: 'dgdebug' });
  const terminal = vscode.window.createTerminal({
    name: 'Dialog Debugger',
    shellPath: resolveCommandPath(project.binDir, 'dgdebug', bundledBinDir),
    shellArgs: debugTerminalShellArgs(sourceFiles)
  });
  terminal.show();
}

/**
 * Opens a real, unmanaged dgdebug session in a VS Code terminal running the project's unit tests.
 * Expands sources with both debug AND test categories active (unlike "Debug in Terminal", which
 * only includes debug) - the `test` category's own lib/unit.dg (wired in by "Initialize Dialog
 * Project"'s scaffolded dialog.json) overrides (program entry point) to run through the project's
 * tests instead of starting the normal interactive game. See testTerminalShellArgs (session-
 * runner.ts) for why this deliberately doesn't pass --unit-test (which bundles in --quit, closing
 * the terminal before its pass/fail output can be read) - the terminal instead lands in dgdebug's
 * own "suspended>" debug prompt once the tests finish, and the user exits it themselves.
 *
 * Disposes of the previous "Run Tests" terminal (if it's still open) before opening a new one -
 * since the whole point of staying open is to let you read the last run's output, re-running the
 * command would otherwise pile up a fresh terminal tab every time rather than replacing it.
 */
async function runTestsInTerminal(projectRoot: string): Promise<void> {
  const project = readProject(projectRoot);
  if (!(await isDgdebugAvailable(project.binDir, bundledBinDir))) {
    throw new Error(
      'dgdebug was not found on PATH, in binDir, or bundled with this extension. Install the Dialog toolchain or set "binDir" in dialog.json.'
    );
  }

  testTerminal?.dispose();

  const sourceFiles = expandSources(project, { debug: true, test: true, target: 'dgdebug' });
  testTerminal = vscode.window.createTerminal({
    name: 'Dialog Tests',
    shellPath: resolveCommandPath(project.binDir, 'dgdebug', bundledBinDir),
    shellArgs: testTerminalShellArgs(sourceFiles)
  });
  testTerminal.show();
}

/**
 * Warns (via a dismissible toast, not a modal) when a newly created .dg file isn't covered by any
 * of dialog.json's declared sources - it would otherwise silently never get compiled/loaded, with
 * no error to explain why. Silently does nothing when there's no workspace, the setting is off,
 * or dialog.json is missing/invalid (readProject already logs/throws for those elsewhere; this is
 * just a nudge, not validation, so it has nothing useful to say in that case).
 */
async function warnIfUncoveredSource(rootDir: string | undefined, filePath: string): Promise<void> {
  if (!rootDir || !vscode.workspace.getConfiguration('dialog-ide').get<boolean>('warnOnUncoveredSource', true)) {
    return;
  }

  let project;
  try {
    project = readProject(rootDir);
  } catch {
    return;
  }

  if (isFileCoveredBySource(project, filePath)) {
    return;
  }

  const choice = await vscode.window.showWarningMessage(
    `${path.basename(filePath)} isn't part of any dialog.json source - it won't be compiled.`,
    'Add to dialog.json'
  );
  if (choice === 'Add to dialog.json') {
    await vscode.commands.executeCommand('dialog-ide.addSourceToProject', filePath);
  }
}

/**
 * Warns (via a dismissible toast, not a modal) when dialog.json declares the same source file
 * more than once - across categories (e.g. both `main` and `debug`) or within a single one (two
 * overlapping directory entries) - the opposite failure mode from warnIfUncoveredSource, but
 * every bit as silent otherwise: Dialog compiles/loads sources in the single fixed order
 * expandSources produces, so a duplicated file would be fed to dgdebug/dialogc twice, at two
 * different points in that order, not simply ignored the way an unused file would be. Fires on
 * dialog.json changes (the expected cause - see findDuplicateSourceFiles's own doc comment), not
 * on every .dg file created, since a duplicate is a project-config problem, not a per-file one.
 * Unlike an uncovered file, there's no single obvious fix to offer as an action button - the
 * toast just opens dialog.json for the user to sort out by hand. Silently does nothing when
 * there's no workspace, the setting is off, or dialog.json is missing/invalid (readProject
 * already logs/throws for those elsewhere).
 */
async function warnIfDuplicateSources(rootDir: string | undefined): Promise<void> {
  if (!rootDir || !vscode.workspace.getConfiguration('dialog-ide').get<boolean>('warnOnDuplicateSource', true)) {
    return;
  }

  let project;
  try {
    project = readProject(rootDir);
  } catch {
    return;
  }

  const duplicates = findDuplicateSourceFiles(project);
  if (duplicates.length === 0) {
    return;
  }

  const summary = duplicates
    .map(({ filePath, categories }) => `${path.basename(filePath)} (${categories.join(', ')})`)
    .join(', ');
  const choice = await vscode.window.showWarningMessage(
    `dialog.json declares the same source more than once: ${summary}. Dialog would compile it twice.`,
    'Open dialog.json'
  );
  if (choice === 'Open dialog.json') {
    const document = await vscode.workspace.openTextDocument(path.join(rootDir, 'dialog.json'));
    await vscode.window.showTextDocument(document);
  }
}

function activeEditorDgFilePath(): string | undefined {
  const document = vscode.window.activeTextEditor?.document;
  return document && document.fileName.endsWith('.dg') ? document.fileName : undefined;
}

/**
 * Adds `filePath` into one of dialog.json's four source categories, prompting via QuickPick for
 * which one - never guesses, since a wrong-category guess (e.g. dropping a real source into
 * `test`) would silently exclude it from normal builds. Invoked either with a known filePath (the
 * "not covered" warning toast's action button, or the Explorer decoration's uncovered-file badge)
 * or from the Command Palette against the active editor (see activeEditorDgFilePath).
 */
async function addSourceToProject(projectRoot: string, filePath: string | undefined): Promise<void> {
  if (!filePath) {
    throw new Error('No .dg file to add - open one first, or use this from the "not covered by dialog.json" warning.');
  }

  const picked = await vscode.window.showQuickPick(
    SOURCE_CATEGORIES.map(({ category, description }) => ({ label: category, description, category })),
    { placeHolder: 'Add to which dialog.json source category?' }
  );
  if (!picked) {
    return;
  }

  const dialogJsonPath = path.join(projectRoot, 'dialog.json');
  const relativePath = toDialogJsonPath(projectRoot, filePath);
  addSourceToDialogJson(dialogJsonPath, picked.category, relativePath);
  vscode.window.showInformationMessage(`Added ${relativePath} to dialog.json's "${picked.category}" sources.`);
}

/**
 * "Initialize Dialog Project" - scaffolds dialog.json + main/lib/debug/test into the open
 * workspace folder (see dialog-project-init.ts's scaffoldProject for the actual file layout).
 * Requires an already-open folder, same as every other dialog-ide command - no folder picker.
 */
async function initDialogProject(
  projectRoot: string,
  libraryDir: string | undefined,
  coverImageSource: string,
  pdfAssetsDir: string
): Promise<void> {
  const name = await vscode.window.showInputBox({
    prompt: 'Dialog project name',
    value: path.basename(projectRoot),
    validateInput: (value) => (value.trim() === '' ? 'Enter a project name.' : undefined)
  });
  if (name === undefined) {
    return;
  }

  scaffoldProject(projectRoot, { name: name.trim() }, libraryDir, coverImageSource, pdfAssetsDir);

  const storyDgPath = path.join(projectRoot, 'main', 'story.dg');
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(storyDgPath));
  vscode.window.showInformationMessage(`Initialized Dialog project "${name.trim()}" in ${projectRoot}.`);
}

/**
 * "Configure Exports..." - a looping QuickPick wizard over dialog.json's `exports` array: add a
 * new named export configuration, or remove an existing one. Exits on Escape or "Done". Editing
 * an existing entry isn't supported in v1 - remove and re-add instead.
 */
async function configureExports(projectRoot: string): Promise<void> {
  const dialogJsonPath = path.join(projectRoot, 'dialog.json');

  for (;;) {
    const project = readProject(projectRoot);
    type Item = vscode.QuickPickItem & { action: 'add' | 'remove' | 'options' | 'done'; name?: string };
    const items: Item[] = [
      { label: '$(add) Add new export configuration...', action: 'add' },
      ...project.exports.map(
        (config): Item => ({
          label: config.name,
          description: `${config.format}${config.includeDebug ? ', debug' : ''} → ${config.output}`,
          action: 'remove',
          name: config.name
        })
      ),
      {
        label: '$(gear) Set default dialogc options...',
        description: project.dialogcOptions ? project.dialogcOptions.join(' ') : '(none)',
        action: 'options'
      },
      { label: '$(check) Done', action: 'done' }
    ];

    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: 'Configure Dialog project exports'
    });
    if (!picked || picked.action === 'done') {
      return;
    }

    if (picked.action === 'add') {
      await addExportConfigWizard(dialogJsonPath, project);
    } else if (picked.action === 'options') {
      await editProjectDialogcOptionsWizard(dialogJsonPath, project);
    } else if (picked.name) {
      await removeExportConfigWizard(dialogJsonPath, picked.name);
    }
  }
}

/**
 * Prompts for, and sets, dialog.json's project-wide default extra dialogc options (e.g.
 * "--heap 2000 --aux 1000") - see dialog-export.ts's resolveDialogcOptions for how this falls
 * back when an individual export configuration doesn't specify its own, and how it's the only
 * dialogc-options knob "Export Web Page..." has, since that command has no per-run configuration
 * of its own.
 */
async function editProjectDialogcOptionsWizard(dialogJsonPath: string, project: DialogProject): Promise<void> {
  const raw = await vscode.window.showInputBox({
    prompt: 'Default dialogc options for this project (e.g. --heap 2000 --aux 1000) - leave blank to clear',
    value: project.dialogcOptions ? project.dialogcOptions.join(' ') : ''
  });
  if (raw === undefined) {
    return;
  }

  setProjectDialogcOptions(dialogJsonPath, parseDialogcOptionsInput(raw));
  vscode.window.showInformationMessage(
    raw.trim() === '' ? 'Cleared the project\'s default dialogc options.' : 'Updated the project\'s default dialogc options.'
  );
}

async function addExportConfigWizard(dialogJsonPath: string, project: DialogProject): Promise<void> {
  const name = await vscode.window.showInputBox({
    prompt: 'Export configuration name',
    validateInput: (value) => {
      const trimmed = value.trim();
      if (trimmed === '') {
        return 'Enter a name.';
      }
      return project.exports.some((entry) => entry.name === trimmed) ? `"${trimmed}" already exists.` : undefined;
    }
  });
  if (!name) {
    return;
  }

  const formatChoice = await vscode.window.showQuickPick(EXPORT_FORMATS, { placeHolder: 'Output format' });
  if (!formatChoice) {
    return;
  }
  const format = formatChoice as ExportConfig['format'];

  const includeDebugChoice = await vscode.window.showQuickPick(['No', 'Yes'], {
    placeHolder: 'Include debug sources? (usually No for a release build)'
  });
  if (!includeDebugChoice) {
    return;
  }

  const draft: ExportConfig = { name: name.trim(), format, includeDebug: includeDebugChoice === 'Yes', output: '' };
  const output = await vscode.window.showInputBox({
    prompt: 'Output path (relative to the project root)',
    value: defaultOutputPath(draft)
  });
  if (!output) {
    return;
  }

  const dialogcOptionsRaw = await vscode.window.showInputBox({
    prompt:
      'Extra dialogc options for this export (e.g. --heap 2000 --aux 1000) - leave blank to use the project\'s default, if any'
  });
  if (dialogcOptionsRaw === undefined) {
    return;
  }
  const dialogcOptions = parseDialogcOptionsInput(dialogcOptionsRaw);

  addExportConfig(dialogJsonPath, {
    ...draft,
    output,
    ...(dialogcOptions.length > 0 ? { dialogcOptions } : {})
  });
  vscode.window.showInformationMessage(`Added export configuration "${draft.name}".`);
}

async function removeExportConfigWizard(dialogJsonPath: string, name: string): Promise<void> {
  const choice = await vscode.window.showQuickPick(['Remove', 'Cancel'], {
    placeHolder: `Remove export configuration "${name}"?`
  });
  if (choice !== 'Remove') {
    return;
  }
  removeExportConfig(dialogJsonPath, name);
  vscode.window.showInformationMessage(`Removed export configuration "${name}".`);
}

/**
 * "Add Feelie..." - registers dialog.json's `feelies` array with a file, then prompts for its
 * display name. `filePath`, when given (right-clicking a file in the Explorer - see
 * package.json's `explorer/context` menu contribution), is used directly; otherwise (invoked
 * from the Command Palette) falls back to showOpenDialog, defaulting to the project root since a
 * feelie is conventionally kept alongside dialog.json like cover.png. Unlike "Configure
 * Exports..."'s in-palette QuickPick loop, this is a single standalone command (as is "Remove
 * Feelie...") since there's only one thing to configure per feelie.
 */
async function addFeelieWizard(projectRoot: string, filePath?: string): Promise<void> {
  if (!filePath) {
    const picked = await vscode.window.showOpenDialog({
      defaultUri: vscode.Uri.file(projectRoot),
      canSelectMany: false,
      openLabel: 'Add Feelie',
      filters: { 'PDF files': ['pdf'], 'All files': ['*'] }
    });
    if (!picked || picked.length === 0) {
      return;
    }
    filePath = picked[0].fsPath;
  }

  const dialogJsonPath = path.join(projectRoot, 'dialog.json');
  const feeliePath = toDialogJsonPath(projectRoot, filePath);

  const name = await vscode.window.showInputBox({
    prompt: 'Feelie display name (the link text on the exported page)',
    value: path.basename(filePath, path.extname(filePath)),
    validateInput: (value) => (value.trim() === '' ? 'Enter a name.' : undefined)
  });
  if (!name) {
    return;
  }

  const feelie: FeelieConfig = { path: feeliePath, name: name.trim() };
  addFeelie(dialogJsonPath, feelie);
  vscode.window.showInformationMessage(`Added feelie "${feelie.name}".`);
}

/**
 * "Remove Feelie..." - picks one of dialog.json's configured feelies via QuickPick and removes
 * it after confirmation. removeFeelie itself throws if the picked path somehow isn't found (it
 * always will be, since the QuickPick is built from the same project.feelies list).
 */
async function removeFeelieWizard(projectRoot: string): Promise<void> {
  const dialogJsonPath = path.join(projectRoot, 'dialog.json');
  const project = readProject(projectRoot);
  const feelies = project.feelies ?? [];
  if (feelies.length === 0) {
    vscode.window.showInformationMessage('This project has no feelies configured.');
    return;
  }

  const picked = await vscode.window.showQuickPick(
    feelies.map((feelie) => ({ label: feelie.name, description: feelie.path, feelie })),
    { placeHolder: 'Remove which feelie?' }
  );
  if (!picked) {
    return;
  }

  const choice = await vscode.window.showQuickPick(['Remove', 'Cancel'], {
    placeHolder: `Remove feelie "${picked.feelie.name}"?`
  });
  if (choice !== 'Remove') {
    return;
  }

  removeFeelie(dialogJsonPath, picked.feelie.path);
  vscode.window.showInformationMessage(`Removed feelie "${picked.feelie.name}".`);
}

function revealFileLabel(): string {
  return process.platform === 'darwin' ? 'Reveal in Finder' : 'Reveal in Explorer';
}

/**
 * "Export Dialog Project..." - picks one of dialog.json's named export configurations and runs
 * dialogc against it (see dialog-export.ts's runDialogcExport). Directs to "Configure Exports..."
 * first if none are defined yet, rather than guessing at one.
 */
async function exportDialogProject(projectRoot: string): Promise<void> {
  const project = readProject(projectRoot);
  if (project.exports.length === 0) {
    const choice = await vscode.window.showErrorMessage(
      'No export configurations defined yet - use "Configure Exports..." first.',
      'Configure Exports...'
    );
    if (choice === 'Configure Exports...') {
      await configureExports(projectRoot);
    }
    return;
  }

  const picked = await vscode.window.showQuickPick(
    project.exports.map((config) => ({
      label: config.name,
      description: `${config.format}${config.includeDebug ? ', debug' : ''} → ${config.output}`,
      config
    })),
    { placeHolder: 'Which export configuration?' }
  );
  if (!picked) {
    return;
  }

  if (!(await isDialogcAvailable(project.binDir, bundledBinDir))) {
    throw new Error(
      'dialogc was not found on PATH, in binDir, or bundled with this extension. Install the Dialog toolchain or set "binDir" in dialog.json.'
    );
  }

  const dialogcPath = resolveCommandPath(project.binDir, 'dialogc', bundledBinDir);
  const result = await runDialogcExport(project, picked.config, dialogcPath);

  if (result.ok === true) {
    const choice = await vscode.window.showInformationMessage(
      `Exported "${picked.config.name}" to ${result.outputPath}.`,
      revealFileLabel()
    );
    if (choice === revealFileLabel()) {
      vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(result.outputPath));
    }
  } else {
    const location = result.filePath && result.line ? ` (${result.filePath}, line ${result.line})` : '';
    vscode.window.showErrorMessage(`Export failed${location}: ${result.message}`);
  }
}

/**
 * "Export Web Page..." - produces a downloadable web page (out/web/, plus a zip) with the
 * story's download link, an AAmachine in-browser player, and whichever of the two vendored
 * "how to play IF" PDFs still exist in the project (see dialog-web-export.ts's bundleWebExport
 * for the actual pipeline). Like "Export Dialog Project...", it picks one of dialog.json's named
 * export configurations - that configuration's own format/includeDebug/dialogcOptions become the
 * downloadable story file's build settings - and directs to "Configure Exports..." first if none
 * are defined yet.
 */
async function exportWebPage(projectRoot: string, assetsDir: string): Promise<void> {
  const project = readProject(projectRoot);
  if (project.exports.length === 0) {
    const choice = await vscode.window.showErrorMessage(
      'No export configurations defined yet - use "Configure Exports..." first.',
      'Configure Exports...'
    );
    if (choice === 'Configure Exports...') {
      await configureExports(projectRoot);
    }
    return;
  }

  const picked = await vscode.window.showQuickPick(
    project.exports.map((config) => ({
      label: config.name,
      description: `${config.format}${config.includeDebug ? ', debug' : ''}`,
      config
    })),
    { placeHolder: 'Which export configuration builds the downloadable story file?' }
  );
  if (!picked) {
    return;
  }

  const [dialogcOk, dgdebugOk, aambundleOk] = await Promise.all([
    isDialogcAvailable(project.binDir, bundledBinDir),
    isDgdebugAvailable(project.binDir, bundledBinDir),
    isAambundleAvailable(project.binDir, bundledBinDir)
  ]);
  const missing = [
    !dialogcOk && 'dialogc',
    !dgdebugOk && 'dgdebug',
    !aambundleOk && 'aambundle'
  ].filter((name): name is string => Boolean(name));
  if (missing.length > 0) {
    throw new Error(
      `${missing.join(', ')} not found on PATH, in binDir, or bundled with this extension. Install the Dialog toolchain (and AAmachine, for aambundle) or set "binDir" in dialog.json.`
    );
  }

  const paths: WebExportPaths = {
    dialogcPath: resolveCommandPath(project.binDir, 'dialogc', bundledBinDir),
    aambundlePath: resolveCommandPath(project.binDir, 'aambundle', bundledBinDir),
    binDir: project.binDir,
    bundledBinDir
  };

  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Exporting "${project.name}" as a web page...` },
    () => bundleWebExport(project, picked.config, paths, assetsDir)
  );

  if (result.ok === true) {
    const choice = await vscode.window.showInformationMessage(
      `Exported "${project.name}" to ${result.zipPath}.`,
      revealFileLabel()
    );
    if (choice === revealFileLabel()) {
      vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(result.zipPath));
    }
  } else {
    vscode.window.showErrorMessage(`Web page export failed (${result.step}): ${result.message}`);
  }
}

/**
 * If a session is already running, asks the user whether to stop it before continuing.
 * Returns true when it's safe to proceed (nothing was running, or the user confirmed and it's
 * now stopped); false if the user declined, meaning the caller should abort.
 */
async function confirmStopIfRunning(): Promise<boolean> {
  if (!activeSession) {
    return true;
  }

  const choice = await vscode.window.showWarningMessage(
    `A skein session ("${activeSessionId}.skein") is already running. Stopping it discards any unsaved changes - save first if you want to keep them. Stop and continue?`,
    { modal: true },
    'Stop and Continue'
  );
  if (choice !== 'Stop and Continue') {
    return false;
  }

  await stopActiveSession();
  return true;
}

/**
 * Never persists - matches dialog-tool's own model, where stopping/replacing a session doesn't
 * imply the user wanted to save it. saveActiveSession is the only path that writes to the
 * .skein file; call it explicitly first if the in-memory tree should survive this stop.
 */
async function stopActiveSession(): Promise<void> {
  if (!activeSession) {
    return;
  }

  activeSession.offChange(clearCompileErrorDiagnostics);
  await activeSession.stop();
  activeSession = undefined;
  activeSessionId = undefined;
  activeProjectRoot = undefined;
  skeinService?.setActiveSession(undefined, undefined);
  refreshStatusBar();
  refreshSkeinPanel();
}

function setActiveSession(session: SkeinSession, sessionId: string, projectRoot: string): void {
  activeSession = session;
  activeSessionId = sessionId;
  activeProjectRoot = projectRoot;
  skeinService?.setActiveSession(session, sessionId, saveActiveSession);
  session.onChange(clearCompileErrorDiagnostics);
  refreshStatusBar();
  ensureSkeinPanel();
  refreshSkeinPanel();
}

/**
 * Runs a session action that might hit a DialogCompileError - session.start()/replayAll() are
 * the only session calls extension.ts makes directly rather than through service.ts's own action
 * handlers (see service.ts's reportIfCompileError for the same reaction wired up there). Reports
 * the error and returns false when that happened, so the caller can bail out of whatever setup
 * was still pending without also getting withErrorHandling's generic error toast; true otherwise.
 */
async function runSessionStep(action: () => Promise<void>): Promise<boolean> {
  try {
    await action();
    return true;
  } catch (error) {
    if (error instanceof DialogCompileError) {
      await handleCompileError(error);
      return false;
    }
    throw error;
  }
}

/**
 * Reacts to a DialogCompileError (a fresh dgdebug launch aborted while re-parsing the project's
 * source - see session.ts's throw sites) by opening the offending file and annotating the error
 * onto it as a real editor diagnostic - squiggly underline plus a Problems-panel entry - rather
 * than dialog-tool's old modal dialog. error.filePath is already absolute (project.ts's
 * expandSources only ever hands dgdebug absolute paths), but a relative fallback is kept here in
 * case a future dgdebug/dialogc version ever reports one differently.
 */
async function handleCompileError(error: DialogCompileError): Promise<void> {
  vscode.window.showErrorMessage(`Dialog compile error: ${error.message}`);

  if (!error.filePath) {
    compileErrorDiagnostics.clear();
    return;
  }

  const fullPath = path.isAbsolute(error.filePath)
    ? error.filePath
    : path.join(activeProjectRoot ?? '', error.filePath);

  try {
    const document = await vscode.workspace.openTextDocument(fullPath);
    const editor = await vscode.window.showTextDocument(document, { preview: false });
    const lineIndex = Math.min(Math.max(0, (error.line ?? 1) - 1), document.lineCount - 1);
    const range = document.lineAt(lineIndex).range;

    editor.selection = new vscode.Selection(range.start, range.start);
    editor.revealRange(range, vscode.TextEditorRevealType.InCenter);

    const diagnostic = new vscode.Diagnostic(range, error.message, vscode.DiagnosticSeverity.Error);
    diagnostic.source = 'dialog';
    compileErrorDiagnostics.set(document.uri, [diagnostic]);
  } catch (openError) {
    console.error('Failed to open compile-error source location:', openError);
    compileErrorDiagnostics.clear();
  }
}

/**
 * Creates the skein webview panel if it doesn't exist yet, or reveals it if it does - shared by
 * the explicit "Open Skein" command and by setActiveSession, so starting/loading a session always
 * shows its panel rather than requiring a separate "Open Skein" afterwards.
 */
function ensureSkeinPanel(): vscode.WebviewPanel {
  // A custom-editor tab belongs to one specific file, so it can only be reused for that file's own
  // session. If a different session is starting, fall through and replace it with a plain panel
  // (adoptSkeinPanel disposes the old tab) rather than retitling a tab that VS Code ties to
  // another document.
  const reusable =
    skeinPanel && (skeinPanelFile === undefined || activeSessionId === undefined || activeSessionId === skeinPanelFile);
  if (skeinPanel && reusable) {
    // A custom editor is revealed in whatever column the user put it in; only a plain panel is
    // pushed Beside.
    skeinPanel.reveal(skeinPanelFile === undefined ? vscode.ViewColumn.Beside : undefined);
    return skeinPanel;
  }

  const panel = vscode.window.createWebviewPanel(
    'dialogIdeSkein',
    panelTitle(currentSessionDisplay()),
    vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true }
  );
  adoptSkeinPanel(panel, undefined);
  return panel;
}

/**
 * Makes `panel` the one Skein panel: renders it, and closing it stops the session (discarding
 * unsaved changes, see stopActiveSession). Shared by ensureSkeinPanel (a plain panel, boundFile
 * undefined) and SkeinEditorProvider (a custom-editor tab for `boundFile`). Any previous panel is
 * disposed - its own onDidDispose handler is a no-op once it's no longer skeinPanel, so replacing a
 * panel never stops the session that's about to run in the new one.
 */
function adoptSkeinPanel(panel: vscode.WebviewPanel, boundFile: string | undefined): void {
  const previous = skeinPanel;
  skeinPanel = panel;
  skeinPanelFile = boundFile;

  panel.webview.html = getWebviewHtml(currentSessionDisplay());
  panel.onDidDispose(() => {
    if (skeinPanel !== panel) {
      return;
    }
    skeinPanel = undefined;
    skeinPanelFile = undefined;
    stopActiveSession().catch((error) => {
      vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    });
  });

  if (previous && previous !== panel) {
    previous.dispose();
  }
}

/**
 * "Open With... > Dialog IDE Skein" on a .skein file (package.json's contributes.customEditors,
 * priority "option" - the plain text editor stays the default for double-click, see #17). The
 * editor tab VS Code hands us becomes the Skein panel for that file's session, in place of the
 * panel ensureSkeinPanel would otherwise create. Deliberately read-only in VS Code's terms: save,
 * dirty state and the close prompt still work exactly as for a plain panel (explicit Save in the
 * navbar/command, closing discards) - see #4 for moving those into the custom editor model.
 * The one-session-at-a-time rule is unchanged: opening another file asks to stop the running one.
 */
class SkeinEditorProvider implements vscode.CustomReadonlyEditorProvider {
  public openCustomDocument(uri: vscode.Uri): vscode.CustomDocument {
    return { uri, dispose: () => undefined };
  }

  public resolveCustomEditor(document: vscode.CustomDocument, webviewPanel: vscode.WebviewPanel): void {
    webviewPanel.webview.options = { enableScripts: true };
    // Not awaited: starting a session (compile + replay) can take a while, and VS Code shows the
    // tab as loading until this returns. The webview shows the "no session" page until the
    // session's own setActiveSession re-renders it.
    openSkeinInEditor(document.uri, webviewPanel).catch((error) => {
      vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    });
  }
}

async function openSkeinInEditor(uri: vscode.Uri, panel: vscode.WebviewPanel): Promise<void> {
  let sessionId: string;
  let projectRoot: string;
  try {
    projectRoot = resolveProjectRoot(getWorkspaceRoot());
    sessionId = sessionIdFromSkeinPath(projectRoot, uri.fsPath);
  } catch (error) {
    // Not a file this extension can run (outside the project root) - nothing to show in the tab.
    panel.dispose();
    throw error;
  }

  if (activeSession && activeSessionId === sessionId) {
    // Already running this very file (e.g. started by "Run Skein..." into a plain panel): the
    // editor tab just takes over as its panel.
    adoptSkeinPanel(panel, sessionId);
    return;
  }

  if (!(await confirmStopIfRunning())) {
    panel.dispose();
    return;
  }
  adoptSkeinPanel(panel, sessionId);
  await loadAndActivateSession(projectRoot, sessionId, 'Running');
}

function refreshStatusBar(): void {
  if (deactivating) {
    return;
  }
  if (activeSession && activeSessionId) {
    const tree = activeSession.getTree();
    statusBarItem.text = `$(debug-stop) Dialog Skein: ${activeSessionId}.skein (${tree.getEngine()})`;
    statusBarItem.tooltip = `Seed ${tree.getSeed()} - click to open the Skein panel`;
    statusBarItem.command = 'dialog-ide.openSkein';
  } else {
    statusBarItem.text = '$(play) Dialog Skein';
    statusBarItem.tooltip = 'No skein session running - click to run the default skein';
    statusBarItem.command = 'dialog-ide.runDefaultSkein';
  }
}

function refreshSkeinPanel(): void {
  if (deactivating || !skeinPanel) {
    return;
  }
  const display = currentSessionDisplay();
  // A custom-editor tab keeps VS Code's own title for its document (see skeinPanelFile).
  if (skeinPanelFile === undefined) {
    skeinPanel.title = panelTitle(display);
  }
  skeinPanel.webview.html = getWebviewHtml(display);
}

interface ActiveSessionDisplay {
  sessionId: string;
  engine: EngineType;
  seed: number;
}

function currentSessionDisplay(): ActiveSessionDisplay | undefined {
  if (!activeSession || !activeSessionId) {
    return undefined;
  }
  const tree = activeSession.getTree();
  return { sessionId: activeSessionId, engine: tree.getEngine(), seed: tree.getSeed() };
}

/** The panel's own editor-tab title - identifies which .skein file is open, same as any other tab. */
function panelTitle(active: ActiveSessionDisplay | undefined): string {
  return active ? `${active.sessionId}.skein` : 'Skein';
}

/**
 * Embeds the real (read-only, for now - see the Phase 1 plan) skein transcript via
 * <iframe src="http://localhost:PORT">, served by SkeinService and styled with dialog-tool's
 * own vendored Tailwind/DaisyUI CSS. The CSP's frame-src/connect-src allow only
 * http://localhost:* - the iframe's own document still needs "unsafe-inline" style for
 * whatever CSS it carries, but that's scoped to the iframe's origin, not this outer page.
 *
 * Which file is open lives in the panel's own tab title (panelTitle) now, not in an in-page
 * heading or engine/seed line - so the iframe is the entire page, sized to fill it exactly
 * rather than capped at a fraction of the viewport. Session/engine/seed identity and the
 * "no session running" guidance both already render inside the iframe itself (render.ts's
 * navbar, service.ts's NO_ACTIVE_SESSION_FRAGMENT), so nothing is lost by not duplicating
 * either one out here.
 */
/**
 * The Skein panel's own webview shell - a thin wrapper whose only real content is an iframe
 * pointed at SkeinService's local HTTP server (see the module-level doc comment on the
 * iframe-into-a-local-HTTP-service architecture). VS Code's webview-to-workbench keybinding
 * forwarding only instruments the *one* document it directly serves as `webview.html` - it has
 * no visibility into further content an extension nests inside via a plain `<iframe src="...">`,
 * so keydowns typed inside that nested iframe (where the real Skein UI - and its own keyboard
 * accelerators, media/js/main.js - actually lives) never reach it. The inline script below is
 * the workaround for the one case that matters enough to bother with (Cmd/Ctrl+Shift+A, the
 * Command Palette - see main.js's own comment on the relay): it re-dispatches a synthetic
 * keydown on *this* document when the nested iframe posts one up, which VS Code's bridge *can*
 * see, matching the `contributes.keybindings` entry in package.json scoped to
 * `activeWebviewPanelId == 'dialogIdeSkein'`.
 */
function getWebviewHtml(active: ActiveSessionDisplay | undefined): string {
  const serviceUrl = skeinService ? `http://localhost:${skeinService.getPort()}/?theme=${currentThemeName()}` : undefined;
  const body = serviceUrl
    ? `<iframe src="${serviceUrl}"></iframe>`
    : `<p>Skein service is not running.</p>`;
  const nonce = createNonce();

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-src http://localhost:*; child-src http://localhost:*;" />
  <title>${panelTitle(active)}</title>
  <style>
    html, body { height: 100%; margin: 0; }
    body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); }
    body:not(:has(iframe)) { padding: 1rem; }
    iframe { display: block; width: 100%; height: 100%; border: 0; }
  </style>
</head>
<body>
  ${body}
  <script nonce="${nonce}">
    window.addEventListener('message', (event) => {
      if (event.data?.type !== 'forward-keydown') return;
      const { key, code, metaKey, ctrlKey, shiftKey, altKey } = event.data;
      document.dispatchEvent(new KeyboardEvent('keydown', { key, code, metaKey, ctrlKey, shiftKey, altKey, bubbles: true, cancelable: true }));
    });
  </script>
</body>
</html>`;
}

/**
 * Resolves this extension's own vendored TextMate grammar to a plain file path, handed down to
 * SkeinService/syntax.ts for the trace panel's hover-preview snippet coloring (see syntax.ts's
 * own doc comment for why this needs the vscode API - and therefore has to happen here, not in
 * the vscode-agnostic skein/ layer - while the actual tokenizing doesn't). The grammar (and
 * language-configuration.json, contributing `.dg` editor highlighting/folding/indentation
 * generally, not just this one preview) is vendored under syntaxes/ - see THIRD_PARTY_LICENSES.md
 * - rather than pulled from the separate sideburns3000.dialog-language-support extension this
 * used to declare as an extensionDependencies entry.
 */
function resolveDialogGrammarPath(context: vscode.ExtensionContext): string {
  return path.join(context.extensionPath, 'syntaxes', 'dialog.tmLanguage.json');
}

const SIDEBURNS_EXTENSION_ID = 'sideburns3000.dialog-language-support';
const SIDEBURNS_WARNING_SHOWN_KEY = 'dialog-ide.sideburnsConflictWarningShown';

/**
 * One-time nudge for anyone who separately still has the old dialog-language-support extension
 * installed (this extension no longer pulls it in as an extensionDependencies entry, but VS Code
 * doesn't uninstall a dependency just because a later version stops declaring it - see
 * THIRD_PARTY_LICENSES.md). Both extensions now contribute a `dialog` language id and a
 * `source.dg` grammar; VS Code has no documented precedence rule for two extensions registering
 * the same grammar scopeName, so the practical effect is inconsistent/flickering highlighting,
 * plus a redundant "Compile to..." context menu from the old extension. There's no API for one
 * extension to disable/uninstall another, so this can only point the user at the Extensions view
 * and let them do it - shown once per install (tracked in globalState) rather than every reload.
 */
function warnAboutConflictingLanguageExtension(context: vscode.ExtensionContext): void {
  if (context.globalState.get<boolean>(SIDEBURNS_WARNING_SHOWN_KEY)) {
    return;
  }
  if (!vscode.extensions.getExtension(SIDEBURNS_EXTENSION_ID)) {
    return;
  }

  context.globalState.update(SIDEBURNS_WARNING_SHOWN_KEY, true);
  vscode.window
    .showWarningMessage(
      'Dialog IDE now provides its own .dg syntax highlighting, folding, and indentation. ' +
        'Having the separate "Dialog Language Support" extension installed too can cause ' +
        'inconsistent highlighting and a duplicate "Compile to..." menu - consider disabling or ' +
        'uninstalling it.',
      'Show Extension'
    )
    .then((choice) => {
      if (choice === 'Show Extension') {
        vscode.commands.executeCommand('workbench.extensions.search', `@id:${SIDEBURNS_EXTENSION_ID}`);
      }
    });
}

function createNonce(): string {
  return Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
}

/**
 * Opens (or focuses an already-open tab for) file at the given 1-indexed line - the trace
 * panel's click-to-source affordance (see media/js/trace.js's sk.trace.openSource, forwarded
 * here by TraceViewProvider's onDidReceiveMessage). file is relative to the active session's
 * project root, matching trace.ts's parseSource convention (the same convention dgdebug's own
 * trace output uses).
 */
async function openSourceAtLine(file: string, line: number): Promise<void> {
  if (!activeProjectRoot) {
    return;
  }
  const fullPath = path.isAbsolute(file) ? file : path.join(activeProjectRoot, file);
  const document = await vscode.workspace.openTextDocument(fullPath);
  const editor = await vscode.window.showTextDocument(document, { preview: false });
  const position = new vscode.Position(Math.max(0, line - 1), 0);
  editor.selection = new vscode.Selection(position, position);
  editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
}

/**
 * Provider for the native "Trace" panel-area view (package.json's viewsContainers.panel/views -
 * a real tab beside Terminal/Output/Debug Console, per the approved trace-mode design). Same
 * iframe-into-the-local-HTTP-service approach as the main skein WebviewPanel (getWebviewHtml
 * above), pointed at /trace instead of / - its wrapper script (getTraceWebviewHtml) handles two
 * kinds of postMessage from the nested iframe: {type:'openSource', file, line} - the trace page's
 * own click handler can't call vscode.window.showTextDocument directly (webview content has no
 * vscode API), so it's forwarded to the extension host via acquireVsCodeApi().postMessage - and
 * {type:'forward-keydown', ...} - the Command Palette relay, re-dispatched as a synthetic keydown
 * instead (see getWebviewHtml's own doc comment for why this is needed at all, and
 * package.json's `focusedView == 'dialogIdeTraceView'` keybinding this feeds).
 */
class TraceViewProvider implements vscode.WebviewViewProvider {
  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = getTraceWebviewHtml();
    traceWebviewView = webviewView;
    webviewView.onDidDispose(() => {
      traceWebviewView = undefined;
    });

    webviewView.webview.onDidReceiveMessage((message: unknown) => {
      const msg = message as { type?: string; file?: string; line?: number };
      if (msg?.type === 'openSource' && typeof msg.file === 'string' && typeof msg.line === 'number') {
        openSourceAtLine(msg.file, msg.line).catch((error) => {
          vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
        });
      }
    });
  }
}

/**
 * 'dark' also for the two high-contrast kinds, matching VS Code's own light/dark grouping of them
 * (HighContrast pairs with Dark, HighContrastLight with Light) - daisyUI only has the two themes
 * this project defines (see styles/input.css), not a separate high-contrast one.
 */
function currentThemeName(): 'light' | 'dark' {
  return vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Light ||
    vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.HighContrastLight
    ? 'light'
    : 'dark';
}

/**
 * Re-renders both webviews' outer html (see getWebviewHtml/getTraceWebviewHtml) so their iframes
 * re-navigate to GET /(/trace)?theme=<new> - see renderPage/renderTracePage's own doc comments for
 * why a real navigation, not a live SSE push, is how this project updates data-theme at all.
 * Reassigning .webview.html only affects this outer shell; SkeinService's own session state (the
 * thing a reload might otherwise seem to risk) lives server-side and is untouched by it.
 */
function refreshWebviewThemes(): void {
  if (skeinPanel) {
    skeinPanel.webview.html = getWebviewHtml(currentSessionDisplay());
  }
  if (traceWebviewView) {
    traceWebviewView.webview.html = getTraceWebviewHtml();
  }
}

function getTraceWebviewHtml(): string {
  const serviceUrl = skeinService ? `http://localhost:${skeinService.getPort()}/trace?theme=${currentThemeName()}` : undefined;
  const body = serviceUrl ? `<iframe src="${serviceUrl}"></iframe>` : `<p>Skein service is not running.</p>`;
  const nonce = createNonce();

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-src http://localhost:*; child-src http://localhost:*;" />
  <title>Trace</title>
  <style>
    html, body { height: 100%; margin: 0; }
    body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); }
    body:not(:has(iframe)) { padding: 1rem; }
    iframe { display: block; width: 100%; height: 100%; border: 0; }
  </style>
</head>
<body>
  ${body}
  <script nonce="${nonce}">
    const vscodeApi = acquireVsCodeApi();
    window.addEventListener('message', (event) => {
      if (event.data?.type === 'forward-keydown') {
        const { key, code, metaKey, ctrlKey, shiftKey, altKey } = event.data;
        document.dispatchEvent(new KeyboardEvent('keydown', { key, code, metaKey, ctrlKey, shiftKey, altKey, bubbles: true, cancelable: true }));
        return;
      }
      vscodeApi.postMessage(event.data);
    });
  </script>
</body>
</html>`;
}
