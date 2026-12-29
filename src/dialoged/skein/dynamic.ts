/**
 * Dynamic state processing for the Skein engine.
 * Parses the response to the "@dynamic" debug command into predicate flags/vars, matching
 * dialog-tool's skein/dynamic.clj (dgdebug-only; verified against its real .skein fixtures -
 * see dynamic.spec.ts).
 */

import { stripAnsi } from './ui/ansi';

/**
 * The result of parsing @dynamic output.
 * - flags: predicates (global and per-object, with object names substituted for "$") that
 *   are currently true/on.
 * - vars: predicate pattern -> human-readable predicate string with value(s) substituted in
 *   for "$". Global vars are keyed by their raw (unflattened) pattern; per-object vars are
 *   keyed by the pattern with just the object name substituted - this asymmetry matches
 *   dialog-tool's own keying, preserved here for fidelity rather than "fixed".
 * - kinds: which of the four @dynamic sections each entry came from, keyed by the entry's own
 *   displayed text (a flag string, or a var's value string - i.e. exactly what flags/vars.values
 *   hold). Used only by the full-state dialog's category toggles (ui/dynamic-modal.ts); diff()
 *   ignores it. Optional because only parse() produces it - an entry with no recorded kind falls
 *   back to kindOf()'s default.
 */
export interface DynamicState {
  flags: Set<string>;
  vars: Record<string, string>;
  kinds?: Record<string, DynamicKind>;
}

/** Which @dynamic section an entry came from - the four categories the full-state dialog can toggle. */
export type DynamicKind = 'global-flag' | 'object-flag' | 'global-var' | 'object-var';

/** Every DynamicKind, in @dynamic's own section order. */
export const DYNAMIC_KINDS: readonly DynamicKind[] = ['global-flag', 'object-flag', 'global-var', 'object-var'];

/** One displayed predicate in the full-state listing. */
export interface DynamicEntry {
  text: string;
  kind: DynamicKind;
}

/**
 * The result of diffing two DynamicStates.
 */
export interface DynamicChanges {
  added: Set<string>;
  removed: Set<string>;
  changed: Set<[string, string]>;
}

type Section = 'global-flags' | 'object-flags' | 'global-vars' | 'object-vars';

const SECTION_BY_HEADER = new Map<string, Section>([
  ['GLOBAL FLAGS', 'global-flags'],
  ['PER-OBJECT FLAGS', 'object-flags'],
  ['GLOBAL VARIABLES', 'global-vars'],
  ['PER-OBJECT VARIABLES', 'object-vars']
]);

// "(pattern with $)   value" - a global flag/var line, pattern and value on one line.
const FACT_VALUE_RE = /^(\(.+\))\s+(.*)$/;
// "#object   value" - a per-object var line under its pattern.
const OBJECT_VALUE_RE = /^(\S+)\s+(.+)$/;

const PARENT_PATTERN = '($ has parent $)';
const RELATION_PATTERN = '($ has relation $)';
const LOCATION_PATTERN = '($ is $ $)';

/** Substitutes each value, in order, for the next "$" in the pattern. */
function fill(pattern: string, ...values: string[]): string {
  // A replacer function (not a string) so a "$&"-style sequence in a value is never interpreted.
  return values.reduce((acc, value) => acc.replace('$', () => value), pattern);
}

