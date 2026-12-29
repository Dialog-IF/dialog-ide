/**
 * VS Code extension entry point.
 * Owns the SkeinService lifecycle, the Skein custom editor, and the run-configuration commands that
 * start/stop a SkeinSession against a Dialog project (see session-runner.ts for the pure logic
 * behind those commands).
 */

import { promises as fsp } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  deserializeTree,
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
  serializeTree,
  SkeinService,
  SkeinSession,
  SkeinTree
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
  pickCurrentSkein,
  skeinStatusBar,
  sessionIdFromSkeinPath,
  parseSeed,
  randomSeed,
  resolveProjectRoot,
  sessionConfigFromTree,
  toSessionId
} from './session-runner';

const EXPORT_FORMATS: ReadonlyArray<ExportConfig['format']> = ['zblorb', 'z8', 'aa'];

// What every skein's own SkeinService is created with (see startSkeinService) - fixed in activate().
let skeinServiceOptions: { mediaRoot: string; grammarPath: string } | undefined;
const SKEIN_EDITOR_VIEW_TYPE = 'dialog-ide.skeinEditor';
let skeinEditorProvider: SkeinEditorProvider;
// Every open Skein editor tab, by session id (file name without ".skein"). Each one with a running
// session (see runningSkeins below) shows that session's own web service; a tab without one (still
// starting, or the start failed) shows a placeholder.
const skeinEditors = new Map<string, { document: SkeinDocument; panel: vscode.WebviewPanel }>();
// Held only so onDidChangeActiveColorTheme can re-render this webview's html (see
// refreshWebviewThemes) - resolveWebviewView otherwise never needs to be reached again after the
// view is first created, unlike skein editor tabs (skeinEditors above, already held for reveal/dispose).
let traceWebviewView: vscode.WebviewView | undefined;
// Whose service the Trace panel's iframe currently points at (the "current" skein's, see
// currentSkein) - compared against that so the panel is only re-pointed when it actually changed.
let traceViewService: SkeinService | undefined;
let statusBarItem: vscode.StatusBarItem;

/**
 * One running skein: its interpreter session, its own web service (so its own port - each tab's
 * iframe points at its own service, and several skeins can run at once), and the bookkeeping VS
 * Code's dirty/save/reload handling needs for that file.
 */
interface RunningSkein {
  sessionId: string;
  projectRoot: string;
  session: SkeinSession;
  service: SkeinService;
  // The session's serialized tree as of the last load/save (serializeTree's text, not the tree
  // itself) - "dirty" means serializeTree(current tree) differs from this. Comparing the file
  // format rather than tree identity deliberately ignores pure navigation (clicking around the nav
  // graph swaps in a new SkeinTree but changes nothing that's ever written to the .skein file), so
  // the editor tab only goes dirty - and only prompts on close - for edits that would actually be
  // saved. See noteSessionChanged.
  savedContent: string;
  // True once VS Code has been told (SkeinEditorProvider.markDirty) that this document is dirty -
  // VS Code can't be told it's clean again except by a real save/revert, so this resets in
  // saveSkeinDocument (including the no-op save noteSessionChanged runs after an undo back to the
  // saved state) and when the skein is stopped (the record goes away with it).
  dirtyNotified: boolean;
  // True while noteSessionChanged's "mark the tab clean" Save is running, so the change events it
  // can cause don't start another one.
  markCleanInFlight: boolean;
  // Set just before saveSkeinDocument writes the .skein file, so its own change doesn't re-trigger
  // handleSkeinFileChangedOnDisk's reload prompt - see saveSkeinDocument's comment.
  suppressReloadPromptUntil: number;
  // The session.onChange listener registered for this skein, kept so stopSkein can remove it.
  onChange: () => void;
}

// Every running skein by session id, in the order they were started.
const runningSkeins = new Map<string, RunningSkein>();
// Session ids whose process is being started right now - their tab shows "Starting skein..."
// rather than the "not running" placeholder.
const startingSkeins = new Set<string>();
// Skein tabs by how recently they were active, most recent first. The "current" skein - what the
// Trace panel follows, and what Open/Stop/Save Skein and the status bar act on - is the first one
// of these that is running (see currentSkein).
const skeinMru: string[] = [];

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

/**
 * Releases up to 0.6.x were published as `hlship.dialog-ide`; this extension is now
 * `dialog-if.dialog-vsc`, a different Marketplace identity, so VS Code treats it as a separate
 * extension and doesn't replace the old one. The two contribute the very same commands, custom
 * editor, languages and views, so running both fails on duplicate registrations (whichever
 * activates second throws partway through activate()). Rather than half-activate, say so and stay
 * inactive until the old one is uninstalled. (The Marketplace deprecation's "Migrate" button does
 * exactly that uninstall-and-install for most users - this is the manual-install case.)
 */
