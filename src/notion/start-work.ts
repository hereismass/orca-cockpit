import { type Json, obj, str, truncate } from '../lib/json.js';
import type { TaskSetting } from '../settings.js';
import type { TicketMove } from '../ticket-move-rule.js';
import {
  type NotionDeps,
  NotionError,
  propertyFilters,
  readCall,
  updatePageProperties,
} from './api.js';
import { boardStatuses } from './board-statuses.js';
import { idKey, NOTION_ID } from './query.js';
import { ownerId, pullRequest, readSchema, reviewPages, STATUS_MAX } from './schema.js';
import { type PrProperty, prFieldEvidence, propertyOf } from './task-fields.js';
import { withAccessToken } from './token.js';

/** Notion no longer shows the ticket as the action assumed: nothing was written. */
export class TicketChanged extends Error {}

/** A suggested move (`ticket-move-rule.ts`), with the PR fields the store knows of (Notion can
 * hide a relation from the board's schema). */
export interface MoveStep {
  move: TicketMove;
  known: string[];
}

export interface Moved {
  outcome: 'moved' | 'already';
  /** Moved, but the PR field was left empty: why. */
  warning: string | null;
}

const unsafePeople = () =>
  new Error(
    'Cannot safely read every assignee. Check the ticket’s assignees in Notion, then retry.',
  );

/** Seeing the owner proves membership; only a complete list can prove absence or
 * be used for a replacement after launch. */
