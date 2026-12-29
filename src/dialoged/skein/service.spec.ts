import * as http from 'http';
import * as path from 'path';
import { SkeinService } from './service';
import { SkeinSession } from './session';
import { KnotLockedError, LabelConflictError, Marker, SkeinTree } from './tree';

const MEDIA_ROOT = path.join(__dirname, '..', '..', '..', 'media');

/**
 * A minimal session-like double - getTree()/onChange()/offChange() are all SkeinService's
 * setActiveSession needs, so a real SkeinSession (which would need a real dgdebug process) isn't
 * necessary here, matching how process.spec.ts's tests elsewhere in this suite mock rather than
 * spawn a real interpreter.
 */
function createFakeSession(
  tree: SkeinTree,
  options: {
    runCommand?: (command: string) => void | Promise<void>;
    navigateSpine?: (direction: string) => void;
    seekStatus?: (status: string) => void;
    replayToKnot?: (id: number) => void | Promise<void>;
    replayAll?: () => void | Promise<void>;
    setLabel?: (id: number, label: string | null) => void;
    setMarker?: (id: number, marker: Marker | null) => void;
    setCommand?: (id: number, command: string) => void | Promise<void>;
    insertParent?: (id: number, command: string) => void | Promise<void>;
    deleteKnot?: (id: number) => void;
    traceKnot?: (id: number) => string | null | Promise<string | null>;
    traceStartup?: () => string | null | Promise<string | null>;
    getProjectRoot?: () => string;
  } = {}
) {
  const listeners: Array<() => void> = [];
  const runCommandCalls: string[] = [];
  const calls = {
    setActiveKnot: [] as number[],
    newChild: [] as number[],
    openGraphMenu: [] as number[],
    openTranscriptMenu: [] as number[],
    blessKnot: [] as number[],
    blessChanges: [] as number[],
    toggleLock: [] as number[],
    setLabel: [] as [number, string | null][],
    setMarker: [] as [number, Marker | null][],
    setMarkerFilter: [] as (Marker | null)[],
    setCommand: [] as [number, string][],
    deleteKnot: [] as number[],
    spliceKnot: [] as number[],
    replayToKnot: [] as number[],
    replayAllCount: 0,
    closeAllMenusCount: 0,
    toggleTreeNode: [] as number[],
    navigateSpine: [] as string[],
    seekStatus: [] as string[],
    insertParent: [] as [number, string][],
    undoCount: 0,
    redoCount: 0,
    toggleShowDynamicStateCount: 0,
    toggleFixedWidthCount: 0,
    traceKnot: [] as number[],
    traceStartupCount: 0
  };
  const emit = () => listeners.forEach((fn) => fn());
  let showDynamicState = false;
  let markerFilter: Marker | null = null;

  // Mirrors session.ts's own graphMenuId/transcriptMenuId: every mutating action (including
  // plain navigation) closes both, matching the real closeMenus() called from setActiveKnot and
  // every other mutator.
  let graphMenuId: number | null = null;
  let transcriptMenuId: number | null = null;
  const closeMenus = () => {
    graphMenuId = null;
    transcriptMenuId = null;
  };
  return {
    getTree: () => tree,
    getGraphMenuId: () => graphMenuId,
    getTranscriptMenuId: () => transcriptMenuId,
    // The real toggleTreeNode delegates to SkeinTree.toggleCollapsed (state lives on the tree
    // itself now, exposed via DerivedKnot.collapsed - see tree.spec.ts for that logic's own
    // coverage), so this fake only needs to record the call for route-wiring assertions.
    toggleTreeNode: (id: number) => {
      calls.toggleTreeNode.push(id);
      emit();
    },
    onChange: (fn: () => void) => listeners.push(fn),
    offChange: (fn: () => void) => {
      const index = listeners.indexOf(fn);
      if (index >= 0) {
        listeners.splice(index, 1);
      }
    },
    emitChange: emit,
    runCommandCalls,
    calls,
    // Mirrors the real SkeinSession.runCommand's contract: mutates (here, just records the
    // call) and emits 'change' at the end, which is what triggers the content broadcast.
    runCommand: async (command: string) => {
      runCommandCalls.push(command);
      await options.runCommand?.(command);
      emit();
    },
    setActiveKnot: (id: number) => {
      calls.setActiveKnot.push(id);
      closeMenus();
      emit();
    },
    // Unlike every other fake method here, this deliberately does NOT touch tree/emit by
    // default: session.ts's real navigateSpine is a silent no-op with no emitted 'change' at a
    // spine boundary, so the fake matches that unless a test's own options.navigateSpine hook
    // says otherwise (see handleNavigateSpine's own tests for a real-move case).
    navigateSpine: (direction: string) => {
      calls.navigateSpine.push(direction);
      options.navigateSpine?.(direction);
    },
    // Same "no default tree/emit touch" reasoning as navigateSpine above - session.ts's real
    // seekStatus is a silent no-op with no emitted 'change' when nothing matches the status.
    seekStatus: (status: string) => {
      calls.seekStatus.push(status);
      options.seekStatus?.(status);
    },
    newChild: (id: number) => {
      calls.newChild.push(id);
      closeMenus();
      emit();
    },
    openGraphMenu: (id: number) => {
      calls.openGraphMenu.push(id);
      transcriptMenuId = null;
      graphMenuId = id;
      emit();
    },
    openTranscriptMenu: (id: number) => {
      calls.openTranscriptMenu.push(id);
      graphMenuId = null;
      transcriptMenuId = id;
      emit();
    },
    closeAllMenus: () => {
      calls.closeAllMenusCount++;
      if (graphMenuId === null && transcriptMenuId === null) return;
      closeMenus();
      emit();
    },
    blessKnot: (id: number) => {
      calls.blessKnot.push(id);
      closeMenus();
      emit();
    },
    blessChanges: (id: number) => {
      calls.blessChanges.push(id);
      closeMenus();
      emit();
    },
    toggleLock: (id: number) => {
      calls.toggleLock.push(id);
      closeMenus();
      emit();
    },
    setLabel: (id: number, label: string | null) => {
      calls.setLabel.push([id, label]);
      options.setLabel?.(id, label);
      closeMenus();
      emit();
    },
    setMarker: (id: number, marker: Marker | null) => {
      calls.setMarker.push([id, marker]);
      options.setMarker?.(id, marker);
      closeMenus();
      emit();
    },
    getMarkerFilter: () => markerFilter,
    setMarkerFilter: (marker: Marker | null) => {
      calls.setMarkerFilter.push(marker);
      markerFilter = markerFilter === marker ? null : marker;
      emit();
    },
    setCommand: async (id: number, command: string) => {
      calls.setCommand.push([id, command]);
      await options.setCommand?.(id, command);
      closeMenus();
      emit();
    },
    insertParent: async (id: number, command: string) => {
      calls.insertParent.push([id, command]);
      await options.insertParent?.(id, command);
      closeMenus();
      emit();
    },
    deleteKnot: (id: number) => {
      calls.deleteKnot.push(id);
      options.deleteKnot?.(id);
      closeMenus();
      emit();
    },
    spliceKnot: (id: number) => {
      calls.spliceKnot.push(id);
      closeMenus();
      emit();
    },
    replayToKnot: async (id: number) => {
      calls.replayToKnot.push(id);
      await options.replayToKnot?.(id);
      closeMenus();
      emit();
    },
    replayAll: async () => {
      calls.replayAllCount++;
      await options.replayAll?.();
      closeMenus();
      emit();
    },
    undo: () => {
      calls.undoCount++;
      closeMenus();
      emit();
    },
    redo: () => {
      calls.redoCount++;
      closeMenus();
      emit();
    },
    getShowDynamicState: () => showDynamicState,
    toggleShowDynamicState: () => {
      calls.toggleShowDynamicStateCount++;
      showDynamicState = !showDynamicState;
      emit();
    },
    toggleFixedWidth: () => {
      calls.toggleFixedWidthCount++;
      tree = tree.setFixedWidth(!tree.getFixedWidth());
      emit();
    },
    getProjectRoot: () => options.getProjectRoot?.() ?? '/fake/project/root',
    traceKnot: async (id: number) => {
      calls.traceKnot.push(id);
      const result = (await options.traceKnot?.(id)) ?? null;
      emit();
      return result;
    },
    traceStartup: async () => {
      calls.traceStartupCount++;
      const result = (await options.traceStartup?.()) ?? null;
      emit();
      return result;
    }
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function get(url: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() })
        );
      })
      .on('error', reject);
  });
}

function post(url: string, body: unknown): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      url,
      { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
      }
    );
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