const PREVIOUS_EXTENSION_ID = 'hlship.dialog-ide';

function refuseToRunAlongsidePreviousExtension(): boolean {
  if (!vscode.extensions.getExtension(PREVIOUS_EXTENSION_ID)) {
    return false;
  }
  // Not awaited: the message stays up until dismissed, and activate() must return promptly.
  vscode.window
    .showErrorMessage(
      `Dialog IDE has moved to a new publisher (dialog-if.dialog-vsc), and the old "${PREVIOUS_EXTENSION_ID}" extension is still installed. ` +
        'The two conflict, so this one stays inactive until you uninstall the old one, then reload the window.',
      'Show Old Extension'
    )
    .then((choice) => {
      if (choice === 'Show Old Extension') {
        vscode.commands.executeCommand('workbench.extensions.search', `@id:${PREVIOUS_EXTENSION_ID}`);
      }
    });
  return true;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  if (refuseToRunAlongsidePreviousExtension()) {
    return;
  }

  bundledBinDir = resolveBundledBinDir(context.extensionPath);
  bundledLibraryDir = resolveBundledLibraryDir(context.extensionPath);
  patchSourcePath = path.join(context.extensionPath, 'resources', 'dfrotz-skein-patch.dg');

  compileErrorDiagnostics = vscode.languages.createDiagnosticCollection('dialog-compile-error');
  context.subscriptions.push(compileErrorDiagnostics);

  // Each running skein gets its own SkeinService (see startSkeinService); nothing is served until
  // one starts.
  skeinServiceOptions = {
    mediaRoot: path.join(context.extensionPath, 'media'),
    grammarPath: resolveDialogGrammarPath(context)
  };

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

  // A .dg source file or dialog.json changing on disk means every running session's live dgdebug
  // process may now be running against stale sources - mark them so runCommand forces a restart
  // before its next command (see SkeinSession.markSourcesChanged's doc comment). Reads
  // runningSkeins at call time, not capture time, so this is a no-op whenever nothing is running.
  context.subscriptions.push(
    workspaceWatcher.onDidChangeFiles((event) => {
      markAllSourcesChanged();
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
      markAllSourcesChanged();
      sourceDecorationProvider.refresh(workspaceWatcher.listFiles());
      warnIfDuplicateSources(getWorkspaceRoot()).catch((error) => {
        console.error('Failed to check dialog.json for duplicate sources:', error);
      });
    })
  );

  // Prompts to reload a running skein's .skein file if it changes on disk outside Dialog IDE
  // (e.g. hand-edited, or written by another tool/instance) - see handleSkeinFileChangedOnDisk.
  const workspaceRoot = getWorkspaceRoot();
  if (workspaceRoot) {
    const skeinFileWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(workspaceRoot, '**/*.skein')
    );
    context.subscriptions.push(skeinFileWatcher, skeinFileWatcher.onDidChange(handleSkeinFileChangedOnDisk));
  }

  skeinEditorProvider = new SkeinEditorProvider();
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(SKEIN_EDITOR_VIEW_TYPE, skeinEditorProvider, {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: false
    }),
    vscode.commands.registerCommand('dialog-ide.openSkein', withErrorHandling(openSkeinCommand)),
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
    vscode.commands.registerCommand('dialog-ide.saveSkein', withErrorHandling(saveCurrentSkein)),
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
  await Promise.all([...runningSkeins.keys()].map((sessionId) => stopSkein(sessionId)));
}