async function otherAssignees(
  get: (path: string) => Promise<Json>,
  path: string,
  ownerKey: string,
  listed: unknown[],
) {
  const ids = new Map<string, string>();
  let cursor: string | null = null;
  const cursors = new Set<string>();
  for (;;) {
    const list = await get(
      `${path}?page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    if (
      list.object !== 'list' ||
      !Array.isArray(list.results) ||
      typeof list.has_more !== 'boolean'
    )
      throw unsafePeople();
    for (const entry of list.results) {
      const p = obj(entry);
      const id = str(obj(p?.people)?.id);
      if (p?.type !== 'people' || obj(p.people)?.object !== 'user' || !id || !NOTION_ID.test(id))
        throw unsafePeople();
      ids.set(idKey(id) as string, id);
    }
    if (ids.has(ownerKey)) return null;
    if (!list.has_more) break;
    const next = str(list.next_cursor);
    if (!next || cursors.has(next) || !list.results.length || cursors.size >= 100)
      throw unsafePeople();
    cursors.add(next);
    cursor = next;
  }
  if (!listed.every((p) => ids.has(idKey(obj(p)?.id) ?? ''))) throw unsafePeople();
  return [...ids.values()];
}

/**
 * What a finish writes: the owner added to the assignees when missing (after a launch only: a
 * preflight refuses a ticket not assigned to the owner), with `start` a To-do ticket moved to
 * the board's In progress status, and with `pr` the pull request's address in the board's url
 * PR field, all PR fields being empty.
 */
export interface Finish {
  start: boolean;
  pr: string | null;
}
const LAUNCHED: Finish = { start: true, pr: null };

/** Only `finish`, after a confirmed launch, may repair a missing assignment. `finish`, `take`
 * and a move PATCH; a move only its ticket's status and an empty PR field, and only while the
 * ticket is still in the status the suggestion assumed and assigned to the owner.
 *
 * A ticket ready for dev (`ready` before launch, `take` after it) must be exactly that when
 * read again: on the board, assigned to no one and in the board's ready-for-dev status. `take`
 * then assigns it to the owner alone and moves it to In progress, in one PATCH right after that
 * read. Anything else is refused, with nothing written.
 *
 * A preflight with a finish is Add ticket's link: it checks as Start work's preflight does, then
 * writes at once, as a finish does for the owner's ticket and as `take` does for one ready for
 * dev (with the url PR field, when asked, in the same PATCH). */
export async function ticketStep(
  deps: NotionDeps,
  pageId: string,
  board: TaskSetting,
  step: { preflight: string[]; ready: boolean; finish?: Finish } | 'finish' | 'take' | MoveStep,
): Promise<Moved | undefined> {
  const { dataSource } = board;
  if (!/^[a-f0-9]{32}$/.test(pageId) || !NOTION_ID.test(dataSource))
    throw new Error('Invalid Notion task');
  const moving = typeof step === 'object' && 'move' in step ? step : null;
  const preflight = typeof step === 'object' && 'preflight' in step ? step : null;
  const taking = step === 'take' || preflight?.ready === true;
  const finish = step === 'finish' ? LAUNCHED : (preflight?.finish ?? null);
  /** Writes once it is taken: after a launch, or Add ticket's link. */
  const takes = step === 'take' || (taking && finish !== null);
  const writes = finish !== null || step === 'take' || moving !== null;
  try {
    return await withAccessToken(deps, async (token, connection): Promise<Moved | undefined> => {
      const get = (path: string) => readCall(deps, token, 'GET', path);
      /** Patches the page: Notion must answer with that page. */
      const update = async (properties: Json) => {
        const updated = await updatePageProperties(deps, token, pageId, properties);
        if (updated.object !== 'page' || idKey(updated.id) !== pageId)
          throw new Error('Notion did not confirm the page update. Check the page, then retry.');
      };
      const owner = await ownerId((_m, path) => get(path), connection);
      const ownerKey = idKey(owner);
      if (!ownerKey)
        throw new Error('Cannot verify the connected Notion owner. Check the connection.');
      const body = await get(`/v1/data_sources/${dataSource}`);
      if (
        body.object !== 'data_source' ||
        idKey(body.id) !== idKey(dataSource) ||
        body.in_trash === true ||
        body.archived === true
      )
        throw new Error('Cannot verify the configured Notion board. Refresh My work.');
      const schema = readSchema(body, board);
      const statuses = boardStatuses(schema.status.groupOf, board);
      const path = `/v1/pages/${pageId}`;
      const links = preflight || moving ? schema.links : [];
      const fields = propertyFilters([
        schema.status.id,
        schema.assignee,
        ...links.map((l) => l.id),
      ]);
      const readPage = async () => {
        const page = await get(`${path}?${fields}`);
        if (
          page.object !== 'page' ||
          idKey(page.id) !== pageId ||
          obj(page.parent)?.type !== 'data_source_id' ||
          idKey(obj(page.parent)?.data_source_id) !== idKey(dataSource) ||
          page.in_trash === true ||
          page.is_archived === true ||
          page.archived === true
        )
          throw new TicketChanged(
            'Notion no longer lists this page on the selected board. Refresh My work.',
          );
        if (preflight) {
          const fields = prFieldEvidence(page, links, preflight.preflight);
          // No field at all only on a board whose settings say it has no link (`"prLink": false`,
          // which the store's `noPrLink` follows): Notion can hide a relation from the schema.
          const noLink = board.prLink === false && !preflight.preflight.length;
          if ((!fields.length && !noLink) || fields.some((f) => !f.empty))
            throw new Error(
              'Cannot verify that the ticket’s PR fields are empty. Check the fields and board sharing in Notion, then refresh My work.',
            );
        }
        return page;
      };
      const page = await readPage();
      const current = str(obj(propertyOf(page, schema.status.id)?.status)?.name);
      const group = current && schema.status.groupOf.get(current);
      if (taking) {
        const people = propertyOf(page, schema.assignee);
        if (people?.type !== 'people' || !Array.isArray(people.people)) throw unsafePeople();
        const started = statuses.inProgress;
        // Already the owner's: its own write landed and the answer was lost (whatever changed
        // since), or the owner took it by hand. Done, and nothing more is written.
        if (takes && people.people.some((p) => idKey(obj(p)?.id) === ownerKey)) return;
        // A page lists up to 25 people: an empty list is nobody.
        if (people.people.length)
          throw new TicketChanged(
            'Someone has taken this ticket in Notion: it is assigned now. Nothing was written to Notion.',
          );
        if (!current || current !== statuses.ready)
          throw new TicketChanged(
            'This ticket is no longer ready for dev in Notion. Nothing was written to Notion.',
          );
        if (!takes) return;
        if (!started)
          throw new Error(
            'No unambiguous In progress status. Check the board’s status options in Notion, or set "inProgress" in its tasks entry, then retry.',
          );
        // Notion has no conditional write: this PATCH follows the read it was checked on at once.
        const url = finish?.pr && links.find((l) => l.type === 'url');
        await update({
          [schema.assignee]: { people: [{ id: owner }] },
          [schema.status.id]: { status: { name: started } },
          ...(url && { [url.id]: { url: finish?.pr } }),
        });
        return;
      }
      const target = moving && statuses[moving.move.to];
      // Already there (a second click, a lost answer, a done ticket now Complete): nothing to write.
      if (moving && truncate(current, STATUS_MAX) === moving.move.status)
        return {
          outcome: 'already',
          warning: unfilled(moving, page, links)
            ? 'Its PR field was left empty: the ticket was already moved in Notion.'
            : null,
        };
      if (group !== 'to_do' && group !== 'in_progress')
        throw new TicketChanged(
          'The Notion ticket is no longer open or its status is unknown. Check its status in Notion.',
        );
      if (moving) {
        if (!target || truncate(target, STATUS_MAX) !== moving.move.status)
          throw new TicketChanged('The board’s statuses changed in Notion. Refresh My work.');
        if (truncate(current, STATUS_MAX) !== moving.move.from)
          throw new TicketChanged('Its status changed in Notion since the suggestion.');
        // Never back to review from a status the board's workflow puts after it.
        if (moving.move.to === 'review' && group !== 'to_do' && current !== statuses.inProgress)
          throw new TicketChanged('Its status is not one review comes after.');
      }
      const people = propertyOf(page, schema.assignee);
      if (people?.type !== 'people' || !Array.isArray(people.people)) throw unsafePeople();
      const changes: Json = {};
      if (!people.people.some((p) => idKey(obj(p)?.id) === ownerKey)) {
        const others = await otherAssignees(
          get,
          `${path}/properties/${encodeURIComponent(decodeURIComponent(schema.assignee))}`,
          ownerKey,
          people.people,
        );
        if (step !== 'finish' && others)
          throw new TicketChanged(
            'This Notion ticket is no longer assigned to you. Refresh My work.',
          );
        // The property was read separately; do not reserve or PATCH a page edited meanwhile.
        if (
          !str(page.last_edited_time) ||
          (await readPage()).last_edited_time !== page.last_edited_time
        )
          throw unsafePeople();
        if (others) {
          if (others.length >= 100) throw unsafePeople();
          changes[schema.assignee] = { people: [...others, owner].map((id) => ({ id })) };
        }
      }
      if (moving) {
        const warning = await prField(moving, board, page, schema.links, changes, (path, body) =>
          readCall(deps, token, 'POST', path, body),
        );
        changes[schema.status.id] = { status: { name: target } };
        await update(changes);
        return { outcome: 'moved', warning };
      }
      if (!finish) return;
      // Review is already in progress; omit status entirely, even when repairing assignment.
      if (group === 'to_do' && finish.start) {
        const started = statuses.inProgress;
        if (!started)
          throw new Error(
            'No unambiguous In progress status. Check the board’s status options in Notion, or set "inProgress" in its tasks entry, then retry.',
          );
        changes[schema.status.id] = { status: { name: started } };
      }
      // The preflight read every PR field empty; a relation is Notion's to fill.
      const url = finish.pr && links.find((l) => l.type === 'url');
      if (url) changes[url.id] = { url: finish.pr };
      if (Object.keys(changes).length) await update(changes);
    });
  } catch (e) {
    if (e instanceof NotionError) {
      if (e.status === 403 && e.code === 'status_change_not_allowed')
        throw new Error(
          'The board workflow does not allow this status change. Check the allowed transitions in Notion, then retry.',
        );
      if (e.status === 403 || e.status === 404 || e.status === 401)
        throw new Error(
          `Check that the board is shared, allow ${writes ? 'Update' : 'Read'} content, then reauthorize with \`cockpit notion disconnect\` and \`cockpit notion connect\` before retrying.`,
        );
      throw new Error(
        `Notion did not confirm the ${writes ? 'update' : 'ticket'}${e.status ? ` (HTTP ${e.status})` : ''}. Check the page and connection, then retry.`,
      );
    }
    throw e;
  }
}

