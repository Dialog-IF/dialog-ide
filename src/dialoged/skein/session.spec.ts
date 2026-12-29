const mockStart = jest.fn();
const mockSendCommand = jest.fn();
const mockReadResponse = jest.fn();
const mockTerminate = jest.fn();
// Defaults to true (a healthy process) for every test that doesn't care about this - see the
// 'DialogCompileError' describe block below for the tests that override it to simulate dgdebug
// dying before a real banner ever arrives.
const mockIsProcessRunning = jest.fn();

/**
 * Per-construction-order mock overrides, for replayAll's parallel-leaf tests, which need several
 * independently-scripted "processes" alive at once rather than the one shared queue every other
 * (sequential, one-process-at-a-time) test relies on. Index 0 is whichever SkeinProcess is
 * constructed first, and so on - see fakeProcessInstance's own doc comment for how a test lines
 * an override up with a specific leaf. A construction with no override just gets the shared
 * mock* functions above, exactly like every non-parallel test already expects.
 */
let processInstanceOverrides: Partial<{
  start: jest.Mock;
  sendCommand: jest.Mock;
  readResponse: jest.Mock;
  terminate: jest.Mock;
  isProcessRunning: jest.Mock;
}>[] = [];
let processConstructionCount = 0;

jest.mock('./process', () => ({
  SkeinProcess: jest.fn().mockImplementation(() => {
    const override = processInstanceOverrides[processConstructionCount++] ?? {};
    return {
      start: override.start ?? mockStart,
      sendCommand: override.sendCommand ?? mockSendCommand,
      readResponse: override.readResponse ?? mockReadResponse,
      terminate: override.terminate ?? mockTerminate,
      isProcessRunning: override.isProcessRunning ?? mockIsProcessRunning
    };
  })
}));

// frotz-build.ts's buildFrotzGame does a real dialogc compile - mocked here like SkeinProcess
// above, so these tests stay fast/offline; frotz-build.spec.ts is the real (non-mocked) coverage
// for the compile step itself.
const mockBuildFrotzGame = jest.fn();
jest.mock('./frotz-build', () => ({
  buildFrotzGame: (...args: unknown[]) => mockBuildFrotzGame(...args)
}));

/**
 * A fully independent mock process instance - its own start/sendCommand/readResponse/terminate,
 * not the shared mock* functions - for scripting one of replayAll's concurrently-running leaves.
 * Push these onto processInstanceOverrides in the exact order SkeinProcess gets constructed:
 * session.start() (and, for replayTo/runCommand's catch-up, this.process's own restarts) always
 * claims the earliest slots, since those still run before replayAll spawns anything; then, within
 * mapWithConcurrency's first synchronous batch (up to REPLAY_ALL_CONCURRENCY workers), each
 * worker calls `new SkeinProcess` as the very first thing it does, in items' own order - so for a
 * test tree small enough that every leaf starts in that first batch, replayAll's own construction
 * order matches SkeinTree.getLeafIds()'s ascending id order exactly.
 */
function fakeProcessInstance() {
  return {
    start: jest.fn().mockResolvedValue(undefined),
    sendCommand: jest.fn(),
    readResponse: jest.fn(),
    terminate: jest.fn().mockResolvedValue(undefined),
    isProcessRunning: jest.fn().mockReturnValue(true)
  };
}

import * as path from 'path';
import { SkeinSession, SessionConfig } from './session';
import { DialogCompileError } from './compile-error';
import { KnotLockedError, LabelConflictError, SkeinTree } from './tree';
import { ProgressHost } from './progress';
import { SkeinProcess } from './process';

/**
 * A controllable ProgressHost double for replayAll's progress/cancellation tests - runs the task
 * synchronously (like noopProgressHost), but records every withProgress() call's options and
 * every progress.report() update, and exposes cancel() so a test can flip the token's
 * isCancellationRequested at whatever exact moment it needs (replayAll only reports progress
 * once per leaf, after that leaf is already done - too coarse to hang mid-replay cancellation
 * off of - so tests trigger it as a side effect of a mocked process call instead).
 */
function fakeProgressHost() {
  const withProgressCalls: { title: string; cancellable: boolean }[] = [];
  const reports: { message?: string; increment?: number }[] = [];
  let token = { isCancellationRequested: false };
  const host: ProgressHost = {
    async withProgress(options, task) {
      withProgressCalls.push(options);
      token = { isCancellationRequested: false };
      const progress = {
        report: (update: { message?: string; increment?: number }) => {
          reports.push(update);
        }
      };
      return task(progress, token);
    }
  };
  return { host, withProgressCalls, reports, cancel: () => { token.isCancellationRequested = true; } };
}

const BANNER_RESPONSE = { command: '', response: 'Welcome to the game.\n', promptType: 'line' as const };

async function startedSessionWith(tree: SkeinTree): Promise<SkeinSession> {
  mockReadResponse.mockResolvedValueOnce(BANNER_RESPONSE).mockResolvedValueOnce(dynamicResponse([]));
  const session = SkeinSession.createLoaded(tree, DGDEBUG_CONFIG);
  await session.start();
  // createLoaded sessions diff the live banner against knot 0's already-loaded response rather
  // than auto-blessing it (see session.ts) - every tree built via SkeinTree.newTree(...) here
  // still carries its synthetic placeholder text there, which never matches BANNER_RESPONSE, so
  // without this every single test using this helper would start with a spuriously 'error' root.
  // Resolve that here since it's not what these tests are about; the dedicated 'loaded session
  // root revalidation' tests below cover the real behavior directly.
  session.blessKnot(0);
  return session;
}

function dynamicResponse(flagLines: string[]) {
  return {
    command: '@dynamic',
    response: ['> @dynamic', 'GLOBAL FLAGS', ...flagLines, '', 'PER-OBJECT FLAGS', '', 'GLOBAL VARIABLES', '', 'PER-OBJECT VARIABLES', ''].join('\n'),
    promptType: 'line' as const
  };
}

// A real fixture project (see project.spec.ts) - session.start() actually reads dialog.json and
// expands its sources for real here, only the process I/O itself is mocked.
const DGSAMPLE_ROOT = path.join(__dirname, '__fixtures__', 'project', 'dgsample');
const DGDEBUG_CONFIG: SessionConfig = { engine: 'dgdebug', seed: 1, projectRoot: DGSAMPLE_ROOT };
const PATCH_SOURCE_PATH = '/ext/resources/dfrotz-skein-patch.dg';
const FROTZ_CONFIG: SessionConfig = { engine: 'frotz', seed: 1, projectRoot: DGSAMPLE_ROOT, patchSourcePath: PATCH_SOURCE_PATH };

