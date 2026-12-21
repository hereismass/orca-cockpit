import { arr, type Json, obj, str, truncate } from '../lib/json.js';
import { NotConnectedError, NotionError, readCall } from '../notion/api.js';
import { DEFAULT_PR_NUMBER } from '../notion/board-names.js';
import { boardStatuses } from '../notion/board-statuses.js';
import {
  type Call,
  MAX_PAGES,
  NOTION_ID,
  notionKey,
  pageUrl,
  queryAll,
  REQUEST_GAP_MS,
} from '../notion/query.js';
import {
  isOpen,
  MAX_CONDITIONS,
  openStatuses,
  ownerId,
  type PullRequest,
  prKey,
  pullRequest,
  type ReviewPages,
  readSchema,
  reviewPages,
  type Schema,
  STATUS_MAX,
  taskFilter,
  WHO_HINT,
} from '../notion/schema.js';
import {
  decoded,
  knownPrFields,
  prFieldEvidence,
  propertyOf,
  taskIdOf,
} from '../notion/task-fields.js';
import { withAccessToken } from '../notion/token.js';
import type { TaskSetting } from '../settings.js';
import { type ProjectNames, projectNames, readyTickets } from './notion-ready.js';
import type { Collector, CollectorContext, ItemInput } from './types.js';

/**
 * The owner's open Notion tasks, and the tasks linked to the pull requests the owner is asked to
 * review, from the task databases named in the settings file (`tasks`), read with cockpit's own
 * Notion connection (`cockpit notion connect`). Read only: it asks who connected it
 * (`GET /v1/users/me`), retrieves each database's structure, queries it, and reads the pull
 * request pages its tasks link to. Never anything that creates or changes a page.
 *
 * The owner's tasks (`data.mine: true`): assigned to the owner, status in the To-do or In
 * progress group. The owner is the person who connected cockpit (with an internal integration's
 * token, the person `connect` found by their email, kept in the Keychain): `users/me` names them as the
 * bot's owner (`bot.owner.user.id`; Notion's docs say that endpoint works with any content
 * capability, and that user-information capabilities only change which other owner fields it
 * shows). Only that id is read, and it is not stored. When Notion names no person, or refuses to
 * filter on them, the sync fails saying so: it never lists zero tasks for want of knowing whose
 * they are.
 *
 * Tasks linked to a pull request to review (`data.mine: false` when not the owner's): any task,
 * whoever it is assigned to and whatever its status group, whose link property names one of the
 * pull requests `github-prs` lists to review (`pr_to_review`, and `pr_reviewed`, read from the store). Found
 * without reading every task: the list behind a board's GitHub Pull Requests property (only the
 * pull requests Notion's GitHub connection has linked to a ticket, not every one) is queried
 * once per sync for the review requests' numbers ("PR Number", or the board's `prNumber`), asking for that property alone,
 * and each page's address (`_external_object_url`, which Notion always gives) must be exactly a
 * review request's; then each task database is queried once for the tasks whose relation holds
 * one of those pages, or whose url property is one of those addresses. Never by title. Assignees
 * are never asked for: who a task is assigned to is not received, beyond the owner's filter.
 * This lookup comes after the owner's own query and is soft: if a pull requests database cannot
 * be searched (not shared with the connection, no such number property), or the linked query fails, only
 * that database's linked tasks are missing, with a warning naming it; its owner's tasks are
 * listed as usual.
 *
 * Tickets ready for dev (`data.ready: true`, `data.mine: false`): assigned to no one, in the
 * board's ready-for-dev status, with the name of their project (`notion-ready.ts`). Soft as the
 * linked tasks are: a failure costs only them, with a warning.
 *
 * Stored per task: its title, its status and that status's group, its board's statuses a
 * suggested move starts from and goes to (`board-statuses.ts`), the database's label and mark,
 * its page address (built from its id), its unique ID when the database has one, its last edit
 * time, the GitHub pull requests it links to, and whether it is the owner's; for a ticket ready
 * for dev, its project's name and its creation time too. Nothing else: the
 * queries ask Notion for those properties alone (`filter_properties`), so no description,
 * people property, comment or file is even received (a page still carries the ids of whoever
 * created and last edited it, which are not read).
 *
 * The link to code: a database's "Github PR" or "GitHub Pull Requests" property, or the one its
 * `prLink` names (`board-names.ts`); a board with none, or `"prLink": false`, has no tie to code. A url property
 * holds the pull request's address itself. A relation (Notion's GitHub Pull Requests property)
 * leads to the page Notion's GitHub connection made when it linked that pull request to a ticket;
 * that page's `_external_object_url` is the address. For the owner's tasks, a linked page that
 * is not a review request's is read whole (Notion refuses `filter_properties` for that hidden
 * property), and only the address is kept.
 *
 * Requests per sync: 1 for the owner; then, when there are pull requests to review, 1 per pull
 * requests database the task databases' relations lead to (1 per 50 review requests); then, when
 * a ticket ready for dev names a project, 1 per projects database (1 per 100 projects); then for
 * each database 1 for its structure, 1 per 100 open tasks of the owner's (at least 1), 1 per 100
 * tickets ready for dev (at least 1, when the board has a ready-for-dev status), 1 for the
 * tasks linked to pull requests to review (when it has a url link property, or its relation leads
 * to one of their pages; 1 per 50 such conditions), and 1 per other pull request page the
 * owner's tasks link to (Notion gives at most 25 per task). They are made one after another, at
 * most about 3 a second (Notion's limit for queries), and a 429 is waited out as Notion says.
 *
 * A task completed, reassigned, deleted, no longer linked, no longer ready for dev, or whose pull
 * request is no longer to review leaves the queries, so the next sync marks it gone, and its
 * title and project are blanked then (`forget`) and never written to the change log
 * (`volatileFields`). So is every task once no
 * database is configured, or once cockpit is no longer connected to Notion
 * (`cockpit notion disconnect`). One database failing keeps the owner's tasks in it as they were
 * and does not hide the others; someone else's task is never kept that way: it is forgotten, and
 * listed again once its database answers.
 */

