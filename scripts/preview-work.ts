/**
 * More invented work for `pnpm preview` (`preview.ts`): the shapes a row of My work takes beyond
 * one pull request (a ticket alone, a ticket with three pull requests, two tickets on one pull
 * request, a ticket whose pull request merged), and what GitHub says of the pull requests the
 * tickets link to that are not followed as open. Every name, title and number is made up.
 */
import type { ItemInput } from '../src/collectors/types.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The owner's open pull requests, as `preview-data.ts`'s `Pr`. */
export const WORK_PRS = [
  {
    repo: 'northwind/atlas',
    number: 417,
    title: 'Search in menus and submenus',
    author: 'me',
    seen: 2 * DAY,
    opened: 2 * DAY,
    waiting: { on: [{ login: 'river-k', name: 'River Kim' }], since: 5 * HOUR },
  },
  {
    repo: 'northwind/atlas',
    number: 418,
    title: 'Keyboard navigation in menu search',
    author: 'me',
    seen: 3 * HOUR,
    opened: 3 * HOUR,
    draft: true,
  },
  // No ticket yet, in a repository with a board: Add ticket.
  {
    repo: 'northwind/ledger',
    number: 1204,
    title: 'Tooltip: keep focus on the trigger',
    author: 'me',
    seen: 20 * 60_000,
    opened: 20 * 60_000,
  },
];

/** Workspaces, as `preview-data.ts`'s `Ws`: the three pull requests of ATL-47, one merged. */
export const WORK_WORKSPACES = [
  {
    name: 'menu-search',
    project: 'atlas',
    pr: { repo: 'northwind/atlas', number: 417, state: 'open' },
    agent: { type: 'opencode', idle: 2 * HOUR },
    active: 2 * HOUR,
  },
  {
    name: 'menu-search-keys',
    project: 'atlas',
    pr: { repo: 'northwind/atlas', number: 418, state: 'open', draft: true },
    agent: { type: 'claude', working: true, idle: 0 },
    active: 20 * 60_000,
  },
  {
    name: 'menu-item-list',
    project: 'atlas',
    pr: { repo: 'northwind/atlas', number: 410, state: 'merged', title: 'Extract the item list' },
    agent: { type: 'claude', idle: 6 * DAY },
    active: 6 * DAY,
  },
  // Add ticket: a pull request with its workspace, and a workspace alone.
  {
    name: 'tooltip-focus',
    project: 'ledger',
    pr: { repo: 'northwind/ledger', number: 1204, state: 'open' },
    agent: { type: 'opencode', idle: 10 * 60_000 },
    active: 10 * 60_000,
  },
  {
    name: 'popover-spike',
    project: 'ledger',
    agent: { type: 'claude', working: true, idle: 0 },
    active: 40 * 60_000,
  },
];

/**
 * A Notion task: hours since its last edit, title, status, group, label, ID, the pull requests
 * Notion links it to, and false for someone else's task, linked to one to review.
 */
export type TaskRow = [
  number,
  string,
  string,
  'to_do' | 'in_progress' | 'complete',
  string,
  string,
  string | string[] | null,
  boolean?,
];

export const WORK_TASKS: TaskRow[] = [
  // Nothing linked yet: Start work.
  [26, 'Date picker: allow typing a date', 'Not started', 'to_do', 'Atlas', 'ATL-52', null],
  // A pull request and no workspace.
  [
    7,
    'Sign release tarballs',
    'In review',
    'in_progress',
    'Tools',
    'TL-8',
    'northwind/build-tools#22',
  ],
  // Three pull requests: one open, one draft, one merged with its workspace left.
  [
    2,
    'Search in menus',
    'In progress',
    'in_progress',
    'Atlas',
    'ATL-47',
    ['northwind/atlas#417', 'northwind/atlas#418', 'northwind/atlas#410'],
  ],
  // Two tickets on one pull request with two workspaces.
  [
    6,
    'Import progress per file',
    'In progress',
    'in_progress',
    'Ledger',
    'LED-31',
    'northwind/ledger#80',
  ],
  [
    9,
    'Say which file failed',
    'In review',
    'in_progress',
    'Ledger',
    'LED-32',
    'northwind/ledger#80',
  ],
  // Tickets Add ticket's Link existing lists (Start work would take them).
  [30, 'Popover: close on Escape', 'Ready for dev', 'to_do', 'Ledger', 'LED-88', null],
  [52, 'Tooltip focus ring in high contrast', 'Ready for dev', 'to_do', 'Ledger', 'LED-91', null],
  // Its pull request merged and no workspace left: GitHub's answer, a `linked_pr`.
  [
    40,
    'Lint the changelog',
    'In review',
    'in_progress',
    'Tools',
    'TL-5',
    'northwind/build-tools#18',
  ],
];

/** The `linked_pr` items: GitHub's state of pull requests tickets link to, not followed as open. */
export function linkedItems(): ItemInput[] {
  const merged = ['northwind/build-tools#18', 'northwind/build-tools#21', 'northwind/atlas#410'];
  return merged.map((ref) => {
    const [repo, number] = ref.split('#') as [string, string];
    return {
      id: `github-prs:linked_pr:${ref}`,
      kind: 'linked_pr',
      title: ref,
      url: null,
      state: 'merged',
      data: { repo, number: Number(number), startedFor: [] },
    };
  });
}
