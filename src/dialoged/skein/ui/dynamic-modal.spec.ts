import { DYNAMIC_KINDS, DynamicEntry, DynamicKind } from '../dynamic';
import { DynamicModalInput, renderDynamicStateModal } from './dynamic-modal';

const ALL = new Set<DynamicKind>(DYNAMIC_KINDS);

const ENTRIES: DynamicEntry[] = [
  { text: '(#drawer is closed)', kind: 'object-flag' },
  { text: '(game started)', kind: 'global-flag' },
  { text: '(#lamp is #heldby #player)', kind: 'object-var' },
  { text: '(#lamp is lit)', kind: 'object-flag' },
  { text: '(score 5)', kind: 'global-var' }
];

function input(overrides: Partial<DynamicModalInput> = {}): DynamicModalInput {
  return {
    command: 'take lamp',
    entries: ENTRIES,
    marks: new Map(),
    inheritedFrom: null,
    filter: '',
    enabledKinds: ALL,
    ...overrides
  };
}

function rows(html: string): string[] {
  return [...html.matchAll(/<li [^>]*data-kind="[^"]+"[^>]*>(?:<span[^>]*>\+<\/span>)?([^<]*)<\/li>/g)].map((m) => m[1]);
}

describe('renderDynamicStateModal', () => {
  it('is an accessible modal dialog overlay with a stable id (main.js suppresses accelerators while it exists)', () => {
    const html = renderDynamicStateModal(input());
    expect(html).toContain('id="dynamic-state-modal"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
  });

  it('is always its full height (never resizes as the filter narrows the list)', () => {
    for (const filter of ['', 'lamp', 'zzz']) {
      const html = renderDynamicStateModal(input({ filter }));
      expect(html).toContain('h-[85vh]');
      expect(html).not.toContain('max-h-[85vh]');
    }
  });

  it('names the knot by its command and never shows a knot number', () => {
    const html = renderDynamicStateModal(input());
    expect(html).toContain('Dynamic State — after &quot;take lamp&quot;');
    expect(html).not.toMatch(/knot \d/i);
  });

  it('titles the root knot "startup"', () => {
    expect(renderDynamicStateModal(input({ command: null }))).toContain('Dynamic State — startup');
  });

  it('describes an empty command and truncates a long one (full text kept in the title tooltip)', () => {
    expect(renderDynamicStateModal(input({ command: '' }))).toContain('after (empty command)');
    const long = 'put the very large brass lamp on the extremely small table';
    const html = renderDynamicStateModal(input({ command: long }));
    expect(html).toContain('after &quot;put the very large brass lamp on the ex…&quot;');
    expect(html).toContain(`title="${long}"`);
  });

  it('escapes the command and entry text', () => {
    const html = renderDynamicStateModal(
      input({ command: '<b>x</b>', entries: [{ text: '(a < b & "c")', kind: 'global-flag' }] })
    );
    expect(html).not.toContain('<b>x</b>');
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(html).toContain('(a &lt; b &amp; &quot;c&quot;)');
  });

  it('lists every entry as one flat list in the given (sorted) order, each tagged with its kind', () => {
    const html = renderDynamicStateModal(input());
    expect(rows(html)).toEqual(ENTRIES.map((e) => e.text));
    expect(html).toContain('data-kind="global-var"');
    expect(html).toContain('5 of 5 shown');
    // One flat list - no per-category section headers.
    expect(html.match(/<ul /g)).toHaveLength(1);
  });

  it('applies the text filter (all terms, case-insensitive) and reports the shown count', () => {
    const html = renderDynamicStateModal(input({ filter: 'LAMP held' }));
    expect(rows(html)).toEqual(['(#lamp is #heldby #player)']);
    expect(html).toContain('1 of 5 shown');
    expect(html).toContain('value="LAMP held"');
  });

  it('hides disabled kinds and renders their checkboxes unchecked, with category-wide counts', () => {
    const enabled = new Set(ALL);
    enabled.delete('object-flag');
    const html = renderDynamicStateModal(input({ enabledKinds: enabled, filter: 'lamp' }));
    expect(rows(html)).toEqual(['(#lamp is #heldby #player)']);
    expect(html).toContain('Per-object flags (2)'); // counts ignore the filter and the toggles
    expect(html).toContain('Global flags (1)');
    expect(html).toContain('Global variables (1)');
    expect(html).toContain('Per-object variables (1)');
    const objectFlagBox = html.split("$dynKind = 'object-flag'")[0].split('<input').pop()!;
    expect(objectFlagBox).not.toContain(' checked');
    const globalFlagBox = html.split("$dynKind = 'global-flag'")[0].split('<input').pop()!;
    expect(globalFlagBox).toContain(' checked');
  });

  it('shows a single "No matching entries" line when nothing passes the filter', () => {
    const html = renderDynamicStateModal(input({ filter: 'zzz' }));
    expect(rows(html)).toEqual([]);
    expect(html).toContain('No matching entries');
    expect(html).toContain('0 of 5 shown');
  });

  it('explains when there is no captured state at all', () => {
    const html = renderDynamicStateModal(input({ entries: null }));
    expect(html).toContain('No dynamic state has been captured yet');
    expect(html).toContain('0 of 0 shown');
  });

  it('says so when the state is inherited from an ancestor, naming it by command (or startup)', () => {
    expect(renderDynamicStateModal(input({ inheritedFrom: { command: 'look' } }))).toContain('State as of &quot;look&quot;');
    expect(renderDynamicStateModal(input({ inheritedFrom: { command: null } }))).toContain('State as of startup');
    expect(renderDynamicStateModal(input())).not.toContain('State as of');
  });

  it('marks entries added or changed at this knot with the change-chip styling, plus a legend', () => {
    const marks = new Map<string, 'added' | 'changed'>([
      ['(#lamp is lit)', 'added'],
      ['(score 5)', 'changed']
    ]);
    const html = renderDynamicStateModal(input({ marks }));
    expect(html).toMatch(/<li class="[^"]*border-success[^"]*" data-kind="object-flag"><span class="font-bold mr-1">\+<\/span>\(#lamp is lit\)<\/li>/);
    expect(html).toMatch(/<li class="[^"]*border-info[^"]*" data-kind="global-var">\(score 5\)<\/li>/);
    expect(html).toContain('Highlighted: changed by this command.');
    expect(renderDynamicStateModal(input())).not.toContain('Highlighted');
  });

  it('wires the controls to server routes: bound debounced filter, kind toggles, and close via Escape/✕/Close/backdrop', () => {
    const html = renderDynamicStateModal(input());
    expect(html).toContain('data-bind="dynFilter"');
    expect(html).toContain(`data-on:input__debounce.300ms="@post('/actions/dynamic-state-filter')"`);
    expect(html).toContain('data-init="el.focus()"');
    for (const kind of DYNAMIC_KINDS) {
      expect(html).toContain(`data-on:change="$dynKind = '${kind}'; @post('/actions/dynamic-state-toggle-kind')"`);
    }
    const closePosts = html.match(/@post\('\/actions\/dynamic-state-close'\)/g) ?? [];
    expect(closePosts).toHaveLength(4); // backdrop, Escape, ✕, Close
    expect(html).toContain("if (evt.key === 'Escape')");
    expect(html).toContain('data-on:click__stop="void 0"'); // a click inside the panel doesn't reach the backdrop
  });
});
