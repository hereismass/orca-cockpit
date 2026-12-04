import type { Runner } from '../lib/exec.js';
import { messageOf } from '../lib/exec.js';
import type { ShowBody } from '../read.js';
import { TASK_ID } from '../start-work-rule.js';
import type { TieAnswer } from '../store/task-tie.js';
import { tieRequest } from '../ticket-tie-rule.js';
import { panelId } from './panel-view.js';
import { addIdToTitle, type Renamed } from './pr-title.js';
import { CockpitError, type StoreAccess } from './store.js';

/** What Add ticket answers the panel: the ticket step's, then the title's. */
export interface AddAnswer extends TieAnswer {
  /** The ID put in (or found in) the pull request's title; null: not asked, or failed. */
  title: Pick<Renamed, 'outcome' | 'id'> | null;
  /** The ticket was added, but the title was not changed: why. */
  titleError: string | null;
}

export interface AddDeps {
  store: StoreAccess;
  run: Runner;
  show: () => Promise<ShowBody>;
  /** The Notion tasks read again, so the row shows the ticket's new status. */
  syncTasks: () => Promise<unknown>;
  /** The blocks and tickets being written for. */
  busy: Set<string>;
}

/**
 * Add ticket in the worker (`ticket.add`): the panel names the block by its workspace's panel
 * id and its pull request's key, and the ticket or the new one's board and title; `cockpit
 * worker tie` checks all of it against the store and does the Notion step and the tie. Then,
 * when asked and once the ticket is tied, the ticket's ID goes into the pull request's title
 * (`pr-title.ts`); a failure there leaves the ticket step done, and `ticket.rename` tries the
 * title alone again.
 */
export async function addTicket(d: AddDeps, input: Record<string, unknown>): Promise<AddAnswer> {
  const { rename, ...rest } = input;
  const req = tieRequest(rest);
  if (typeof req === 'string' || typeof rename !== 'boolean')
    throw new CockpitError('usage', typeof req === 'string' ? req : 'send "rename": true or false');
  let workspace: string | null = null;
  if (req.workspace) {
    const shown = req.workspace;
    workspace =
      (await d.show()).items.find(
        (i) => i.kind === 'workspace' && i.goneAt === null && panelId(i.id) === shown,
      )?.id ?? null;
    if (!workspace)
      throw new CockpitError('not_found', 'This workspace is no longer listed. Refresh My work.');
  }
  const key = req.pr ?? (workspace as string);
  if (d.busy.has(key))
    throw new CockpitError('busy', 'A ticket is already being added to this work.');
  d.busy.add(key);
  try {
    const tie = await d.store.tie({ ...req, workspace });
    // A create read the tasks itself, before the tie.
    if (req.mode === 'link') await d.syncTasks();
    if (!rename || !tie.tied || !req.pr) return { ...tie, title: null, titleError: null };
    try {
      const { outcome, id } = await title(d, tie.ticket, tie.taskId);
      return { ...tie, title: { outcome, id }, titleError: null };
    } catch (e) {
      return { ...tie, title: null, titleError: messageOf(e) };
    }
  } finally {
    d.busy.delete(key);
  }
}

/** The title alone, again, after it failed. */
export async function renameTitle(d: AddDeps, input: Record<string, unknown>) {
  const { id } = input;
  if (Object.keys(input).some((k) => k !== 'id') || typeof id !== 'string' || !TASK_ID.test(id))
    throw new CockpitError('usage', 'send { "id": "<task id>" }');
  if (d.busy.has(id)) throw new CockpitError('busy', 'This title is already being changed.');
  d.busy.add(id);
  try {
    const { outcome, id: ref } = await title(d, id);
    return { title: { outcome, id: ref } };
  } finally {
    d.busy.delete(id);
  }
}

/** `created`: a new ticket's ID as Notion gave it, used when the store does not show one yet. */
async function title(d: AddDeps, ticket: string, created: string | null = null) {
  const renamed = await addIdToTitle(d.run, (await d.store.show('all')).items, ticket, created);
  // The row shows the new title without waiting for the next sync.
  if (renamed.outcome === 'added')
    await d.store.refresh('github-prs', renamed.url).catch(() => null);
  return renamed;
}