function markAllSourcesChanged(): void {
  for (const running of runningSkeins.values()) {
    running.session.markSourcesChanged();
  }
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

/**
 * Every way of running a skein ends up here: the file opens in its Skein editor tab (see
 * SkeinEditorProvider), whose resolveCustomEditor starts the session. If that file's tab is already
 * open it's just brought forward - and its session started if it isn't running (e.g. the first
 * attempt hit a compile error, which leaves the tab open with no session).
 */
async function runLoadedSession(projectRoot: string, sessionId: string): Promise<void> {
  const editor = skeinEditors.get(sessionId);
  if (editor && runningSkeins.has(sessionId)) {
    await focusSkeinEditor(projectRoot, sessionId);
    return;
  }
  if (editor) {
    await focusSkeinEditor(projectRoot, sessionId);
    await startSkeinSession(editor.document);
    return;
  }
  await openSkeinEditor(projectRoot, sessionId);
}

function skeinFileUri(projectRoot: string, sessionId: string): vscode.Uri {
  return vscode.Uri.file(path.join(projectRoot, `${sessionId}.skein`));
}

/**
 * Opens (or, if it's already open, reveals) the file's Skein editor tab - beside the current
 * editor by default, so a .dg file and its skein can be side by side. Awaits the tab actually
 * being shown, which callers that go on to run an editor command (save, close) depend on.
 */
async function openSkeinEditor(
  projectRoot: string,
  sessionId: string,
  column: vscode.ViewColumn = vscode.ViewColumn.Beside
): Promise<void> {
  await vscode.commands.executeCommand(
    'vscode.openWith',
    skeinFileUri(projectRoot, sessionId),
    SKEIN_EDITOR_VIEW_TYPE,
    { viewColumn: column, preserveFocus: false }
  );
}

/** Brings a session's tab to the front *in whatever column it's already in*, making it the active editor. */
async function focusSkeinEditor(projectRoot: string, sessionId: string): Promise<void> {
  const column = skeinEditors.get(sessionId)?.panel.viewColumn;
  await openSkeinEditor(projectRoot, sessionId, column ?? vscode.ViewColumn.Active);
}

/** "Open Skein" / the status bar item - shows the current skein's tab (see currentSkein). */
async function openSkeinCommand(): Promise<void> {
  const current = currentSkein();
  if (!current) {
    vscode.window.showInformationMessage('No skein session is running - use "Run Skein..." to start one.');
    return;
  }
  await focusSkeinEditor(current.projectRoot, current.sessionId);
}

/**
 * Starts `document`'s session in its already-open editor tab (the tab is what makes a skein "open";
 * the process is started here). Resolves quietly if it's already running, e.g. "New Skein..."
 * started it before opening the tab. Other running skeins are left alone - any number can run at
 * once.
 */
async function startSkeinSession(document: SkeinDocument): Promise<void> {
  const projectRoot = resolveProjectRoot(getWorkspaceRoot());
  const sessionId = document.sessionId;
  if (runningSkeins.has(sessionId)) {
    noteSessionChanged(sessionId);
    return;
  }
  if (startingSkeins.has(sessionId)) {
    return;
  }

  await loadAndActivateSession(projectRoot, sessionId, 'Running', document.restoredTree);
  document.restoredTree = undefined;
}

/**
 * Creates and starts the web service for one skein, on its own port. Its trace requests make this
 * skein the current one, so the Trace panel shows what was just traced.
 */
async function startSkeinService(sessionId: string): Promise<SkeinService> {
  if (!skeinServiceOptions) {
    throw new Error('Dialog IDE has not finished activating yet.');
  }
  const service = new SkeinService({
    port: 0,
    host: 'localhost',
    mediaRoot: skeinServiceOptions.mediaRoot,
    grammarPath: skeinServiceOptions.grammarPath,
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
      noteSkeinTabActive(sessionId);
      vscode.commands.executeCommand('dialogIdeTraceView.focus').then(undefined, (error) => {
        console.error('Failed to reveal the Trace view:', error);
      });
    }
  });
  await service.start();
  return service;
}

/**
 * Shared by startSkeinSession, revertSkeinDocument and reloadSkeinFromDisk - loads a .skein file,
 * starts a process (and a web service) against it, and registers it as running. Callers are
 * responsible for stopping that skein's previous session, if any, before calling this.
 * `restoredTree` is a hot-exit backup's contents: the session starts from that instead of the
 * file (which is still what "unsaved" is measured against).
 */
