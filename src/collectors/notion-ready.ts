import { arr, type Json, obj, str, truncate } from '../lib/json.js';
import { NotionError } from '../notion/api.js';
import { type Call, MAX_PAGES, NOTION_ID, notionKey, queryAll } from '../notion/query.js';
import type { Schema } from '../notion/schema.js';
import { decoded, propertyOf } from '../notion/task-fields.js';

/**
 * The tickets of a board nobody has taken yet, for the panel's "Ready for dev": assigned to no
 * one, in the board's ready-for-dev status (`boardStatuses`, `board-statuses.ts`). Read at each
 * sync, as Notion has no count: 1 query per 100 such tickets per board, asking for the same
 * properties as the owner's tasks and the board's project relation ("Project", or the one its
 * `project` names). Who a ticket is assigned to is never received: the filter asks for nobody.
 *
 * A ticket's project is the first page its project relation names. Its name comes from the
 * database that relation leads to, read once per sync whichever boards lead to it (1 query per
 * 100 projects), asking for the title alone; only the names of the projects a listed ticket
 * names are kept. A project cockpit cannot read (that database not shared with the connection,
 * the page not in it) leaves the ticket under no project, with a warning saying so.
 *
 * Soft, like the tasks linked to a pull request to review: a failure here costs only these
 * tickets, with a warning naming the board, and never the owner's own tasks. A 401 is thrown on,
 * for the token's refresh.
 */

/** Notion's project names are someone else's words: cut, as titles are. */
const PROJECT_MAX = 100;

export interface ReadyTickets {
  pages: Json[];
  /** The name of a listed ticket's project; null: none, or one cockpit cannot read. */
  projectOf: (page: Json) => string | null;
  warnings: string[];
}

/** The names of one projects database's pages, by page id (`notionKey`). */
export type ProjectNames = Map<string, string>;

/** The query: nobody assigned, the status the board's own ready-for-dev one. */
export function readyFilter(schema: Schema, status: string): Json {
  return {
    and: [
      { property: schema.assignee, people: { is_empty: true } },
      { property: schema.status.id, status: { equals: status } },
    ],
  };
}

/** Every page of a projects database, by id, its title alone; throws as Notion does. */
export async function projectNames(
  call: Call,
  dataSource: string,
): Promise<{ names: ProjectNames; complete: boolean }> {
  const got = await queryAll(
    call,
    `/v1/data_sources/${dataSource}/query?filter_properties=title`,
    null,
  );
  const names: ProjectNames = new Map();
  for (const page of got.pages) {
    const id = str(page.id);
    const title = Object.values(obj(page.properties) ?? {})
      .map(obj)
      .find((p) => p?.type === 'title');
    const name = arr(title?.title)
      .map((t) => str(obj(t)?.plain_text) ?? '')
      .join('')
      .trim();
    if (id && NOTION_ID.test(id) && name)
      names.set(notionKey(id), truncate(name, PROJECT_MAX) ?? name);
  }
  return { names, complete: got.complete };
}

/**
 * @param path the board's query, asking for the properties the owner's tasks are read with.
 * @param projectsIn a projects database's names, read once per sync (`projectNames`).
 */
export async function readyTickets(
  call: Call,
  schema: Schema,
  status: string,
  path: string,
  projectsIn: (dataSource: string) => Promise<{ names: ProjectNames; complete: boolean }>,
): Promise<ReadyTickets> {
  const soft = (e: unknown) => {
    if (e instanceof NotionError && e.status === 401) throw e;
    return (e instanceof Error ? e.message : String(e)).replace(/\.$/, '');
  };
  const project = schema.project;
  let got: Awaited<ReturnType<typeof queryAll>>;
  try {
    got = await queryAll(
      call,
      project ? `${path}&filter_properties=${encodeURIComponent(decoded(project.id))}` : path,
      readyFilter(schema, status),
    );
  } catch (e) {
    return {
      pages: [],
      projectOf: () => null,
      warnings: [
        `the tickets ready for dev are not known: Notion did not list them (${soft(e)}); its own tasks are up to date`,
      ],
    };
  }
  const warnings = got.complete
    ? []
    : [
        `more than ${MAX_PAGES * 100} tickets ready for dev; only the first were read, and the others are not listed`,
      ];
  const firstProject = (page: Json): string | null => {
    if (!project) return null;
    const id = str(obj(arr(propertyOf(page, project.id)?.relation)[0])?.id);
    return id && NOTION_ID.test(id) ? notionKey(id) : null;
  };
  const wanted = got.pages.map(firstProject).filter((id) => id !== null);
  let names: ProjectNames = new Map();
  let complete = true;
  if (wanted.length && project?.target) {
    try {
      ({ names, complete } = await projectsIn(project.target));
    } catch (e) {
      warnings.push(
        `the projects of its tickets ready for dev are not known (${soft(e)}); they are listed under no project`,
      );
    }
  }
  const unnamed = wanted.filter((id) => !names.has(id)).length;
  if (unnamed && !warnings.some((w) => w.startsWith('the projects')))
    warnings.push(
      `${unnamed} ticket${unnamed === 1 ? '' : 's'} ready for dev name${unnamed === 1 ? 's' : ''} a project cockpit cannot read${complete ? '' : ` (more than ${MAX_PAGES * 100} projects)`}; share the project relation's database with the connection in Notion. ${unnamed === 1 ? 'It is' : 'They are'} listed under no project`,
    );
  return {
    pages: got.pages,
    projectOf: (page) => {
      const id = firstProject(page);
      return id ? (names.get(id) ?? null) : null;
    },
    warnings,
  };
}
