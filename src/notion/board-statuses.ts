import { createHash } from 'node:crypto';
import type { TaskSetting } from '../settings.js';

/**
 * A board's own statuses for what cockpit does to a ticket, from its status options and their
 * groups (`to_do`, `in_progress`, `complete`, as `notion-tasks` names them), and the names its
 * `tasks` entry in the settings gives.
 */

const named = (groupOf: ReadonlyMap<string, string>, group: string) =>
  [...groupOf].filter(([, g]) => g === group).map(([name]) => name);

/** The settings' names for a board's statuses (its `tasks` entry). */
export type StatusKey = 'ready' | 'inProgress' | 'review' | 'done';
export type StatusNames = Pick<TaskSetting, StatusKey>;

/**
 * Each status cockpit uses, as the settings name it or, without a name, as cockpit finds it:
 * - `ready`, a ticket ready to be picked up: the To-do option whose name says ready for dev;
 * - `inProgress`, where Start work moves a To-do ticket: the In progress option named so, else
 *   the group's only option;
 * - `review` and `done`, where a suggested move goes: the In progress option whose name says
 *   review, and the only Complete one.
 * None, or several, is a guess cockpit does not make: null, with why in `missing`. A name the
 * settings give that is not an option of its group is said in `warnings` too, and gives null.
 */
export type BoardStatuses = Record<StatusKey, string | null> & {
  missing: Partial<Record<StatusKey, string>>;
  warnings: string[];
};

const RULES: Record<
  StatusKey,
  { group: string; label: string; guess: (names: string[]) => string[] }
> = {
  ready: {
    group: 'to_do',
    label: 'To-do',
    guess: (names) => names.filter((n) => /\bready for dev/i.test(n)),
  },
  inProgress: {
    group: 'in_progress',
    label: 'In progress',
    guess: (names) => {
      const exact = names.filter((n) => n.trim().toLowerCase() === 'in progress');
      return exact.length ? exact : names;
    },
  },
  review: {
    group: 'in_progress',
    label: 'In progress',
    guess: (names) => names.filter((n) => /review/i.test(n)),
  },
  done: { group: 'complete', label: 'Complete', guess: (names) => names },
};

export function boardStatuses(
  groupOf: ReadonlyMap<string, string>,
  board: StatusNames,
): BoardStatuses {
  const out: BoardStatuses = {
    ready: null,
    inProgress: null,
    review: null,
    done: null,
    missing: {},
    warnings: [],
  };
  for (const key of Object.keys(RULES) as StatusKey[]) {
    const rule = RULES[key];
    const options = named(groupOf, rule.group);
    const given = board[key];
    if (given !== undefined) {
      if (options.includes(given)) out[key] = given;
      else {
        out.missing[key] = `"${given}" is not one of its ${rule.label} statuses`;
        out.warnings.push(`the "${key}" status in its tasks entry: ${out.missing[key]}; not used`);
      }
      continue;
    }
    const found = rule.guess(options);
    if (found.length === 1) out[key] = found[0] as string;
    else out.missing[key] = `not exactly one status to pick; set "${key}" in its tasks entry`;
  }
  return out;
}

/** A status as `cockpit worker move` takes it: a digest of its name, never the name itself,
 * which is Notion's text and is kept out of command lines. */
export const STATUS_DIGEST = /^[0-9a-f]{64}$/;
export function statusDigest(name: string): string {
  return createHash('sha256').update(name).digest('hex');
}
