/**
 * The per-knot actions menu, shared by the tree pane (tree-pane.ts) and the transcript
 * (render.ts). Rendered inline as part of that knot's own markup - a native <details class=
 * "dropdown"> whose `open` attribute the server sets directly stays the single source of truth
 * for open/closed (session.ts's graphMenuId/transcriptMenuId, unchanged - see its own doc
 * comment). Every item bakes this knot's own (literal, server-known) id directly into its
 * data-on:click, the same $knotId = N; @post(url) pattern used everywhere else in this UI - no
 * custom JS dispatch, no shared client-side state to keep in sync.
 *
 * The dropdown-content <ul> is *also* a native popover ([popover] + id, toggled via el.togglePopover
 * (isOpen) in a data-effect reacting to the server-rendered open/closed boolean baked directly into
 * that expression - the only bit of "JS" involved, one declarative line, not a positioning
 * algorithm). This is what actually makes the menu render above everything: a plain positioned
 * descendant (even position:fixed) is still confined to whatever stacking context its ancestors
 * establish, and #tree-pane-outer is position:sticky - which *always* creates one, regardless of
 * its own z-index - so a menu nested inside it could never out-rank the transcript column next to
 * it, no matter how high its own z-index was set (confirmed with a headless-browser stacking trace:
 * a transcript status icon with computed z-index:auto was still painting over a nested
 * position:fixed menu with z-index:10). The Popover API's top layer is a separate compositing
 * layer above the entire document, bypassing every ancestor stacking context outright - the only
 * mechanism that actually solves this without relocating the DOM node via custom JS.
 *
 * popover="manual", not the default "auto": an "auto" popover has its own built-in light-dismiss
 * (closes itself on outside pointerdown, and on Escape) that runs entirely in the browser, with
 * no JS involved and nothing to tell the server about it. Originally openGraphMenu/
 * openTranscriptMenu just unconditionally set the id, so a second click on an already-open
 * trigger never changed graphMenuId/transcriptMenuId at all - the re-rendered markup was
 * byte-for-byte identical, so the patched-in data-effect string never changed either, and
 * Datastar only re-runs an attribute's effect when the attribute's value actually changes (see
 * datastar.js's morph/attribute-patch code). That first click's "auto" light-dismiss (fired by
 * the very next outside click, including the trigger itself) would silently close the popover
 * client-side while the server still believed it was open - and because the server's id genuinely
 * hadn't changed, nothing would ever force a resync: one click opened it, the next closed it (via
 * the browser, not us), and the one after that appeared to do nothing, since server state hadn't
 * actually moved. Making the routes real toggles (session.ts's openGraphMenu/openTranscriptMenu)
 * fixes the "nothing happens" half by guaranteeing every click is a real state transition; "manual"
 * fixes the rest by removing every implicit, un-reported way the popover could close itself
 * (outside click, Escape) so el.togglePopover(isOpen) is the *only* thing that ever opens or
 * closes it and the visible state can never drift from graphMenuId/transcriptMenuId. The
 * outside-click-closes behavior a user would expect from "auto" is provided explicitly instead -
 * see the document click listener in main.js, which now closes the popover itself, not just the
 * <details> element.
 *
 * PANE_CONFIG's directionClass picks which of daisyUI's dropdown modifiers to use (see
 * node_modules/daisyui/components/dropdown.css) - which side the menu opens on relative to its
 * trigger; styles/input.css keys the actual position-area off these same classes. The tree pane
 * opens rightward (dropdown-right) over mostly-blank canvas. The transcript is the right-hand
 * column, so its trigger sits near the window's right edge: opening rightward ran the menu
 * off-screen, and opening leftward (dropdown-left, centered vertically on the trigger) covered the
 * knot's own response text on both sides of the trigger. It now opens below the trigger, right
 * edge flush (dropdown-bottom dropdown-end), falling back to above and then to the old centered-
 * left placement when there isn't room - see the .dropdown-bottom.dropdown-end rule in input.css.
 *
 * position:fixed + real CSS anchor positioning (anchor-name/position-anchor, both real, current
 * CSS - see https://developer.mozilla.org/en-US/docs/Web/CSS/CSS_anchor_positioning) replaces
 * daisyUI's own plain `position:absolute` for just this dropdown-content (see the
 * .knot-menu-popover override in styles/input.css): an absolutely-positioned descendant is
 * clipped by any scrolling ancestor's overflow (the tree pane's own overflow-x/y-auto), but a
 * fixed-positioned one anchored the same way is not - confirmed with a headless-browser check
 * (position:absolute inside a scroller got visibly clipped; position:fixed with the same
 * anchor-name/position-anchor did not) before relying on it here. daisyUI's dropdown-left/
 * dropdown-right classes already compute a `position-area` custom property pair for exactly this
 * purpose, so switching position from absolute to fixed and supplying position-anchor is the only
 * change needed - the direction/side logic itself is untouched. position-try-fallbacks:flip-inline
 * lets the browser flip sides on its own if the chosen one would still overflow the viewport,
 * without needing per-pane hardcoding to be exactly right in every scroll position.
 *
 * Each trigger's anchor-name has to be unique among everything simultaneously in the DOM - id +
 * pane keeps a graph-pane and transcript menu for the *same* knot from colliding. The anchor-name
 * lives on the <details> itself (always rendered, so every knot has one), but the <ul> popover
 * content that references it via position-anchor is only ever emitted for the one knot whose menu
 * is actually open (see isOpen below) - with hundreds of knots on screen, always rendering all of
 * them (eleven menu items apiece, 553 of which nobody could ever see) was most of the HTML on
 * every single SSE patch. Safe to render lazily like this only because open/close is never a pure
 * client-side transition: openGraphMenu/openTranscriptMenu/closeAllMenus all round-trip through
 * the server and re-render, so the <ul> for a newly-opened knot is always freshly present in the
 * very patch that sets `open` - there's no state where a menu is "open" on the client without the
 * server (and thus this render) already knowing about it.
 *
 * Opening the menu (its "..." trigger, nothing else - there is no right-click affordance) posts
 * to openRoute - /actions/open-graph-menu or /actions/open-transcript-menu - every time it's
 * clicked, including to close its own already-open menu (a real toggle server-side, see
 * session.ts's openGraphMenu doc comment for why that's load-bearing, not just nicer UX), tracked
 * as two separate ids on SkeinSession (graphMenuId/transcriptMenuId) precisely so the graph pane
 * and the transcript never open each other's menu just because they happen to show the same knot.
 * Deliberately does NOT change the active knot - see session.ts's openGraphMenu doc comment.
 *
 * The trigger and every item below stop the click from propagating (Datastar's __stop modifier -
 * see media/js/datastar.js's "on" plugin, which calls evt.stopPropagation() before running the
 * expression): this menu is rendered *inside* the knot's own clickable body (which selects the
 * knot on click), so without this a click on the trigger or any item would also fire that outer
 * select-knot handler. The trigger also uses __prevent: clicking a <summary> natively toggles its
 * <details> open/closed as a browser default action, independent of any JS - without
 * preventDefault() that native toggle races the server round-trip that's the actual source of
 * truth for `open` (graphMenuId/transcriptMenuId), which can flip the menu shut right after the
 * click and then have it reappear (or not) once the SSE patch lands.
 *
 * font-sans on the <details> itself: the transcript nests this menu inside a changed knot's
 * response container, which is font-mono there (see render.ts's monoClass) so the diff text lines
 * up - but menu labels aren't diff text and shouldn't inherit that. Setting it directly here (not
 * relying on some ancestor never being mono) keeps the menu's own font independent of whatever
 * happens to contain it.
 */
