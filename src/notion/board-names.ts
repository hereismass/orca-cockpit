import { type Json, str } from '../lib/json.js';
import type { TaskSetting } from '../settings.js';

/**
 * The properties of a board cockpit reads and writes, found by the names its `tasks` entry in the
 * settings gives or, without one, by these default names: "Assigned To" (or "Assignee", the name in
 * Notion's own templates), "Project", and for the link to
 * code every relation or url property named "Github PR" or "GitHub Pull Requests" (Notion's
 * GitHub Pull Requests property is a relation). Names are compared trimmed and ignoring case.
 */

export const DEFAULT_ASSIGNEE = ['Assigned To', 'Assignee'];
export const DEFAULT_PROJECT = 'Project';
/** The list behind a GitHub Pull Requests property: the property holding a pull request's number. */
export const DEFAULT_PR_NUMBER = 'PR Number';
const LINK_NAME = /^git ?hub (pr|pull requests?)$/i;

export type PropertyKey = 'assignee' | 'prLink' | 'project';
/** The names a board's `tasks` entry may give its properties. */
export type BoardNames = Pick<TaskSetting, PropertyKey>;

const TYPES: Record<PropertyKey, { types: string[]; what: string; names?: string[] }> = {
  assignee: { types: ['people'], what: 'people property', names: DEFAULT_ASSIGNEE },
  prLink: { types: ['relation', 'url'], what: 'relation or url property' },
  project: { types: ['relation'], what: 'relation', names: [DEFAULT_PROJECT] },
};

export interface Found {
  /** The properties found: at most one, except a link found by the default names. */
  props: Json[];
  /** Why none was found; null when found. */
  missing: string | null;
  /** Whether the settings named it. */
  named: boolean;
}

const same = (a: unknown, b: string) => str(a)?.trim().toLowerCase() === b.trim().toLowerCase();

/** The board's property for `key`, from its properties (each with an `id`, `name` and `type`). */
export function findProperty(props: Json[], key: PropertyKey, board: BoardNames): Found {
  const { types, what, names: fallback } = TYPES[key];
  const given = board[key];
  // `"prLink": false`: the owner says the board has none.
  if (given === false) return { props: [], missing: null, named: true };
  const names = given === undefined ? fallback : [given];
  if (names === undefined) {
    const all = props.filter(
      (p) => types.includes(str(p.type) ?? '') && LINK_NAME.test(str(p.name)?.trim() ?? ''),
    );
    return {
      props: all,
      missing: all.length
        ? null
        : 'it has no relation or url property named "Github PR" or "GitHub Pull Requests"; set "prLink" to its name, or to false if the board has none',
      named: false,
    };
  }
  // In the order of the names: "Assigned To" before "Assignee".
  const called = names.flatMap((n) => props.filter((p) => same(p.name, n)));
  const right = called.find((p) => types.includes(str(p.type) ?? ''));
  if (right) return { props: [right], missing: null, named: given !== undefined };
  const wrong = called[0];
  return {
    props: [],
    missing: wrong
      ? `its "${str(wrong.name)?.trim()}" property is ${article(str(wrong.type) ?? 'unknown')}, not a ${what}`
      : `it has no ${what} named ${names.map((n) => `"${n}"`).join(' or ')}`,
    named: given !== undefined,
  };
}

const article = (type: string) => `${/^[aeiou]/.test(type) ? 'an' : 'a'} ${type}`;
