import type { Json } from '../lib/json.js';
import type { TaskSetting } from '../settings.js';
import { createPage, type NotionDeps, NotionError, propertyFilters, readCall } from './api.js';
import { boardStatuses } from './board-statuses.js';
import { idKey } from './query.js';
import { ownerId, readSchema } from './schema.js';
import { taskIdOf } from './task-fields.js';
import { withAccessToken } from './token.js';

export interface NewTicket {
  title: string;
  assign: boolean;
  start: boolean;
  /** The pull request's address, for a board whose PR field is a url. */
  pr: string | null;
}

/** Notion may number a new page a moment after making it: its ID read back this often. */
const ID_LOOKS = { times: 3, everyMs: 1_000 };

/**
 * Add ticket's create: one new page on the board with the title and, as the owner chose, the
 * owner as its assignee, the board's In progress status (the one Start work moves to), and on a
 * board whose PR field is a url, the pull request's address. Nothing else is set. Reads who
 * connected cockpit and the board's structure first, then one POST, never repeated (`createPage`).
 * Answers the new page's id, and its ID (`ABC-123`) from Notion's answer or, when Notion has not
 * numbered it yet, read back a few times; null when the board has none or Notion never gave it.
 */
export async function createTicket(
  deps: NotionDeps,
  board: TaskSetting,
  t: NewTicket,
): Promise<{ page: string; taskId: string | null }> {
  const { dataSource } = board;
  try {
    return await withAccessToken(deps, async (token, connection) => {
      const get = (path: string) => readCall(deps, token, 'GET', path);
      const owner = t.assign ? await ownerId((_m, path) => get(path), connection) : null;
      const body = await get(`/v1/data_sources/${dataSource}`);
      if (
        body.object !== 'data_source' ||
        idKey(body.id) !== idKey(dataSource) ||
        body.in_trash === true ||
        body.archived === true
      )
        throw new Error('Cannot verify the configured Notion board. Refresh My work.');
      let schema: ReturnType<typeof readSchema>;
      try {
        schema = readSchema(body, board);
      } catch (e) {
        throw new Error(`The board cannot take a ticket: ${(e as Error).message}.`);
      }
      const properties: Json = {
        [schema.title]: { title: [{ type: 'text', text: { content: t.title } }] },
      };
      if (owner) properties[schema.assignee] = { people: [{ id: owner }] };
      if (t.start) {
        const started = boardStatuses(schema.status.groupOf, board).inProgress;
        if (!started)
          throw new Error(
            'The board has no single In progress status. Untick the status, check the board’s options in Notion, or set "inProgress" in its tasks entry.',
          );
        properties[schema.status.id] = { status: { name: started } };
      }
      const url = t.pr && schema.links.find((l) => l.type === 'url');
      if (url) properties[url.id] = { url: t.pr };
      const page = await createPage(deps, token, dataSource, properties);
      const id = idKey(page.id);
      if (page.object !== 'page' || !id)
        throw new Error(
          'Notion did not confirm the new ticket. Check the board in Notion before trying again: it may have been made.',
        );
      const uid = schema.uniqueId;
      let taskId = uid && taskIdOf(page, uid);
      for (let n = 0; uid && !taskId && n < ID_LOOKS.times; n++) {
        await deps.sleep(ID_LOOKS.everyMs);
        // The page is made: a failed read only leaves its ID unknown.
        const read = await get(`/v1/pages/${id}?${propertyFilters([uid])}`).catch(() => null);
        taskId = read && idKey(read.id) === id ? taskIdOf(read, uid) : null;
      }
      return { page: id, taskId: taskId || null };
    });
  } catch (e) {
    if (!(e instanceof NotionError)) throw e;
    if (e.status === 403 || e.status === 404)
      throw new Error(
        'Notion refused to create the ticket. Allow Insert content for cockpit’s connection and share the board with it, then reauthorize with `cockpit notion disconnect` and `cockpit notion connect`.',
      );
    // A refusal made nothing; no answer, or a server error, may have.
    if (e.status && e.status < 500)
      throw new Error(
        `Notion refused the new ticket (HTTP ${e.status}). Check the board’s properties in Notion.`,
      );
    throw new Error(
      `Notion did not confirm the new ticket${e.status ? ` (HTTP ${e.status})` : ''}. Check the board in Notion before trying again: it may have been made.`,
    );
  }
}