import { EngineType } from '../process';
import { Marker } from '../tree';
import { ALL_MARKERS, MARKER_LABEL, MARKER_SWATCH_CLASS } from './marker-colors';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function menuItemClass(disabled: boolean): string {
  return disabled ? ' class="menu-disabled"' : '';
}

function menuItemAttrs(disabled: boolean): string {
  return disabled ? ' disabled' : '';
}

export type KnotMenuOpenRoute = '/actions/open-graph-menu' | '/actions/open-transcript-menu';

const PANE_CONFIG: Record<KnotMenuOpenRoute, { pane: string; directionClass: string }> = {
  '/actions/open-graph-menu': { pane: 'graph', directionClass: 'dropdown-right' },
  '/actions/open-transcript-menu': { pane: 'transcript', directionClass: 'dropdown-bottom dropdown-end' }
};

// Trigger button + icon sizing for the "..." menu trigger. 'compact' (the tree pane's tight,
// fixed-width node pills - see tree-pane.ts's own min-w-16/max-w-48) keeps the original tiny
// footprint; 'prominent' (the transcript's floatCluster - see render.ts's renderKnot) is a touch
// bigger and carries a persistent faint backdrop (the same 10% base-content tint daisyUI's own
// .btn-ghost only applies on hover - see button.css - made permanent here instead) so the trigger
// reads as a real, findable control sitting on the transcript's plain bg-base-100 rather than
// disappearing into it until the mouse happens to land on it.
const TRIGGER_SIZE_CLASSES: Record<'compact' | 'prominent', { button: string; icon: string }> = {
  compact: { button: 'btn btn-xs btn-ghost py-0 px-0.5 min-h-0 h-4 w-4 leading-none', icon: 'icon icon-dots-vertical w-3 h-3' },
  prominent: {
    button: 'btn btn-xs btn-ghost py-0 px-1 min-h-0 h-6 w-6 leading-none bg-base-content/10',
    icon: 'icon icon-dots-vertical w-4 h-4'
  }
};

