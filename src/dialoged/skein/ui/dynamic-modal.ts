/**
 * The full dynamic-state dialog: every flag/variable true at one knot as one flat, sorted list,
 * narrowed by a text filter and four category toggles (global flags, per-object flags, global variables,
 * per-object variables). Opened from the knot menu's "Show Complete State…" item (⌥S) - the per-knot change
 * chips (render.ts's renderDynamicChanges) show only what *changed*; this shows everything, so a
 * specific value can be found at a glance.
 *
 * Fully server-rendered Datastar, no client JS beyond the ⌥S accelerator in main.js: the modal is
 * part of #skein-app (render.ts's renderApp), its open/filter/toggled state lives on SkeinService
 * (service.ts's dynamicView/dynamicFilter/dynamicKinds, the same "pure UI state" pattern as the
 * transcript's searchQuery), and every control posts to an /actions/dynamic-state-* route that
 * updates that state and re-broadcasts. The text field is bound to the `dynFilter` signal with a
 * debounced @post, exactly like render.ts's search box; the category checkboxes post which kind
 * they flip and let the server toggle it, so server state stays the single source of truth for
 * `checked`.
 *
 * Entries are the exact strings the change chips use (dynamic.ts's dynamicEntries), including the
 * synthetic "($ is $ $)" location predicate, so the two views can't drift apart.
 *
 * The knot's id is deliberately never shown - ids run into the hundreds/thousands and mean nothing
 * to the player; the title names the knot by its command instead.
 */
import { DYNAMIC_KINDS, DynamicEntry, DynamicKind, filterDynamicEntries } from '../dynamic';

export const DYNAMIC_CHIP_CLASS: Record<'added' | 'removed' | 'changed', string> = {
  added: 'border-success bg-success/20 text-success-content',
  removed: 'border-warning bg-warning/20 text-warning-content',
  changed: 'border-info bg-info/10'
};

/** Everything renderDynamicStateModal needs, already resolved against the tree by render.ts. */
export interface DynamicModalInput {
  /** The knot's command, or null for the root knot (shown as "startup"). */
  command: string | null;
  /** All entries at this knot (unfiltered, sorted - dynamicEntries), or null if there is no
   *  captured state to show for it or any ancestor. */
  entries: DynamicEntry[] | null;
  /** Entries (by text) that were added or changed at this knot relative to its parent - drawn with
   *  the same chip styling as the transcript's change chips. Empty for an inherited state. */
  marks: ReadonlyMap<string, 'added' | 'changed'>;
  /** Set when the knot has no capture of its own (reached via a keystroke prompt, or never
   *  replayed) and `entries` is the nearest ancestor's state instead: that ancestor's command
   *  (null = startup). */
  inheritedFrom: { command: string | null } | null;
  filter: string;
  enabledKinds: ReadonlySet<DynamicKind>;
}

const KIND_LABEL: Record<DynamicKind, string> = {
  'global-flag': 'Global flags',
  'object-flag': 'Per-object flags',
  'global-var': 'Global variables',
  'object-var': 'Per-object variables'
};

const MAX_COMMAND_LENGTH = 40;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** How a knot is named in the title: its (possibly truncated) quoted command, or "startup". */
function describeKnot(command: string | null): string {
  if (command === null) {
    return 'startup';
  }
  if (command.trim() === '') {
    return '(empty command)';
  }
  const shown = command.length > MAX_COMMAND_LENGTH ? `${command.slice(0, MAX_COMMAND_LENGTH - 1)}…` : command;
  return `"${shown}"`;
}

function renderKindToggle(kind: DynamicKind, count: number, enabled: boolean): string {
  return `<label class="flex items-center gap-1 text-sm cursor-pointer">
      <input type="checkbox" class="checkbox checkbox-sm"${enabled ? ' checked' : ''}
        data-on:change="$dynKind = '${kind}'; @post('/actions/dynamic-state-toggle-kind')" />
      ${KIND_LABEL[kind]} (${count})
    </label>`;
}

function renderEntry(entry: DynamicEntry, mark: 'added' | 'changed' | undefined): string {
  const markClass = mark ? DYNAMIC_CHIP_CLASS[mark] : 'border-transparent';
  const prefix = mark === 'added' ? '<span class="font-bold mr-1">+</span>' : '';
  return `<li class="rounded border px-2 py-0.5 ${markClass}" data-kind="${entry.kind}">${prefix}${escapeHtml(entry.text)}</li>`;
}