async function loadAndActivateSession(
  projectRoot: string,
  sessionId: string,
  verb: string,
  restoredTree?: SkeinTree
): Promise<void> {
  startingSkeins.add(sessionId);
  refreshSkeinPanel(sessionId);
  try {
    const project = readProject(projectRoot);
    const manager = new PersistenceManager(projectRoot);
    const diskTree = await manager.loadSession(sessionId);
    const tree = restoredTree ?? diskTree;
    if (!(await isEngineAvailable(tree.getEngine(), project.binDir))) {
      throw new Error(engineUnavailableMessage(tree.getEngine()));
    }

    const service = await startSkeinService(sessionId);
    let registered = false;
    try {
      const session = SkeinSession.createLoaded(
        tree,
        sessionConfigFromTree(tree, projectRoot, bundledBinDir, patchSourcePath),
        service
      );
      if (!(await runSessionStep(() => session.start()))) {
        return;
      }
      // The tab can be closed while the process was starting (or while a revert was reloading it):
      // there'd be nothing left to show it in, and no dispose event still to come to stop it.
      if (!skeinEditors.has(sessionId)) {
        await session.stop();
        return;
      }

      // Wire up the editor/status bar before replaying so the loaded transcript is on screen right
      // away, with the replay's progress notification and subsequent SSE updates layering on top of
      // an already-visible window - rather than leaving the user staring at nothing until the
      // replay finishes.
      registerRunningSkein(session, service, sessionId, projectRoot, serializeTree(diskTree));
      registered = true;
      vscode.window.showInformationMessage(`${verb} ${sessionId}.skein (${tree.getEngine()})`);

      // start() only ever validates knot 0's banner - the process otherwise sits at the root even
      // though the transcript immediately shows the loaded active spine, so without this the
      // process wouldn't actually catch up until the user manually clicked Replay All or typed a
      // command. This is a full replayAll (every leaf in the tree, not just the active spine) - a
      // fresh load is exactly when picking up .dg source edits across every explored branch
      // matters most, before the user has looked at any of them. Skip it entirely when the loaded
      // skein never went past the root - nothing to replay, and replayAll would otherwise force a
      // pointless extra process restart.
      const activeKnotId = session.getTree().getActiveKnotId();
      if (activeKnotId !== null && activeKnotId !== 0) {
        // A compile error here (the session is already running, just possibly stale/behind) is
        // left for the user to fix and retry via Replay All - not fatal to the session the way one
        // during start() is, so this deliberately doesn't tear anything down on failure.
        await runSessionStep(() => session.replayAll());
      }
    } finally {
      if (!registered) {
        await service.stop();
      }
    }
  } finally {
    startingSkeins.delete(sessionId);
    if (!runningSkeins.has(sessionId)) {
      // Nothing started (a compile error, a missing binary): replace "Starting skein..." with the
      // "not running" placeholder.
      refreshSkeinPanel(sessionId);
    }
  }
}

/**
 * Reacts to a running skein's .skein file changing on disk outside Dialog IDE (e.g. hand editing
 * labels/locks, or another tool/instance writing it) - reloads the tree fresh from disk,
 * discarding the in-memory session. Called only after the user confirms via
 * handleSkeinFileChangedOnDisk's prompt.
 */
async function reloadSkeinFromDisk(sessionId: string): Promise<void> {
  const running = runningSkeins.get(sessionId);
  if (!running) {
    return;
  }

  // VS Code only clears a dirty tab through its own revert, which lands in revertSkeinDocument
  // (the same reload); when nothing was ever reported dirty, reloading directly is enough.
  if (running.dirtyNotified) {
    await focusSkeinEditor(running.projectRoot, sessionId);
    await vscode.commands.executeCommand('workbench.action.files.revert');
    return;
  }

  await stopSkein(sessionId);
  await loadAndActivateSession(running.projectRoot, sessionId, 'Reloaded');
}

/**
 * Fires on every change to any *.skein file in the workspace; ignores everything except a running
 * skein's own file, and (via suppressReloadPromptUntil) the write saveSkeinDocument just made
 * itself.
 */