describe('SkeinSession', () => {
  beforeEach(() => {
    mockStart.mockReset().mockResolvedValue(undefined);
    mockSendCommand.mockReset();
    mockReadResponse.mockReset();
    mockTerminate.mockReset().mockResolvedValue(undefined);
    mockIsProcessRunning.mockReset().mockReturnValue(true);
    mockBuildFrotzGame.mockReset().mockResolvedValue('/tmp/dialog-ide-skein/the-orb/frotz/the-orb.zblorb');
    processInstanceOverrides = [];
    processConstructionCount = 0;
  });

  describe('start', () => {
    it('reads the project, expands sources, and captures the interpreter\'s initial response', async () => {
      mockReadResponse.mockResolvedValueOnce(BANNER_RESPONSE).mockResolvedValueOnce(dynamicResponse([]));
      const session = SkeinSession.createNew(DGDEBUG_CONFIG);

      await session.start();

      // The banner itself, plus its own '@dynamic' capture (see session.ts's
      // launchProcessAndCaptureBanner) - a baseline for the first real command's diff.
      expect(mockReadResponse).toHaveBeenCalledTimes(2);
      expect(session.isRunningSession()).toBe(true);
    });

    it('replaces knot 0\'s placeholder text with the real, blessed startup banner', async () => {
      mockReadResponse.mockResolvedValueOnce(BANNER_RESPONSE).mockResolvedValueOnce(dynamicResponse([]));
      const session = SkeinSession.createNew(DGDEBUG_CONFIG);

      await session.start();

      const knot0 = session.getTree().getDerivedKnot(0)!;
      expect(knot0.response).toBe('Welcome to the game.\n');
      expect(knot0.unblessedResponse).toBeNull();
      expect(knot0.state).toBe('valid');
    });

    it('captures @dynamic for knot 0 itself - a baseline for the first real command\'s diff, not something ever shown for root itself', async () => {
      mockReadResponse.mockResolvedValueOnce(BANNER_RESPONSE).mockResolvedValueOnce(dynamicResponse(['  (game started) on']));
      const session = SkeinSession.createNew(DGDEBUG_CONFIG);

      await session.start();

      expect(mockSendCommand).toHaveBeenNthCalledWith(1, '@dynamic');
      expect(session.getTree().getDynamicState(0)!.flags.has('(game started)')).toBe(true);
    });

    it('emits a change event once the startup banner is captured', async () => {
      mockReadResponse.mockResolvedValueOnce(BANNER_RESPONSE).mockResolvedValueOnce(dynamicResponse([]));
      const session = SkeinSession.createNew(DGDEBUG_CONFIG);
      const onChange = jest.fn();
      session.onChange(onChange);

      await session.start();

      expect(onChange).toHaveBeenCalledTimes(1);
    });

    it('compiles a game via buildFrotzGame and starts against it, for frotz/frotz-release', async () => {
      mockReadResponse.mockResolvedValueOnce(BANNER_RESPONSE);
      const session = SkeinSession.createNew(FROTZ_CONFIG);

      await session.start();

      expect(mockBuildFrotzGame).toHaveBeenCalledTimes(1);
      const [buildConfig] = mockBuildFrotzGame.mock.calls[0];
      expect(buildConfig.engine).toBe('frotz');
      expect(buildConfig.patchSourcePath).toBe(PATCH_SOURCE_PATH);
      expect(buildConfig.project.rootDir).toBe(DGSAMPLE_ROOT);

      const mockCalls = (SkeinProcess as unknown as jest.Mock).mock.calls;
      const [processConfig] = mockCalls[mockCalls.length - 1];
      expect(processConfig.gamePath).toBe('/tmp/dialog-ide-skein/the-orb/frotz/the-orb.zblorb');
      expect(processConfig.sourceFiles).toBeUndefined();
      expect(session.isRunningSession()).toBe(true);
    });

    it('never captures @dynamic for frotz - not a dgdebug concept', async () => {
      mockReadResponse.mockResolvedValueOnce(BANNER_RESPONSE);
      const session = SkeinSession.createNew(FROTZ_CONFIG);

      await session.start();

      expect(mockSendCommand).not.toHaveBeenCalled();
    });

    it('throws a clear error if a frotz/frotz-release config is missing patchSourcePath - a caller bug, not a runtime condition', async () => {
      const session = SkeinSession.createNew({ engine: 'frotz', seed: 1, projectRoot: DGSAMPLE_ROOT });
      await expect(session.start()).rejects.toThrow('frotz requires patchSourcePath');
      expect(session.isRunningSession()).toBe(false);
    });

    it('propagates a DialogCompileError thrown by buildFrotzGame (a real dialogc compile failure)', async () => {
      mockBuildFrotzGame.mockReset().mockRejectedValue(new DialogCompileError('Error: src/orb.dg, line 3: bad rule.\n'));
      const session = SkeinSession.createNew(FROTZ_CONFIG);
      await expect(session.start()).rejects.toThrow(DialogCompileError);
      expect(session.isRunningSession()).toBe(false);
    });

    describe('DialogCompileError (dgdebug dies before a real banner arrives)', () => {
      // dgdebug re-parses every source file on each launch, so a dead pipe right after the first
      // readResponse() is the one moment a compile-time source error can surface - see
      // session.ts's launchProcessAndCaptureBanner. What actually comes through as "banner.response"
      // in that case is dgdebug's own tag-stripped error text, not a real startup banner.
      const ERROR_TEXT = 'Error: src/orb.dg, line 25: Unterminated rule expression.\n';

      it('throws DialogCompileError instead of treating the error text as the startup banner', async () => {
        mockReadResponse.mockResolvedValueOnce({ command: '', response: ERROR_TEXT, promptType: 'line' as const });
        mockIsProcessRunning.mockReturnValue(false);
        const session = SkeinSession.createNew(DGDEBUG_CONFIG);

        await expect(session.start()).rejects.toThrow(DialogCompileError);
        expect(session.isRunningSession()).toBe(false);
      });

      it('parses the file path and line number out of dgdebug\'s error text', async () => {
        mockReadResponse.mockResolvedValueOnce({ command: '', response: ERROR_TEXT, promptType: 'line' as const });
        mockIsProcessRunning.mockReturnValue(false);
        const session = SkeinSession.createNew(DGDEBUG_CONFIG);

        await expect(session.start()).rejects.toMatchObject({
          filePath: 'src/orb.dg',
          line: 25
        });
      });

      it('never blesses or otherwise mutates knot 0 with the error text', async () => {
        mockReadResponse.mockResolvedValueOnce({ command: '', response: ERROR_TEXT, promptType: 'line' as const });
        mockIsProcessRunning.mockReturnValue(false);
        const session = SkeinSession.createNew(DGDEBUG_CONFIG);

        await expect(session.start()).rejects.toThrow(DialogCompileError);

        // newTree's untouched synthetic placeholder, not the error text - launchProcessAndCaptureBanner
        // throws before ever calling updateKnotResponse/blessKnot.
        expect(session.getTree().getDerivedKnot(0)!.response).toBe('Welcome to the game. > ');
      });
    });

    describe('loaded session root revalidation', () => {
      // createLoaded's tree carries a real, previously-blessed knot 0 (loaded from a .skein
      // file) - unlike createNew's synthetic placeholder, that's genuine history the live
      // banner should be diffed against, not silently overwritten. Regression coverage for: a
      // manually-edited-and-reloaded .skein file's knot 0 changes never showing up as a change.
      it('flags knot 0 as changed when the live banner no longer matches the loaded response, instead of silently re-blessing it', async () => {
        mockReadResponse.mockResolvedValueOnce(BANNER_RESPONSE).mockResolvedValueOnce(dynamicResponse([]));
        const loaded = SkeinTree.newTree('dgdebug', 1).blessKnot(0); // no-op: newTree's root starts blessed
        const session = SkeinSession.createLoaded(loaded, DGDEBUG_CONFIG);

        await session.start();

        const knot0 = session.getTree().getDerivedKnot(0)!;
        expect(knot0.state).toBe('error');
        expect(knot0.response).toBe('Welcome to the game. > '); // the loaded text, untouched
        expect(knot0.unblessedResponse).toBe('Welcome to the game.\n'); // the live banner, pending
      });

      it('leaves knot 0 valid when the live banner matches the loaded response', async () => {
        mockReadResponse
          .mockResolvedValueOnce({ command: '', response: 'Welcome to the game. > ', promptType: 'line' as const })
          .mockResolvedValueOnce(dynamicResponse([]));
        const session = SkeinSession.createLoaded(SkeinTree.newTree('dgdebug', 1), DGDEBUG_CONFIG);

        await session.start();

        expect(session.getTree().getDerivedKnot(0)!.state).toBe('valid');
      });
    });
  });

  describe('runCommand', () => {
    it('parents the first command under the root knot (the initial active knot)', async () => {
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE)
        .mockResolvedValueOnce(dynamicResponse([]))
        .mockResolvedValueOnce({ command: 'look', response: 'Room A.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));
      const session = SkeinSession.createNew(DGDEBUG_CONFIG);
      await session.start();

      await session.runCommand('look');

      const tree = session.getTree();
      expect(tree.getActiveKnotId()).toBe(1);
      expect(tree.getKnot(1)!.parentId).toBe(0);
    });

    it('parents each subsequent command under the current active knot, not hardcoded to root', async () => {
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE)
        .mockResolvedValueOnce(dynamicResponse([]))
        .mockResolvedValueOnce({ command: 'look', response: 'Room A.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]))
        .mockResolvedValueOnce({ command: 'north', response: 'Room B.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));
      const session = SkeinSession.createNew(DGDEBUG_CONFIG);
      await session.start();

      await session.runCommand('look');
      await session.runCommand('north');

      const tree = session.getTree();
      expect(tree.getActiveKnotId()).toBe(2);
      expect(tree.getKnot(2)!.parentId).toBe(1);
    });

    // Reuse only matters when the active knot already has a child for the command about to run -
    // not naturally reachable via runCommand alone yet (each call advances the active knot, and
    // there's no click-navigation back to an earlier knot yet), so these seed a loaded tree that
    // already has the child in place, via createLoaded, rather than driving it through runCommand.
    it('reuses the existing child knot when the same command is run again from the same parent, rather than duplicating it', async () => {
      const seeded = SkeinTree.newTree('dgdebug', 1)
        .addChild(0, 'look', { text: 'Room A.\n', inputType: 'line' })
        .setActiveKnotId(0);
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE)
        .mockResolvedValueOnce(dynamicResponse([]))
        .mockResolvedValueOnce({ command: 'look', response: 'Room A.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));
      const session = SkeinSession.createLoaded(seeded, DGDEBUG_CONFIG);
      await session.start();

      await session.runCommand('look');

      const tree = session.getTree();
      expect(tree.getActiveKnotId()).toBe(1);
      expect(tree.getAllKnots()).toHaveLength(2); // root + the one reused knot, not a new one
    });

    it('updates the reused knot\'s response text when the re-run command produces different output', async () => {
      const seeded = SkeinTree.newTree('dgdebug', 1)
        .addChild(0, 'look', { text: 'Room A.\n', inputType: 'line' })
        .setActiveKnotId(0);
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE)
        .mockResolvedValueOnce(dynamicResponse([]))
        .mockResolvedValueOnce({ command: 'look', response: 'Room A, but darker now.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));
      const session = SkeinSession.createLoaded(seeded, DGDEBUG_CONFIG);
      await session.start();

      await session.runCommand('look');

      // updateKnotResponse only ever sets the *unblessed* text (see tree.spec.ts for the full
      // blessed/unblessed status semantics) - this just confirms reuse actually flows the new
      // response through, rather than leaving the reused knot's content stale.
      const knot1 = session.getTree().getDerivedKnot(1)!;
      expect(knot1.unblessedResponse).toBe('Room A, but darker now.\n');
    });

    it('queries @dynamic after each command for dgdebug and stores the parsed state on the knot it belongs to', async () => {
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE)
        .mockResolvedValueOnce(dynamicResponse([])) // session.start()'s own capture, for knot 0
        .mockResolvedValueOnce({ command: 'look', response: 'Room A.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse(['  (game started) on']));
      const session = SkeinSession.createNew(DGDEBUG_CONFIG);
      await session.start();

      await session.runCommand('look');

      // Call 1 is the banner's own '@dynamic' (session.start()); 2 and 3 are 'look' and its capture.
      expect(mockSendCommand).toHaveBeenNthCalledWith(2, 'look');
      expect(mockSendCommand).toHaveBeenNthCalledWith(3, '@dynamic');
      const knot1 = session.getTree().getDerivedKnot(1)!;
      expect(session.getTree().getDynamicState(knot1.id)!.flags.has('(game started)')).toBe(true);
      // Root's own startup banner is captured too now (a baseline for knot 1's diff - see
      // session.ts's launchProcessAndCaptureBanner) - just empty here, since the mocked banner's
      // '@dynamic' response above reported no flags at all.
      expect(session.getTree().getDynamicState(0)!.flags.size).toBe(0);
    });

    it('captures each command\'s own dynamic state separately, not overwriting the previous knot\'s', async () => {
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE)
        .mockResolvedValueOnce(dynamicResponse([]))
        .mockResolvedValueOnce({ command: 'look', response: 'Room A.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse(['  (game started) on']))
        .mockResolvedValueOnce({ command: 'light torch', response: 'It flickers to life.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse(['  (game started) on', '  (torch lit) on']));
      const session = SkeinSession.createNew(DGDEBUG_CONFIG);
      await session.start();

      await session.runCommand('look');
      await session.runCommand('light torch');

      const tree = session.getTree();
      expect(tree.getDynamicState(1)!.flags.has('(torch lit)')).toBe(false);
      expect(tree.getDynamicState(2)!.flags.has('(torch lit)')).toBe(true);
    });

    it('does not send @dynamic when the response ends on a keystroke prompt', async () => {
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE)
        .mockResolvedValueOnce(dynamicResponse([]))
        .mockResolvedValueOnce({ command: 'press any key', response: 'Press a key...', promptType: 'key' });
      const session = SkeinSession.createNew(DGDEBUG_CONFIG);
      await session.start();

      await session.runCommand('press any key');

      expect(mockSendCommand).toHaveBeenCalledTimes(2); // banner's own '@dynamic' plus the command itself, no more
      expect(session.getTree().getDynamicState(1)).toBeNull();
    });

    it('throws if the session has not been started', async () => {
      const session = SkeinSession.createNew(FROTZ_CONFIG);
      await expect(session.runCommand('look')).rejects.toThrow('Session not running');
    });

    it('sends a single visible character as a keystroke reply, with no trailing newline, when the active knot is a keystroke prompt', async () => {
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE)
        .mockResolvedValueOnce(dynamicResponse([]))
        .mockResolvedValueOnce({ command: 'start combat', response: 'Press any key...\n', promptType: 'key' })
        // No '@dynamic' here - captureDynamicState skips a keystroke response (see the earlier
        // 'does not send @dynamic...' test) - the very next call is the keystroke reply itself.
        .mockResolvedValueOnce({ command: 'x', response: 'A hit!\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));
      const session = SkeinSession.createNew(DGDEBUG_CONFIG);
      await session.start();
      await session.runCommand('start combat');

      await session.runCommand('x');

      expect(mockSendCommand).toHaveBeenNthCalledWith(3, 'x', true);
      // The knot's own stored command is the literal key the user pressed, same as a line command.
      expect(session.getTree().getKnot(2)!.command).toBe('x');
    });

    it('resolves "enter"/"space"/"backspace" to the actual byte(s) sent, but keeps the friendly name as the knot\'s stored command', async () => {
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE)
        .mockResolvedValueOnce(dynamicResponse([]))
        .mockResolvedValueOnce({ command: 'start combat', response: 'Press any key...\n', promptType: 'key' })
        .mockResolvedValueOnce({ command: 'enter', response: 'Room A.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));
      const session = SkeinSession.createNew(DGDEBUG_CONFIG);
      await session.start();
      await session.runCommand('start combat');

      await session.runCommand('enter');

      expect(mockSendCommand).toHaveBeenNthCalledWith(3, '\n', true);
      expect(session.getTree().getKnot(2)!.command).toBe('enter');
    });

    it('does not restart the process when the active knot already matches where the process is', async () => {
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE)
        .mockResolvedValueOnce(dynamicResponse([]))
        .mockResolvedValueOnce({ command: 'look', response: 'Room A.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));
      const session = SkeinSession.createNew(DGDEBUG_CONFIG);
      await session.start();

      await session.runCommand('look');

      expect(mockTerminate).not.toHaveBeenCalled();
    });

    it('restarts the process before the next command when markSourcesChanged was called, even though the active knot already matches where the process is', async () => {
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE) // session.start()
        .mockResolvedValueOnce(dynamicResponse([])) // session.start()'s own @dynamic, for knot 0
        .mockResolvedValueOnce(BANNER_RESPONSE) // forced replay's relaunch
        .mockResolvedValueOnce(dynamicResponse([])) // the relaunch's own @dynamic, for knot 0 again
        .mockResolvedValueOnce({ command: 'look', response: 'Room A.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));
      const session = SkeinSession.createNew(DGDEBUG_CONFIG);
      await session.start();

      session.markSourcesChanged();
      await session.runCommand('look');

      expect(mockTerminate).toHaveBeenCalledTimes(1);
      expect(mockStart).toHaveBeenCalledTimes(2); // session.start() + the forced relaunch
    });

    it('does not restart again on a second command once markSourcesChanged has already been consumed', async () => {
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE) // session.start()
        .mockResolvedValueOnce(dynamicResponse([])) // session.start()'s own @dynamic, for knot 0
        .mockResolvedValueOnce(BANNER_RESPONSE) // forced replay's relaunch
        .mockResolvedValueOnce(dynamicResponse([])) // the relaunch's own @dynamic, for knot 0 again
        .mockResolvedValueOnce({ command: 'look', response: 'Room A.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]))
        .mockResolvedValueOnce({ command: 'north', response: 'Room B.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));
      const session = SkeinSession.createNew(DGDEBUG_CONFIG);
      await session.start();

      session.markSourcesChanged();
      await session.runCommand('look');
      await session.runCommand('north');

      expect(mockTerminate).toHaveBeenCalledTimes(1);
      expect(mockStart).toHaveBeenCalledTimes(2); // session.start() + the one forced relaunch
    });

    it('markSourcesChanged called before start() does not cause a spurious extra restart on the first command afterwards', async () => {
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE) // session.start()
        .mockResolvedValueOnce(dynamicResponse([])) // session.start()'s own @dynamic, for knot 0
        .mockResolvedValueOnce({ command: 'look', response: 'Room A.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));
      const session = SkeinSession.createNew(DGDEBUG_CONFIG);

      session.markSourcesChanged();
      await session.start();
      await session.runCommand('look');

      expect(mockTerminate).not.toHaveBeenCalled();
      expect(mockStart).toHaveBeenCalledTimes(1); // just session.start() - no forced replay
    });

    it('replays the path to the active knot first when it no longer matches where the process is - e.g. after loading a skein or jumping around the tree and adding a new command from an earlier knot (normal, everyday use, not an error)', async () => {
      // A loaded tree whose active knot is already knot 1 ("look") - the freshly-spawned process
      // is only ever at knot 0 (the banner), regardless of what the loaded tree says, so the very
      // first command has to replay "look" before "north" can be sent.
      const seeded = SkeinTree.newTree('dgdebug', 1)
        .addChild(0, 'look', { text: 'Room A.\n', inputType: 'line' })
        .setActiveKnotId(1);
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE) // session.start()
        .mockResolvedValueOnce(dynamicResponse([])) // session.start()'s own @dynamic, for knot 0
        .mockResolvedValueOnce(BANNER_RESPONSE) // replay's relaunch
        .mockResolvedValueOnce(dynamicResponse([])) // the relaunch's own @dynamic, for knot 0 again
        .mockResolvedValueOnce({ command: 'look', response: 'Room A.\n', promptType: 'line' }) // replayed step
        .mockResolvedValueOnce(dynamicResponse([])) // replayTo's own @dynamic
        .mockResolvedValueOnce({ command: 'north', response: 'Room B.\n', promptType: 'line' }) // the actual new command
        .mockResolvedValueOnce(dynamicResponse([])); // runCommand's @dynamic
      const session = SkeinSession.createLoaded(seeded, DGDEBUG_CONFIG);
      await session.start();

      await session.runCommand('north');

      expect(mockTerminate).toHaveBeenCalledTimes(1);
      expect(mockStart).toHaveBeenCalledTimes(2); // session.start() + the replay relaunch
      expect(mockSendCommand.mock.calls.map((call) => call[0])).toEqual([
        '@dynamic', '@dynamic', 'look', '@dynamic', 'north', '@dynamic'
      ]);
      const tree = session.getTree();
      expect(tree.getKnot(2)!.parentId).toBe(1);
      expect(tree.getActiveKnotId()).toBe(2);
    });
  });

  describe('replayAll / replayToKnot', () => {
    it('restarts the process, resends the active spine, and re-validates each response', async () => {
      const seeded = SkeinTree.newTree('dgdebug', 1)
        .addChild(0, 'look', { text: 'Room A.\n', inputType: 'line' })
        .blessKnot(1)
        .setActiveKnotId(1);
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE) // session.start()
        .mockResolvedValueOnce(dynamicResponse([])) // session.start()'s own @dynamic, for knot 0
        .mockResolvedValueOnce(BANNER_RESPONSE) // replay's relaunch
        .mockResolvedValueOnce(dynamicResponse([])) // the relaunch's own @dynamic, for knot 0 again
        .mockResolvedValueOnce({ command: 'look', response: 'Room A, but dustier now.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));
      const session = SkeinSession.createLoaded(seeded, DGDEBUG_CONFIG);
      await session.start();

      await session.replayAll();

      expect(mockTerminate).toHaveBeenCalledTimes(1);
      expect(mockSendCommand).toHaveBeenNthCalledWith(3, 'look');
      const knot1 = session.getTree().getDerivedKnot(1)!;
      expect(knot1.unblessedResponse).toBe('Room A, but dustier now.\n');
      expect(knot1.state).toBe('error'); // differs from the blessed 'Room A.\n'
    });

    // Regression: replayAll used to target getActiveKnotId(), which stops short the moment the
    // user navigates back to an ancestor (see tree.ts's selectKnot/getSelectedLeafId) - the
    // transcript keeps showing everything past it regardless, so "Replay All" silently replayed
    // less than what was actually visible.
    it('replays all the way to the selected spine\'s leaf, not just the active knot, once navigation has moved the active knot back up the tree', async () => {
      const seeded = SkeinTree.newTree('dgdebug', 1)
        .addChild(0, 'look', { text: 'Room A.\n', inputType: 'line' })
        .addChild(1, 'take orb', { text: 'Got it.\n', inputType: 'line' })
        .selectKnot(1); // active knot moves back up; knot 2 is still shown in the transcript
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE) // session.start()
        .mockResolvedValueOnce(dynamicResponse([])) // session.start()'s own @dynamic, for knot 0
        .mockResolvedValueOnce(BANNER_RESPONSE) // replay's relaunch
        .mockResolvedValueOnce(dynamicResponse([])) // the relaunch's own @dynamic, for knot 0 again
        .mockResolvedValueOnce({ command: 'look', response: 'Room A.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]))
        .mockResolvedValueOnce({ command: 'take orb', response: 'Got it.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));
      const session = SkeinSession.createLoaded(seeded, DGDEBUG_CONFIG);
      await session.start();

      await session.replayAll();

      expect(mockSendCommand).toHaveBeenNthCalledWith(3, 'look');
      expect(mockSendCommand).toHaveBeenNthCalledWith(5, 'take orb');
      // Replaying the whole spine down to its leaf is independent from where the active knot sits -
      // replayAll is a refresh, not a navigation, so knot 1 stays active even though knot 2 got replayed too.
      expect(session.getTree().getActiveKnotId()).toBe(1);
    });

    it('replayToKnot targets a specific knot and makes it the active one', async () => {
      const seeded = SkeinTree.newTree('dgdebug', 1)
        .addChild(0, 'look', { text: 'Room A.\n', inputType: 'line' })
        .addChild(0, 'inventory', { text: 'Empty-handed.\n', inputType: 'line' })
        .setActiveKnotId(2);
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE)
        .mockResolvedValueOnce(dynamicResponse([]))
        .mockResolvedValueOnce(BANNER_RESPONSE)
        .mockResolvedValueOnce(dynamicResponse([]))
        .mockResolvedValueOnce({ command: 'look', response: 'Room A.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));
      const session = SkeinSession.createLoaded(seeded, DGDEBUG_CONFIG);
      await session.start();

      await session.replayToKnot(1);

      expect(mockSendCommand).toHaveBeenNthCalledWith(3, 'look');
      expect(session.getTree().getActiveKnotId()).toBe(1);
    });

    it('re-validates knot 0 against its already-blessed response too, instead of force-blessing it every replay', async () => {
      const seeded = SkeinTree.newTree('dgdebug', 1)
        .addChild(0, 'look', { text: 'Room A.\n', inputType: 'line' })
        .blessKnot(1)
        .setActiveKnotId(1);
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE) // session.start()
        .mockResolvedValueOnce(dynamicResponse([])) // session.start()'s own @dynamic, for knot 0
        .mockResolvedValueOnce({ command: '', response: 'Welcome to the game, changed.\n', promptType: 'line' }) // replay's relaunch: a changed banner
        .mockResolvedValueOnce(dynamicResponse([])) // the relaunch's own @dynamic, for knot 0 again
        .mockResolvedValueOnce({ command: 'look', response: 'Room A.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));
      const session = SkeinSession.createLoaded(seeded, DGDEBUG_CONFIG);
      await session.start();

      await session.replayAll();

      const knot0 = session.getTree().getDerivedKnot(0)!;
      expect(knot0.unblessedResponse).toBe('Welcome to the game, changed.\n');
      expect(knot0.state).toBe('error'); // differs from the blessed 'Welcome to the game. > '
    });
  });

  describe('replayAll progress/cancellation', () => {
    function seededTwoStepTree() {
      return SkeinTree.newTree('dgdebug', 1)
        .addChild(0, 'look', { text: 'Room A.\n', inputType: 'line' })
        .addChild(1, 'take orb', { text: 'Got it.\n', inputType: 'line' })
        .setActiveKnotId(2);
    }

    it('reports progress once per leaf, not once per command, through the injected progress host', async () => {
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE) // session.start()
        .mockResolvedValueOnce(dynamicResponse([])) // session.start()'s own @dynamic, for knot 0
        .mockResolvedValueOnce(BANNER_RESPONSE) // replay's relaunch
        .mockResolvedValueOnce(dynamicResponse([])) // the relaunch's own @dynamic, for knot 0 again
        .mockResolvedValueOnce({ command: 'look', response: 'Room A.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]))
        .mockResolvedValueOnce({ command: 'take orb', response: 'Got it.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));
      const { host, withProgressCalls, reports } = fakeProgressHost();
      const session = SkeinSession.createLoaded(seededTwoStepTree(), DGDEBUG_CONFIG, host);
      await session.start();

      await session.replayAll();

      expect(withProgressCalls).toEqual([{ title: 'Replaying all paths...', cancellable: true }]);
      // Single-branch tree, so a single leaf - one report for the whole path, not one per command.
      expect(reports).toEqual([{ message: '1 of 1', increment: 100 }]);
    });

    it('stops replaying but leaves the active knot untouched once the token cancels mid-replay', async () => {
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE) // session.start()
        .mockResolvedValueOnce(dynamicResponse([])) // session.start()'s own @dynamic, for knot 0
        .mockResolvedValueOnce(BANNER_RESPONSE) // replay's relaunch
        .mockResolvedValueOnce(dynamicResponse([])) // the relaunch's own @dynamic, for knot 0 again
        .mockResolvedValueOnce({ command: 'look', response: 'Room A.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));
      const { host, cancel } = fakeProgressHost();
      const session = SkeinSession.createLoaded(seededTwoStepTree(), DGDEBUG_CONFIG, host);
      await session.start();

      // Progress only reports once per leaf (after it's already done), so it can't drive a
      // mid-leaf cancellation - flip the token as a side effect of the first *replayed* command
      // actually being sent instead (not the relaunch's own '@dynamic' capture, which happens
      // first but isn't part of the path loop this test means to interrupt), which lands the
      // cancellation check right before the second command. Armed only now, after session.start()
      // has already made its own '@dynamic' call, so it doesn't consume this queue early.
      mockSendCommand
        .mockImplementationOnce(() => {}) // relaunch's own '@dynamic' - not the trigger
        .mockImplementationOnce(() => cancel()); // 'look' itself

      await session.replayAll();

      // replayPath's own @dynamic capture for 'look' still runs before the loop re-checks the
      // cancellation token ahead of 'take orb' - so the relaunch's '@dynamic', 'look', and look's
      // own '@dynamic', but never 'take orb'.
      expect(mockSendCommand.mock.calls.map((call) => call[0])).toEqual(['@dynamic', '@dynamic', 'look', '@dynamic']);
      expect(mockSendCommand).not.toHaveBeenCalledWith('take orb');
      // seededTwoStepTree starts with knot 2 active - replayAll never moves it, cancelled or not.
      expect(session.getTree().getActiveKnotId()).toBe(2);
    });
  });

  describe('replayAll across a forked tree', () => {
    /**
     * root -(look)-> 1 -(take orb)-> 2
     *                 \-(inventory)-> 3
     * addChild always makes the newest child selected, so building 3 after 2 leaves 3 as the
     * tree's "first" spine on load - selectKnot(2) below moves the active spine back onto 2,
     * which replayAll must still land back on once both leaves have been replayed.
     */
    function forkedTree() {
      return SkeinTree.newTree('dgdebug', 1)
        .addChild(0, 'look', { text: 'Room A.\n', inputType: 'line' })
        .addChild(1, 'take orb', { text: 'Got it.\n', inputType: 'line' })
        .addChild(1, 'inventory', { text: 'Empty-handed.\n', inputType: 'line' })
        .blessKnot(3)
        .selectKnot(2);
    }

    /**
     * Scripts one independent leaf process: its own banner and the banner's own '@dynamic'
     * capture (see session.ts's replayAll - every leaf captures dynamic state for knot 0 too now,
     * not just the session's own start()), then one response per command interleaved with its own
     * '@dynamic' capture (replayPath's per-step capture runs for every leaf, not just the one that
     * ends up kept), in order. Callers still need to push the result onto processInstanceOverrides
     * at the right index - see fakeProcessInstance's own doc comment for why construction order is
     * deterministic (leafIds' ascending order) for a tree this small.
     */
    function scriptedLeafProcess(...commandResponses: { command: string; response: string; promptType: 'line' }[]) {
      const process = fakeProcessInstance();
      process.readResponse.mockResolvedValueOnce(BANNER_RESPONSE).mockResolvedValueOnce(dynamicResponse([]));
      for (const response of commandResponses) {
        process.readResponse.mockResolvedValueOnce(response).mockResolvedValueOnce(dynamicResponse([]));
      }
      return process;
    }

    it('replays every leaf concurrently, not just the active spine, and restores the active spine afterwards', async () => {
      mockReadResponse.mockResolvedValueOnce(BANNER_RESPONSE).mockResolvedValueOnce(dynamicResponse([])); // session.start()'s own process

      // getLeafIds() is ascending, so leaf 2 is constructed (index 1) before leaf 3 (index 2) -
      // each on its own independent, concurrently-running process.
      const leaf2Process = scriptedLeafProcess(
        { command: 'look', response: 'Room A.\n', promptType: 'line' },
        { command: 'take orb', response: 'Got it.\n', promptType: 'line' }
      );
      const leaf3Process = scriptedLeafProcess(
        { command: 'look', response: 'Room A.\n', promptType: 'line' },
        { command: 'inventory', response: 'Empty-handed.\n', promptType: 'line' }
      );
      processInstanceOverrides = [{}, leaf2Process, leaf3Process];

      const session = SkeinSession.createLoaded(forkedTree(), DGDEBUG_CONFIG);
      await session.start();

      await session.replayAll();

      expect(leaf2Process.sendCommand.mock.calls.map((call) => call[0])).toEqual([
        '@dynamic', 'look', '@dynamic', 'take orb', '@dynamic'
      ]);
      expect(leaf3Process.sendCommand.mock.calls.map((call) => call[0])).toEqual([
        '@dynamic', 'look', '@dynamic', 'inventory', '@dynamic'
      ]);
      expect(mockTerminate).toHaveBeenCalledTimes(1); // the original session.start() process, superseded
      expect(leaf3Process.terminate).toHaveBeenCalledTimes(1); // not the active spine - thrown away
      expect(leaf2Process.terminate).not.toHaveBeenCalled(); // kept as the session's new live process

      const tree = session.getTree();
      expect(tree.getDerivedKnot(3)!.state).toBe('valid'); // the non-active branch got re-validated too
      expect(tree.getActiveKnotId()).toBe(2); // active spine restored, not left on leaf 3
      expect(tree.getSelectedLeafId()).toBe(2);
      expect(session.getProcessPositionId()).toBe(2);
      // Every leaf's own dynamic capture lands on the tree, not just the kept leaf's.
      expect(tree.getDynamicState(3)).not.toBeNull();
    });

    it('never emits a change event mid-pass - only once, after every leaf has been replayed', async () => {
      mockReadResponse.mockResolvedValueOnce(BANNER_RESPONSE).mockResolvedValueOnce(dynamicResponse([]));
      const leaf2Process = scriptedLeafProcess(
        { command: 'look', response: 'Room A.\n', promptType: 'line' },
        { command: 'take orb', response: 'Got it.\n', promptType: 'line' }
      );
      const leaf3Process = scriptedLeafProcess(
        { command: 'look', response: 'Room A.\n', promptType: 'line' },
        { command: 'inventory', response: 'Empty-handed.\n', promptType: 'line' }
      );
      processInstanceOverrides = [{}, leaf2Process, leaf3Process];

      const session = SkeinSession.createLoaded(forkedTree(), DGDEBUG_CONFIG);
      await session.start();

      let changeCount = 0;
      session.onChange(() => changeCount++);

      await session.replayAll();

      expect(changeCount).toBe(1);
    });
  });

  describe('traceKnot', () => {
    function seededTree() {
      return SkeinTree.newTree('dgdebug', 1)
        .addChild(0, 'look', { text: 'Room A.\n', inputType: 'line' })
        .setActiveKnotId(1);
    }

    it('replays to the parent, brackets the command with (trace on)/(trace off), and returns the raw traced response', async () => {
      const session = await startedSessionWith(seededTree());
      const knot1Before = session.getTree().getKnot(1);

      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE) // replayTo(0)'s relaunch banner
        .mockResolvedValueOnce(dynamicResponse([])) // replayTo(0)'s relaunch dynamic capture
        .mockResolvedValueOnce({ command: '(trace on)', response: '', promptType: 'line' })
        .mockResolvedValueOnce({
          command: 'look',
          response: '| 3 ENTER (look) foo.dg:10\nRoom A.\n',
          promptType: 'line'
        })
        .mockResolvedValueOnce({ command: '(trace off)', response: '', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse(['  (game started) on']));

      const raw = await session.traceKnot(1);

      expect(raw).toBe('| 3 ENTER (look) foo.dg:10\nRoom A.\n');
      // The exact sendCommand sequence: replayTo(0) sends no command of its own (root has no
      // command to replay), just relaunches and re-captures the banner's own '@dynamic'; then
      // '(trace on)', the knot's own command, '(trace off)', then traceKnot's own '@dynamic'.
      expect(mockSendCommand.mock.calls.map((call) => call[0])).toEqual([
        '@dynamic', // session.start()'s own banner capture
        '@dynamic', // replayTo(0)'s relaunch banner capture
        '(trace on)',
        'look',
        '(trace off)',
        '@dynamic'
      ]);
      // The traced knot's stored response/unblessedResponse are never touched - the trace-laden
      // text is only ever returned to the caller.
      expect(session.getTree().getKnot(1)).toEqual(knot1Before);
    });

    it('moves the process position to the traced knot but never moves the displayed active knot', async () => {
      const session = await startedSessionWith(seededTree());

      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE)
        .mockResolvedValueOnce(dynamicResponse([]))
        .mockResolvedValueOnce({ command: '(trace on)', response: '', promptType: 'line' })
        .mockResolvedValueOnce({ command: 'look', response: 'Room A.\n', promptType: 'line' })
        .mockResolvedValueOnce({ command: '(trace off)', response: '', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));

      await session.traceKnot(1);

      expect(session.getProcessPositionId()).toBe(1);
      // seededTree() set the active knot to 1 before tracing - tracing is a side query against
      // the process, not navigation, so it must stay exactly where the user left it, regardless
      // of which knot's parent was actually replayed to.
      expect(session.getTree().getActiveKnotId()).toBe(1);
    });

    it('stores the traced knot\'s captured dynamic state', async () => {
      const session = await startedSessionWith(seededTree());

      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE)
        .mockResolvedValueOnce(dynamicResponse([]))
        .mockResolvedValueOnce({ command: '(trace on)', response: '', promptType: 'line' })
        .mockResolvedValueOnce({ command: 'look', response: 'Room A.\n', promptType: 'line' })
        .mockResolvedValueOnce({ command: '(trace off)', response: '', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse(['  (game started) on']));

      await session.traceKnot(1);

      expect(session.getTree().getDynamicState(1)!.flags.has('(game started)')).toBe(true);
    });

    it('returns null for the root knot, which has no parent to replay to', async () => {
      const session = await startedSessionWith(seededTree());
      expect(await session.traceKnot(0)).toBeNull();
    });

    it('returns null for a knot reached via a keystroke prompt without touching the process - "(trace on)"/"(trace off)" are line-mode commands, unsafe while the process is mid-keystroke-read', async () => {
      const seeded = SkeinTree.newTree('dgdebug', 1)
        .addChild(0, 'start combat', { text: 'Press any key...\n', inputType: 'key' })
        .addChild(1, 'x', { text: 'A hit!\n', inputType: 'line' })
        .setActiveKnotId(2);
      const session = await startedSessionWith(seeded);
      mockSendCommand.mockClear();

      expect(await session.traceKnot(2)).toBeNull();
      expect(mockSendCommand).not.toHaveBeenCalled();
    });

    it('throws if the session has not been started', async () => {
      const session = SkeinSession.createLoaded(seededTree(), DGDEBUG_CONFIG);
      await expect(session.traceKnot(1)).rejects.toThrow('Session not running');
    });
  });

  describe('traceStartup', () => {
    it('launches a temporary process with --trace, captures its banner, then restarts cleanly without moving the displayed active knot', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'Room A.\n', inputType: 'line' })
          .setActiveKnotId(1)
      );

      const tracedProcess = fakeProcessInstance();
      tracedProcess.readResponse.mockResolvedValueOnce({
        command: '',
        response: '| 1 ENTER (program entry point) main.dg:1\nWelcome to the game.\n',
        promptType: 'line'
      });
      // Index 0 (session.start()'s own process) was already constructed above, using the shared
      // mock via the default {} override - this array only needs a real entry at index 1, the
      // next SkeinProcess construction, which is traceStartup's own temporary --trace process.
      processInstanceOverrides = [{}, tracedProcess];
      mockReadResponse.mockResolvedValueOnce(BANNER_RESPONSE).mockResolvedValueOnce(dynamicResponse([]));

      const raw = await session.traceStartup();

      expect(raw).toBe('| 1 ENTER (program entry point) main.dg:1\nWelcome to the game.\n');
      expect(tracedProcess.terminate).toHaveBeenCalledTimes(1);
      expect(mockTerminate).toHaveBeenCalledTimes(1); // the original session.start() process
      // The active knot was set to 1 before tracing - tracing startup is a side query, not
      // navigation, so the displayed active knot must stay put even though the process itself
      // genuinely restarted at knot 0.
      expect(session.getTree().getActiveKnotId()).toBe(1);
      expect(session.getProcessPositionId()).toBe(0);
    });

    it('returns null without touching the process for a non-dgdebug engine, even on an unstarted session', async () => {
      const session = SkeinSession.createLoaded(SkeinTree.newTree('frotz', 1), FROTZ_CONFIG);

      const raw = await session.traceStartup();

      expect(raw).toBeNull();
      expect(mockStart).not.toHaveBeenCalled();
    });
  });

  describe('setActiveKnot', () => {
    it('changes the active knot without touching the process', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );

      session.setActiveKnot(1);

      expect(session.getTree().getActiveKnotId()).toBe(1);
      expect(mockTerminate).not.toHaveBeenCalled();
      // Navigating alone must never move the process position - only an explicit replay does.
      expect(session.getProcessPositionId()).toBe(0);
    });

    it('emits a change event', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );
      const onChange = jest.fn();
      session.onChange(onChange);

      session.setActiveKnot(1);

      expect(onChange).toHaveBeenCalledTimes(1);
    });

    it('throws for an unknown knot id', async () => {
      const session = await startedSessionWith(SkeinTree.newTree('dgdebug', 1));
      expect(() => session.setActiveKnot(999)).toThrow();
    });

    it('closes both panes\' menus - navigating away means the user is done with them', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'a', inputType: 'line' })
          .addChild(0, 'inventory', { text: 'b', inputType: 'line' })
      );
      session.openGraphMenu(1);
      session.openTranscriptMenu(1);

      session.setActiveKnot(2);

      expect(session.getGraphMenuId()).toBeNull();
      expect(session.getTranscriptMenuId()).toBeNull();
    });
  });

  describe('navigateSpine', () => {
    // A straight chain, 0 -> 1 -> 2 -> 3, so addChild's own "new child becomes its parent's
    // selectedChild" leaves the whole thing on one spine - exactly what up/down/first/last walk.
    function chainTree() {
      return SkeinTree.newTree('dgdebug', 1)
        .addChild(0, 'a', { text: 'a', inputType: 'line' })
        .addChild(1, 'b', { text: 'b', inputType: 'line' })
        .addChild(2, 'c', { text: 'c', inputType: 'line' })
        .setActiveKnotId(2);
    }

    // Root has two children, sorted alphabetically: 'alpha' (id 1), 'beta' (id 2).
    function branchedTree() {
      return SkeinTree.newTree('dgdebug', 1)
        .addChild(0, 'beta', { text: 'b', inputType: 'line' })
        .addChild(0, 'alpha', { text: 'a', inputType: 'line' })
        .setActiveKnotId(2); // 'alpha'
    }

    it('up moves to the parent of the active knot', async () => {
      const session = await startedSessionWith(chainTree());
      session.navigateSpine('up');
      expect(session.getTree().getActiveKnotId()).toBe(1);
    });

    it('down moves to the selectedChild of the active knot', async () => {
      const session = await startedSessionWith(chainTree());
      session.navigateSpine('down');
      expect(session.getTree().getActiveKnotId()).toBe(3);
    });

    it('first jumps straight to the root', async () => {
      const session = await startedSessionWith(chainTree());
      session.navigateSpine('first');
      expect(session.getTree().getActiveKnotId()).toBe(0);
    });

    it('last jumps straight to the selected spine\'s leaf', async () => {
      const session = await startedSessionWith(chainTree());
      session.navigateSpine('last');
      expect(session.getTree().getActiveKnotId()).toBe(3);
    });

    it('up from the root is a silent no-op - no error, no emitted change', async () => {
      const session = await startedSessionWith(chainTree());
      session.setActiveKnot(0);
      const onChange = jest.fn();
      session.onChange(onChange);

      session.navigateSpine('up');

      expect(session.getTree().getActiveKnotId()).toBe(0);
      expect(onChange).not.toHaveBeenCalled();
    });

    it('down from a leaf (no selectedChild) is a silent no-op', async () => {
      const session = await startedSessionWith(chainTree());
      session.setActiveKnot(3);
      const onChange = jest.fn();
      session.onChange(onChange);

      session.navigateSpine('down');

      expect(session.getTree().getActiveKnotId()).toBe(3);
      expect(onChange).not.toHaveBeenCalled();
    });

    it('right moves to the next sibling in alphabetical order, not creation order', async () => {
      // branchedTree() creates 'beta' (id 1) before 'alpha' (id 2), then activates 'alpha' (id
      // 2) - creation order and alphabetical order deliberately disagree here, so this only
      // passes if sortedChildren's alphabetical sort is what actually drives the move.
      const session = await startedSessionWith(branchedTree());
      session.navigateSpine('right');
      const active = session.getTree().getActiveKnotId();
      expect(session.getTree().getKnot(active!)!.command).toBe('beta');
    });

    it('left moves to the previous sibling', async () => {
      const tree = branchedTree();
      const betaId = tree.findChildId(0, 'beta')!;
      const session = await startedSessionWith(tree.setActiveKnotId(betaId));
      session.navigateSpine('left');
      const active = session.getTree().getActiveKnotId();
      expect(session.getTree().getKnot(active!)!.command).toBe('alpha');
    });

    it('right past the last sibling is a silent no-op', async () => {
      const tree = branchedTree();
      const betaId = tree.findChildId(0, 'beta')!;
      const session = await startedSessionWith(tree.setActiveKnotId(betaId)); // 'beta' sorts last
      const onChange = jest.fn();
      session.onChange(onChange);

      session.navigateSpine('right');

      expect(session.getTree().getActiveKnotId()).toBe(betaId);
      expect(onChange).not.toHaveBeenCalled();
    });

    it('left before the first sibling is a silent no-op', async () => {
      const session = await startedSessionWith(branchedTree()); // active: 'alpha' sorts first
      const onChange = jest.fn();
      session.onChange(onChange);

      session.navigateSpine('left');

      expect(session.getTree().getActiveKnotId()).toBe(session.getTree().findChildId(0, 'alpha'));
      expect(onChange).not.toHaveBeenCalled();
    });

    it('left/right on an only child (root has no other children) is a silent no-op', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' }).setActiveKnotId(1)
      );
      const onChange = jest.fn();
      session.onChange(onChange);

      session.navigateSpine('left');
      session.navigateSpine('right');

      expect(session.getTree().getActiveKnotId()).toBe(1);
      expect(onChange).not.toHaveBeenCalled();
    });

    it('never touches the process - pure tree navigation, same as setActiveKnot', async () => {
      const session = await startedSessionWith(chainTree());
      session.navigateSpine('up');
      expect(mockTerminate).not.toHaveBeenCalled();
      expect(session.getProcessPositionId()).toBe(0);
    });

    it('closes both panes\' menus on a real move, same as setActiveKnot', async () => {
      const session = await startedSessionWith(chainTree());
      session.openGraphMenu(2);
      session.openTranscriptMenu(2);

      session.navigateSpine('up');

      expect(session.getGraphMenuId()).toBeNull();
      expect(session.getTranscriptMenuId()).toBeNull();
    });
  });

  describe('seekStatus', () => {
    // root (valid) -> 1 'look' (blessed, valid), 2 'wait' (never blessed - 'new'),
    // 3 'xyzzy' (blessed then diverged - 'error').
    function statusTree() {
      return SkeinTree.newTree('dgdebug', 1)
        .addChild(0, 'look', { text: 'Room A.\n', inputType: 'line' })
        .blessKnot(1)
        .addChild(0, 'wait', { text: 'Time passes.\n', inputType: 'line' })
        .addChild(0, 'xyzzy', { text: 'Nothing happens.\n', inputType: 'line' })
        .blessKnot(3)
        .updateKnotResponse(3, { text: 'Something happens!\n', inputType: 'line' });
    }

    it('jumps to the (lowest-id) matching knot on the first call', async () => {
      const session = await startedSessionWith(statusTree());
      session.seekStatus('new');
      expect(session.getTree().getActiveKnotId()).toBe(2);
    });

    it('cycles to the next matching knot on repeated calls', async () => {
      // Two 'new' knots: 2 ('wait') and a second one added after, id 4.
      const tree = statusTree().addChild(0, 'inventory', { text: 'You have nothing.\n', inputType: 'line' });
      const session = await startedSessionWith(tree);

      session.seekStatus('new');
      expect(session.getTree().getActiveKnotId()).toBe(2);
      session.seekStatus('new');
      expect(session.getTree().getActiveKnotId()).toBe(4);
    });

    it('wraps back to the first match after the last', async () => {
      const tree = statusTree().addChild(0, 'inventory', { text: 'You have nothing.\n', inputType: 'line' });
      const session = await startedSessionWith(tree);

      session.seekStatus('new'); // -> 2
      session.seekStatus('new'); // -> 4 (last)
      session.seekStatus('new'); // -> wraps back to 2

      expect(session.getTree().getActiveKnotId()).toBe(2);
    });

    it('remembers position per status independently - jumping "new" repeatedly does not disturb "error"', async () => {
      const session = await startedSessionWith(statusTree());

      session.seekStatus('new'); // -> 2, the only 'new' knot
      session.seekStatus('error'); // -> 3, the only 'error' knot, unaffected by the 'new' cursor
      expect(session.getTree().getActiveKnotId()).toBe(3);
    });

    it('is a silent no-op (no error, no emitted change) when there are no knots with that status', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' }).blessKnot(1)
      );
      const onChange = jest.fn();
      session.onChange(onChange);

      session.seekStatus('error'); // nothing is 'error' here

      expect(session.getTree().getActiveKnotId()).toBe(0);
      expect(onChange).not.toHaveBeenCalled();
    });

    it('navigates via setActiveKnot (extending the spine), not just moving the active pointer - unlike navigateSpine, a matching knot can be off-spine', async () => {
      const session = await startedSessionWith(statusTree());

      session.seekStatus('new'); // knot 2, a sibling of the currently-selected spine's knot 1

      // The spine now runs through knot 2, not knot 1 - root's selectedChild moved.
      expect(session.getTree().getKnot(0)).toBeTruthy();
      expect(session.getTree().getDerivedKnot(0)!.selectedChild).toBe(2);
    });

    // startedSessionWith itself already pushes one undo entry (its own blessKnot(0) call), so
    // this can't just check "undo is a no-op" - instead it does one real structural edit of its
    // own (toggleLock), then seekStatus, then a single undo(): if seekStatus correctly pushed
    // nothing, that one undo() call reverts the toggleLock; if it had wrongly pushed its own
    // entry, that same call would only revert the navigation, leaving the lock still set.
    it('does not push an undo snapshot - pure navigation, same as setActiveKnot/navigateSpine', async () => {
      const session = await startedSessionWith(statusTree());
      session.toggleLock(1);
      expect(session.getTree().getKnot(1)!.locked).toBe(true);

      session.seekStatus('new');
      session.undo();

      expect(session.getTree().getKnot(1)!.locked).toBe(false);
    });
  });

  describe('newChild', () => {
    it('activates the knot without touching the process, same as setActiveKnot', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );

      session.newChild(1);

      expect(session.getTree().getActiveKnotId()).toBe(1);
      expect(mockTerminate).not.toHaveBeenCalled();
      expect(session.getProcessPositionId()).toBe(0);
    });

    // The behavior distinguishing this from setActiveKnot: see tree.spec.ts's
    // SkeinTree.selectForNewChild tests for the full rationale.
    it("clears the knot's own selectedChild, unlike setActiveKnot", async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'a', inputType: 'line' }) // knot 1
          .addChild(1, 'take orb', { text: 'b', inputType: 'line' }) // knot 2, knot 1's only child
      );

      session.newChild(1);

      expect(session.getTree().getDerivedKnot(1)!.selectedChild).toBeNull();
    });

    it('emits a change event', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );
      const onChange = jest.fn();
      session.onChange(onChange);

      session.newChild(1);

      expect(onChange).toHaveBeenCalledTimes(1);
    });

    it('throws for an unknown knot id', async () => {
      const session = await startedSessionWith(SkeinTree.newTree('dgdebug', 1));
      expect(() => session.newChild(999)).toThrow();
    });

    it("closes both panes' menus", async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );
      session.openGraphMenu(1);
      session.openTranscriptMenu(1);

      session.newChild(1);

      expect(session.getGraphMenuId()).toBeNull();
      expect(session.getTranscriptMenuId()).toBeNull();
    });
  });

  describe('openGraphMenu / openTranscriptMenu', () => {
    it('are tracked independently - opening one pane\'s menu never opens the other\'s', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );

      session.openGraphMenu(1);

      expect(session.getGraphMenuId()).toBe(1);
      expect(session.getTranscriptMenuId()).toBeNull();
    });

    it('opening the transcript menu on a different knot closes the graph menu, not the other way around', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'a', inputType: 'line' })
          .addChild(0, 'inventory', { text: 'b', inputType: 'line' })
      );
      session.openGraphMenu(1);

      session.openTranscriptMenu(2);

      expect(session.getGraphMenuId()).toBeNull();
      expect(session.getTranscriptMenuId()).toBe(2);
    });

    it('neither changes the active knot - opening a menu (right-click or the trigger) and navigating are independent; only setActiveKnot (a plain left-click) does that', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'a', inputType: 'line' })
          .setActiveKnotId(0)
      );

      session.openGraphMenu(1);
      expect(session.getTree().getActiveKnotId()).toBe(0);

      session.openTranscriptMenu(1);
      expect(session.getTree().getActiveKnotId()).toBe(0);
    });

    it('throw for an unknown knot id', async () => {
      const session = await startedSessionWith(SkeinTree.newTree('dgdebug', 1));
      expect(() => session.openGraphMenu(999)).toThrow();
      expect(() => session.openTranscriptMenu(999)).toThrow();
    });

    it('is a real toggle - calling it again for the already-open knot closes it', async () => {
      // Load-bearing, not just nicer UX: the client re-posts to this route every time the
      // trigger is clicked, including to close its own menu. If a second call for the same id
      // didn't actually change state, the re-rendered markup would be identical to what's
      // already on screen and the popover's open/close effect would never re-fire client-side.
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );

      session.openGraphMenu(1);
      expect(session.getGraphMenuId()).toBe(1);
      session.openGraphMenu(1);
      expect(session.getGraphMenuId()).toBeNull();

      session.openTranscriptMenu(1);
      expect(session.getTranscriptMenuId()).toBe(1);
      session.openTranscriptMenu(1);
      expect(session.getTranscriptMenuId()).toBeNull();
    });
  });

  describe('menus close after any mutating action', () => {
    it('bless/toggle-lock/set-label/delete/splice each close both open menus', async () => {
      const scenarios: Array<[string, (s: SkeinSession) => void]> = [
        ['blessKnot', (s) => s.blessKnot(1)],
        ['blessChanges', (s) => s.blessChanges(1)],
        ['toggleLock', (s) => s.toggleLock(1)],
        ['setLabel', (s) => s.setLabel(1, 'x')],
        ['deleteKnot', (s) => s.deleteKnot(1)],
        ['spliceKnot', (s) => s.spliceKnot(1)]
      ];

      for (const [name, act] of scenarios) {
        const session = await startedSessionWith(
          SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
        );
        session.openGraphMenu(1);
        session.openTranscriptMenu(1);

        act(session);

        expect(session.getGraphMenuId()).toBeNull();
        expect(session.getTranscriptMenuId()).toBeNull();
      }
    });
  });

  describe('toggleTreeNode', () => {
    it('flips DerivedKnot.collapsed on alternating calls', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );

      session.toggleTreeNode(1);
      expect(session.getTree().getDerivedKnot(1)!.collapsed).toBe(true);

      session.toggleTreeNode(1);
      expect(session.getTree().getDerivedKnot(1)!.collapsed).toBe(false);
    });

    it('throws for an unknown knot id', async () => {
      const session = await startedSessionWith(SkeinTree.newTree('dgdebug', 1));
      expect(() => session.toggleTreeNode(999)).toThrow();
    });

    it('does not touch either menu', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'a', inputType: 'line' })
          .setActiveKnotId(0)
      );
      session.openGraphMenu(1);

      session.toggleTreeNode(1);

      expect(session.getGraphMenuId()).toBe(1);
    });

    it("moves the active knot up to the collapsed knot when collapsing hides it - the transcript must never show what the graph pane doesn't", async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'a', inputType: 'line' })
          .addChild(1, 'take orb', { text: 'b', inputType: 'line' })
          .setActiveKnotId(2)
      );

      session.toggleTreeNode(1); // collapses knot 1's subtree, hiding knot 2 (the active knot)

      expect(session.getTree().getActiveKnotId()).toBe(1);
    });

    it('leaves the active knot alone when it is not inside the collapsed subtree', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'a', inputType: 'line' })
          .addChild(0, 'inventory', { text: 'b', inputType: 'line' })
          .setActiveKnotId(2)
      );

      session.toggleTreeNode(1); // knot 2 is a sibling of 1, not a descendant

      expect(session.getTree().getActiveKnotId()).toBe(2);
    });

    it('emits a change event', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );
      const onChange = jest.fn();
      session.onChange(onChange);

      session.toggleTreeNode(1);

      expect(onChange).toHaveBeenCalledTimes(1);
    });
  });

  describe('closeAllMenus', () => {
    it('closes both menus', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );
      session.openGraphMenu(1);
      session.openTranscriptMenu(1);

      session.closeAllMenus();

      expect(session.getGraphMenuId()).toBeNull();
      expect(session.getTranscriptMenuId()).toBeNull();
    });

    it('emits a change event when something was actually open', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );
      session.openGraphMenu(1);
      const onChange = jest.fn();
      session.onChange(onChange);

      session.closeAllMenus();

      expect(onChange).toHaveBeenCalledTimes(1);
    });

    it('is a no-op (no emit) when nothing was open - clicking blank space costs nothing', async () => {
      const session = await startedSessionWith(SkeinTree.newTree('dgdebug', 1));
      const onChange = jest.fn();
      session.onChange(onChange);

      session.closeAllMenus();

      expect(onChange).not.toHaveBeenCalled();
    });
  });

  describe('blessKnot / blessChanges', () => {
    it('blesses a single knot', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );

      session.blessKnot(1);

      expect(session.getTree().getDerivedKnot(1)!.state).toBe('valid');
    });

    it('blesses every unblessed knot along the path to id', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'a', inputType: 'line' })
          .addChild(1, 'north', { text: 'b', inputType: 'line' })
      );

      session.blessChanges(2);

      expect(session.getTree().getDerivedKnot(1)!.state).toBe('valid');
      expect(session.getTree().getDerivedKnot(2)!.state).toBe('valid');
    });
  });

  describe('toggleLock', () => {
    it('flips the lock status', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );

      session.toggleLock(1);
      expect(session.getTree().getKnot(1)!.locked).toBe(true);

      session.toggleLock(1);
      expect(session.getTree().getKnot(1)!.locked).toBe(false);
    });

    it('throws for the root knot', async () => {
      const session = await startedSessionWith(SkeinTree.newTree('dgdebug', 1));
      expect(() => session.toggleLock(0)).toThrow();
    });
  });

  describe('setLabel', () => {
    it('sets a label on a knot', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );

      session.setLabel(1, 'checkpoint');

      expect(session.getTree().getKnot(1)!.label).toBe('checkpoint');
    });

    it('throws for the root knot', async () => {
      const session = await startedSessionWith(SkeinTree.newTree('dgdebug', 1));
      expect(() => session.setLabel(0, 'nope')).toThrow();
    });

    it('propagates LabelConflictError for a label another knot already carries', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'a', inputType: 'line' })
          .addChild(0, 'inventory', { text: 'b', inputType: 'line' })
          .setLabel(1, 'checkpoint')
      );

      expect(() => session.setLabel(2, 'checkpoint')).toThrow(LabelConflictError);
      expect(session.getTree().getKnot(2)!.label).toBeNull();
    });

    // A rejected label was never a real edit - undo must not treat it as one (see session.ts's
    // own doc comment on why the tree mutation is computed before pushUndoSnapshot). Without that
    // fix, the rejected attempt would still push a snapshot equal to the already-current tree, so
    // a single undo() would silently no-op instead of reverting the genuine setLabel(1,...) edit -
    // confusing "I pressed undo and nothing happened" UX.
    it('does not waste an undo entry on a rejected (conflicting) label', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'a', inputType: 'line' })
          .addChild(0, 'inventory', { text: 'b', inputType: 'line' })
      );

      session.setLabel(1, 'checkpoint'); // a real, valid edit - pushes one undo entry
      expect(() => session.setLabel(2, 'checkpoint')).toThrow(LabelConflictError); // rejected - must not push another

      session.undo();

      expect(session.getTree().getKnot(1)!.label).toBeNull();
    });
  });

  describe('setMarker', () => {
    it('sets and clears a marker', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );

      session.setMarker(1, 2);
      expect(session.getTree().getKnot(1)!.marker).toBe(2);

      session.setMarker(1, null);
      expect(session.getTree().getKnot(1)!.marker).toBeNull();
    });

    // Unlike toggleLock/setLabel, markers have no root guard - there's no lock-semantics conflict
    // to protect against (see session.ts's own doc comment).
    it('allows marking the root knot', async () => {
      const session = await startedSessionWith(SkeinTree.newTree('dgdebug', 1));
      session.setMarker(0, 1);
      expect(session.getTree().getKnot(0)!.marker).toBe(1);
    });

    it('pushes an undo snapshot that undo() reverts', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );

      session.setMarker(1, 3);
      session.undo();

      expect(session.getTree().getKnot(1)!.marker).toBeNull();
    });
  });

  describe('setMarkerFilter / getMarkerFilter', () => {
    it('activates a filter color', async () => {
      const session = await startedSessionWith(SkeinTree.newTree('dgdebug', 1));
      session.setMarkerFilter(2);
      expect(session.getMarkerFilter()).toBe(2);
    });

    it('clicking the already-active color clears the filter', async () => {
      const session = await startedSessionWith(SkeinTree.newTree('dgdebug', 1));
      session.setMarkerFilter(2);
      session.setMarkerFilter(2);
      expect(session.getMarkerFilter()).toBeNull();
    });

    it('clicking a different color while one is active switches directly, without needing to clear first', async () => {
      const session = await startedSessionWith(SkeinTree.newTree('dgdebug', 1));
      session.setMarkerFilter(2);
      session.setMarkerFilter(4);
      expect(session.getMarkerFilter()).toBe(4);
    });
  });

  describe('setCommand', () => {
    it("renames the command and replays to capture a fresh response under the new text", async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'Room A.\n', inputType: 'line' })
      );
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE) // setCommand's relaunch
        .mockResolvedValueOnce(dynamicResponse([])) // relaunch's own @dynamic, for knot 0
        .mockResolvedValueOnce({ command: 'examine room', response: 'A dusty room.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));

      await session.setCommand(1, 'examine room');

      expect(mockSendCommand).toHaveBeenCalledWith('examine room');
      const knot1 = session.getTree().getDerivedKnot(1)!;
      expect(knot1.command).toBe('examine room');
      expect(knot1.unblessedResponse).toBe('A dusty room.\n');
    });

    it('throws for the root knot', async () => {
      const session = await startedSessionWith(SkeinTree.newTree('dgdebug', 1));
      await expect(session.setCommand(0, 'look')).rejects.toThrow();
    });

    it('throws for a blank (or whitespace-only) command', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );
      await expect(session.setCommand(1, '   ')).rejects.toThrow('Command cannot be blank');
    });

    it('merges into a different sibling that already uses the requested command, replaying to capture a fresh response', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'a', inputType: 'line' }) // knot 1, about to be absorbed
          .addChild(0, 'inventory', { text: 'b', inputType: 'line' }) // knot 2, survives
      );
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE) // setCommand's relaunch
        .mockResolvedValueOnce(dynamicResponse([])) // relaunch's own @dynamic, for knot 0
        .mockResolvedValueOnce({ command: 'look', response: 'Room A.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));

      await session.setCommand(2, 'look');

      const tree = session.getTree();
      expect(tree.getKnot(1)).toBeNull(); // absorbed into knot 2
      expect(tree.getKnot(2)!.command).toBe('look');
      expect(tree.getDerivedKnot(2)!.unblessedResponse).toBe('Room A.\n');
      expect(tree.getDerivedKnot(0)!.children).toEqual([2]);
    });

    it("is a no-op (no process restart) when renaming to the knot's own already-current command", async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );

      await session.setCommand(1, 'look');

      expect(mockTerminate).not.toHaveBeenCalled();
    });

    it('trims surrounding whitespace before comparing/using the command text', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );

      await session.setCommand(1, '  look  '); // same as the current command, once trimmed

      expect(mockTerminate).not.toHaveBeenCalled();
    });

    it('lowercases and collapses internal whitespace before comparing/using the command text', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'take orb', { text: 'a', inputType: 'line' })
      );

      await session.setCommand(1, 'Take   Orb'); // same as the current command, once normalized

      expect(mockTerminate).not.toHaveBeenCalled();
    });

    it('does not navigate the active knot - editing a command is not a click', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'Room A.\n', inputType: 'line' })
          .addChild(0, 'inventory', { text: 'Empty-handed.\n', inputType: 'line' })
          .setActiveKnotId(2)
      );
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE)
        .mockResolvedValueOnce(dynamicResponse([]))
        .mockResolvedValueOnce({ command: 'examine room', response: 'A dusty room.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));

      await session.setCommand(1, 'examine room');

      expect(session.getTree().getActiveKnotId()).toBe(2);
    });

    // A merge is a single real edit - undo must reverse it completely, bringing the absorbed
    // knot back rather than leaving it gone.
    it('undo restores both knots to their pre-merge state', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'a', inputType: 'line' }) // knot 1, about to be absorbed
          .addChild(0, 'inventory', { text: 'b', inputType: 'line' }) // knot 2, survives
      );
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE)
        .mockResolvedValueOnce(dynamicResponse([]))
        .mockResolvedValueOnce({ command: 'look', response: 'a', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));

      await session.setCommand(2, 'look'); // merges knot 1 into knot 2

      session.undo();

      const tree = session.getTree();
      expect(tree.getKnot(1)!.command).toBe('look');
      expect(tree.getKnot(2)!.command).toBe('inventory');
    });
  });

  describe('insertParent', () => {
    it('creates a new knot above id, executes it fresh, replays id under the new context, and navigates to the new knot', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'Room A.\n', inputType: 'line' })
      );
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE) // insertParent's relaunch
        .mockResolvedValueOnce(dynamicResponse([])) // relaunch's own @dynamic, for knot 0
        .mockResolvedValueOnce({ command: 'wait', response: 'Time passes.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse(['  (waited) on']))
        .mockResolvedValueOnce({ command: 'look', response: 'Room A, later.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse(['  (waited) on']));

      await session.insertParent(1, 'wait');

      const tree = session.getTree();
      const newId = tree.findChildId(0, 'wait');
      expect(newId).not.toBeNull();
      expect(tree.getDerivedKnot(newId!)!.unblessedResponse).toBe('Time passes.\n');
      expect(tree.getKnot(1)!.parentId).toBe(newId);
      expect(tree.getKnot(1)!.command).toBe('look'); // id's own command text is untouched
      expect(tree.getDerivedKnot(1)!.unblessedResponse).toBe('Room A, later.\n');
      expect(tree.getActiveKnotId()).toBe(newId);
    });

    it('normalizes the command text (lowercased, whitespace collapsed) before storing/using it', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'Room A.\n', inputType: 'line' })
      );
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE) // insertParent's relaunch
        .mockResolvedValueOnce(dynamicResponse([])) // relaunch's own @dynamic, for knot 0
        .mockResolvedValueOnce({ command: 'wait', response: 'Time passes.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse(['  (waited) on']))
        .mockResolvedValueOnce({ command: 'look', response: 'Room A, later.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse(['  (waited) on']));

      await session.insertParent(1, '  Wait  ');

      const tree = session.getTree();
      expect(tree.findChildId(0, 'wait')).not.toBeNull();
    });

    it('throws for the root knot - no parent to insert above', async () => {
      const session = await startedSessionWith(SkeinTree.newTree('dgdebug', 1));
      await expect(session.insertParent(0, 'wait')).rejects.toThrow();
    });

    it('throws for a blank (or whitespace-only) command', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );
      await expect(session.insertParent(1, '   ')).rejects.toThrow('Command cannot be blank');
    });

    it('merges into a different sibling that already uses the command, replaying id under the new context, and navigates to the survivor', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'a', inputType: 'line' }) // knot 1
          .addChild(0, 'wait', { text: 'b', inputType: 'line' }) // knot 2, already "wait"
      );
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE) // insertParent's relaunch
        .mockResolvedValueOnce(dynamicResponse([])) // relaunch's own @dynamic, for knot 0
        .mockResolvedValueOnce({ command: 'wait', response: 'Time passes.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]))
        .mockResolvedValueOnce({ command: 'look', response: 'Room A, later.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));

      await session.insertParent(1, 'wait');

      const tree = session.getTree();
      // The newly inserted knot (id 3) survives, absorbing the pre-existing "wait" (id 2).
      expect(tree.getAllKnots()).toHaveLength(3);
      expect(tree.getKnot(2)).toBeNull();
      expect(tree.getKnot(1)!.parentId).toBe(3);
      expect(tree.getDerivedKnot(3)!.children).toEqual([1]);
      expect(tree.getActiveKnotId()).toBe(3);
    });

    it('throws when id was reached via a keystroke prompt - the new command is line-mode text, unsafe mid-keystroke-read', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'start combat', { text: 'Press any key...\n', inputType: 'key' })
          .addChild(1, 'x', { text: 'A hit!\n', inputType: 'line' })
      );

      await expect(session.insertParent(2, 'wait')).rejects.toThrow('keystroke prompt');

      expect(mockTerminate).not.toHaveBeenCalled();
    });

    it('throws if the session has not been started', async () => {
      const session = SkeinSession.createLoaded(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' }),
        DGDEBUG_CONFIG
      );
      await expect(session.insertParent(1, 'wait')).rejects.toThrow('Session not running');
    });

    it('undo restores the pre-merge structure', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'Room A.\n', inputType: 'line' }) // knot 1
          .addChild(0, 'wait', { text: 'Time passes.\n', inputType: 'line' }) // knot 2, already "wait"
      );
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE)
        .mockResolvedValueOnce(dynamicResponse([]))
        .mockResolvedValueOnce({ command: 'wait', response: 'Time passes.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]))
        .mockResolvedValueOnce({ command: 'look', response: 'Room A, later.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));

      await session.insertParent(1, 'wait'); // merges knot 2 into the newly inserted knot 3

      session.undo();

      const tree = session.getTree();
      expect(tree.getAllKnots()).toHaveLength(3); // back to root + look (1) + wait (2)
      expect(tree.getKnot(1)!.parentId).toBe(0);
      expect(tree.getKnot(2)!.command).toBe('wait');
    });
  });

  describe('deleteKnot', () => {
    it('removes the knot and its descendants, leaving an unrelated active knot alone', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'a', inputType: 'line' })
          .addChild(0, 'inventory', { text: 'b', inputType: 'line' })
          .setActiveKnotId(1)
      );

      session.deleteKnot(2);

      expect(session.getTree().getKnot(2)).toBeNull();
      expect(session.getTree().getActiveKnotId()).toBe(1);
    });

    it("reassigns the active knot to the parent when the active knot itself is deleted", async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' }).setActiveKnotId(1)
      );

      session.deleteKnot(1);

      expect(session.getTree().getKnot(1)).toBeNull();
      expect(session.getTree().getActiveKnotId()).toBe(0);
    });

    it('reassigns the active knot to the parent when the active knot is a descendant of the deleted knot', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'a', inputType: 'line' })
          .addChild(1, 'north', { text: 'b', inputType: 'line' })
          .setActiveKnotId(2)
      );

      session.deleteKnot(1);

      expect(session.getTree().getKnot(1)).toBeNull();
      expect(session.getTree().getKnot(2)).toBeNull();
      expect(session.getTree().getActiveKnotId()).toBe(0);
    });

    it('throws for the root knot', async () => {
      const session = await startedSessionWith(SkeinTree.newTree('dgdebug', 1));
      expect(() => session.deleteKnot(0)).toThrow();
    });

    it('throws KnotLockedError, leaving the tree untouched, when a descendant is locked', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'a', inputType: 'line' })      // id 1
          .addChild(1, 'take orb', { text: 'b', inputType: 'line' }) // id 2, grandchild
          .setLockStatus(2, true)
      );

      expect(() => session.deleteKnot(1)).toThrow(KnotLockedError);
      expect(session.getTree().getKnot(1)).not.toBeNull();
      expect(session.getTree().getKnot(2)).not.toBeNull();
    });

    // Same reasoning as setLabel's rejected-label undo test above: a rejected delete was never a
    // real edit, so it must not consume an undo entry either.
    it('does not waste an undo entry on a rejected (locked-descendant) delete', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'a', inputType: 'line' })      // id 1
          .addChild(0, 'inventory', { text: 'b', inputType: 'line' }) // id 2
          .addChild(2, 'open sack', { text: 'c', inputType: 'line' }) // id 3, child of 2
          .setLockStatus(3, true)
      );

      session.deleteKnot(1); // a real, valid delete - pushes one undo entry
      expect(() => session.deleteKnot(2)).toThrow(KnotLockedError); // rejected - must not push another

      session.undo();

      expect(session.getTree().getKnot(1)).not.toBeNull();
    });
  });

  describe('spliceKnot', () => {
    it('removes the knot and reparents its children', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'a', inputType: 'line' })
          .addChild(1, 'north', { text: 'b', inputType: 'line' })
      );

      session.spliceKnot(1);

      expect(session.getTree().getKnot(1)).toBeNull();
      expect(session.getTree().getKnot(2)!.parentId).toBe(0);
    });

    it('reassigns the active knot to the parent when the active knot is exactly the spliced knot', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'a', inputType: 'line' })
          .addChild(1, 'north', { text: 'b', inputType: 'line' })
          .setActiveKnotId(1)
      );

      session.spliceKnot(1);

      expect(session.getTree().getActiveKnotId()).toBe(0);
    });

    it('leaves the active knot alone when it is a (reparented, still-existing) descendant of the spliced knot', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'a', inputType: 'line' })
          .addChild(1, 'north', { text: 'b', inputType: 'line' })
          .setActiveKnotId(2)
      );

      session.spliceKnot(1);

      expect(session.getTree().getActiveKnotId()).toBe(2);
      expect(session.getTree().getKnot(2)!.parentId).toBe(0);
    });

    it('throws for the root knot', async () => {
      const session = await startedSessionWith(SkeinTree.newTree('dgdebug', 1));
      expect(() => session.spliceKnot(0)).toThrow();
    });
  });

  describe('toggleFixedWidth', () => {
    it('flips the tree\'s fixed-width setting and emits a change', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );
      const onChange = jest.fn();
      session.onChange(onChange);

      session.toggleFixedWidth();
      expect(session.getTree().getFixedWidth()).toBe(true);
      expect(onChange).toHaveBeenCalledTimes(1);

      session.toggleFixedWidth();
      expect(session.getTree().getFixedWidth()).toBe(false);
    });

    it('is not itself an undoable edit, and is preserved across undo and redo of other edits', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );

      session.blessKnot(1); // snapshot taken with fixed-width off
      session.toggleFixedWidth();

      session.undo();
      expect(session.getTree().getDerivedKnot(1)!.state).toBe('new');
      expect(session.getTree().getFixedWidth()).toBe(true);

      session.redo();
      expect(session.getTree().getDerivedKnot(1)!.state).toBe('valid');
      expect(session.getTree().getFixedWidth()).toBe(true);
    });
  });

  describe('undo / redo', () => {
    it('reverts the most recent structural edit', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );

      session.blessKnot(1);
      expect(session.getTree().getDerivedKnot(1)!.state).toBe('valid');

      session.undo();

      expect(session.getTree().getDerivedKnot(1)!.state).toBe('new');
    });

    it('is a no-op when there is nothing to undo', async () => {
      mockReadResponse.mockResolvedValueOnce(BANNER_RESPONSE).mockResolvedValueOnce(dynamicResponse([]));
      const session = SkeinSession.createNew(DGDEBUG_CONFIG);
      await session.start();
      const treeBefore = session.getTree();

      session.undo();

      expect(session.getTree()).toBe(treeBefore);
    });

    it('redo re-applies the most recently undone edit', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );

      session.blessKnot(1);
      session.undo();
      expect(session.getTree().getDerivedKnot(1)!.state).toBe('new');

      session.redo();

      expect(session.getTree().getDerivedKnot(1)!.state).toBe('valid');
    });

    it('is a no-op when there is nothing to redo', async () => {
      mockReadResponse.mockResolvedValueOnce(BANNER_RESPONSE).mockResolvedValueOnce(dynamicResponse([]));
      const session = SkeinSession.createNew(DGDEBUG_CONFIG);
      await session.start();
      const treeBefore = session.getTree();

      session.redo();

      expect(session.getTree()).toBe(treeBefore);
    });

    it('discards the redo history once a fresh edit is made after an undo', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'a', inputType: 'line' })
          .addChild(0, 'inventory', { text: 'b', inputType: 'line' })
      );

      session.blessKnot(1);
      session.undo();
      session.blessKnot(2); // a fresh edit, not a redo - should invalidate the undone blessKnot(1)

      session.redo();

      expect(session.getTree().getDerivedKnot(1)!.state).toBe('new');
      expect(session.getTree().getDerivedKnot(2)!.state).toBe('valid');
    });

    it('undoes several edits in reverse order', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );

      session.setLabel(1, 'checkpoint');
      session.toggleLock(1);

      session.undo();
      expect(session.getTree().getKnot(1)!.locked).toBe(false);
      expect(session.getTree().getKnot(1)!.label).toBe('checkpoint');

      session.undo();
      expect(session.getTree().getKnot(1)!.label).toBeNull();
    });

    it('does not create its own undo point for pure navigation (setActiveKnot)', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1)
          .addChild(0, 'look', { text: 'a', inputType: 'line' })
          .addChild(0, 'inventory', { text: 'b', inputType: 'line' })
      );

      session.blessKnot(1);
      session.setActiveKnot(2);

      session.undo();

      // The single undo reverts the bless, not the navigation - setActiveKnot never pushed its
      // own point, so there's nothing separate to step back through first.
      expect(session.getTree().getDerivedKnot(1)!.state).toBe('new');
    });

    it('does not create its own undo point for setMarkerFilter - a view setting, not a tree edit', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );

      session.blessKnot(1);
      session.setMarkerFilter(2);

      session.undo();

      // The single undo reverts the bless, not the filter - setMarkerFilter never pushed its own
      // point, so the filter itself is untouched by undo/redo entirely.
      expect(session.getTree().getDerivedKnot(1)!.state).toBe('new');
      expect(session.getMarkerFilter()).toBe(2);
    });

    it('running a new command pushes an undo point that removes the new knot', async () => {
      mockReadResponse
        .mockResolvedValueOnce(BANNER_RESPONSE)
        .mockResolvedValueOnce(dynamicResponse([]))
        .mockResolvedValueOnce({ command: 'look', response: 'Room A.\n', promptType: 'line' })
        .mockResolvedValueOnce(dynamicResponse([]));
      const session = SkeinSession.createNew(DGDEBUG_CONFIG);
      await session.start();

      await session.runCommand('look');
      expect(session.getTree().getKnot(1)).not.toBeNull();

      session.undo();

      expect(session.getTree().getKnot(1)).toBeNull();
      expect(session.getTree().getActiveKnotId()).toBe(0);
    });

    it("closes both panes' menus, like every other mutating action", async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );
      session.blessKnot(1);
      session.openGraphMenu(1);

      session.undo();

      expect(session.getGraphMenuId()).toBeNull();
    });

    it('emits a change event', async () => {
      const session = await startedSessionWith(
        SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' })
      );
      session.blessKnot(1);
      const listener = jest.fn();
      session.onChange(listener);

      session.undo();

      expect(listener).toHaveBeenCalled();
    });
  });
});