/**
 * With a review move, the pull request's address goes in the board's PR field when every PR
 * field is verifiably empty: a url property takes the address, a relation the page Notion's
 * GitHub connection made when it linked that pull request (found by its number and exact
 * address). A filled field is never changed, and needs no word; any other reason the field stays
 * empty is returned, to be said.
 */
async function prField(
  step: MoveStep,
  board: TaskSetting,
  page: Json,
  links: PrProperty[],
  changes: Json,
  query: (path: string, body?: Json) => Promise<Json>,
): Promise<string | null> {
  const { move } = step;
  const fields = unfilled(step, page, links);
  if (!fields) return null;
  const left = 'Its PR field was left empty:';
  const pr = pullRequest(move.pr);
  if (!pr) return `${left} the pull request has no GitHub address.`;
  if (fields.some((f) => !f.empty))
    return `${left} Notion does not show every PR field to cockpit.`;
  const url = links.find((l) => l.type === 'url');
  if (url) {
    changes[url.id] = { url: pr.url };
    return null;
  }
  // Every field verifiably empty and none a url: each is a relation whose database is known.
  const relation = links.find((l) => l.type === 'relation') as PrProperty;
  try {
    const { pages } = await reviewPages(
      (_m, path, body) => query(path, body),
      relation.target as string,
      [pr],
      board.prNumber,
    );
    const found = [...pages.values()][0];
    // Notion's GitHub connection adds a page only once it links a pull request to a ticket.
    if (!found)
      return `${left} put the ticket’s ID in the title of ${pr.id}, or paste its link into the PR field in Notion.`;
    changes[relation.id] = { relation: [{ id: found.pageId }] };
    return null;
  } catch (e) {
    if (e instanceof NotionError && e.status === 401) throw e;
    return `${left} ${e instanceof Error ? e.message : 'Notion did not answer'}.`;
  }
}

/** A review move on a board with PR fields, none of them filled: the fields' evidence, else null. */
function unfilled({ move, known }: MoveStep, page: Json, links: PrProperty[]) {
  const fields = prFieldEvidence(page, links, known);
  const filled = links.some((l) => {
    const f = propertyOf(page, l.id);
    return l.type === 'url' ? !!f?.url : Array.isArray(f?.relation) && f.relation.length > 0;
  });
  return move.to === 'review' && fields.length && !filled ? fields : null;
}