export const SOURCE = 'notion-tasks';
export const KIND_TASK = 'task';

const TITLE_MAX = 300;

export function itemId(pageId: string): string {
  return `${SOURCE}:${KIND_TASK}:${pageId.replace(/-/g, '').toLowerCase()}`;
}

const plain = (rich: unknown) =>
  arr(rich)
    .map((t) => str(obj(t)?.plain_text) ?? '')
    .join('');

/** What every database's read shares in one sync. */
interface SyncShared {
  owner: string;
  knownPrFields: Map<string, Set<string>>;
  /** The pull request each linked page named at the syncs before, by page id (`notionKey`). */
  pullsOfPages: Map<string, PullRequest>;
  /** The pull requests to review, from `github-prs`. */
  reviews: PullRequest[];
  /** The review requests' pages in a GitHub pull requests database, read once per sync. */
  reviewPagesIn: (
    dataSource: string,
    numberName: string,
  ) => Promise<{ pages: ReviewPages; complete: boolean }>;
  /** A projects database's names, read once per sync. */
  projectsIn: (dataSource: string) => Promise<{ names: ProjectNames; complete: boolean }>;
}

/**
 * The tasks of one database linked to a pull request to review: by the review requests' pages in
 * the GitHub pull requests database a relation leads to, or by their addresses in a url property.
 * Soft: whatever fails here costs only these tasks, said in `warning`; the owner's own tasks do
 * not depend on it. A 401 is thrown on, for the token's refresh.
 */
async function linkedTasks(
  call: Call,
  schema: Schema,
  numberName: string,
  path: string,
  shared: SyncShared,
): Promise<{ pages: Json[]; known: ReviewPages; warning: string | null }> {
  const known: ReviewPages = new Map();
  const pages: Json[] = [];
  if (shared.reviews.length === 0) return { pages, known, warning: null };
  const soft = (e: unknown) => {
    if (e instanceof NotionError && e.status === 401) throw e;
    return (e instanceof Error ? e.message : String(e)).replace(/\.$/, '');
  };
  const notKnown = (why: string) =>
    `the tasks linked to pull requests to review are not known: ${why}; its own tasks are up to date`;
  let complete = true;
  // A relation whose pull requests database cannot be searched costs only its own conditions.
  let missing: string | null = null;
  const conditions: Json[] = [];
  for (const link of schema.links) {
    if (link.type === 'url') {
      for (const r of shared.reviews)
        conditions.push({ property: link.id, url: { equals: r.url } });
      continue;
    }
    if (!link.target) continue;
    try {
      const found = await shared.reviewPagesIn(link.target, numberName);
      complete &&= found.complete;
      for (const [key, p] of found.pages) {
        known.set(key, p);
        conditions.push({ property: link.id, relation: { contains: p.pageId } });
      }
    } catch (e) {
      missing ??= soft(e);
    }
  }
  try {
    for (let i = 0; i < conditions.length; i += MAX_CONDITIONS) {
      const got = await queryAll(call, path, { or: conditions.slice(i, i + MAX_CONDITIONS) });
      pages.push(...got.pages);
      complete &&= got.complete;
    }
  } catch (e) {
    const why = soft(e);
    return { pages: [], known: new Map(), warning: notKnown(`Notion did not list them (${why})`) };
  }
  const warning = missing
    ? notKnown(missing)
    : complete
      ? null
      : `more than ${MAX_PAGES * 100} matches for the pull requests to review; only the first were read`;
  return { pages, known, warning };
}

