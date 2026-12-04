import { arr, type Json, num, str, truncate } from '../lib/json.js';
import { oneLine } from '../lib/words.js';
import { listAll, NotConnectedError, TODOIST_ID, token } from '../todoist/api.js';
import type { Collector, ItemInput } from './types.js';

/**
 * The owner's open Todoist tasks, from every active project (the Inbox included), read with the
 * personal API token `cockpit todoist connect` keeps in the Keychain (`src/todoist/api.ts`).
 * Read only: it lists the active projects and the open tasks, and nothing else.
 *
 * Requests per sync: 1 per 200 active projects and 1 per 200 open tasks (so 2 for most people),
 * one after the other. Not connected: none, and no failure: Todoist is simply off, and the answer
 * says so (`off`), so that the worker shows → Todoist only for a Todoist connected.
 *
 * Stored per task only what Personal tasks shows: its content (the title, as one line), its
 * project's name and place in Todoist's sidebar, its due date as Todoist gives it, its priority, its
 * labels (each as one line), and a link built from its id. Not its description, comments or who
 * made it.
 * A task in a project that is not active (archived) is not listed.
 *
 * A task done, deleted or moved to an archived project leaves the list, so the next sync marks it
 * gone, and its content, project's name and labels are blanked then (`forget`) and never written to the
 * change log (`volatileFields`). So is every task once cockpit is no longer connected
 * (`cockpit todoist disconnect` syncs at once to do it).
 */

export const SOURCE = 'todoist-tasks';
export const KIND = 'personal_task';
const CONTENT_MAX = 300;
/** Labels kept per task, and characters per label: enough for a line, never a page. */
const LABELS_MAX = 20;
const LABEL_MAX = 60;
const PROJECT_MAX = 100;
/**
 * A due date as Todoist gives it: a day (`2026-12-02`), a day and a floating local time
 * (`2026-12-02T10:00:00`), or a fixed time in UTC (`…Z`). See its due-dates page.
 */
export const DUE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z?)?$/;
/** No due date, as Tick done's request and command name it. */
export const NO_DUE = 'none';

export function itemId(taskId: string): string {
  return `${SOURCE}:${KIND}:${taskId}`;
}
/** An item id of this source, with the task's id. */
export const ITEM_ID = /^todoist-tasks:personal_task:([A-Za-z0-9]{1,64})$/;

/** The task's page in Todoist's web app, from its id alone. Not in the API's docs. */
export function taskUrl(taskId: string): string {
  return `https://app.todoist.com/app/task/${taskId}`;
}

/** Each active project's name and its place in the sidebar: the Inbox first, then depth first. */
export function projectPlaces(projects: Json[]): Map<string, { name: string; order: number }> {
  const listed = projects.filter((p) => {
    const id = str(p.id);
    return id && TODOIST_ID.test(id) && p.is_archived !== true && p.is_deleted !== true;
  });
  const ids = new Set(listed.map((p) => str(p.id)));
  const children = new Map<string | null, Json[]>();
  for (const p of listed) {
    const parent = str(p.parent_id);
    const key = parent && ids.has(parent) ? parent : null;
    children.set(key, [...(children.get(key) ?? []), p]);
  }
  const rank = (p: Json) => (p.inbox_project === true ? -1 : (num(p.child_order) ?? 0));
  const out = new Map<string, { name: string; order: number }>();
  const walk = (parent: string | null) => {
    for (const p of (children.get(parent) ?? []).sort((a, b) => rank(a) - rank(b))) {
      const id = str(p.id) as string;
      const name = truncate(oneLine(str(p.name) ?? ''), PROJECT_MAX) || '(no name)';
      out.set(id, { name, order: out.size });
      walk(id);
    }
  };
  walk(null);
  return out;
}

/** The open tasks of active projects as items; `odd` counts due dates in a shape not known. */
export function taskItems(
  tasks: Json[],
  projects: Map<string, { name: string; order: number }>,
): { items: ItemInput[]; odd: number } {
  let odd = 0;
  const items: ItemInput[] = [];
  for (const t of tasks) {
    const id = str(t.id);
    const project = projects.get(str(t.project_id) ?? '');
    if (!id || !TODOIST_ID.test(id) || !project || t.checked === true || t.is_deleted === true)
      continue;
    const raw = t.due === null || t.due === undefined ? null : str((t.due as Json).date);
    const due = raw !== null && DUE.test(raw) ? raw : null;
    if (t.due !== null && t.due !== undefined && due === null) odd++;
    // The API counts the other way from the app: its 4 is p1, its 1 is p4 (no priority).
    const api = num(t.priority);
    const priority = api !== null && Number.isInteger(api) && api >= 1 && api <= 4 ? 5 - api : null;
    const labels = arr(t.labels).flatMap((l) => truncate(oneLine(str(l) ?? ''), LABEL_MAX) || []);
    items.push({
      id: itemId(id),
      kind: KIND,
      title: truncate(oneLine(str(t.content) ?? ''), CONTENT_MAX) || '(no content)',
      url: taskUrl(id),
      state: 'open',
      data: {
        taskId: id,
        project: project.name,
        projectOrder: project.order,
        due,
        priority,
        labels: [...new Set(labels)].slice(0, LABELS_MAX),
      },
    });
  }
  return { items, odd };
}

export const todoistTasks: Collector = {
  name: SOURCE,
  kinds: [KIND],
  // The owner's own words: stored on the row while the task is open, never in `changes`.
  volatileFields: [/^title$/, /^data\.project$/, /^data\.labels($|\.)/],
  forget: (row) => ({ title: '', data: { ...row.data, project: null, labels: [] } }),

  async sync(ctx) {
    const deps = ctx.todoist();
    let secret: string;
    try {
      secret = await token(deps.keychain);
    } catch (err) {
      // Not connected (never, or disconnected): Todoist is off, and every task stored before is
      // marked gone and its content forgotten.
      if (err instanceof NotConnectedError) return { items: [], off: true };
      throw err;
    }
    const [projects, tasks] = await Promise.all([
      listAll(deps, secret, '/projects'),
      listAll(deps, secret, '/tasks'),
    ]);
    const { items, odd } = taskItems(tasks.results, projectPlaces(projects.results));
    const warnings = [
      ...(projects.complete && tasks.complete
        ? []
        : [
            'Todoist listed more than cockpit reads; only the first were read, and none was marked gone',
          ]),
      ...(odd
        ? [
            `${odd} task${odd === 1 ? ' has' : 's have'} a due date cockpit cannot read; listed as having none`,
          ]
        : []),
    ];
    return {
      items,
      ...(projects.complete && tasks.complete ? {} : { covers: () => false }),
      ...(warnings.length ? { warnings } : {}),
    };
  },

  // Tasks are read in one list: there is no single-task refresh.
  handles: () => false,
  async refresh() {
    throw new Error(`${SOURCE} has no single-item refresh; run \`cockpit sync ${SOURCE}\``);
  },
};
