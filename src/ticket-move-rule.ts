import { openOwnedTicket } from './start-work-rule.js';

/**
 * The move cockpit suggests for one of the owner's tickets, shared by My work (which shows it)
 * and the worker (which checks it again before anything is written to Notion).
 *
 * The ticket's pull requests are those Notion links it to (`data.prs`), the one its Start work
 * workspace points to, as GitHub last answered (`data.pr` on that workspace, or, once the
 * workspace is gone, the `linked_pr` item that names the ticket in `data.startedFor`), and the
 * ones Add ticket tied it to (`data.tie`: its pull request, and its workspace's, likewise).
 *
 * - `review`: the first of them that is one of the owner's open pull requests (`pr_waiting`) is
 *   not a draft, and the ticket is in the To-do group or in the board's In progress status (the
 *   one Start work moves to). Never from any other In progress status, such as one after
 *   review: the suggestion must never move a ticket back.
 * - `done`: GitHub says every one of them is merged: its `linked_pr` item (asked about for this
 *   rule, as the store follows open pull requests only), or a live workspace pointing to it.
 *   One closed without merging, or one GitHub does not answer for, means no suggestion.
 *
 * The statuses are the board's own (`data.startedStatus`, `data.reviewStatus`,
 * `data.doneStatus`, from the collector): a board without one gets no such suggestion.
 */

export const MOVES = ['review', 'done'] as const;
export type MoveTo = (typeof MOVES)[number];

export interface TicketMove {
  to: MoveTo;
  /** The board's name for the destination status. */
  status: string;
  /** The status the suggestion assumes the ticket is in now. */
  from: string;
  /** With `review`: the pull request's address, for an empty PR field. */
  pr: string | null;
}

interface Item {
  id: string;
  source: string;
  kind: string;
  goneAt: string | null;
  state: string | null;
  url: string | null;
  data: Record<string, unknown>;
}

const rec = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {};
/** `owner/name#12` lower-cased from a `{ repo, number }`, else null. */
export const prKey = (pr: unknown) => {
  const { repo, number } = rec(pr);
  return typeof repo === 'string' && typeof number === 'number'
    ? `${repo.toLowerCase()}#${number}`
    : null;
};
const text = (v: unknown) => (typeof v === 'string' && v ? v : null);

export function ticketMove(ticket: Item, items: readonly Item[]): TicketMove | null {
  const d = ticket.data;
  const from = text(d.status);
  if (!openOwnedTicket(ticket) || !from) return null;
  const live = items.filter((i) => i.goneAt === null);
  const workspaces = live.filter((i) => i.kind === 'workspace');
  const tie = rec(d.tie);
  const started = workspaces.filter(
    (w) => w.id === rec(d.startWork).workspace || w.id === tie.workspace,
  );
  const checked = live.filter((i) => i.kind === 'linked_pr');
  // GitHub's answer names the tickets of the last full sync: once a Start work record goes (a
  // take from Ready for dev refused after launch deletes it), it may still name this one until
  // the next. Only a ticket with a record or a tie now counts.
  const remembered = checked.filter(
    (i) =>
      (d.startWork || d.tie) &&
      Array.isArray(i.data.startedFor) &&
      i.data.startedFor.includes(ticket.id),
  );
  const linked = [
    ...new Set(
      [
        ...(Array.isArray(d.prs) ? d.prs : []),
        ...started.map((w) => w.data.pr),
        tie.pr,
        ...remembered.map((i) => i.data),
      ]
        .map(prKey)
        .filter((k) => k !== null),
    ),
  ];
  if (!linked.length) return null;

  const mine = new Map(live.filter((i) => i.kind === 'pr_waiting').map((i) => [prKey(i.data), i]));
  const open = linked.map((k) => mine.get(k)).find((p) => p !== undefined);
  if (open) {
    const status = text(d.reviewStatus);
    const before = ticket.state === 'to_do' || from === text(d.startedStatus);
    return open.data.isDraft === false && status && status !== from && before
      ? { to: 'review', status, from, pr: open.url }
      : null;
  }
  const merged = new Set(
    [
      ...workspaces.map((w) => rec(w.data.pr)),
      ...checked.map((i) => ({ ...i.data, state: i.state })),
    ].flatMap((p) => (p.state === 'merged' ? [prKey(p)] : [])),
  );
  const status = text(d.doneStatus);
  return status && status !== from && linked.every((k) => merged.has(k))
    ? { to: 'done', status, from, pr: null }
    : null;
}
