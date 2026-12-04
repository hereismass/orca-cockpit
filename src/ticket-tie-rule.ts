import { TASK_ID, TICKET_REF } from './start-work-rule.js';

/**
 * Add ticket, shared by My work (which offers it) and the worker (which checks it again): a
 * ticket for a block that has none, either one Start work accepts that has no work yet
 * (`ticketWithNoWork`), or a new one. Cockpit then records the tie itself (a `task_tie` note on the
 * ticket: its block's workspace and pull request), and may append the ticket's ID to the title
 * of the owner's own open pull request, so that Notion's GitHub connection links them.
 */

/** What the worker and `cockpit worker tie` take. */
export interface TieRequest {
  mode: 'link' | 'create';
  /** `link`: the ticket's item id. */
  ticket: string | null;
  /** `create`: the board's label in the settings, and the new ticket's title. */
  board: string | null;
  title: string | null;
  /** `create`: assign the new ticket to the owner. Always true for `link`: a linked ticket is
   * one of the owner's already, as only those are listed as their work. */
  assign: boolean;
  start: boolean;
  /** The block: its workspace's item id, and its pull request's key (`owner/name#12`). */
  workspace: string | null;
  pr: string | null;
}

/** A tie as the store shows it on a ticket (`data.tie`). */
export interface TicketTie {
  workspace: string | null;
  pr: { repo: string; number: number } | null;
}

export const PR_KEY = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}#[0-9]{1,9}$/;
const WORKSPACE_ID = /^orca-workspaces:workspace:[^\0]{1,1000}$/;
/** As `notion-tasks` keeps a title. */
export const TICKET_TITLE_MAX = 300;
/** GitHub refuses a longer pull request title. */
export const PR_TITLE_MAX = 256;
const LABEL_MAX = 20;
const KEYS = ['mode', 'ticket', 'board', 'title', 'assign', 'start', 'workspace', 'pr'];

export function ticketTitleError(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return 'Enter a title.';
  if ([...v].length > TICKET_TITLE_MAX)
    return `Shorten the title to ${TICKET_TITLE_MAX} characters.`;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are refused.
  return /[\u0000-\u001f\u007f]/.test(v) ? 'Remove the line breaks and tabs.' : null;
}

/** The request, checked; else what is wrong with it. */
export function tieRequest(raw: unknown): TieRequest | string {
  const usage =
    'send { "mode": "link" | "create", "ticket" | "board" and "title", "assign", "start", "workspace", "pr" }';
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return usage;
  const r = raw as Record<string, unknown>;
  const nullOr = (v: unknown, ok: (s: string) => boolean) =>
    v === null || v === undefined || (typeof v === 'string' && ok(v));
  if (
    Object.keys(r).some((k) => !KEYS.includes(k)) ||
    (r.mode !== 'link' && r.mode !== 'create') ||
    typeof r.assign !== 'boolean' ||
    typeof r.start !== 'boolean' ||
    !nullOr(r.workspace, (s) => WORKSPACE_ID.test(s)) ||
    !nullOr(r.pr, (s) => PR_KEY.test(s)) ||
    (!r.workspace && !r.pr)
  )
    return usage;
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  if (r.mode === 'link') {
    if (
      typeof r.ticket !== 'string' ||
      !TASK_ID.test(r.ticket) ||
      r.board ||
      r.title ||
      r.assign !== true
    )
      return usage;
  } else {
    if (r.ticket || typeof r.board !== 'string' || !r.board || r.board.length > LABEL_MAX)
      return usage;
    const bad = ticketTitleError(r.title);
    if (bad) return bad;
  }
  return {
    mode: r.mode,
    ticket: str(r.ticket),
    board: str(r.board),
    title: typeof r.title === 'string' ? r.title.trim() : null,
    assign: r.assign,
    start: r.start,
    workspace: str(r.workspace),
    pr: str(r.pr)?.toLowerCase() ?? null,
  };
}

/** A board's label and its repository from the settings (`tasks[].repository`). */
export interface BoardRepository {
  label: string;
  repository?: string;
}

/**
 * The board whose repository this is: a pull request's `owner/name`, or a workspace's (its
 * `origin` remote on GitHub). The whole `owner/name` is compared, so a fork is not its
 * upstream. No repository, no board.
 */
export function boardOfRepo(
  repo: string | null,
  boards: readonly BoardRepository[],
): string | null {
  const want = repo?.toLowerCase();
  return boards.find((b) => want && b.repository?.toLowerCase() === want)?.label ?? null;
}

/** Whether the title already holds the ID, as a word of its own ("ABC-12" is not in "ABC-123"). */
export function titleHasId(title: string, id: string): boolean {
  if (!TICKET_REF.test(id)) return false;
  return new RegExp(`(^|[^A-Za-z0-9])${id}($|[^A-Za-z0-9])`, 'i').test(title);
}

/** The title with " (ABC-123)" at its end; null when the ID is not of that shape, the title
 * holds it already, or would be too long. */
export function titleWithId(title: string, id: string): string | null {
  if (!TICKET_REF.test(id)) return null;
  const next = `${title.trimEnd()} (${id})`;
  return titleHasId(title, id) || [...next].length > PR_TITLE_MAX ? null : next;
}