/**
 * hint(label, key) - the keyboard-shortcut title suffix for a menu item, shown only when isActive
 * (main.js's Option+letter accelerators always act on the active knot - see its own doc comment -
 * so a hint on every knot's copy of this menu, active or not, would misleadingly imply the
 * shortcut acts on whichever knot's menu happens to be open).
 */
export function renderKnotMenu(
  id: number,
  hasUnblessed: boolean,
  isOpen: boolean,
  openRoute: KnotMenuOpenRoute,
  isActive: boolean = false,
  currentLabel: string | null = null,
  currentCommand: string | null = null,
  triggerSize: 'compact' | 'prominent' = 'compact',
  // True when this knot was reached via a keystroke prompt (its parent's response ended on one -
  // see tree.ts's promptTypeAt/render.ts's reachedViaKeystroke). Disables both Trace and Insert
  // Parent…: "(trace on)"/"(trace off)" and a newly inserted knot's own command are all line-mode
  // text, and the process would be mid-keystroke-read right after replaying to this knot's
  // parent, so neither is safe to send there (session.ts's traceKnot/insertParent both refuse the
  // same way; this just surfaces that up front instead of a silent 400/409 on click).
  keystrokeReached: boolean = false,
  // Tracing is a dgdebug-only debug-console concept (session.ts's traceKnot/traceStartup both
  // return null for any other engine) - matches render.ts's own dgdebug-only gate on the Dynamic
  // State toggle.
  engine: EngineType = 'dgdebug',
  currentMarker: Marker | null = null
): string {
  const isRoot = id === 0;
  const { pane, directionClass } = PANE_CONFIG[openRoute];
  const anchorName = `--knot-menu-${pane}-${id}`;
  const popoverId = `knot-menu-${pane}-${id}`;
  const hint = (label: string, key: string): string => (isActive ? ` title="${label} (${key})"` : '');
  const traceDisabled = keystrokeReached || engine !== 'dgdebug';
  const traceHint = keystrokeReached
    ? ' title="Tracing isn\'t available for a knot reached via a keystroke prompt"'
    : engine !== 'dgdebug'
      ? ' title="Tracing requires the dgdebug engine"'
      : hint('Trace', '⌥T');
  // Show Complete State… (the full-state dialog, ui/dynamic-modal.ts) needs @dynamic, so dgdebug only -
  // same gate as the navbar toggle. Not disabled for a keystroke-reached or never-replayed knot:
  // the dialog itself falls back to the nearest ancestor's state, or explains there is none.
  const dynamicStateDisabled = engine !== 'dgdebug';
  const dynamicStateHint = dynamicStateDisabled ? ' title="Dynamic state requires the dgdebug engine"' : hint('Show Complete State', '⌥S');
  // No keyboard accelerator - Insert Parent (like Splice Out below) is rare enough that a menu
  // item is enough; unlike Trace/every other hint() above, there's no "(⌥X)" to show even when
  // isActive, so this only ever has a title when disabled.
  const insertParentDisabled = isRoot || keystrokeReached;
  const insertParentHint = keystrokeReached
    ? ' title="Insert Parent isn\'t available for a knot reached via a keystroke prompt"'
    : '';
  const { button: triggerButtonClass, icon: triggerIconClass } = TRIGGER_SIZE_CLASSES[triggerSize];

  // Only ever built for the one knot whose menu is actually open (see this file's own doc
  // comment) - togglePopover is unconditionally true here since a closed knot has no <ul> at all
  // for the effect to run against. el.isConnected still guards it: the marker filter (tree-pane.ts)
  // can prune this very knot from the DOM in the same patch that opens its menu, and Datastar still
  // re-invokes the effect against the now-detached node afterward - the native Popover API throws
  // "Invalid on disconnected popover elements" unconditionally for that, an uncaught error that
  // aborts the rest of Datastar's patch/effect processing (breaking every other knot's menu, not
  // just this one) until the page is reloaded.
  const menuContent = isOpen
    ? `<ul id="${popoverId}" popover="manual" tabindex="0" role="menu" class="dropdown-content knot-menu-popover menu bg-base-100 rounded-box p-2 w-52 shadow-xl z-10"
    style="position-anchor: ${anchorName}"
    data-effect="if (el.isConnected) el.togglePopover(true)"
    data-on:click__stop="void 0">
    <li${menuItemClass(!hasUnblessed)}><button type="button" role="menuitem"${hint('Bless Knot', '⌥B')}${menuItemAttrs(!hasUnblessed)} data-on:click="$knotId = ${id}; @post('/actions/bless-knot')">Bless Knot</button></li>
    <li><button type="button" role="menuitem"${hint('New Child', '⌥A')} data-on:click="$knotId = ${id}; @post('/actions/new-child')">New Child</button></li>
    <li><button type="button" role="menuitem"${hint('Replay to Here', '⌥R')} data-on:click="$knotId = ${id}; @post('/actions/replay-to')">Replay to Here</button></li>
    <li${menuItemClass(traceDisabled)}><button type="button" role="menuitem"${traceHint}${menuItemAttrs(traceDisabled)} data-on:click="sk.maybeOpenTrace(); ${isRoot ? `@post('/actions/trace-startup')` : `$knotId = ${id}; @post('/actions/trace-knot')`}">Trace</button></li>
    <li${menuItemClass(dynamicStateDisabled)}><button type="button" role="menuitem"${dynamicStateHint}${menuItemAttrs(dynamicStateDisabled)} data-on:click="$knotId = ${id}; @post('/actions/dynamic-state-open')">Show Complete State&hellip;</button></li>
    <li${menuItemClass(isRoot)}><button type="button" role="menuitem"${hint('Edit Label', '⌥L')}${menuItemAttrs(isRoot)}
      data-current-label="${escapeHtml(currentLabel ?? '')}"
      data-on:click="sk.showLabelModal(${id}, el.dataset.currentLabel)">Edit Label&hellip;</button></li>
    <li>
      <div class="flex flex-row items-center gap-1 px-2 py-1">
        ${ALL_MARKERS.map((marker) => `<button type="button" role="menuitem" aria-label="Mark ${MARKER_LABEL[marker]}"
          class="w-4 h-4 rounded-full ${MARKER_SWATCH_CLASS[marker]} ${currentMarker === marker ? 'ring-2 ring-offset-1 ring-base-content' : ''}"
          data-on:click="$knotId = ${id}; $marker = ${marker}; @post('/actions/set-marker')"></button>`).join('')}
        ${currentMarker !== null
          // $marker is a page-level Datastar signal, not scoped to this click - it keeps
          // whatever value the last marker button (on any knot) set it to. Clearing has to
          // explicitly reset it (0, not a real marker value) rather than leaving it untouched,
          // or this would silently re-send the last-clicked color instead of clearing.
          ? `<button type="button" role="menuitem" class="btn btn-xs btn-ghost" data-on:click="$knotId = ${id}; $marker = 0; @post('/actions/set-marker')">Clear</button>`
          : ''}
      </div>
    </li>
    <li${menuItemClass(isRoot)}><button type="button" role="menuitem"${hint('Edit Command', '⌥E')}${menuItemAttrs(isRoot)}
      data-current-command="${escapeHtml(currentCommand ?? '')}"
      data-on:click="sk.showCommandModal(${id}, el.dataset.currentCommand)">Edit Command&hellip;</button></li>
    <li${menuItemClass(isRoot)}><button type="button" role="menuitem"${hint('Toggle Lock', '⌥K')}${menuItemAttrs(isRoot)} data-on:click="$knotId = ${id}; @post('/actions/toggle-lock')">Toggle Lock</button></li>
    <li${menuItemClass(insertParentDisabled)}><button type="button" role="menuitem"${insertParentHint}${menuItemAttrs(insertParentDisabled)} data-on:click="sk.showInsertParentModal(${id})">Insert Parent&hellip;</button></li>
    <li${menuItemClass(isRoot)}><button type="button" role="menuitem"${menuItemAttrs(isRoot)} data-on:click="$knotId = ${id}; @post('/actions/splice-knot')">Splice Out</button></li>
    <li${menuItemClass(isRoot)}><button type="button" role="menuitem"${hint('Delete', '⌥D')}${menuItemAttrs(isRoot)} data-on:click="$knotId = ${id}; @post('/actions/delete-knot')">Delete</button></li>
  </ul>`
    : '';

  // No whitespace directly between <details>/<summary>/${menuContent}/</details> below - unlike
  // a closed <details>, which hides non-summary content via `display:none` on the element itself,
  // an *open* one only suppresses element children that way (`details:not([open]) > :not(summary)
  // {display:none}`, a selector that can't match bare text); this element itself is fine either
  // way, but the transcript nests it inside a knot's response container, which is whitespace-pre-
  // wrap (needed to preserve the game's real newlines - see render.ts) and inherited into every
  // descendant. A naive multi-line template's own indentation/newlines, sitting as plain text
  // directly inside <details>, would inherit that pre-wrap and render as real forced line breaks
  // the moment the menu opens - confirmed with a headless-browser check: a <details> containing
  // only whitespace + a fixed-size <summary> grew ~70px taller on open purely from that inherited
  // whitespace, with zero change once the stray text nodes were stripped. (Whitespace *inside*
  // <summary> itself doesn't have this problem - it's always rendered, open or closed, and its own
  // flex layout - see TRIGGER_SIZE_CLASSES's btn class - doesn't force a line break the way a bare
  // block-level text node does.)
  return `<details class="dropdown ${directionClass} font-sans"${isOpen ? ' open' : ''} style="anchor-name: ${anchorName}"><summary tabindex="0" role="button" class="${triggerButtonClass}"
    data-on:click__prevent__stop="$knotId = ${id}; @post('${openRoute}')" aria-label="Knot actions">
    <div class="${triggerIconClass}" aria-hidden="true"></div>
  </summary>${menuContent}</details>`;
}