/**
 * One database's tasks as items: the owner's open ones, and those linked to a pull request to
 * review; whether the owner's were read in full, and what to warn about the linked ones.
 */
async function databaseItems(
  call: Call,
  db: TaskSetting,
  shared: SyncShared,
): Promise<{ items: ItemInput[]; complete: boolean; warnings: string[] }> {
  let schema: Schema;
  try {
    schema = readSchema(await call('GET', `/v1/data_sources/${db.dataSource}`), db);
  } catch (e) {
    if (e instanceof NotionError && (e.status === 404 || e.status === 403))
      throw new Error(
        `Notion cannot find this data source, or the connection may not read it (${e.message}); share the database with the connection in Notion, or check its id with \`cockpit notion describe\``,
      );
    throw e;
  }

  const fields = [
    schema.title,
    schema.status.id,
    schema.uniqueId,
    ...schema.links.map((l) => l.id),
  ];
  const moves = boardStatuses(schema.status.groupOf, db);
  const path = `/v1/data_sources/${db.dataSource}/query?${fields
    .filter((f): f is string => f !== null)
    .map((id) => `filter_properties=${encodeURIComponent(decoded(id))}`)
    .join('&')}`;
  let complete = true;

  // The owner's open tasks. With no open status at all, there are none: no query.
  const mine: Json[] = [];
  if (openStatuses(schema).length > 0) {
    let got: Awaited<ReturnType<typeof queryAll>>;
    try {
      got = await queryAll(call, path, taskFilter(schema, shared.owner));
    } catch (e) {
      // A refused filter must never read as "no tasks".
      if (e instanceof NotionError && e.status === 400)
        throw new Error(
          `Notion refused to list the tasks assigned to you (${e.message}). ${WHO_HINT}`,
        );
      throw e;
    }
    mine.push(...got.pages);
    complete &&= got.complete;
  }

  // Then, and only then, the tickets nobody has taken, and the tasks linked to a pull request to
  // review.
  const ready = moves.ready;
  const unassigned = ready
    ? await readyTickets(call, schema, ready, path, shared.projectsIn)
    : { pages: [], projectOf: () => null, warnings: [] };
  const {
    pages: linked,
    known,
    warning,
  } = await linkedTasks(call, schema, db.prNumber ?? DEFAULT_PR_NUMBER, path, shared);
  const knownFields = shared.knownPrFields.get(db.dataSource) ?? [];

  // Each linked pull request page once, whichever tasks link to it, and once for good: a page of
  // the GitHub pull requests database always names the same pull request.
  const pullOf = new Map<string, PullRequest | null>([
    ...shared.pullsOfPages,
    ...[...known].map(([key, p]) => [key, p.pr] as const),
  ]);
  const readPull = async (pageId: string) => {
    const key = notionKey(pageId);
    if (pullOf.has(key)) return pullOf.get(key) ?? null;
    let pr: PullRequest | null = null;
    try {
      const page = await call('GET', `/v1/pages/${pageId}`);
      pr = pullRequest(obj(obj(page.properties)?._external_object_url)?.url);
    } catch (e) {
      // A pull request page deleted, or out of the connection's reach: no link.
      if (!(e instanceof NotionError && (e.status === 404 || e.status === 403))) throw e;
    }
    pullOf.set(key, pr);
    return pr;
  };

  const items: ItemInput[] = [];
  const seen = new Set<string>();
  // Ready before linked: a ticket that is both is listed once, as ready.
  const pages = [
    ...mine.map((page) => ({ page, owners: true, ready: false })),
    ...unassigned.pages.map((page) => ({ page, owners: false, ready: true })),
    ...linked.map((page) => ({ page, owners: false, ready: false })),
  ];
  for (const { page, owners, ready: isReady } of pages) {
    const id = str(page.id);
    if (!id || !NOTION_ID.test(id) || seen.has(notionKey(id))) continue;
    const status = str(obj(propertyOf(page, schema.status.id)?.status)?.name);
    const state = status ? schema.status.groupOf.get(status) : undefined;
    // No status, or one in no group cockpit knows.
    if (!status || !state) continue;
    // Moved on since the filter ran: not ready, though it may be linked to a review.
    if (isReady && status !== ready) continue;
    // The owner's task only while it is open (it may have moved to Complete since the filter
    // ran); else it is listed only if it is linked to a pull request to review.
    const isMine = owners && isOpen(state);
    if (owners && !isMine) continue;
    const prs = new Map<string, PullRequest>();
    for (const link of schema.links) {
      const value = propertyOf(page, link.id);
      if (link.type === 'url') {
        const pr = pullRequest(value?.url);
        if (pr) prs.set(pr.id, pr);
        continue;
      }
      for (const rel of arr(value?.relation)) {
        const relId = str(obj(rel)?.id);
        if (!relId || !NOTION_ID.test(relId)) continue;
        // Someone else's task: only its links to pull requests to review, nothing read for it.
        const pr = isMine ? await readPull(relId) : (known.get(notionKey(relId))?.pr ?? null);
        if (pr) prs.set(pr.id, { ...pr, page: notionKey(relId) });
      }
    }
    seen.add(notionKey(id));
    const edited = str(page.last_edited_time);
    const created = str(page.created_time);
    items.push({
      id: itemId(id),
      kind: KIND_TASK,
      title:
        truncate(plain(propertyOf(page, schema.title)?.title).trim() || null, TITLE_MAX) ??
        '(untitled)',
      url: pageUrl(id),
      state,
      sourceUpdatedAt: edited && !Number.isNaN(Date.parse(edited)) ? edited : null,
      // A ticket ready for dev with no unique ID is ordered by it.
      ...(isReady && {
        sourceCreatedAt: created && !Number.isNaN(Date.parse(created)) ? created : null,
      }),
      data: {
        database: db.label,
        dataSource: db.dataSource,
        kind: db.kind,
        status: truncate(status, STATUS_MAX),
        startedStatus: truncate(moves.inProgress, STATUS_MAX),
        reviewStatus: truncate(moves.review, STATUS_MAX),
        doneStatus: truncate(moves.done, STATUS_MAX),
        taskId: schema.uniqueId ? taskIdOf(page, schema.uniqueId) : null,
        prs: [...prs.values()],
        prFields: prFieldEvidence(page, schema.links, knownFields),
        // The board has nowhere to link a pull request, as the owner says (`"prLink": false`), so
        // Start work may go on without one; never inferred from fields not seen, as Notion can
        // hide a relation from the schema.
        ...(db.prLink === false && { noPrLink: true }),
        mine: isMine,
        ...(isReady && { ready: true, project: unassigned.projectOf(page) }),
      },
    });
  }
  return {
    items,
    complete,
    warnings: [
      ...schema.warnings,
      ...moves.warnings,
      ...unassigned.warnings,
      ...(warning ? [warning] : []),
    ],
  };
}

