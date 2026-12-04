import { randomUUID } from 'node:crypto';
import { addNote, listNotes } from '../notes.js';
import type { NotionDeps } from '../notion/api.js';
import { TicketChanged, ticketStep } from '../notion/start-work.js';
import type { TaskSetting } from '../settings.js';
import {
  readyTicket,
  startableTicket,
  TASK_ID,
  verifiedEmptyPrFields,
  WORK_REPO,
  type WorkLink,
  workspaceNameError,
} from '../start-work-rule.js';
import type { Store } from './db.js';
import { ITEM_COLUMNS, itemRow, type SqlItem } from './rows.js';

export interface WorkRecord extends WorkLink {
  /** The workspace's name: the owner's, or `cockpit-work-<uuid>`. */
  name: string;
  project: string;
  source: string;
  /** Started from Ready for dev: Notion's step takes the ticket, assigned to no one until then. */
  ready?: boolean;
}

/** Only behind the worker switch. A unique claim precedes every create. Neither
 * a timer nor the next panel load can turn a lost create answer into a second launch. */
export async function workCommand(
  store: Store,
  op: string,
  id: string,
  values: string[],
  boards: TaskSetting[],
  now: Date,
  notion: () => NotionDeps,
) {
  const page = TASK_ID.exec(id)?.[1];
  if (!page) throw new Error('Invalid Notion task id');
  const db = store.sqlite;
  const get = () =>
    listNotes(store, { author: 'cockpit', kind: 'task_work', itemId: id, limit: 1 })[0];
  const note = get();
  const record = note?.data as WorkRecord | undefined;
  if (note && !record?.name)
    throw new Error('Cannot read the existing launch record. Inspect the workspace in Orca.');
  if (op === 'get') return record ?? null;
  if (
    op === 'release' &&
    note &&
    record?.phase === 'checking' &&
    record.name === values[0] &&
    !record.workspace
  ) {
    // A pre-create refusal belongs only to the fresh reservation that issued the call. Check
    // launch's release gives a minimum age (ms): a younger claim's create may still be running
    // in Orca (after a worker-only restart), and is not yet listed.
    const age = now.getTime() - Date.parse(note.createdAt);
    if (values[1] !== undefined && !(age >= Number(values[1])))
      throw new Error(
        'Orca may still be making this workspace. Check launch again in a few minutes.',
      );
    const deleted = db
      .prepare('DELETE FROM notes WHERE id=? AND data=?')
      .run(note.id, JSON.stringify(record));
    if (!deleted.changes) throw new Error('The launch record changed. Reopen Start work.');
    return null;
  }
  const requireTicket = () => {
    const row = db
      .prepare<[string], SqlItem>(`SELECT ${ITEM_COLUMNS} FROM items WHERE id=?`)
      .get(id);
    const ticket = row && itemRow(row);
    const source = ticket?.data.dataSource;
    const board = boards.find((b) => b.dataSource === source);
    if (
      !ticket ||
      !startableTicket(ticket) ||
      typeof source !== 'string' ||
      !board ||
      (record && record.source !== source) ||
      // Launched as the owner's, now back among the tickets nobody has taken: not ours to assign.
      (record && !record.ready && readyTicket(ticket))
    )
      throw new Error(
        'This is no longer your open ticket, or one ready for dev, on a configured board. Refresh the panel.',
      );
    return { source, board, data: ticket.data, ready: readyTicket(ticket) };
  };
  if (op === 'claim') {
    const { source, board, data, ready } = requireTicket();
    const fields = verifiedEmptyPrFields(data);
    if (!fields) throw new Error('Cannot verify empty PR fields for this ticket. Refresh My work.');
    const [repo, project, selectedSource, name = ''] = values;
    if (source !== selectedSource) throw new Error('The ticket changed boards. Refresh My work.');
    if (!repo || !WORK_REPO.test(repo) || !project || !/^[\w.-]{1,160}$/.test(project))
      throw new Error('Invalid Orca project');
    const nameError = workspaceNameError(name);
    if (nameError) throw new Error(nameError);
    if (record) throw new Error('This ticket already has a saved launch. Reopen Start work.');
    await ticketStep(notion(), page, board, { preflight: fields, ready });
    return db
      .transaction(() => {
        const latest = requireTicket();
        if (
          latest.source !== source ||
          latest.ready !== ready ||
          JSON.stringify(verifiedEmptyPrFields(latest.data)) !== JSON.stringify(fields)
        )
          throw new Error('The ticket changed. Refresh My work.');
        if (get())
          throw new Error('Start work already has a launch for this ticket. Reopen it to check.');
        const data: WorkRecord = {
          repo,
          source,
          project,
          name: name || `cockpit-work-${randomUUID()}`,
          phase: 'checking',
          workspace: null,
          ...(ready && { ready }),
        };
        addNote(store, { itemId: id, author: 'cockpit', kind: 'task_work', data, now });
        return data;
      })
      .immediate();
  }
  if (!note || !record) throw new Error('No saved launch to resume. Reopen the ticket.');
  const advance = (change: Partial<WorkRecord>) => {
    const data = { ...record, ...change };
    const updated = db
      .prepare('UPDATE notes SET data=? WHERE id=? AND data=?')
      .run(JSON.stringify(data), note.id, JSON.stringify(record));
    if (!updated.changes)
      throw new Error('Another Start work request advanced this ticket. Reopen it to check.');
    return data;
  };
  // `created`: Orca made the workspace; `confirm`: it lists the launcher's agent there.
  if ((op === 'created' || op === 'confirm') && record.phase === 'checking') {
    const [name, ws] = values;
    if (
      name !== record.name ||
      !ws?.startsWith(`orca-workspaces:workspace:${record.project}::/`) ||
      ws.includes('\0') ||
      (record.workspace && record.workspace !== ws)
    )
      throw new Error('The workspace does not match the launch. Inspect it in Orca.');
    return advance({ workspace: ws, phase: op === 'created' ? 'checking' : 'notion' });
  }
  if (op === 'finish' && record.phase === 'notion') {
    try {
      await ticketStep(notion(), page, requireTicket().board, record.ready ? 'take' : 'finish');
    } catch (e) {
      if (!(record.ready && e instanceof TicketChanged)) throw e;
      // The ticket changed in Notion meanwhile and was left as it is. No retry could take it, and
      // the launch no longer holds it: once said, the ticket is like any other, and can be
      // started again (a new launch) if it comes back to Ready for dev.
      const deleted = db
        .prepare('DELETE FROM notes WHERE id=? AND data=?')
        .run(note.id, JSON.stringify(record));
      if (!deleted.changes)
        throw new Error('Another Start work request advanced this ticket. Reopen it to check.');
      return { ...record, phase: 'taken' } satisfies WorkRecord;
    }
    return advance({ phase: 'done' });
  }
  if (op === 'finish' && record.phase === 'done') return record;
  throw new Error('No matching Start work operation. Reopen the ticket.');
}