/** Sorts predicates the way dialog-tool's app.clj compare-pred does: ignoring "#" (object-id disambiguator) characters, so e.g. "orb#2" sorts next to "orb#1" rather than after every non-numbered name. */
export function comparePred(a: string, b: string): number {
  return a.replace(/#/g, '').localeCompare(b.replace(/#/g, ''));
}

/**
 * Every entry in a state as a flat list of displayed text + kind - exactly the strings the
 * per-knot change chips show (including the synthetic "($ is $ $)" location predicate parse()
 * derives), so the full-state dialog and the chips can never disagree about formatting. Sorted
 * with comparePred. An entry whose kind wasn't recorded (a state not produced by parse()) is
 * treated as a per-object flag/var, the more common of each pair.
 */
export function dynamicEntries(state: DynamicState): DynamicEntry[] {
  const kinds = state.kinds ?? {};
  const entries: DynamicEntry[] = [];
  for (const text of state.flags) {
    entries.push({ text, kind: kinds[text] ?? 'object-flag' });
  }
  for (const text of Object.values(state.vars)) {
    entries.push({ text, kind: kinds[text] ?? 'object-var' });
  }
  return entries.sort((a, b) => comparePred(a.text, b.text));
}

/**
 * Narrows entries to the enabled kinds whose text contains every whitespace-separated term of
 * filterText (case-insensitive substring match on the displayed text). Preserves entries' order.
 * A blank filter matches everything of an enabled kind.
 */
export function filterDynamicEntries(
  entries: readonly DynamicEntry[],
  filterText: string,
  enabledKinds: ReadonlySet<DynamicKind>
): DynamicEntry[] {
  const terms = filterText.toLowerCase().split(/\s+/).filter((term) => term !== '');
  return entries.filter((entry) => {
    if (!enabledKinds.has(entry.kind)) {
      return false;
    }
    const text = entry.text.toLowerCase();
    return terms.every((term) => text.includes(term));
  });
}

/**
 * Dynamic output processor: parses @dynamic responses and diffs the results.
 */
export class DynamicProcessor {
  /**
   * Parse the captured response to the "@dynamic" command into a DynamicState.
   *
   * The response is four sections, each introduced by an all-caps header line (the leading
   * "> @dynamic" command echo, before the first header, is ignored):
   *
   *   GLOBAL FLAGS          (pattern)  on|off [(changed)]
   *   PER-OBJECT FLAGS      (pattern with $)            then one line of space-separated objects
   *   GLOBAL VARIABLES      (pattern with $)  value
   *   PER-OBJECT VARIABLES  (pattern with $)            then one "#object  value" line per object
   *
   * dgdebug is always launched with unlimited line width (process.ts's `--width -1`), so every
   * entry is on exactly one line - there is no word-wrap to undo. A line starting with "(" is
   * therefore always a pattern; anything else is a value line belonging to the most recent
   * per-object pattern.
   */
  public parse(response: string): DynamicState {
    const flags = new Set<string>();
    const vars: Record<string, string> = {};
    const kinds: Record<string, DynamicKind> = {};
    const parents: Array<[string, string]> = [];
    const relations = new Map<string, string>();

    let section: Section | null = null;
    let pattern: string | null = null; // the per-object pattern whose value lines we're reading

    for (const raw of stripAnsi(response).split('\n')) {
      const line = raw.trim();
      if (line === '') {
        continue;
      }

      const header = SECTION_BY_HEADER.get(line);
      if (header) {
        section = header;
        pattern = null;
        continue;
      }
      if (section === null) {
        continue; // the command echo
      }

      if (line.startsWith('(')) {
        switch (section) {
          case 'global-flags': {
            const match = FACT_VALUE_RE.exec(line);
            if (match && match[2].startsWith('on')) {
              flags.add(match[1]);
              kinds[match[1]] = 'global-flag';
            }
            break;
          }
          case 'global-vars': {
            // Keyed by the raw pattern, unlike per-object vars below - see DynamicState's doc.
            const match = FACT_VALUE_RE.exec(line);
            if (match && match[2] !== '<unset>') {
              vars[match[1]] = fill(match[1], match[2]);
              kinds[vars[match[1]]] = 'global-var';
            }
            break;
          }
          default:
            pattern = line;
        }
      } else if (pattern !== null) {
        if (section === 'object-flags') {
          for (const objectName of line.split(/\s+/)) {
            const flag = fill(pattern, objectName);
            flags.add(flag);
            kinds[flag] = 'object-flag';
          }
        } else {
          const match = OBJECT_VALUE_RE.exec(line);
          if (match) {
            const [, objectName, value] = match;
            if (pattern === PARENT_PATTERN) {
              parents.push([objectName, value]);
            } else if (pattern === RELATION_PATTERN) {
              relations.set(objectName, value);
            } else {
              const text = fill(pattern, objectName, value);
              vars[fill(pattern, objectName)] = text;
              kinds[text] = 'object-var';
            }
          }
        }
      }
    }

    // ($ has parent $) and ($ has relation $) are merged into one synthetic ($ is $ $) "location"
    // predicate per object; the relation is "<unset>" when an object has a parent but no recorded
    // relation.
    for (const [objectName, parent] of parents) {
      const relation = relations.get(objectName) ?? '<unset>';
      const text = fill(LOCATION_PATTERN, objectName, relation, parent);
      vars[fill(LOCATION_PATTERN, objectName)] = text;
      kinds[text] = 'object-var';
    }

    return { flags, vars, kinds };
  }

  /**
   * Diff two DynamicStates (typically before/after a command), returning what flags were
   * added/removed and what vars changed value (added/removed vars are folded into the same
   * added/removed sets as flags, matching dialog-tool's diff).
   */
  public diff(before: DynamicState, after: DynamicState): DynamicChanges {
    const added = new Set<string>();
    const removed = new Set<string>();
    const changed = new Set<[string, string]>();

    for (const flag of after.flags) {
      if (!before.flags.has(flag)) {
        added.add(flag);
      }
    }
    for (const flag of before.flags) {
      if (!after.flags.has(flag)) {
        removed.add(flag);
      }
    }

    const allKeys = new Set([...Object.keys(before.vars), ...Object.keys(after.vars)]);
    for (const key of allKeys) {
      const beforeValue = before.vars[key];
      const afterValue = after.vars[key];
      if (beforeValue === afterValue) {
        continue;
      }
      if (beforeValue !== undefined && afterValue !== undefined) {
        changed.add([beforeValue, afterValue]);
      } else if (beforeValue !== undefined) {
        removed.add(beforeValue);
      } else {
        added.add(afterValue!);
      }
    }

    return { added, removed, changed };
  }
}