/** The pull request each page named in the tasks' links as stored, by page id (`notionKey`). */
function pullsOfPages(rows: { data: Record<string, unknown> }[]): Map<string, PullRequest> {
  const out = new Map<string, PullRequest>();
  for (const { data } of rows) {
    for (const link of arr(data.prs)) {
      const page = str(obj(link)?.page);
      const pr = pullRequest(obj(link)?.url);
      if (page && pr) out.set(page, pr);
    }
  }
  return out;
}

/**
 * The pull requests the owner is asked to review, and the open ones they reviewed that no longer
 * ask them (back to them or waiting on their author), as `github-prs` last listed them.
 */
function pullsToReview(ctx: CollectorContext): PullRequest[] {
  const out = new Map<string, PullRequest>();
  for (const row of ctx.items('github-prs')) {
    if ((row.kind !== 'pr_to_review' && row.kind !== 'pr_reviewed') || row.goneAt !== null)
      continue;
    const pr = pullRequest(row.url);
    if (pr) out.set(prKey(pr), pr);
  }
  return [...out.values()];
}

export const notionTasks: Collector = {
  name: SOURCE,
  kinds: [KIND_TASK],
  // Someone else's words: stored on the row while the task is listed, never in `changes`.
  volatileFields: [/^title$/, /^data\.project$/],
  forget: (row) => ({
    title: '',
    data: 'project' in row.data ? { ...row.data, project: null } : row.data,
  }),

  async sync(ctx: CollectorContext) {
    const { tasks: databases, ignored } = ctx.settings();
    // A board left out for an error in the settings keeps the owner's rows, as a failed one does.
    const held = ignored.includes('tasks');
    const mineKept = (row: { data: Record<string, unknown> }) =>
      held &&
      row.data.mine !== false &&
      !databases.some((d) => d.dataSource === row.data.dataSource);
    // Nothing configured: no request, and any task stored before is marked gone.
    if (databases.length === 0)
      return held ? { items: [], covers: (row) => !mineKept(row) } : { items: [] };
    const deps = ctx.notion();
    // One token for the whole sync. A 401 is thrown on to `withAccessToken`, which refreshes the
    // token once and starts again; any other failure is that database's alone.
    const read = withAccessToken(deps, async (token, connection) => {
      let first = true;
      // One request after another, at most about 3 a second: Notion's limit is per connection.
      const call: Call = async (method, path, body) => {
        if (!first) await deps.sleep(REQUEST_GAP_MS);
        first = false;
        return readCall(deps, token, method, path, body);
      };
      const owner = await ownerId(call, connection);
      const reviews = pullsToReview(ctx);
      const found = new Map<string, ReturnType<SyncShared['reviewPagesIn']>>();
      const projects = new Map<string, ReturnType<SyncShared['projectsIn']>>();
      const shared: SyncShared = {
        owner,
        knownPrFields: knownPrFields(ctx.items()),
        pullsOfPages: pullsOfPages(ctx.items()),
        reviews,
        reviewPagesIn: (dataSource, numberName) => {
          const key = `${dataSource} ${numberName}`;
          let pages = found.get(key);
          if (!pages) {
            pages = reviewPages(call, dataSource, reviews, numberName);
            // Read once; a failure is each database's that needs it.
            pages.catch(() => {});
            found.set(key, pages);
          }
          return pages;
        },
        projectsIn: (dataSource) => {
          let names = projects.get(dataSource);
          if (!names) {
            names = projectNames(call, dataSource);
            names.catch(() => {});
            projects.set(dataSource, names);
          }
          return names;
        },
      };
      const out: {
        db: TaskSetting;
        items: ItemInput[];
        complete: boolean;
        warnings: string[];
        error: string | null;
      }[] = [];
      for (const db of databases) {
        try {
          out.push({ db, ...(await databaseItems(call, db, shared)), error: null });
        } catch (err) {
          if (err instanceof NotionError && err.status === 401) throw err;
          const error = err instanceof Error ? err.message : String(err);
          out.push({ db, items: [], complete: false, warnings: [], error });
        }
      }
      return out;
    });
    let answers: Awaited<typeof read>;
    try {
      answers = await read;
    } catch (err) {
      // Not connected (disconnected, say): the sync fails, and every task is marked gone and its
      // title forgotten, as cockpit can no longer say they are still open.
      if (err instanceof NotConnectedError) return { items: [], error: err.message };
      throw err;
    }
    const kept = answers.filter((a) => !a.complete);
    // A failed or partly read database keeps the owner's rows; one no longer configured keeps
    // none. Someone else's task is never kept: it is listed again once its database answers.
    const covers = (row: { data: Record<string, unknown> }) =>
      !mineKept(row) &&
      (row.data.mine === false || !kept.some((a) => row.data.dataSource === a.db.dataSource));
    const failed = answers.filter((a) => a.error !== null);
    const errors = failed.map((a) => `${a.db.label}: ${a.error?.replace(/\.$/, '')}`);
    if (failed.length === databases.length) return { items: [], covers, error: errors.join('; ') };
    const warnings = [
      ...errors.map((e) => `${e}; its tasks are as of its last sync`),
      ...answers
        .filter((a) => a.error === null && !a.complete)
        .map(
          (a) =>
            `${a.db.label}: more than ${MAX_PAGES * 100} open tasks; only the first were read, and none was marked gone`,
        ),
      ...answers.flatMap((a) => a.warnings.map((w) => `${a.db.label}: ${w}`)),
    ];
    return {
      items: answers.flatMap((a) => a.items),
      covers,
      ...(warnings.length ? { warnings } : {}),
    };
  },

  // Tasks are read a database at a time: there is no single-task refresh.
  handles: () => false,
  async refresh() {
    throw new Error(`${SOURCE} has no single-item refresh; run \`cockpit sync ${SOURCE}\``);
  },
};