function handleSkeinFileChangedOnDisk(uri: vscode.Uri): void {
  const running = [...runningSkeins.values()].find(
    (skein) => uri.fsPath === path.join(skein.projectRoot, `${skein.sessionId}.skein`)
  );
  if (!running || Date.now() < running.suppressReloadPromptUntil) {
    return;
  }
  const sessionId = running.sessionId;

  vscode.window
    .showWarningMessage(
      `"${sessionId}.skein" was changed on disk outside Dialog IDE. Reload it? This discards any unsaved changes in the running session.`,
      { modal: true },
      'Reload'
    )
    .then((choice) => {
      if (choice === 'Reload') {
        reloadSkeinFromDisk(sessionId).catch((error) => {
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

  const service = await startSkeinService(sessionId);
  let registered = false;
  try {
    const session = SkeinSession.createNew(
      { engine: engineChoice.engine, seed, projectRoot, bundledBinDir, patchSourcePath },
      service
    );
    if (!(await runSessionStep(() => session.start()))) {
      return;
    }
    await manager.saveSession(session.getTree(), sessionId);

    registerRunningSkein(session, service, sessionId, projectRoot, serializeTree(session.getTree()));
    registered = true;
  } finally {
    if (!registered) {
      await service.stop();
    }
  }
  vscode.window.showInformationMessage(`Started ${sessionId}.skein (${engineChoice.engine}, seed ${seed})`);
  // The session is already running; the tab that opens here just attaches to it (startSkeinSession).
  await openSkeinEditor(projectRoot, sessionId);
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

/**
 * "Stop Skein" closes the current skein's tab (see currentSkein), which is how VS Code stops
 * anything: with unsaved changes it asks Save / Don't Save / Cancel (Cancel keeps the session
 * running), and once the tab is gone SkeinEditorProvider's dispose handler stops the session.
 */
async function stopSkeinCommand(): Promise<void> {
  const current = currentSkein();
  if (!current) {
    vscode.window.showInformationMessage('No skein session is running.');
    return;
  }
  await focusSkeinEditor(current.projectRoot, current.sessionId);
  await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
}

/** "Save Skein" from the Command Palette - saves the current skein (see currentSkein). */
async function saveCurrentSkein(): Promise<void> {
  const current = currentSkein();
  if (!current) {
    vscode.window.showInformationMessage('No skein session is running.');
    return;
  }
  await saveSkein(current.sessionId);
}

/**
 * Explicit save - writes a session's tree to its .skein file only when the user asks (or confirms
 * the close prompt); stopping a session never saves on its own, matching dialog-tool's model.
 * Reachable from the Command Palette and the webview's navbar Save button (service.ts's POST
 * /actions/save, via the onSave callback passed to that skein's service.setActiveSession).
 *
 * It saves by running VS Code's own Save on the session's tab (saveSkeinDocument does the writing),
 * because that's the only thing that clears the tab's unsaved-changes dot.
 */
async function saveSkein(sessionId: string): Promise<void> {
  const running = runningSkeins.get(sessionId);
  if (!running) {
    vscode.window.showInformationMessage('No skein session is running.');
    return;
  }
  await focusSkeinEditor(running.projectRoot, sessionId);
  await vscode.commands.executeCommand('workbench.action.files.save');
}

/**
 * Whether a running skein has changes that aren't in its .skein file - see
 * RunningSkein.savedContent. Serializes the whole tree, which is cheap next to the user actions
 * that trigger it.
 */
function isSkeinDirty(running: RunningSkein): boolean {
  return serializeTree(running.session.getTree()) !== running.savedContent;
}

/**
 * Called on every change to a running session (and when its tab attaches): keeps VS Code's idea
 * of whether the document is dirty in step with whether the session differs from the file.
 *
 * Going dirty is a content-change event. Going clean again - undoing back to the saved state - has
 * no event; VS Code only clears its dirty flag through a save or revert. So when the session is
 * back to exactly the saved content, run Save on the tab: saveSkeinDocument sees there's nothing to
 * write, skips the disk write entirely, and just lets VS Code mark the tab clean.
 */
function noteSessionChanged(sessionId: string): void {
  const running = runningSkeins.get(sessionId);
  const editor = skeinEditors.get(sessionId);
  if (!running || !editor) {
    return;
  }

  const dirty = isSkeinDirty(running);
  if (dirty && !running.dirtyNotified) {
    running.dirtyNotified = true;
    skeinEditorProvider.markDirty(editor.document);
  } else if (!dirty && running.dirtyNotified && !running.markCleanInFlight && editor.panel.active) {
    // Only when the user is actually in this tab (panel.active): the Save command acts on the
    // active editor, and flipping some other editor's dirty state would be worse than leaving
    // this one's dot until they come back and change something.
    running.markCleanInFlight = true;
    vscode.commands
      .executeCommand('workbench.action.files.save')
      .then(undefined, (error) => console.error(`Failed to mark ${sessionId}.skein clean:`, error))
      .then(() => {
        running.markCleanInFlight = false;
      });
  }
}

/**
 * Writes a running skein's tree to `destination` (its own .skein file for a plain save, or
 * another path for Save As...). Atomic via PersistenceManager, which also keeps VCS-friendly
 * output identical to the old explicit-save path.
 */
async function saveSkeinDocument(document: SkeinDocument, destination: vscode.Uri): Promise<void> {
  const running = runningSkeins.get(document.sessionId);
  if (!running) {
    throw new Error(`${document.sessionId}.skein has no running session to save - run it first.`);
  }
  const tree = running.session.getTree();
  const content = serializeTree(tree);

  if (destination.fsPath === document.uri.fsPath) {
    // Nothing differs from the file (e.g. the tab is only being marked clean after an undo - see
    // noteSessionChanged): don't rewrite it, just say it's saved.
    if (content !== running.savedContent) {
      // Our own write is about to trigger the .skein file watcher - suppress the "changed on disk"
      // reload prompt for a moment so it doesn't fire on a save the user just made themselves.
      running.suppressReloadPromptUntil = Date.now() + 2000;
      await new PersistenceManager(running.projectRoot).saveSession(tree, document.sessionId);
      running.savedContent = content;
    }
    running.dirtyNotified = false;
  } else {
    running.suppressReloadPromptUntil = Date.now() + 2000;
    await new PersistenceManager(path.dirname(destination.fsPath)).atomicWrite(destination.fsPath, content);
  }
}

/** "Revert File" (also used when reloading after an external change): drop in-memory edits, reload from disk. */
async function revertSkeinDocument(document: SkeinDocument): Promise<void> {
  // VS Code also reverts a dirty document when the user chooses "Don't Save" on close, a few
  // milliseconds before the tab's panel is disposed (and the session stopped). Reloading the session
  // for a tab that's about to vanish would be slow and show a spurious "Reverted" toast, so give a
  // closing tab a moment to disappear (it leaves skeinEditors synchronously) before reloading.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const running = runningSkeins.get(document.sessionId);
  if (!running) {
    return;
  }
  if (skeinEditors.get(document.sessionId)?.document !== document) {
    return;
  }
  await stopSkein(document.sessionId);
  await loadAndActivateSession(running.projectRoot, document.sessionId, 'Reverted');
}

/**
 * Hot-exit backup: VS Code asks for one when the window closes with the tab dirty, and hands the
 * backup's id back to openCustomDocument next launch. The backup is just the tree in .skein format.
 */
async function backupSkeinDocument(
  document: SkeinDocument,
  destination: vscode.Uri
): Promise<vscode.CustomDocumentBackup> {
  await fsp.mkdir(path.dirname(destination.fsPath), { recursive: true });
  const running = runningSkeins.get(document.sessionId);
  if (running) {
    await fsp.writeFile(destination.fsPath, serializeTree(running.session.getTree()));
  } else {
    await fsp.copyFile(document.uri.fsPath, destination.fsPath);
  }
  return {
    id: destination.toString(),
    delete: () => fsp.rm(destination.fsPath, { force: true })
  };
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
 * Stops a running skein: its session and its web service. Never persists - matches dialog-tool's
 * own model, where stopping a session doesn't imply the user wanted to save it. Saving is
 * saveSkeinDocument's job (Save, or the close prompt). Other running skeins are untouched.
 */
async function stopSkein(sessionId: string): Promise<void> {
  const running = runningSkeins.get(sessionId);
  if (!running) {
    return;
  }

  // Out of the map first, so a second stop (tab closed while a revert is reloading it) is a no-op.
  runningSkeins.delete(sessionId);
  running.session.offChange(clearCompileErrorDiagnostics);
  running.session.offChange(running.onChange);
  try {
    await running.session.stop();
  } finally {
    await running.service.stop();
    refreshCurrentSkeinUi();
    refreshSkeinPanel(sessionId);
  }
}

/**
 * Records a started session as running: wires its change notifications into the diagnostics/dirty
 * tracking, points its service at it, and refreshes everything that shows it (its tab, the status
 * bar, the Trace panel).
 */
function registerRunningSkein(
  session: SkeinSession,
  service: SkeinService,
  sessionId: string,
  projectRoot: string,
  savedContent: string
): void {
  const running: RunningSkein = {
    sessionId,
    projectRoot,
    session,
    service,
    savedContent,
    dirtyNotified: false,
    markCleanInFlight: false,
    suppressReloadPromptUntil: 0,
    onChange: () => noteSessionChanged(sessionId)
  };
  runningSkeins.set(sessionId, running);
  service.setActiveSession(session, sessionId, () => saveSkein(sessionId));
  session.onChange(clearCompileErrorDiagnostics);
  session.onChange(running.onChange);

  // A skein started from the tab the user is looking at is the current one; one started in the
  // background (e.g. a restored tab) queues up behind whatever they were already using.
  if (skeinEditors.get(sessionId)?.panel.active) {
    noteSkeinTabActive(sessionId);
  } else if (!skeinMru.includes(sessionId)) {
    skeinMru.push(sessionId);
  }
  refreshCurrentSkeinUi();
  refreshSkeinPanel(sessionId);
  // A tab that was already open for this file (the session was restored from a backup) may be
  // behind what's on disk already.
  noteSessionChanged(sessionId);
}

/**
 * The "current" skein: the most recently active skein tab that has a running session (see
 * skeinMru, pickCurrentSkein). The Trace panel follows it, and Open/Stop/Save Skein and the status
 * bar act on it.
 */
function currentSkein(): RunningSkein | undefined {
  const id = pickCurrentSkein(skeinMru, [...runningSkeins.keys()]);
  return id === undefined ? undefined : runningSkeins.get(id);
}

/** A skein tab became the active editor (or a trace was just requested in it) - it's now the most recent. */
function noteSkeinTabActive(sessionId: string): void {
  const index = skeinMru.indexOf(sessionId);
  if (index === 0) {
    return;
  }
  if (index > 0) {
    skeinMru.splice(index, 1);
  }
  skeinMru.unshift(sessionId);
  refreshCurrentSkeinUi();
}

/** Re-renders everything that depends on which skeins are running and which one is current. */
function refreshCurrentSkeinUi(): void {
  refreshStatusBar();
  if (traceWebviewView && traceViewService !== currentSkein()?.service) {
    setTraceViewHtml();
  }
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
    : path.join(getWorkspaceRoot() ?? '', error.filePath);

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
 * A .skein file open in a Skein editor tab. VS Code owns the tab (title, dirty dot, Save, the
 * Save / Don't Save / Cancel prompt on close, hot-exit backups); this class is only what it needs to
 * know about the file. The running session itself lives in this module's runningSkeins, keyed by
 * session id.
 */
class SkeinDocument implements vscode.CustomDocument {
  /** The tree from a hot-exit backup, to start this document's session from instead of the file. */
  public restoredTree: SkeinTree | undefined;

  constructor(
    public readonly uri: vscode.Uri,
    public readonly sessionId: string
  ) {}

  public dispose(): void {
    // Nothing to release: the session is stopped when the tab's panel is disposed (see
    // SkeinEditorProvider.resolveCustomEditor), which VS Code does before it disposes the document.
  }
}

/**
 * The Skein as a custom editor for `*.skein` files (package.json's contributes.customEditors,
 * priority "option": double-click still opens text, "Open With... > Dialog IDE Skein" opens this).
 * Every way of running a skein opens its file here, so a Skein tab behaves like any other editor:
 * a dirty dot once the session differs from the file, Cmd/Ctrl+S saves, and closing it with
 * unsaved changes asks Save / Don't Save / Cancel (Cancel keeps it open - #4). Closing the tab
 * stops the session.
 */
class SkeinEditorProvider implements vscode.CustomEditorProvider<SkeinDocument> {
  private readonly changeEmitter = new vscode.EventEmitter<vscode.CustomDocumentContentChangeEvent<SkeinDocument>>();
  public readonly onDidChangeCustomDocument = this.changeEmitter.event;

  /** Marks the document dirty - the only "content changed" signal VS Code has (it can't be un-dirtied except by save/revert). */
  public markDirty(document: SkeinDocument): void {
    this.changeEmitter.fire({ document });
  }

  public async openCustomDocument(
    uri: vscode.Uri,
    openContext: vscode.CustomDocumentOpenContext
  ): Promise<SkeinDocument> {
    // Throws for a .skein outside the project root, which VS Code reports as a failure to open -
    // better than an empty tab: PersistenceManager only ever reads <project root>/<id>.skein.
    const projectRoot = resolveProjectRoot(getWorkspaceRoot());
    const document = new SkeinDocument(uri, sessionIdFromSkeinPath(projectRoot, uri.fsPath));

    if (openContext.backupId) {
      try {
        const backup = await fsp.readFile(vscode.Uri.parse(openContext.backupId).fsPath, 'utf8');
        document.restoredTree = deserializeTree(backup);
      } catch (error) {
        console.error('Failed to read the skein hot-exit backup, opening the file as saved:', error);
      }
    }
    return document;
  }

  public resolveCustomEditor(document: SkeinDocument, panel: vscode.WebviewPanel): void {
    const sessionId = document.sessionId;
    panel.webview.options = { enableScripts: true };
    skeinEditors.set(sessionId, { document, panel });
    // Shows this file's own session if it's already running (e.g. "New Skein..." started it before
    // opening the tab), else a placeholder until startSkeinSession gets it going.
    panel.webview.html = getWebviewHtml(sessionId);

    // Whichever skein tab the user last looked at is the "current" one (see currentSkein).
    panel.onDidChangeViewState(() => {
      if (panel.active) {
        noteSkeinTabActive(sessionId);
      }
    });
    if (panel.active) {
      noteSkeinTabActive(sessionId);
    }

    panel.onDidDispose(() => {
      if (skeinEditors.get(sessionId)?.panel === panel) {
        skeinEditors.delete(sessionId);
      }
      const mruIndex = skeinMru.indexOf(sessionId);
      if (mruIndex >= 0) {
        skeinMru.splice(mruIndex, 1);
      }
      if (runningSkeins.has(sessionId)) {
        stopSkein(sessionId).catch((error) => {
          vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
        });
      } else {
        refreshCurrentSkeinUi();
      }
    });

    // Not awaited: starting a session (compile + replay) can take a while, and VS Code shows the
    // tab as loading until this returns.
    startSkeinSession(document).catch((error) => {
      vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    });
  }

  public saveCustomDocument(document: SkeinDocument): Thenable<void> {
    return saveSkeinDocument(document, document.uri);
  }

  public saveCustomDocumentAs(document: SkeinDocument, destination: vscode.Uri): Thenable<void> {
    return saveSkeinDocument(document, destination);
  }

  public revertCustomDocument(document: SkeinDocument): Thenable<void> {
    return revertSkeinDocument(document);
  }

  public backupCustomDocument(
    document: SkeinDocument,
    context: vscode.CustomDocumentBackupContext
  ): Thenable<vscode.CustomDocumentBackup> {
    return backupSkeinDocument(document, context.destination);
  }
}

function refreshStatusBar(): void {
  if (deactivating) {
    return;
  }
  const summaries = [...runningSkeins.values()].map((running) => {
    const tree = running.session.getTree();
    return { sessionId: running.sessionId, engine: tree.getEngine(), seed: tree.getSeed() };
  });
  const state = skeinStatusBar(summaries, currentSkein()?.sessionId);
  statusBarItem.text = state.text;
  statusBarItem.tooltip = state.tooltip;
  statusBarItem.command = state.command;
}

/**
 * Re-renders a Skein tab's outer html so its iframe (re)loads whatever it should now show - that
 * skein's own service if it's running, else a placeholder. Called when its session starts or stops.
 */
function refreshSkeinPanel(sessionId: string): void {
  if (deactivating) {
    return;
  }
  const editor = skeinEditors.get(sessionId);
  if (editor) {
    editor.panel.webview.html = getWebviewHtml(sessionId);
  }
}

/**
 * Embeds the real (read-only, for now - see the Phase 1 plan) skein transcript via
 * <iframe src="http://localhost:PORT">, served by SkeinService and styled with dialog-tool's
 * own vendored Tailwind/DaisyUI CSS. The CSP's frame-src/connect-src allow only
 * http://localhost:* - the iframe's own document still needs "unsafe-inline" style for
 * whatever CSS it carries, but that's scoped to the iframe's origin, not this outer page.
 *
 * Which file is open lives in the panel's own tab title now, not in an in-page heading or
 * engine/seed line - so the iframe is the entire page, sized to fill it exactly rather than capped
 * at a fraction of the viewport. Each running skein has its own service, so each tab's iframe
 * points at its own port; a tab with no running session shows a one-line placeholder instead.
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
 * `activeCustomEditorId == 'dialog-ide.skeinEditor'`.
 */
function getWebviewHtml(sessionId: string): string {
  const running = runningSkeins.get(sessionId);
  const body = running
    ? `<iframe src="http://localhost:${running.service.getPort()}/?theme=${currentThemeName()}"></iframe>`
    : startingSkeins.has(sessionId)
      ? `<p>Starting skein...</p>`
      : `<p>No skein session running.</p>`;
  const nonce = createNonce();

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-src http://localhost:*; child-src http://localhost:*;" />
  <title>${sessionId}.skein</title>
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
 * here by TraceViewProvider's onDidReceiveMessage). file is relative to the current skein's
 * project root, matching trace.ts's parseSource convention (the same convention dgdebug's own
 * trace output uses).
 */
async function openSourceAtLine(file: string, line: number): Promise<void> {
  const projectRoot = currentSkein()?.projectRoot;
  if (!projectRoot) {
    return;
  }
  const fullPath = path.isAbsolute(file) ? file : path.join(projectRoot, file);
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
    traceWebviewView = webviewView;
    setTraceViewHtml();
    webviewView.onDidDispose(() => {
      traceWebviewView = undefined;
      traceViewService = undefined;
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
  for (const sessionId of skeinEditors.keys()) {
    refreshSkeinPanel(sessionId);
  }
  setTraceViewHtml();
}

/**
 * (Re)points the Trace panel at the current skein's service - see currentSkein, and
 * refreshCurrentSkeinUi for when that changes. Always re-renders, so it also serves as the theme refresh.
 */
function setTraceViewHtml(): void {
  if (deactivating || !traceWebviewView) {
    return;
  }
  traceViewService = currentSkein()?.service;
  traceWebviewView.webview.html = getTraceWebviewHtml(traceViewService);
}

function getTraceWebviewHtml(service: SkeinService | undefined): string {
  const body = service
    ? `<iframe src="http://localhost:${service.getPort()}/trace?theme=${currentThemeName()}"></iframe>`
    : `<p>No skein session running.</p>`;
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
