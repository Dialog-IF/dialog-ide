import { renderKnotMenu } from './knot-menu';

describe('renderKnotMenu', () => {
  // Regression: the marker filter (tree-pane.ts) can remove a knot - and its open menu's popover
  // element - from the DOM entirely. Datastar still re-invokes this data-effect against the
  // now-detached node afterward, and the native Popover API throws unconditionally for that -
  // an uncaught error that breaks every other knot's menu too, until guarded with isConnected.
  it("guards togglePopover with el.isConnected, so a filtered-out knot's already-removed popover doesn't throw", () => {
    const html = renderKnotMenu(3, true, true, '/actions/open-graph-menu');
    expect(html).toContain('data-effect="if (el.isConnected) el.togglePopover(true)"');
  });

  // The transcript menu opens below its trigger (right edge flush) instead of centered to the left,
  // where it covered the knot's own response text; the tree pane keeps opening rightward. The
  // actual position-area for each lives in styles/input.css, keyed off these classes.
  it('opens the graph pane menu rightward and the transcript menu below-and-aligned-to-the-end', () => {
    expect(renderKnotMenu(3, true, false, '/actions/open-graph-menu')).toContain(
      '<details class="dropdown dropdown-right font-sans"'
    );
    expect(renderKnotMenu(3, true, false, '/actions/open-transcript-menu')).toContain(
      '<details class="dropdown dropdown-bottom dropdown-end font-sans"'
    );
  });

  describe('Trace item', () => {
    it('posts to trace-knot with the knot id for a non-root knot (after opening the standalone trace tab)', () => {
      const html = renderKnotMenu(3, true, true, '/actions/open-transcript-menu');
      expect(html).toContain(`data-on:click="sk.maybeOpenTrace(); $knotId = 3; @post('/actions/trace-knot')"`);
    });

    it("posts to trace-startup for the root knot - there's no parent to replay to, so root's own Trace action traces startup instead", () => {
      const html = renderKnotMenu(0, true, true, '/actions/open-transcript-menu');
      expect(html).toContain(`data-on:click="sk.maybeOpenTrace(); @post('/actions/trace-startup')"`);
      expect(html).not.toContain('trace-knot');
    });

    it('is not disabled by default, on root or otherwise - unlike Edit Label/Toggle Lock/Delete', () => {
      const rootHtml = renderKnotMenu(0, true, true, '/actions/open-transcript-menu');
      const traceItem = rootHtml.split('>Trace</button>')[0].split('<li').pop()!;
      expect(traceItem).not.toContain('menu-disabled');
      expect(traceItem).not.toContain('disabled');
    });

    it('is disabled, with an explanatory title, for a knot reached via a keystroke prompt', () => {
      const html = renderKnotMenu(3, true, true, '/actions/open-transcript-menu', false, null, null, 'compact', true);
      const traceItem = html.split('>Trace</button>')[0].split('<li').pop()!;
      expect(traceItem).toContain('menu-disabled');
      expect(traceItem).toContain(' disabled');
      expect(traceItem).toContain('title="Tracing isn');
    });

    it('is disabled, with an explanatory title, for a non-dgdebug engine - tracing is a dgdebug-only debug-console concept', () => {
      const html = renderKnotMenu(3, true, true, '/actions/open-transcript-menu', false, null, null, 'compact', false, 'frotz');
      const traceItem = html.split('>Trace</button>')[0].split('<li').pop()!;
      expect(traceItem).toContain('menu-disabled');
      expect(traceItem).toContain(' disabled');
      expect(traceItem).toContain('title="Tracing requires the dgdebug engine"');
    });

    it('is not disabled for the dgdebug engine (the default)', () => {
      const html = renderKnotMenu(3, true, true, '/actions/open-transcript-menu', false, null, null, 'compact', false, 'dgdebug');
      const traceItem = html.split('>Trace</button>')[0].split('<li').pop()!;
      expect(traceItem).not.toContain('menu-disabled');
    });
  });

  describe('Dynamic State item', () => {
    const itemOf = (html: string): string => html.split('>Show Complete State&hellip;</button>')[0].split('<li').pop()!;

    it('posts to dynamic-state-open with the knot id, on root and non-root knots alike', () => {
      for (const id of [0, 3]) {
        const html = renderKnotMenu(id, true, true, '/actions/open-transcript-menu');
        expect(itemOf(html)).toContain(`data-on:click="$knotId = ${id}; @post('/actions/dynamic-state-open')"`);
        expect(itemOf(html)).not.toContain('disabled');
      }
    });

    it('shows the ⌥S hint only on the active knot', () => {
      expect(itemOf(renderKnotMenu(3, true, true, '/actions/open-transcript-menu', true))).toContain('title="Show Complete State (⌥S)"');
      expect(itemOf(renderKnotMenu(3, true, true, '/actions/open-transcript-menu', false))).not.toContain('⌥S');
    });

    it('is disabled, with an explanatory title, for a non-dgdebug engine', () => {
      const html = renderKnotMenu(3, true, true, '/actions/open-transcript-menu', false, null, null, 'compact', false, 'frotz');
      expect(itemOf(html)).toContain('menu-disabled');
      expect(itemOf(html)).toContain(' disabled');
      expect(itemOf(html)).toContain('title="Dynamic state requires the dgdebug engine"');
    });

    it('is not disabled for a keystroke-reached knot (the dialog falls back to the ancestor state)', () => {
      const html = renderKnotMenu(3, true, true, '/actions/open-transcript-menu', false, null, null, 'compact', true);
      expect(itemOf(html)).not.toContain('disabled');
    });
  });

  describe('Insert Parent item', () => {
    it('posts to the modal for a non-root knot', () => {
      const html = renderKnotMenu(3, true, true, '/actions/open-transcript-menu');
      expect(html).toContain('data-on:click="sk.showInsertParentModal(3)"');
    });

    it('is disabled for the root knot - root has no parent to insert above', () => {
      const html = renderKnotMenu(0, true, true, '/actions/open-transcript-menu');
      const item = html.split('>Insert Parent&hellip;</button>')[0].split('<li').pop()!;
      expect(item).toContain('menu-disabled');
      expect(item).toContain(' disabled');
    });

    it('is disabled, with an explanatory title, for a knot reached via a keystroke prompt', () => {
      const html = renderKnotMenu(3, true, true, '/actions/open-transcript-menu', false, null, null, 'compact', true);
      const item = html.split('>Insert Parent&hellip;</button>')[0].split('<li').pop()!;
      expect(item).toContain('menu-disabled');
      expect(item).toContain(' disabled');
      expect(item).toContain('title="Insert Parent isn');
    });

    it('has no keyboard-accelerator hint even when active - rare enough to work without one', () => {
      const html = renderKnotMenu(3, true, true, '/actions/open-transcript-menu', true);
      const item = html.split('>Insert Parent&hellip;</button>')[0].split('<li').pop()!;
      expect(item).not.toContain('title="Insert Parent (');
    });
  });

  describe('Edit Command item', () => {
    it("carries the knot's current command and posts to the modal for a non-root knot", () => {
      const html = renderKnotMenu(3, true, true, '/actions/open-transcript-menu', false, null, 'look');
      expect(html).toContain('data-current-command="look"');
      expect(html).toContain('data-on:click="sk.showCommandModal(3, el.dataset.currentCommand)"');
    });

    it('is disabled for the root knot - root\'s command is a synthetic placeholder, not real user text', () => {
      const rootHtml = renderKnotMenu(0, true, true, '/actions/open-transcript-menu');
      const editCommandItem = rootHtml.split('>Edit Command&hellip;</button>')[0].split('<li').pop()!;
      expect(editCommandItem).toContain('menu-disabled');
      expect(editCommandItem).toContain('disabled');
    });

    it('HTML-escapes the current command', () => {
      const html = renderKnotMenu(1, true, true, '/actions/open-transcript-menu', false, null, '<script>');
      expect(html).toContain('data-current-command="&lt;script&gt;"');
    });
  });

  describe('trigger sizing', () => {
    it("defaults to the tree pane's original compact trigger when unspecified", () => {
      const html = renderKnotMenu(1, true, false, '/actions/open-graph-menu');
      expect(html).toContain('class="btn btn-xs btn-ghost py-0 px-0.5 min-h-0 h-4 w-4 leading-none"');
      expect(html).toContain('class="icon icon-dots-vertical w-3 h-3"');
    });

    // The transcript's trigger sits on a plain bg-base-100 background (unlike the tree pane's
    // colored pills), where the tiny compact trigger was easy to miss - 'prominent' bumps its size
    // and gives it a persistent faint backdrop instead.
    it("'prominent' renders a bigger trigger with a persistent backdrop, for the transcript", () => {
      const html = renderKnotMenu(1, true, false, '/actions/open-transcript-menu', false, null, null, 'prominent');
      expect(html).toContain('class="btn btn-xs btn-ghost py-0 px-1 min-h-0 h-6 w-6 leading-none bg-base-content/10"');
      expect(html).toContain('class="icon icon-dots-vertical w-4 h-4"');
    });
  });
});
