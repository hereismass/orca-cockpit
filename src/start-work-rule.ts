import { controlCharacter } from './terminal-prompt-rule.js';

/** Shared by My work and the worker. Only a collector's canonical page id makes a prompt URL. */
export const TASK_ID = /^notion-tasks:task:([0-9a-f]{32})$/;
/** A GitHub repository as `owner/name`: what Start work offers and stores, and what a board's
 * settings name. Never a host, a path or anything read as a flag. */
export const WORK_REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,99}\/[A-Za-z0-9_.-]{1,100}$/;
/** What Start work proposes before the ticket's line, unless the settings say (`start.prompt`). */
export const WORK_PROMPT =
  'Read the linked ticket. What work is needed in this repo, and what questions should we resolve before starting? Don’t change any files yet.';
/** What New work proposes: no ticket, so the owner says what the work is under it. */
export const NEW_WORK_PROMPT =
  'What can you tell me about this repository and the work I describe below? Don’t change any files yet.\n\n';
export const WORK_PROMPT_MAX = 4000;
/** `start.prompt` stays this short, so the ticket's line still fits in the prompt. */
export const START_PROMPT_MAX = WORK_PROMPT_MAX - 200;
/** The key New work's dialog makes for its launch: Start work's ticket id, for work with none. */
export const LAUNCH_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A Notion unique ID (ABC-123): the only part of a ticket that goes into a prompt or a pull
 * request's title as text. Notion links a pull request to its ticket when the title holds it. */
export const TICKET_REF = /^[A-Za-z0-9]{1,10}-[0-9]{1,10}$/;

/** The prompt Start work proposes: `base`, then the ticket's ID in the pull request's title only
 * when the ID matches `TICKET_REF`, nothing otherwise. */
export function workPrompt(base: string, taskId: string | null): string {
  return taskId && TICKET_REF.test(taskId)
    ? `${base}\n\nWhen you open a pull request for this work, put (${taskId}) at the end of its title.`
    : base;
}

/** A workspace's name, as `orca worktree create --name` takes it; Orca names the branch after it
 * (`<prefix>/<name>`). Lower-case ASCII letters and digits in hyphen-separated words: never a
 * flag, a path or anything git refuses in a branch. */
export const WORKSPACE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const WORKSPACE_NAME_MAX = 60;
/** The proposed name stays shorter, so the branch reads at a glance. */
const NAME_PREFILL_MAX = 40;

/** The name Start work proposes: the ticket's ID in lower case when it matches `TICKET_REF`, then
 * a slug of its title, cut at a word within 40 characters. Empty when nothing usable is left:
 * the worker then generates one. */
export function workspaceName(taskId: string | null, title: string): string {
  const id = taskId && TICKET_REF.test(taskId) ? taskId.toLowerCase() : '';
  const slug = title
    .normalize('NFKD')
    // Accents, and apostrophes inside a word ("page’s" reads `pages`, not `page-s`).
    .replace(/[\u0300-\u036f'\u2018\u2019\u02bc`\u00b4]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const name = [id, slug].filter(Boolean).join('-');
  if (name.length <= NAME_PREFILL_MAX) return name;
  const head = name.slice(0, NAME_PREFILL_MAX + 1);
  const cut = head.lastIndexOf('-');
  return (cut > id.length ? head.slice(0, cut) : head.slice(0, NAME_PREFILL_MAX)).replace(
    /-+$/,
    '',
  );
}

/** Empty is fine (a generated name); anything else must be a workspace name. */
export function workspaceNameError(v: unknown): string | null {
  if (v === '' || v === undefined || v === null) return null;
  if (typeof v !== 'string' || v.length > WORKSPACE_NAME_MAX || !WORKSPACE_NAME.test(v))
    return `Use lower-case letters, digits and single hyphens, at most ${WORKSPACE_NAME_MAX} characters.`;
  return null;
}

/** A ticket as the store holds it. */
export interface TicketItem {
  id: string;
  source: string;
  kind: string;
  goneAt: string | null;
  state: string | null;
  data: Record<string, unknown>;
}

const liveTask = (i: TicketItem) =>
  TASK_ID.test(i.id) && i.source === 'notion-tasks' && i.kind === 'task' && i.goneAt === null;

export function openOwnedTicket(i: TicketItem) {
  return liveTask(i) && i.data.mine === true && (i.state === 'to_do' || i.state === 'in_progress');
}

/** A ticket nobody has taken, in its board's ready-for-dev status, as the last sync read it
 * (`data.ready`, from `notion-tasks`). Notion is read again before anything is written. */
export function readyTicket(i: TicketItem) {
  return liveTask(i) && i.data.mine === false && i.data.ready === true && i.state === 'to_do';
}

/**
 * What Start work accepts: one of the owner's open tickets, or a ticket ready for dev nobody has
 * taken, which Start work then assigns to the owner. The one rule: the worker, the store's
 * launch record and the panel all ask it.
 */
export function startableTicket(i: TicketItem) {
  return openOwnedTicket(i) || readyTicket(i);
}

/** A ticket Start work accepts that has no work yet: no launch, no tie (Add ticket), and PR
 * fields Notion showed empty. Start work's button and Add ticket's list both ask this. */
export function ticketWithNoWork(i: TicketItem) {
  return (
    startableTicket(i) && !i.data.startWork && !i.data.tie && verifiedEmptyPrFields(i.data) !== null
  );
}

/** No resolved PRs is necessary, but not evidence that Notion actually showed empty fields.
 * No field at all is accepted only on a board whose settings say it has no link (`noPrLink`, from
 * `"prLink": false`). */
export function verifiedEmptyPrFields(data: Record<string, unknown>): string[] | null {
  const fields = data.prFields;
  if (
    data.noPrLink === true &&
    Array.isArray(data.prs) &&
    !data.prs.length &&
    Array.isArray(fields) &&
    !fields.length
  )
    return [];
  if (
    !Array.isArray(data.prs) ||
    data.prs.length ||
    !Array.isArray(fields) ||
    !fields.length ||
    !fields.every((f) => typeof f?.id === 'string' && f.id && f.empty === true)
  )
    return null;
  return fields.map((f) => f.id);
}

export function workPromptError(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return 'Enter a non-empty prompt.';
  if (v.length > WORK_PROMPT_MAX) return `Shorten the prompt to ${WORK_PROMPT_MAX} characters.`;
  const control = controlCharacter(v);
  return control ? `Remove ${control}.` : null;
}

export interface WorkLink {
  repo: string;
  /** `taken`: a ticket from Ready for dev that changed in Notion while the agent started, left as
   * it is. Only in the answer that finds it: the launch is then forgotten, never stored so. */
  phase: 'checking' | 'notion' | 'done' | 'taken';
  /** Workspace item id; the panel gets the same digest as on the workspace row. */
  workspace: string | null;
}

export interface WorkOptions {
  repos: { repo: string; unavailable: string | null }[];
  selected: string | null;
  existing: WorkLink | null;
  /** The models the modal offers besides the agent's default (`launch.models`). */
  models: string[];
  /** The prompt the modal proposes (`workPrompt` adds a ticket's line to it). */
  prompt: string;
}