describe('SkeinService', () => {
  let service: SkeinService;

  beforeEach(async () => {
    service = new SkeinService({ port: 0, host: 'localhost', mediaRoot: MEDIA_ROOT });
    await service.start();
  });

  afterEach(async () => {
    await service.stop();
  });

  describe('GET /', () => {
    it('shows a placeholder when no session is active', async () => {
      const res = await get(`http://localhost:${service.getPort()}/`);
      expect(res.status).toBe(200);
      expect(res.body).toContain('No skein session running');
    });

    it('renders the active session once one is set', async () => {
      const tree = SkeinTree.newTree('dgdebug', 25002);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await get(`http://localhost:${service.getPort()}/`);
      expect(res.body).toContain('id="knot-0"');
    });

    // extension.ts bakes VS Code's active color theme into this iframe's own src as ?theme= (see
    // render.ts's renderPage doc comment for why a query param, not a live SSE push) - defaulting
    // unrecognized/missing values to light keeps this route working even for a plain browser tab
    // with no theme param at all.
    it('defaults <html data-theme> to light with no ?theme= param', async () => {
      const res = await get(`http://localhost:${service.getPort()}/`);
      expect(res.body).toContain('<html lang="en" data-theme="light">');
    });

    it('honors ?theme=dark', async () => {
      const res = await get(`http://localhost:${service.getPort()}/?theme=dark`);
      expect(res.body).toContain('<html lang="en" data-theme="dark">');
    });
  });

  describe('GET /events', () => {
    it('sends the focus/reset execute-script on connect, so the command input is focused on first load without relying on cross-frame focus tricks', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const chunks: string[] = [];
      const req = http.get(`http://localhost:${service.getPort()}/events`, (res) => {
        res.on('data', (chunk) => chunks.push(chunk.toString()));
      });
      try {
        await waitFor(() => chunks.join('').includes('resetAndFocusCommandInput'));
        const payload = chunks.join('');
        expect(payload).toContain('data-effect="el.remove()"');
      } finally {
        req.destroy();
      }
    });

    it('pushes a datastar-patch-elements event when the active session changes', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const chunks: string[] = [];
      const req = http.get(`http://localhost:${service.getPort()}/events`, (res) => {
        res.on('data', (chunk) => chunks.push(chunk.toString()));
      });

      try {
        // The connect-time patch (sent immediately to cover the render/connect race).
        await waitFor(() => chunks.length > 0);
        chunks.length = 0;

        fake.emitChange();

        await waitFor(() => chunks.length > 0);
        const payload = chunks.join('');
        expect(payload).toContain('event: datastar-patch-elements');
        expect(payload).toContain('data: elements <div id="skein-app" class="');
      } finally {
        req.destroy();
      }
    });

    it('stops pushing to a session that is no longer active', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');
      service.setActiveSession(undefined, undefined);

      const chunks: string[] = [];
      const req = http.get(`http://localhost:${service.getPort()}/events`, (res) => {
        res.on('data', (chunk) => chunks.push(chunk.toString()));
      });

      try {
        await waitFor(() => chunks.length > 0);
        chunks.length = 0;

        fake.emitChange();
        // Give any (incorrect) push a moment to arrive, then assert none did.
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(chunks.join('')).toBe('');
      } finally {
        req.destroy();
      }
    });
  });

  describe('POST /actions/send-command', () => {
    it('400s when no session is active', async () => {
      const res = await post(`http://localhost:${service.getPort()}/actions/send-command`, { newCommand: 'look' });
      expect(res.status).toBe(400);
    });

    it('runs the normalized command against the active session and returns 204', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/send-command`, {
        newCommand: '  take   orb  '
      });

      expect(res.status).toBe(204);
      expect(fake.runCommandCalls).toEqual(['take orb']);
    });

    it('lowercases the command before running it', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/send-command`, {
        newCommand: 'Take Orb'
      });

      expect(res.status).toBe(204);
      expect(fake.runCommandCalls).toEqual(['take orb']);
    });

    it('no-ops (204, no runCommand call) for a blank command', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/send-command`, { newCommand: '   ' });

      expect(res.status).toBe(204);
      expect(fake.runCommandCalls).toEqual([]);
    });

    it('500s when the session fails to run the command, without broadcasting the focus script', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree, {
        runCommand: () => {
          throw new Error('process died');
        }
      });
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const chunks: string[] = [];
      const req = http.get(`http://localhost:${service.getPort()}/events`, (res) => {
        res.on('data', (chunk) => chunks.push(chunk.toString()));
      });
      try {
        await waitFor(() => chunks.length > 0);
        chunks.length = 0;

        const res = await post(`http://localhost:${service.getPort()}/actions/send-command`, {
          newCommand: 'look'
        });
        expect(res.status).toBe(500);

        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(chunks.join('')).not.toContain('resetAndFocusCommandInput');
      } finally {
        req.destroy();
      }
    });

    it('broadcasts a self-removing execute-script event to focus/reset the input after a successful command', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const chunks: string[] = [];
      const req = http.get(`http://localhost:${service.getPort()}/events`, (res) => {
        res.on('data', (chunk) => chunks.push(chunk.toString()));
      });
      try {
        await waitFor(() => chunks.length > 0);
        chunks.length = 0;

        await post(`http://localhost:${service.getPort()}/actions/send-command`, { newCommand: 'look' });

        await waitFor(() => chunks.join('').includes('resetAndFocusCommandInput'));
        const payload = chunks.join('');
        // Content patch (from runCommand's emitted 'change') arrives before the script patch.
        expect(payload.indexOf('data: elements <div id="skein-app" class="')).toBeLessThan(
          payload.indexOf('resetAndFocusCommandInput')
        );
        expect(payload).toContain('data: mode append');
        expect(payload).toContain('data: selector body');
        expect(payload).toContain('data-effect="el.remove()"');
        // Bare call, not scrolled to a specific knot - correct here since the just-run command's
        // new response is always the newest thing on screen, right above the input already.
        expect(payload).toContain('resetAndFocusCommandInput()');
      } finally {
        req.destroy();
      }
    });
  });

  describe('POST /actions/send-keystroke', () => {
    it('400s when no session is active', async () => {
      const res = await post(`http://localhost:${service.getPort()}/actions/send-keystroke`, { newKeystroke: 'x' });
      expect(res.status).toBe(400);
    });

    it('runs a single-character keystroke against the active session and returns 204', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/send-keystroke`, { newKeystroke: 'x' });

      expect(res.status).toBe(204);
      expect(fake.runCommandCalls).toEqual(['x']);
    });

    it.each(['enter', 'space', 'backspace'])('runs the special keystroke name "%s" as-is', async (name) => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      await post(`http://localhost:${service.getPort()}/actions/send-keystroke`, { newKeystroke: name });

      expect(fake.runCommandCalls).toEqual([name]);
    });

    it('normalizes a literal space character to "space" - same as the dedicated button, so it isn\'t recorded as a different sibling command', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      await post(`http://localhost:${service.getPort()}/actions/send-keystroke`, { newKeystroke: ' ' });

      expect(fake.runCommandCalls).toEqual(['space']);
    });

    it('no-ops (204, no runCommand call) for a multi-character or empty keystroke', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/send-keystroke`, { newKeystroke: 'xy' });

      expect(res.status).toBe(204);
      expect(fake.runCommandCalls).toEqual([]);
    });

    it('500s when the session fails to run the keystroke', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree, {
        runCommand: () => {
          throw new Error('process died');
        }
      });
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/send-keystroke`, { newKeystroke: 'x' });
      expect(res.status).toBe(500);
    });
  });

  describe('POST /actions/select-knot', () => {
    it('400s when no session is active', async () => {
      const res = await post(`http://localhost:${service.getPort()}/actions/select-knot`, { knotId: 1 });
      expect(res.status).toBe(400);
    });

    it('400s when knotId is missing or not a number', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/select-knot`, { knotId: 'nope' });
      expect(res.status).toBe(400);
    });

    it('calls setActiveKnot and returns 204', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/select-knot`, { knotId: 1 });

      expect(res.status).toBe(204);
      expect(fake.calls.setActiveKnot).toEqual([1]);
    });

    // Regression: this used to broadcast a bare resetAndFocusCommandInput() (scrolling only the
    // command input into view), which happened to land on the right knot only when the clicked
    // knot was already the transcript's leaf - clicking any ancestor scrolled straight past it to
    // the bottom instead, since the transcript keeps showing the whole spine regardless of which
    // knot on it was selected (tree.ts's selectKnot never truncates it). Passing the knotId lets
    // main.js scroll that knot's own row into view instead.
    it("broadcasts the focus/reset execute-script with the selected knot's id, so it scrolls to that knot", async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const chunks: string[] = [];
      const req = http.get(`http://localhost:${service.getPort()}/events`, (res) => {
        res.on('data', (chunk) => chunks.push(chunk.toString()));
      });
      try {
        await waitFor(() => chunks.length > 0);
        chunks.length = 0;

        await post(`http://localhost:${service.getPort()}/actions/select-knot`, { knotId: 1 });

        await waitFor(() => chunks.join('').includes('resetAndFocusCommandInput'));
        expect(chunks.join('')).toContain('resetAndFocusCommandInput(1)');
      } finally {
        req.destroy();
      }
    });

    it("closes any other knot's open menu - plain navigation means the user is done with it", async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      await post(`http://localhost:${service.getPort()}/actions/open-graph-menu`, { knotId: 1 });
      let res = await get(`http://localhost:${service.getPort()}/`);
      expect(res.body).toContain('<details class="dropdown dropdown-right font-sans" open style="anchor-name: --knot-menu-graph-1">');

      await post(`http://localhost:${service.getPort()}/actions/select-knot`, { knotId: 0 });
      res = await get(`http://localhost:${service.getPort()}/`);
      expect(res.body).not.toContain('<details class="dropdown dropdown-right font-sans" open style="anchor-name: --knot-menu-graph-1">');
    });
  });

  describe('POST /actions/navigate-spine', () => {
    it('400s when no session is active', async () => {
      const res = await post(`http://localhost:${service.getPort()}/actions/navigate-spine`, { direction: 'up' });
      expect(res.status).toBe(400);
    });

    it('400s for a missing or unrecognized direction, without calling navigateSpine', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const missing = await post(`http://localhost:${service.getPort()}/actions/navigate-spine`, {});
      const bogus = await post(`http://localhost:${service.getPort()}/actions/navigate-spine`, { direction: 'sideways' });

      expect(missing.status).toBe(400);
      expect(bogus.status).toBe(400);
      expect(fake.calls.navigateSpine).toEqual([]);
    });

    it.each(['up', 'down', 'left', 'right', 'first', 'last'])('calls navigateSpine with direction "%s" and returns 204', async (direction) => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/navigate-spine`, { direction });

      expect(res.status).toBe(204);
      expect(fake.calls.navigateSpine).toEqual([direction]);
    });

    // Regression-shaped: unlike select-knot (which gets its target knotId from the request body
    // and can broadcast it directly - see the test above), this route computes the target
    // server-side, so the focus/scroll script has to be built from the session's own post-
    // navigation active knot, not anything the client sent.
    it("broadcasts the focus/reset execute-script with the active knot's id after navigating", async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' }).setActiveKnotId(1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const chunks: string[] = [];
      const req = http.get(`http://localhost:${service.getPort()}/events`, (res) => {
        res.on('data', (chunk) => chunks.push(chunk.toString()));
      });
      try {
        await waitFor(() => chunks.length > 0);
        chunks.length = 0;

        await post(`http://localhost:${service.getPort()}/actions/navigate-spine`, { direction: 'up' });

        await waitFor(() => chunks.join('').includes('resetAndFocusCommandInput'));
        // The fake's navigateSpine doesn't itself move the tree's active knot (see its own doc
        // comment) - so this asserts the route reads getTree().getActiveKnotId() fresh after
        // calling it, which here is still knot 1, exactly as the test tree was constructed.
        expect(chunks.join('')).toContain('resetAndFocusCommandInput(1)');
      } finally {
        req.destroy();
      }
    });

    it('500s when navigateSpine throws', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree, {
        navigateSpine: () => {
          throw new Error('boom');
        }
      });
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/navigate-spine`, { direction: 'up' });
      expect(res.status).toBe(500);
    });
  });

  describe('POST /actions/new-child', () => {
    it('400s when no session is active', async () => {
      const res = await post(`http://localhost:${service.getPort()}/actions/new-child`, { knotId: 1 });
      expect(res.status).toBe(400);
    });

    it('400s when knotId is missing or not a number', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/new-child`, { knotId: 'nope' });
      expect(res.status).toBe(400);
    });

    it('calls session.newChild and returns 204 - distinct from select-knot, see session.ts', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/new-child`, { knotId: 1 });

      expect(res.status).toBe(204);
      expect(fake.calls.newChild).toEqual([1]);
      expect(fake.calls.setActiveKnot).toEqual([]);
    });

    it("broadcasts the focus/reset execute-script with the target knot's id - the user is about to type the new command", async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const chunks: string[] = [];
      const req = http.get(`http://localhost:${service.getPort()}/events`, (res) => {
        res.on('data', (chunk) => chunks.push(chunk.toString()));
      });
      try {
        await waitFor(() => chunks.length > 0);
        chunks.length = 0;

        await post(`http://localhost:${service.getPort()}/actions/new-child`, { knotId: 1 });

        await waitFor(() => chunks.join('').includes('resetAndFocusCommandInput'));
        expect(chunks.join('')).toContain('resetAndFocusCommandInput(1)');
      } finally {
        req.destroy();
      }
    });
  });

  describe('POST /actions/open-graph-menu, open-transcript-menu', () => {
    for (const [route, callKey] of [
      ['open-graph-menu', 'openGraphMenu'],
      ['open-transcript-menu', 'openTranscriptMenu']
    ] as const) {
      it(`${route}: 400s with no session, else calls session.${callKey} and returns 204`, async () => {
        const noSessionRes = await post(`http://localhost:${service.getPort()}/actions/${route}`, { knotId: 1 });
        expect(noSessionRes.status).toBe(400);

        const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
        const fake = createFakeSession(tree);
        service.setActiveSession(fake as unknown as SkeinSession, 'default');

        const res = await post(`http://localhost:${service.getPort()}/actions/${route}`, { knotId: 1 });

        expect(res.status).toBe(204);
        expect(fake.calls[callKey]).toEqual([1]);
      });

      it(`${route}: 400s when knotId is missing or not a number`, async () => {
        const tree = SkeinTree.newTree('dgdebug', 1);
        const fake = createFakeSession(tree);
        service.setActiveSession(fake as unknown as SkeinSession, 'default');

        const res = await post(`http://localhost:${service.getPort()}/actions/${route}`, { knotId: 'nope' });
        expect(res.status).toBe(400);
      });

      it(`${route}: 500s when the session method throws`, async () => {
        const tree = SkeinTree.newTree('dgdebug', 1);
        const fake = { ...createFakeSession(tree), [callKey]: () => { throw new Error('no such knot'); } };
        service.setActiveSession(fake as unknown as SkeinSession, 'default');

        const res = await post(`http://localhost:${service.getPort()}/actions/${route}`, { knotId: 999 });
        expect(res.status).toBe(500);
      });
    }

    it('opening the graph pane\'s menu does not open the transcript\'s, and vice versa', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      await post(`http://localhost:${service.getPort()}/actions/open-graph-menu`, { knotId: 1 });
      expect(fake.getGraphMenuId()).toBe(1);
      expect(fake.getTranscriptMenuId()).toBeNull();

      await post(`http://localhost:${service.getPort()}/actions/open-transcript-menu`, { knotId: 1 });
      expect(fake.getGraphMenuId()).toBeNull();
      expect(fake.getTranscriptMenuId()).toBe(1);
    });
  });

  describe('POST /actions/bless-knot, bless-changes, toggle-lock, toggle-tree-node, delete-knot, splice-knot, replay-to', () => {
    const routes: [string, keyof ReturnType<typeof createFakeSession>['calls']][] = [
      ['bless-knot', 'blessKnot'],
      ['bless-changes', 'blessChanges'],
      ['toggle-lock', 'toggleLock'],
      ['toggle-tree-node', 'toggleTreeNode'],
      ['delete-knot', 'deleteKnot'],
      ['splice-knot', 'spliceKnot'],
      ['replay-to', 'replayToKnot']
    ];

    for (const [route, callKey] of routes) {
      it(`${route}: 400s with no session, else calls session.${callKey} with the knot id and returns 204`, async () => {
        const noSessionRes = await post(`http://localhost:${service.getPort()}/actions/${route}`, { knotId: 1 });
        expect(noSessionRes.status).toBe(400);

        const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
        const fake = createFakeSession(tree);
        service.setActiveSession(fake as unknown as SkeinSession, 'default');

        const res = await post(`http://localhost:${service.getPort()}/actions/${route}`, { knotId: 1 });

        expect(res.status).toBe(204);
        expect(fake.calls[callKey]).toEqual([1]);
      });
    }

    it('500s when the session method throws', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = {
        ...createFakeSession(tree),
        blessKnot: () => {
          throw new Error('nope');
        }
      };
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/bless-knot`, { knotId: 0 });
      expect(res.status).toBe(500);
    });

    it('409s and broadcasts an error flash (not a 500) when deleteKnot rejects a locked descendant - an expected, user-facing rejection, not a bug', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
      const fake = createFakeSession(tree, {
        deleteKnot: (): void => {
          throw new KnotLockedError();
        }
      });
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const chunks: string[] = [];
      const req = http.get(`http://localhost:${service.getPort()}/events`, (res) => {
        res.on('data', (chunk) => chunks.push(chunk.toString()));
      });
      try {
        await waitFor(() => chunks.length > 0); // the connect-time patch
        chunks.length = 0;

        const res = await post(`http://localhost:${service.getPort()}/actions/delete-knot`, { knotId: 1 });

        expect(res.status).toBe(409);
        await waitFor(() => chunks.join('').includes('sk.showFlash'));
        expect(chunks.join('')).toContain(
          `sk.showFlash(${JSON.stringify('Cannot delete: this knot or one of its descendants is locked or labeled.')}, ${JSON.stringify('error')})`
        );
      } finally {
        req.destroy();
      }
    });

    it('closes an open knot menu even when the action fails - the popover was otherwise left stuck open (no successful "change" ever fires to morph it closed)', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
      const fake = createFakeSession(tree, {
        deleteKnot: (): void => {
          throw new KnotLockedError();
        }
      });
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      await post(`http://localhost:${service.getPort()}/actions/open-graph-menu`, { knotId: 1 });
      const res = await post(`http://localhost:${service.getPort()}/actions/delete-knot`, { knotId: 1 });
      expect(res.status).toBe(409);

      const page = await get(`http://localhost:${service.getPort()}/`);
      expect(page.body).not.toContain('<details class="dropdown dropdown-right font-sans" open style="anchor-name: --knot-menu-graph-1">');
    });

    it("closes an open knot menu after a successful action - the user is done with it once they've used it", async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      await post(`http://localhost:${service.getPort()}/actions/open-graph-menu`, { knotId: 1 });
      await post(`http://localhost:${service.getPort()}/actions/toggle-lock`, { knotId: 1 });

      const page = await get(`http://localhost:${service.getPort()}/`);
      expect(page.body).not.toContain('<details class="dropdown dropdown-right font-sans" open style="anchor-name: --knot-menu-graph-1">');
    });

    describe('acknowledging flash', () => {
      const flashRoutes: [string, string][] = [
        ['bless-knot', 'Knot blessed'],
        ['bless-changes', 'Transcript blessed'],
        ['replay-to', 'Replayed to knot']
      ];

      for (const [route, message] of flashRoutes) {
        it(`${route} broadcasts an acknowledging "${message}" flash`, async () => {
          const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
          const fake = createFakeSession(tree);
          service.setActiveSession(fake as unknown as SkeinSession, 'default');

          const chunks: string[] = [];
          const req = http.get(`http://localhost:${service.getPort()}/events`, (res) => {
            res.on('data', (chunk) => chunks.push(chunk.toString()));
          });
          try {
            await waitFor(() => chunks.length > 0); // the connect-time patch
            chunks.length = 0;

            await post(`http://localhost:${service.getPort()}/actions/${route}`, { knotId: 1 });

            await waitFor(() => chunks.join('').includes('sk.showFlash'));
            expect(chunks.join('')).toContain(`sk.showFlash(${JSON.stringify(message)})`);
          } finally {
            req.destroy();
          }
        });
      }

      it('toggle-lock does not broadcast a flash - not every action warrants one', async () => {
        const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
        const fake = createFakeSession(tree);
        service.setActiveSession(fake as unknown as SkeinSession, 'default');

        const chunks: string[] = [];
        const req = http.get(`http://localhost:${service.getPort()}/events`, (res) => {
          res.on('data', (chunk) => chunks.push(chunk.toString()));
        });
        try {
          await waitFor(() => chunks.length > 0);
          chunks.length = 0;

          await post(`http://localhost:${service.getPort()}/actions/toggle-lock`, { knotId: 1 });
          // Give an (incorrect) broadcast a moment to arrive, then confirm none did - only the
          // ordinary tree-change patch should have.
          await new Promise((resolve) => setTimeout(resolve, 100));
          expect(chunks.join('')).not.toContain('sk.showFlash');
        } finally {
          req.destroy();
        }
      });
    });
  });

  describe('POST /actions/set-label', () => {
    it('400s when no session is active', async () => {
      const res = await post(`http://localhost:${service.getPort()}/actions/set-label`, { knotId: 1, label: 'x' });
      expect(res.status).toBe(400);
    });

    it('sets a trimmed label and returns 204', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/set-label`, {
        knotId: 1,
        label: '  checkpoint  '
      });

      expect(res.status).toBe(204);
      expect(fake.calls.setLabel).toEqual([[1, 'checkpoint']]);
    });

    it('treats a blank label as clearing it (null)', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      await post(`http://localhost:${service.getPort()}/actions/set-label`, { knotId: 1, label: '   ' });

      expect(fake.calls.setLabel).toEqual([[1, null]]);
    });

    it('409s with a JSON {error} body for a duplicate label - the modal reads this to show inline, not a generic 500', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
      const fake = createFakeSession(tree, {
        setLabel: () => {
          throw new LabelConflictError('checkpoint');
        }
      });
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/set-label`, { knotId: 1, label: 'checkpoint' });

      expect(res.status).toBe(409);
      expect(JSON.parse(res.body)).toEqual({ error: 'Label "checkpoint" is already used by another knot.' });
    });

    it('500s for any other setLabel failure', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
      const fake = createFakeSession(tree, {
        setLabel: () => {
          throw new Error('disk full');
        }
      });
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/set-label`, { knotId: 1, label: 'checkpoint' });

      expect(res.status).toBe(500);
    });
  });

  describe('POST /actions/set-marker', () => {
    it('400s when no session is active', async () => {
      const res = await post(`http://localhost:${service.getPort()}/actions/set-marker`, { knotId: 1, marker: 2 });
      expect(res.status).toBe(400);
    });

    it('sets a marker and returns 204', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/set-marker`, { knotId: 1, marker: 3 });

      expect(res.status).toBe(204);
      expect(fake.calls.setMarker).toEqual([[1, 3]]);
    });

    it('treats a missing/invalid marker as clearing it (null)', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      await post(`http://localhost:${service.getPort()}/actions/set-marker`, { knotId: 1 });

      expect(fake.calls.setMarker).toEqual([[1, null]]);
    });

    it('500s for any setMarker failure', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
      const fake = createFakeSession(tree, {
        setMarker: () => {
          throw new Error('disk full');
        }
      });
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/set-marker`, { knotId: 1, marker: 1 });

      expect(res.status).toBe(500);
    });
  });

  describe('POST /actions/set-marker-filter', () => {
    it('400s when no session is active', async () => {
      const res = await post(`http://localhost:${service.getPort()}/actions/set-marker-filter`, { marker: 1 });
      expect(res.status).toBe(400);
    });

    it('400s for a missing or invalid marker', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const missing = await post(`http://localhost:${service.getPort()}/actions/set-marker-filter`, {});
      expect(missing.status).toBe(400);

      const invalid = await post(`http://localhost:${service.getPort()}/actions/set-marker-filter`, { marker: 99 });
      expect(invalid.status).toBe(400);
    });

    it('sets the filter and returns 204', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/set-marker-filter`, { marker: 2 });

      expect(res.status).toBe(204);
      expect(fake.calls.setMarkerFilter).toEqual([2]);
    });
  });

  describe('POST /actions/set-command', () => {
    it('400s when no session is active', async () => {
      const res = await post(`http://localhost:${service.getPort()}/actions/set-command`, { knotId: 1, command: 'look' });
      expect(res.status).toBe(400);
    });

    it('renames the command (untrimmed body forwarded as-is - session.ts trims) and returns 204', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/set-command`, {
        knotId: 1,
        command: 'examine room'
      });

      expect(res.status).toBe(204);
      expect(fake.calls.setCommand).toEqual([[1, 'examine room']]);
    });

    it('treats a missing/non-string command as an empty string, not a crash', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      await post(`http://localhost:${service.getPort()}/actions/set-command`, { knotId: 1 });

      expect(fake.calls.setCommand).toEqual([[1, '']]);
    });

    it('500s for any other setCommand failure', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
      const fake = createFakeSession(tree, {
        setCommand: () => {
          throw new Error('disk full');
        }
      });
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/set-command`, { knotId: 1, command: 'examine room' });

      expect(res.status).toBe(500);
    });
  });

  describe('POST /actions/insert-parent', () => {
    it('400s when no session is active', async () => {
      const res = await post(`http://localhost:${service.getPort()}/actions/insert-parent`, { knotId: 1, command: 'wait' });
      expect(res.status).toBe(400);
    });

    it('calls insertParent and returns 204', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/insert-parent`, { knotId: 1, command: 'wait' });

      expect(res.status).toBe(204);
      expect(fake.calls.insertParent).toEqual([[1, 'wait']]);
    });

    it('treats a missing/non-string command as an empty string, not a crash', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      await post(`http://localhost:${service.getPort()}/actions/insert-parent`, { knotId: 1 });

      expect(fake.calls.insertParent).toEqual([[1, '']]);
    });

    it('500s for any other insertParent failure', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
      const fake = createFakeSession(tree, {
        insertParent: () => {
          throw new Error('disk full');
        }
      });
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/insert-parent`, { knotId: 1, command: 'wait' });

      expect(res.status).toBe(500);
    });

    // Unlike set-command (which doesn't move the active knot), a successful insert navigates to
    // the newly inserted parent - this asserts the route reads getTree().getActiveKnotId() fresh
    // after calling insertParent, same as handleNavigateSpine.
    it("broadcasts the focus/reset execute-script with the active knot's id after a successful insert", async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' }).setActiveKnotId(1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const chunks: string[] = [];
      const req = http.get(`http://localhost:${service.getPort()}/events`, (res) => {
        res.on('data', (chunk) => chunks.push(chunk.toString()));
      });
      try {
        await waitFor(() => chunks.length > 0);
        chunks.length = 0;

        await post(`http://localhost:${service.getPort()}/actions/insert-parent`, { knotId: 1, command: 'wait' });

        await waitFor(() => chunks.join('').includes('resetAndFocusCommandInput'));
        expect(chunks.join('')).toContain('resetAndFocusCommandInput(1)');
      } finally {
        req.destroy();
      }
    });
  });

  describe('POST /actions/seek-status', () => {
    it('400s when no session is active', async () => {
      const res = await post(`http://localhost:${service.getPort()}/actions/seek-status`, { seekStatus: 'new' });
      expect(res.status).toBe(400);
    });

    it('400s for a missing or unrecognized status, without calling seekStatus', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const missing = await post(`http://localhost:${service.getPort()}/actions/seek-status`, {});
      const bogus = await post(`http://localhost:${service.getPort()}/actions/seek-status`, { seekStatus: 'valid' });

      expect(missing.status).toBe(400);
      expect(bogus.status).toBe(400);
      expect(fake.calls.seekStatus).toEqual([]);
    });

    it.each(['new', 'error'])('calls seekStatus with status "%s" and returns 204', async (status) => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/seek-status`, { seekStatus: status });

      expect(res.status).toBe(204);
      expect(fake.calls.seekStatus).toEqual([status]);
    });

    it('500s when seekStatus throws', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree, {
        seekStatus: () => {
          throw new Error('boom');
        }
      });
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/seek-status`, { seekStatus: 'new' });
      expect(res.status).toBe(500);
    });
  });

  describe('POST /actions/search', () => {
    it('400s when no session is active', async () => {
      const res = await post(`http://localhost:${service.getPort()}/actions/search`, { searchQuery: 'x' });
      expect(res.status).toBe(400);
    });

    it("204s and the next render shows matching knots, with the command, label, and a highlighted snippet - not the field name or knot id", async () => {
      const tree = SkeinTree.newTree('dgdebug', 1)
        .addChild(0, 'look', { text: 'A dusty room.\n', inputType: 'line' })
        .blessKnot(1)
        .setLabel(1, 'checkpoint');
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/search`, { searchQuery: 'dusty' });
      expect(res.status).toBe(204);

      const page = await get(`http://localhost:${service.getPort()}/`);
      expect(page.body).toContain('&gt; look');
      expect(page.body).toContain('>checkpoint<');
      expect(page.body).toContain('<mark class="bg-warning/60 rounded-sm px-0.5">dusty</mark>');
      expect(page.body).not.toContain('Response');
      expect(page.body).not.toContain('Knot 1');
    });

    it('narrows results on a follow-up search with more text, never broadening them', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1)
        .addChild(0, 'look', { text: 'A dusty room with an orb.\n', inputType: 'line' })
        .addChild(0, 'inventory', { text: 'A dusty, empty sack.\n', inputType: 'line' });
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      await post(`http://localhost:${service.getPort()}/actions/search`, { searchQuery: 'dusty' });
      let page = await get(`http://localhost:${service.getPort()}/`);
      expect(page.body).toContain('&gt; look');
      expect(page.body).toContain('&gt; inventory');

      await post(`http://localhost:${service.getPort()}/actions/search`, { searchQuery: 'dusty orb' });
      page = await get(`http://localhost:${service.getPort()}/`);
      expect(page.body).toContain('&gt; look');
      expect(page.body).not.toContain('&gt; inventory');
    });

    // dgdebug's real output carries ANSI codes; the escape byte itself is invisible, but the
    // rest of a code like "\x1b[0m" isn't - the literal bug report this guards against.
    it('strips ANSI escape codes from the rendered snippet', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1)
        .addChild(0, 'look', { text: '\x1b[0m\x1b[1mA dusty room.\x1b[0m\n', inputType: 'line' })
        .blessKnot(1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      await post(`http://localhost:${service.getPort()}/actions/search`, { searchQuery: 'dusty' });
      const page = await get(`http://localhost:${service.getPort()}/`);

      expect(page.body).not.toContain('[0m');
      expect(page.body).not.toContain('[1m');
    });

    it('shows no results dropdown for a blank query - clearing the box dismisses it', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'A dusty room.\n', inputType: 'line' });
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      await post(`http://localhost:${service.getPort()}/actions/search`, { searchQuery: 'dusty' });
      await post(`http://localhost:${service.getPort()}/actions/search`, { searchQuery: '' });

      const page = await get(`http://localhost:${service.getPort()}/`);
      expect(page.body).not.toContain('role="listbox"');
    });

    it('treats a missing/non-string searchQuery as an empty string, not a crash', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/search`, {});
      expect(res.status).toBe(204);
    });

    // "Ensure this works when there are many matches" - a tree with far more than MAX_RESULTS
    // matches still returns promptly and tells the user results were truncated.
    it('caps the rendered results and notes when there are more matches than shown', async () => {
      let tree = SkeinTree.newTree('dgdebug', 1);
      for (let i = 0; i < 60; i++) {
        tree = tree.addChild(0, `look ${i}`, { text: `A dusty room ${i}.\n`, inputType: 'line' });
      }
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      await post(`http://localhost:${service.getPort()}/actions/search`, { searchQuery: 'dusty' });
      const page = await get(`http://localhost:${service.getPort()}/`);

      expect(page.body).toContain('Showing 50 of 60 matches');
    });

    it('drops a previous session\'s search query when a new session becomes active', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'A dusty room.\n', inputType: 'line' });
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');
      await post(`http://localhost:${service.getPort()}/actions/search`, { searchQuery: 'dusty' });

      const fake2 = createFakeSession(SkeinTree.newTree('dgdebug', 2));
      service.setActiveSession(fake2 as unknown as SkeinSession, 'other');

      const page = await get(`http://localhost:${service.getPort()}/`);
      expect(page.body).not.toContain('role="listbox"');
    });
  });

  describe('POST /actions/replay-all', () => {
    it('400s when no session is active', async () => {
      const res = await post(`http://localhost:${service.getPort()}/actions/replay-all`, {});
      expect(res.status).toBe(400);
    });

    it('calls session.replayAll and returns 204, with no knotId required', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/replay-all`, {});

      expect(res.status).toBe(204);
      expect(fake.calls.replayAllCount).toBe(1);
    });

    it('broadcasts an acknowledging flash on success', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const chunks: string[] = [];
      const req = http.get(`http://localhost:${service.getPort()}/events`, (res) => {
        res.on('data', (chunk) => chunks.push(chunk.toString()));
      });
      try {
        await waitFor(() => chunks.length > 0);
        chunks.length = 0;

        await post(`http://localhost:${service.getPort()}/actions/replay-all`, {});

        await waitFor(() => chunks.join('').includes('sk.showFlash'));
        expect(chunks.join('')).toContain(`sk.showFlash(${JSON.stringify('Replayed all paths')})`);
      } finally {
        req.destroy();
      }
    });

    it('500s when replayAll rejects', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree, {
        replayAll: () => {
          throw new Error('process died');
        }
      });
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/replay-all`, {});
      expect(res.status).toBe(500);
    });
  });

  describe('SkeinService.withProgress (ProgressHost) / POST /actions/cancel-replay', () => {
    function listenForBroadcastScripts() {
      const chunks: string[] = [];
      const req = http.get(`http://localhost:${service.getPort()}/events`, (res) => {
        res.on('data', (chunk) => chunks.push(chunk.toString()));
      });
      return { chunks, stop: () => req.destroy() };
    }

    it('broadcasts sk.showProgress, an sk.updateProgress per report(), and sk.hideProgress on completion', async () => {
      const { chunks, stop } = listenForBroadcastScripts();
      try {
        await waitFor(() => chunks.length > 0); // the connect-time patch
        chunks.length = 0;

        await service.withProgress({ title: 'Replaying all commands...', cancellable: true }, async (progress) => {
          progress.report({ message: 'look', increment: 50 });
          progress.report({ message: 'take orb', increment: 50 });
        });

        // The SSE writes above land on the server-side socket synchronously, but delivery to this
        // client is a real (loopback) round trip - waitFor before asserting, same as every other
        // SSE test in this file, rather than reading chunks immediately after the await above.
        await waitFor(() => chunks.join('').includes('sk.hideProgress()'));
        const payload = chunks.join('');
        expect(payload).toContain(`sk.showProgress(${JSON.stringify('Replaying all commands...')}, true)`);
        expect(payload).toContain(`sk.updateProgress(50, ${JSON.stringify('look')})`);
        expect(payload).toContain(`sk.updateProgress(100, ${JSON.stringify('take orb')})`);
        expect(payload).toContain('sk.hideProgress()');
      } finally {
        stop();
      }
    });

    // Regression: extension.ts's implicit replay-on-load (runLoadedSession) can start (and, for a
    // short replay, finish) before the webview's iframe has even navigated to GET / and opened
    // its own /events connection - the broadcasts above land in an empty sseClients set and are
    // gone forever, so the progress modal never appeared at all on load, only on a manual click
    // (where the connection already exists). handleSseConnect's currentProgress catch-up fixes
    // this: a client connecting mid-replay must see the modal immediately, not just future
    // updates.
    it('catches a newly-connecting client up on a replay already in progress, without waiting for the next report()', async () => {
      let resolveTask: (() => void) | undefined;
      const withProgressPromise = service.withProgress(
        { title: 'Replaying all commands...', cancellable: true },
        async (progress) => {
          progress.report({ message: 'look', increment: 50 });
          await new Promise<void>((resolve) => {
            resolveTask = resolve;
          });
        }
      );

      const chunks: string[] = [];
      const req = http.get(`http://localhost:${service.getPort()}/events`, (res) => {
        res.on('data', (chunk) => chunks.push(chunk.toString()));
      });
      try {
        await waitFor(() => chunks.join('').includes('sk.showProgress'));
        const payload = chunks.join('');
        expect(payload).toContain(`sk.showProgress(${JSON.stringify('Replaying all commands...')}, true)`);
        expect(payload).toContain(`sk.updateProgress(50, ${JSON.stringify('look')})`);
      } finally {
        resolveTask?.();
        await withProgressPromise;
        req.destroy();
      }
    });

    it('still broadcasts sk.hideProgress when the task throws', async () => {
      const { chunks, stop } = listenForBroadcastScripts();
      try {
        await waitFor(() => chunks.length > 0);
        chunks.length = 0;

        await expect(
          service.withProgress({ title: 'x', cancellable: false }, async () => {
            throw new Error('boom');
          })
        ).rejects.toThrow('boom');

        await waitFor(() => chunks.join('').includes('sk.hideProgress()'));
        expect(chunks.join('')).toContain('sk.hideProgress()');
      } finally {
        stop();
      }
    });

    it('cancel-replay flips the token passed to the in-flight withProgress task', async () => {
      const withProgressPromise = service.withProgress({ title: 'x', cancellable: true }, async (_progress, token) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return token.isCancellationRequested;
      });

      await post(`http://localhost:${service.getPort()}/actions/cancel-replay`, {});
      const wasCancelled = await withProgressPromise;

      expect(wasCancelled).toBe(true);
    });

    it('204s as a no-op when nothing is currently replaying', async () => {
      const res = await post(`http://localhost:${service.getPort()}/actions/cancel-replay`, {});
      expect(res.status).toBe(204);
    });
  });

  describe('POST /actions/save', () => {
    it('400s when no session is active', async () => {
      const res = await post(`http://localhost:${service.getPort()}/actions/save`, {});
      expect(res.status).toBe(400);
    });

    it('400s when the active session has no onSave handler (setActiveSession called without one)', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default'); // no third arg

      const res = await post(`http://localhost:${service.getPort()}/actions/save`, {});
      expect(res.status).toBe(400);
    });

    it('calls the onSave handler and returns 204 - the only path that ever persists', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      let saveCalls = 0;
      service.setActiveSession(fake as unknown as SkeinSession, 'default', async () => {
        saveCalls++;
      });

      const res = await post(`http://localhost:${service.getPort()}/actions/save`, {});

      expect(res.status).toBe(204);
      expect(saveCalls).toBe(1);
    });

    // Regression: a successful save changes no tree, so nothing pushed a re-render - the standalone
    // (dgbuild) navbar kept showing "● Save" / data-dirty="true" until the next unrelated edit, so
    // Save looked like it did nothing.
    it('re-renders after a successful save so the unsaved marker clears (standalone)', async () => {
      const standalone = new SkeinService({ port: 0, host: 'localhost', mediaRoot: MEDIA_ROOT, standalone: true });
      await standalone.start();
      const savedTree = SkeinTree.newTree('dgdebug', 1);
      let current = savedTree;
      const fake = createFakeSession(savedTree);
      const session = { ...fake, getTree: () => current };
      standalone.setActiveSession(session as unknown as SkeinSession, 'default', async () => {});

      const chunks: string[] = [];
      const req = http.get(`http://localhost:${standalone.getPort()}/events`, (res) => {
        res.on('data', (chunk) => chunks.push(chunk.toString()));
      });
      try {
        await waitFor(() => chunks.join('').includes('resetAndFocusCommandInput'));

        current = savedTree.setFixedWidth(true); // an edit, then the change notification
        fake.emitChange();
        await waitFor(() => chunks.join('').includes('data-dirty="true"'));
        expect(standalone.isDirty()).toBe(true);

        chunks.length = 0;
        const res = await post(`http://localhost:${standalone.getPort()}/actions/save`, {});
        expect(res.status).toBe(204);

        await waitFor(() => chunks.join('').includes('data-dirty="false"'));
        await waitFor(() => chunks.join('').includes('sk.showFlash("Saved")'));
        expect(chunks.join('')).not.toContain('data-dirty="true"');
        expect(standalone.isDirty()).toBe(false);
      } finally {
        req.destroy();
        await standalone.stop();
      }
    });

    it('500s when the save handler rejects', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default', async () => {
        throw new Error('disk full');
      });

      const res = await post(`http://localhost:${service.getPort()}/actions/save`, {});
      expect(res.status).toBe(500);
    });

    it('forgets the previous save handler once a different (or no) session becomes active', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      let saveCalls = 0;
      service.setActiveSession(fake as unknown as SkeinSession, 'default', async () => {
        saveCalls++;
      });
      service.setActiveSession(undefined, undefined);

      const res = await post(`http://localhost:${service.getPort()}/actions/save`, {});

      expect(res.status).toBe(400);
      expect(saveCalls).toBe(0);
    });
  });

  describe('POST /actions/close-menus', () => {
    it('400s when no session is active', async () => {
      const res = await post(`http://localhost:${service.getPort()}/actions/close-menus`, {});
      expect(res.status).toBe(400);
    });

    it('closes both open menus and returns 204', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');
      fake.openGraphMenu(1);
      fake.openTranscriptMenu(1);

      const res = await post(`http://localhost:${service.getPort()}/actions/close-menus`, {});

      expect(res.status).toBe(204);
      expect(fake.calls.closeAllMenusCount).toBe(1);
      expect(fake.getGraphMenuId()).toBeNull();
      expect(fake.getTranscriptMenuId()).toBeNull();
    });
  });

  describe('POST /actions/undo, /actions/redo', () => {
    it('400s when no session is active', async () => {
      const undoRes = await post(`http://localhost:${service.getPort()}/actions/undo`, {});
      const redoRes = await post(`http://localhost:${service.getPort()}/actions/redo`, {});
      expect(undoRes.status).toBe(400);
      expect(redoRes.status).toBe(400);
    });

    it('calls session.undo/session.redo and returns 204, with no knotId required', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const undoRes = await post(`http://localhost:${service.getPort()}/actions/undo`, {});
      const redoRes = await post(`http://localhost:${service.getPort()}/actions/redo`, {});

      expect(undoRes.status).toBe(204);
      expect(redoRes.status).toBe(204);
      expect(fake.calls.undoCount).toBe(1);
      expect(fake.calls.redoCount).toBe(1);
    });
  });

  describe('POST /actions/toggle-dynamic-state', () => {
    it('400s when no session is active', async () => {
      const res = await post(`http://localhost:${service.getPort()}/actions/toggle-dynamic-state`, {});
      expect(res.status).toBe(400);
    });

    it('calls session.toggleShowDynamicState and returns 204, with no knotId required', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/toggle-dynamic-state`, {});

      expect(res.status).toBe(204);
      expect(fake.calls.toggleShowDynamicStateCount).toBe(1);
      expect(fake.getShowDynamicState()).toBe(true);
    });
  });

  describe('dynamic-state dialog routes (/actions/dynamic-state-open, -filter, -toggle-kind, -close)', () => {
    function treeWithState(engine: 'dgdebug' | 'frotz' = 'dgdebug'): SkeinTree {
      return SkeinTree.newTree(engine, 1)
        .addChild(0, 'take lamp', { text: 'Taken.\n', inputType: 'line' }) // id 1
        .updateDynamicState(1, {
          flags: new Set(['(#lamp is lit)', '(game started)']),
          vars: {},
          kinds: { '(#lamp is lit)': 'object-flag', '(game started)': 'global-flag' }
        });
    }

    async function page(): Promise<string> {
      return (await get(`http://localhost:${service.getPort()}/`)).body;
    }

    const url = (route: string) => `http://localhost:${service.getPort()}/actions/${route}`;

    it('is not rendered until opened', async () => {
      service.setActiveSession(createFakeSession(treeWithState()) as unknown as SkeinSession, 'default');
      expect(await page()).not.toContain('id="dynamic-state-modal"');
    });

    it('open: renders the dialog for the knot, closing any open knot menu first', async () => {
      const fake = createFakeSession(treeWithState());
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(url('dynamic-state-open'), { knotId: 1 });

      expect(res.status).toBe(204);
      expect(fake.calls.closeAllMenusCount).toBe(1);
      const html = await page();
      expect(html).toContain('id="dynamic-state-modal"');
      expect(html).toContain('Dynamic State — after &quot;take lamp&quot;');
      expect(html).toContain('(#lamp is lit)');
      expect(html).toContain('2 of 2 shown');
    });

    it('open: 400s with no active session; ignores an unknown knot, a missing knotId, and a non-dgdebug engine', async () => {
      expect((await post(url('dynamic-state-open'), { knotId: 1 })).status).toBe(400);

      service.setActiveSession(createFakeSession(treeWithState()) as unknown as SkeinSession, 'default');
      expect((await post(url('dynamic-state-open'), { knotId: 99 })).status).toBe(204);
      expect((await post(url('dynamic-state-open'), {})).status).toBe(204);
      expect(await page()).not.toContain('id="dynamic-state-modal"');

      service.setActiveSession(createFakeSession(treeWithState('frotz')) as unknown as SkeinSession, 'default');
      expect((await post(url('dynamic-state-open'), { knotId: 1 })).status).toBe(204);
      expect(await page()).not.toContain('id="dynamic-state-modal"');
    });

    it('filter: narrows the listing and is echoed back into the field', async () => {
      service.setActiveSession(createFakeSession(treeWithState()) as unknown as SkeinSession, 'default');
      await post(url('dynamic-state-open'), { knotId: 1 });

      expect((await post(url('dynamic-state-filter'), { dynFilter: 'LAMP' })).status).toBe(204);

      const html = await page();
      expect(html).toContain('value="LAMP"');
      expect(html).toContain('1 of 2 shown');
      expect(html).not.toContain('>(game started)<');
    });

    it('toggle-kind: flips a category off and on, and 400s on an unknown kind', async () => {
      service.setActiveSession(createFakeSession(treeWithState()) as unknown as SkeinSession, 'default');
      await post(url('dynamic-state-open'), { knotId: 1 });

      expect((await post(url('dynamic-state-toggle-kind'), { dynKind: 'object-flag' })).status).toBe(204);
      expect(await page()).toContain('1 of 2 shown'); // (#lamp is lit) hidden

      await post(url('dynamic-state-toggle-kind'), { dynKind: 'object-flag' });
      expect(await page()).toContain('2 of 2 shown');

      expect((await post(url('dynamic-state-toggle-kind'), { dynKind: 'bogus' })).status).toBe(400);
      expect((await post(url('dynamic-state-toggle-kind'), {})).status).toBe(400);
    });

    it('close: removes the dialog, but the filter and categories persist for the next opening', async () => {
      service.setActiveSession(createFakeSession(treeWithState()) as unknown as SkeinSession, 'default');
      await post(url('dynamic-state-open'), { knotId: 1 });
      await post(url('dynamic-state-filter'), { dynFilter: 'lamp' });

      expect((await post(url('dynamic-state-close'), {})).status).toBe(204);
      expect(await page()).not.toContain('id="dynamic-state-modal"');

      await post(url('dynamic-state-open'), { knotId: 1 });
      expect(await page()).toContain('value="lamp"');
    });

    it('is dropped (but the filter kept) when the active session changes', async () => {
      service.setActiveSession(createFakeSession(treeWithState()) as unknown as SkeinSession, 'default');
      await post(url('dynamic-state-open'), { knotId: 1 });
      await post(url('dynamic-state-filter'), { dynFilter: 'lamp' });

      service.setActiveSession(createFakeSession(treeWithState()) as unknown as SkeinSession, 'other');

      expect(await page()).not.toContain('id="dynamic-state-modal"');
    });
  });

  describe('POST /actions/toggle-fixed-width', () => {
    it('400s when no session is active', async () => {
      const res = await post(`http://localhost:${service.getPort()}/actions/toggle-fixed-width`, {});
      expect(res.status).toBe(400);
    });

    it('calls session.toggleFixedWidth and returns 204, with no knotId required', async () => {
      const tree = SkeinTree.newTree('dgdebug', 1);
      const fake = createFakeSession(tree);
      service.setActiveSession(fake as unknown as SkeinSession, 'default');

      const res = await post(`http://localhost:${service.getPort()}/actions/toggle-fixed-width`, {});

      expect(res.status).toBe(204);
      expect(fake.calls.toggleFixedWidthCount).toBe(1);
      expect(fake.getTree().getFixedWidth()).toBe(true);
    });
  });

  describe('Trace panel routes (/trace, /trace/events, /trace/source-preview, /actions/trace-*)', () => {
    const DGSAMPLE_ROOT = path.join(__dirname, '__fixtures__', 'project', 'dgsample');
    const RAW_TRACE = [
      '| 1 ENTER (look) src/orb.dg:5',
      '| 2 QUERY (something) src/orb.dg:7',
      '| 2 FOUND (something) src/orb.dg:7'
    ].join('\n');

    describe('GET /trace', () => {
      it('shows a placeholder when nothing has been traced yet', async () => {
        const res = await get(`http://localhost:${service.getPort()}/trace`);
        expect(res.status).toBe(200);
        expect(res.body).toContain('No trace yet');
      });

      it('honors ?theme=dark, defaulting to light otherwise - see the GET / theme tests above', async () => {
        const lightRes = await get(`http://localhost:${service.getPort()}/trace`);
        expect(lightRes.body).toContain('<html lang="en" data-theme="light">');

        const darkRes = await get(`http://localhost:${service.getPort()}/trace?theme=dark`);
        expect(darkRes.body).toContain('<html lang="en" data-theme="dark">');
      });
    });

    describe('POST /actions/trace-knot', () => {
      it('400s when no session is active', async () => {
        const res = await post(`http://localhost:${service.getPort()}/actions/trace-knot`, { knotId: 0 });
        expect(res.status).toBe(400);
      });

      it('400s when knotId is missing/invalid', async () => {
        const tree = SkeinTree.newTree('dgdebug', 1);
        const fake = createFakeSession(tree);
        service.setActiveSession(fake as unknown as SkeinSession, 'default');

        const res = await post(`http://localhost:${service.getPort()}/actions/trace-knot`, {});
        expect(res.status).toBe(400);
      });

      it('400s when session.traceKnot returns null (e.g. root, or a non-dgdebug engine)', async () => {
        const tree = SkeinTree.newTree('dgdebug', 1);
        const fake = createFakeSession(tree, { traceKnot: () => null });
        service.setActiveSession(fake as unknown as SkeinSession, 'default');

        const res = await post(`http://localhost:${service.getPort()}/actions/trace-knot`, { knotId: 0 });
        expect(res.status).toBe(400);
      });

      it('500s when session.traceKnot rejects', async () => {
        const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
        const fake = createFakeSession(tree, {
          traceKnot: () => {
            throw new Error('process died');
          }
        });
        service.setActiveSession(fake as unknown as SkeinSession, 'default');

        const res = await post(`http://localhost:${service.getPort()}/actions/trace-knot`, { knotId: 1 });
        expect(res.status).toBe(500);
      });

      it("parses the raw response into the trace tree, labels it with the knot's own command, and broadcasts it over /trace/events", async () => {
        const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
        const fake = createFakeSession(tree, { traceKnot: (id) => (id === 1 ? RAW_TRACE : null) });
        service.setActiveSession(fake as unknown as SkeinSession, 'default');

        const chunks: string[] = [];
        const req = http.get(`http://localhost:${service.getPort()}/trace/events`, (res) => {
          res.on('data', (chunk) => chunks.push(chunk.toString()));
        });
        try {
          await waitFor(() => chunks.length > 0);
          chunks.length = 0;

          const res = await post(`http://localhost:${service.getPort()}/actions/trace-knot`, { knotId: 1 });
          expect(res.status).toBe(204);
          expect(fake.calls.traceKnot).toEqual([1]);

          await waitFor(() => chunks.join('').includes('(look)'));
          const broadcast = chunks.join('');
          expect(broadcast).toContain('(look)');
          expect(broadcast).toContain('ENTER');

          const page = await get(`http://localhost:${service.getPort()}/trace`);
          expect(page.body).toContain('(look)');
          expect(page.body).toContain('src/orb.dg:5');
        } finally {
          req.destroy();
        }
      });

      it('displays an absolute source path relative to the project root, not verbatim', async () => {
        const absoluteRawTrace = `| 1 ENTER (look) ${path.join(DGSAMPLE_ROOT, 'src', 'orb.dg')}:5`;
        const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
        const fake = createFakeSession(tree, {
          traceKnot: (id) => (id === 1 ? absoluteRawTrace : null),
          getProjectRoot: () => DGSAMPLE_ROOT
        });
        service.setActiveSession(fake as unknown as SkeinSession, 'default');

        await post(`http://localhost:${service.getPort()}/actions/trace-knot`, { knotId: 1 });

        const page = await get(`http://localhost:${service.getPort()}/trace`);
        expect(page.body).toContain('src/orb.dg:5');
        expect(page.body).not.toContain(DGSAMPLE_ROOT);
      });

      it('calls onTraceRequested (revealing the panel) before attempting the trace, even when it then 400s - but not when the request itself is malformed', async () => {
        const onTraceRequested = jest.fn();
        const revealingService = new SkeinService({ port: 0, host: 'localhost', mediaRoot: MEDIA_ROOT, onTraceRequested });
        await revealingService.start();
        try {
          const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
          const fake = createFakeSession(tree, { traceKnot: (id) => (id === 1 ? RAW_TRACE : null) });

          // No active session yet - never gets far enough to reveal anything.
          await post(`http://localhost:${revealingService.getPort()}/actions/trace-knot`, { knotId: 1 });
          expect(onTraceRequested).not.toHaveBeenCalled();

          revealingService.setActiveSession(fake as unknown as SkeinSession, 'default');

          // Malformed body (no knotId) - a client error caught before any real work starts.
          await post(`http://localhost:${revealingService.getPort()}/actions/trace-knot`, {});
          expect(onTraceRequested).not.toHaveBeenCalled();

          // Valid knotId that traceKnot then rejects (no such knot, per the fake above) - still
          // reveals the panel first, since "show the spinner, then do the work" doesn't know the
          // outcome yet at reveal time.
          await post(`http://localhost:${revealingService.getPort()}/actions/trace-knot`, { knotId: 999 });
          expect(onTraceRequested).toHaveBeenCalledTimes(1);

          await post(`http://localhost:${revealingService.getPort()}/actions/trace-knot`, { knotId: 1 });
          expect(onTraceRequested).toHaveBeenCalledTimes(2);
        } finally {
          await revealingService.stop();
        }
      });

      it('broadcasts a loading state immediately, before the trace itself resolves', async () => {
        const tree = SkeinTree.newTree('dgdebug', 1).addChild(0, 'look', { text: 'a', inputType: 'line' });
        let resolveTrace: (value: string | null) => void = () => {};
        const fake = createFakeSession(tree, {
          traceKnot: () => new Promise<string | null>((resolve) => { resolveTrace = resolve; })
        });
        service.setActiveSession(fake as unknown as SkeinSession, 'default');

        const chunks: string[] = [];
        const req = http.get(`http://localhost:${service.getPort()}/trace/events`, (res) => {
          res.on('data', (chunk) => chunks.push(chunk.toString()));
        });
        try {
          await waitFor(() => chunks.length > 0);
          chunks.length = 0;

          const postPromise = post(`http://localhost:${service.getPort()}/actions/trace-knot`, { knotId: 1 });
          await waitFor(() => chunks.join('').includes('loading-spinner'));

          const pageWhileLoading = await get(`http://localhost:${service.getPort()}/trace`);
          expect(pageWhileLoading.body).toContain('loading-spinner');

          resolveTrace(RAW_TRACE);
          await postPromise;

          const pageAfter = await get(`http://localhost:${service.getPort()}/trace`);
          expect(pageAfter.body).not.toContain('loading-spinner');
          expect(pageAfter.body).toContain('(look)');
        } finally {
          req.destroy();
        }
      });
    });

    describe('POST /actions/trace-startup', () => {
      it('400s when no session is active', async () => {
        const res = await post(`http://localhost:${service.getPort()}/actions/trace-startup`, {});
        expect(res.status).toBe(400);
      });

      it('400s when session.traceStartup returns null', async () => {
        const tree = SkeinTree.newTree('dgdebug', 1);
        const fake = createFakeSession(tree, { traceStartup: () => null });
        service.setActiveSession(fake as unknown as SkeinSession, 'default');

        const res = await post(`http://localhost:${service.getPort()}/actions/trace-startup`, {});
        expect(res.status).toBe(400);
      });

      it('500s when session.traceStartup rejects', async () => {
        const tree = SkeinTree.newTree('dgdebug', 1);
        const fake = createFakeSession(tree, {
          traceStartup: () => {
            throw new Error('boom');
          }
        });
        service.setActiveSession(fake as unknown as SkeinSession, 'default');

        const res = await post(`http://localhost:${service.getPort()}/actions/trace-startup`, {});
        expect(res.status).toBe(500);
      });

      it('parses the raw response, labelled "startup"', async () => {
        const tree = SkeinTree.newTree('dgdebug', 1);
        const fake = createFakeSession(tree, { traceStartup: () => RAW_TRACE });
        service.setActiveSession(fake as unknown as SkeinSession, 'default');

        const res = await post(`http://localhost:${service.getPort()}/actions/trace-startup`, {});
        expect(res.status).toBe(204);
        expect(fake.calls.traceStartupCount).toBe(1);

        const page = await get(`http://localhost:${service.getPort()}/trace`);
        expect(page.body).toContain('startup');
        expect(page.body).toContain('(look)');
      });
    });

    describe('POST /actions/trace-search, trace-toggle-node, trace-expand-all, trace-collapse-all', () => {
      async function traced() {
        const tree = SkeinTree.newTree('dgdebug', 1);
        const fake = createFakeSession(tree, { traceStartup: () => RAW_TRACE });
        service.setActiveSession(fake as unknown as SkeinSession, 'default');
        await post(`http://localhost:${service.getPort()}/actions/trace-startup`, {});
        return fake;
      }

      it('400s for each when nothing has been traced yet', async () => {
        const searchRes = await post(`http://localhost:${service.getPort()}/actions/trace-search`, { searchTerm: 'x' });
        const toggleRes = await post(`http://localhost:${service.getPort()}/actions/trace-toggle-node`, { nodeId: 1 });
        const expandRes = await post(`http://localhost:${service.getPort()}/actions/trace-expand-all`, {});
        const collapseRes = await post(`http://localhost:${service.getPort()}/actions/trace-collapse-all`, {});

        expect([searchRes.status, toggleRes.status, expandRes.status, collapseRes.status]).toEqual([400, 400, 400, 400]);
      });

      it('trace-expand-all reveals children; trace-collapse-all hides them again', async () => {
        await traced();

        let page = await get(`http://localhost:${service.getPort()}/trace`);
        expect(page.body).not.toContain('(something)'); // new nodes start collapsed

        await post(`http://localhost:${service.getPort()}/actions/trace-expand-all`, {});
        page = await get(`http://localhost:${service.getPort()}/trace`);
        expect(page.body).toContain('(something)');

        await post(`http://localhost:${service.getPort()}/actions/trace-collapse-all`, {});
        page = await get(`http://localhost:${service.getPort()}/trace`);
        expect(page.body).not.toContain('(something)');
      });

      it('trace-toggle-node expands just that one node', async () => {
        await traced();

        await post(`http://localhost:${service.getPort()}/actions/trace-toggle-node`, { nodeId: 1 });
        const page = await get(`http://localhost:${service.getPort()}/trace`);
        expect(page.body).toContain('(something)');
      });

      it('trace-search marks matches and expands their ancestors so results are visible', async () => {
        await traced();

        await post(`http://localhost:${service.getPort()}/actions/trace-search`, { searchTerm: 'something' });
        const page = await get(`http://localhost:${service.getPort()}/trace`);
        expect(page.body).toContain('(something)');
        expect(page.body).toContain('trace-row-match');
      });
    });

    describe('GET /trace/source-preview', () => {
      it('404s when nothing has been traced yet', async () => {
        const res = await get(`http://localhost:${service.getPort()}/trace/source-preview?nodeId=1`);
        expect(res.status).toBe(404);
      });

      it('404s for a node with no source (the invisible root)', async () => {
        const tree = SkeinTree.newTree('dgdebug', 1);
        const fake = createFakeSession(tree, { traceStartup: () => RAW_TRACE, getProjectRoot: () => DGSAMPLE_ROOT });
        service.setActiveSession(fake as unknown as SkeinSession, 'default');
        await post(`http://localhost:${service.getPort()}/actions/trace-startup`, {});

        const res = await get(`http://localhost:${service.getPort()}/trace/source-preview?nodeId=0`);
        expect(res.status).toBe(404);
      });

      it('renders a snippet around the target line when a real file resolves against the project root', async () => {
        const tree = SkeinTree.newTree('dgdebug', 1);
        const fake = createFakeSession(tree, { traceStartup: () => RAW_TRACE, getProjectRoot: () => DGSAMPLE_ROOT });
        service.setActiveSession(fake as unknown as SkeinSession, 'default');
        await post(`http://localhost:${service.getPort()}/actions/trace-startup`, {});

        const res = await get(`http://localhost:${service.getPort()}/trace/source-preview?nodeId=1`);
        expect(res.status).toBe(200);
        expect(res.body).toContain('trace-source-line');
        expect(res.body).toContain('highlighted');
      });
    });
  });

  describe('static asset routes', () => {
    it('serves the vendored style.css', async () => {
      const res = await get(`http://localhost:${service.getPort()}/style.css`);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/css');
      expect(res.body.length).toBeGreaterThan(0);
    });

    it('serves the vendored datastar.js', async () => {
      const res = await get(`http://localhost:${service.getPort()}/js/datastar.js`);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/javascript');
      expect(res.body).toContain('Datastar');
    });

    it('serves the client main.js', async () => {
      const res = await get(`http://localhost:${service.getPort()}/js/main.js`);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/javascript');
      expect(res.body).toContain('resetAndFocusCommandInput');
    });

    it('serves the trace panel\'s own client trace.js', async () => {
      const res = await get(`http://localhost:${service.getPort()}/js/trace.js`);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/javascript');
      expect(res.body).toContain('openSource');
    });

    it('serves the skein page\'s loader, which imports main.js before datastar.js', async () => {
      const res = await get(`http://localhost:${service.getPort()}/js/skein-loader.js`);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/javascript');
      expect(res.body.indexOf('./main.js')).toBeLessThan(res.body.indexOf('./datastar.js'));
    });

    it('serves the trace panel\'s loader, which imports trace.js before datastar.js', async () => {
      const res = await get(`http://localhost:${service.getPort()}/js/trace-loader.js`);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/javascript');
      expect(res.body.indexOf('./trace.js')).toBeLessThan(res.body.indexOf('./datastar.js'));
    });

    it('serves a vendored icon by name', async () => {
      const res = await get(`http://localhost:${service.getPort()}/icons/exclamation-triangle.svg`);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('image/svg+xml');
      expect(res.body).toContain('<svg');
    });

    it('404s for an unknown icon rather than escaping mediaRoot', async () => {
      const res = await get(`http://localhost:${service.getPort()}/icons/../../../../etc/passwd`);
      expect(res.status).toBe(404);
    });
  });
});