/**
 * The modal overlay, a direct child of #skein-app. Escape (anywhere in the panel, including the
 * filter field), the ✕ and Close buttons, and a click on the dimmed backdrop all post
 * /actions/dynamic-state-close.
 */
export function renderDynamicStateModal(input: DynamicModalInput): string {
  const { command, entries, marks, inheritedFrom, filter, enabledKinds } = input;
  const close = "@post('/actions/dynamic-state-close')";

  const counts = new Map<DynamicKind, number>(DYNAMIC_KINDS.map((kind) => [kind, 0]));
  for (const entry of entries ?? []) {
    counts.set(entry.kind, (counts.get(entry.kind) ?? 0) + 1);
  }

  const shown = entries ? filterDynamicEntries(entries, filter, enabledKinds) : [];

  const title =
    command === null
      ? 'Dynamic State — startup'
      : `Dynamic State — after ${describeKnot(command)}`;

  const inheritedNote = inheritedFrom
    ? `<p class="text-sm opacity-70 mt-1">State as of ${escapeHtml(describeKnot(inheritedFrom.command))} - this knot has no capture of its own.</p>`
    : '';

  let list: string;
  if (entries === null) {
    list = '<p class="opacity-70 italic">No dynamic state has been captured yet - replay to this knot to capture it.</p>';
  } else if (shown.length === 0) {
    list = '<p class="opacity-70 italic">No matching entries</p>';
  } else {
    list = `<ul class="font-mono text-sm flex flex-col gap-0.5">${shown.map((entry) => renderEntry(entry, marks.get(entry.text))).join('\n')}</ul>`;
  }

  const total = entries?.length ?? 0;
  const legend = marks.size > 0 ? '<span class="opacity-70">Highlighted: changed by this command.</span>' : '<span></span>';

  return `<div id="dynamic-state-modal" class="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-grayscale"
  data-on:click="${close}">
  <div role="dialog" aria-modal="true" aria-label="Dynamic State" tabindex="-1"
    class="bg-base-100 rounded-lg shadow-xl w-full max-w-3xl h-[85vh] mx-4 flex flex-col"
    data-on:click__stop="void 0"
    data-on:keydown="if (evt.key === 'Escape') { evt.preventDefault(); ${close} }">
    <div class="px-6 py-4 border-b border-base-200 shrink-0">
      <div class="flex items-start justify-between gap-2">
        <h3 class="text-lg font-medium text-base-content truncate" title="${escapeHtml(command ?? 'startup')}">${escapeHtml(title)}</h3>
        <button type="button" class="btn btn-sm btn-ghost btn-square" aria-label="Close" data-on:click="${close}">✕</button>
      </div>
      ${inheritedNote}
      <input type="search" id="dynamic-state-filter" class="input input-bordered w-full mt-3" aria-label="Filter dynamic state"
        placeholder="Filter, e.g. &quot;lamp&quot; or &quot;held by&quot; (every word must match)" value="${escapeHtml(filter)}"
        data-bind="dynFilter" data-init="el.focus()" data-on:input__debounce.300ms="@post('/actions/dynamic-state-filter')"
        data-on:keydown="if ((evt.metaKey || evt.ctrlKey) && evt.key.toLowerCase() === 'a') { evt.preventDefault(); el.select() }" />
      <div class="flex flex-wrap items-center gap-x-4 gap-y-1 mt-3" role="group" aria-label="Show">
        ${DYNAMIC_KINDS.map((kind) => renderKindToggle(kind, counts.get(kind) ?? 0, enabledKinds.has(kind))).join('\n')}
      </div>
    </div>
    <div class="px-6 py-3 overflow-y-auto min-h-0 grow">
      ${list}
    </div>
    <div class="px-6 py-3 border-t border-base-200 shrink-0 flex items-center justify-between gap-2 text-sm">
      ${legend}
      <span class="opacity-70" aria-live="polite">${shown.length} of ${total} shown</span>
      <button type="button" class="btn btn-neutral" data-on:click="${close}">Close</button>
    </div>
  </div>
</div>`;
}
