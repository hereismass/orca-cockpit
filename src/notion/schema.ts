import { arr, type Json, obj, str } from '../lib/json.js';
import { NotionError } from './api.js';
import { type BoardNames, DEFAULT_PR_NUMBER, findProperty } from './board-names.js';
import { type Call, NOTION_ID, notionKey, queryAll } from './query.js';
import type { PrProperty } from './task-fields.js';
import type { Connection } from './token.js';

/**
 * What a task database is made of, read from Notion: its status groups, the properties a task
 * needs, the owner's tasks' filter, who connected cockpit, and the pull request pages to review.
 * The collector reads boards with it; Start work and Add ticket check a board with it before they
 * write.
 */

export const STATUS_MAX = 60;

/** The status groups an owner's task is in, as Notion names them, and how the store names them. */
const OPEN_GROUPS = [
  { name: 'to-do', state: 'to_do' },
  { name: 'in progress', state: 'in_progress' },
] as const;
/** Every group: a task linked to a pull request to review is listed in any of them. */
const GROUPS = [...OPEN_GROUPS, { name: 'complete', state: 'complete' }] as const;
export type State = (typeof GROUPS)[number]['state'];
export const isOpen = (s: State | undefined) => s === 'to_do' || s === 'in_progress';
/** Conditions in one query's filter, at most: longer lists are split across queries. */
export const MAX_CONDITIONS = 50;

/** A pull request's address on GitHub, and nothing after its number. */
const PULL_URL = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/pull\/(\d{1,9})\/?$/;

export interface PullRequest {
  id: string;
  repo: string;
  number: number;
  url: string;
  /** The pull request's page a relation led to (`notionKey`); none from a url property. */
  page?: string;
}

/** How two references to one pull request compare: GitHub ignores the case of `owner/name`. */
export const prKey = (pr: { repo: string; number: number }) =>
  `${pr.repo.toLowerCase()}#${pr.number}`;

/** `owner/name#12` and the address, when `url` is a pull request on GitHub; else null. */
export function pullRequest(url: unknown): PullRequest | null {
  const m = PULL_URL.exec(str(url)?.trim() ?? '');
  if (!m) return null;
  const repo = m[1] as string;
  const number = Number(m[2]);
  return {
    id: `${repo}#${number}`,
    repo,
    number,
    url: `https://github.com/${repo}/pull/${number}`,
  };
}

export interface Schema {
  status: { id: string; groupOf: Map<string, State> };
  assignee: string;
  title: string;
  uniqueId: string | null;
  links: PrProperty[];
  /** The project relation, and the database it leads to when Notion says. */
  project: { id: string; target: string | null } | null;
  /** A property the settings name that the board lacks: said, and the board read without it. */
  warnings: string[];
}

/** The data source a relation leads to, when Notion gives one: an id, nothing else. */
function relationTarget(p: Json): string | null {
  if (p.type !== 'relation') return null;
  const id = str(obj(p.relation)?.data_source_id);
  return id && NOTION_ID.test(id) ? id : null;
}

/** A data source's properties, each with an id. */
export function propertiesOf(body: Json): Json[] {
  return Object.values(obj(body.properties) ?? {})
    .map(obj)
    .filter((p): p is Json => p !== undefined && str(p.id) !== null);
}

/** The status property and the group of each of its options; throws naming what is missing. */
export function readStatus(props: Json[]): Schema['status'] & { name: string | null } {
  const all = props.filter((p) => p.type === 'status');
  const status =
    all.length === 1 ? all[0] : all.find((p) => str(p.name)?.trim().toLowerCase() === 'status');
  if (!status) throw new Error('it has no status property (or several, none named "Status")');
  const conf = obj(status.status);
  const nameOf = new Map(
    arr(conf?.options).map((o) => [str(obj(o)?.id), str(obj(o)?.name)] as const),
  );
  const groupOf: Schema['status']['groupOf'] = new Map();
  const found = new Set<string>();
  for (const g of arr(conf?.groups)) {
    const group = obj(g);
    const known = GROUPS.find((x) => str(group?.name)?.trim().toLowerCase() === x.name);
    if (!group || !known) continue;
    found.add(known.name);
    for (const oid of arr(group.option_ids)) {
      const name = nameOf.get(str(oid));
      if (name) groupOf.set(name, known.state);
    }
  }
  const missing = OPEN_GROUPS.filter((g) => !found.has(g.name));
  if (missing.length)
    throw new Error(
      `its status property "${str(status.name)}" has no ${missing.map((g) => `"${g.name}"`).join(' or ')} group`,
    );
  return { id: str(status.id) as string, groupOf, name: str(status.name) };
}

/**
 * The properties a task needs, found by type and name (`board-names.ts`, with the names its
 * `tasks` entry gives); throws naming what is missing and the setting that names it. A missing
 * link or project is no error: the board is read without it, said when the settings named it.
 */
export function readSchema(body: Json, board: BoardNames = {}): Schema {
  const props = propertiesOf(body);
  const ofType = (t: string) => props.filter((p) => p.type === t);

  const title = ofType('title')[0];
  if (!title) throw new Error('it has no title property');
  const { id: statusId, groupOf } = readStatus(props);
  const assignee = findProperty(props, 'assignee', board);
  if (assignee.missing)
    throw new Error(
      `${assignee.missing}; set "assignee" in its tasks entry to the people property tasks are assigned with (\`cockpit notion describe\` lists them)`,
    );

  const uniqueIds = ofType('unique_id');
  const uniqueId =
    uniqueIds.length === 1
      ? uniqueIds[0]
      : uniqueIds.find((p) => str(p.name)?.trim().toLowerCase() === 'id');
  const project = findProperty(props, 'project', board);
  const link = findProperty(props, 'prLink', board);
  const warnings = [
    ...(link.missing && link.named
      ? [`${link.missing} (its "prLink" in the settings); its tasks are not tied to pull requests`]
      : []),
    ...(project.missing && project.named
      ? [
          `${project.missing} (its "project" in the settings); its tickets ready for dev are listed under no project`,
        ]
      : []),
  ];
  const projectProp = project.props[0];
  return {
    status: { id: statusId, groupOf },
    assignee: str(assignee.props[0]?.id) as string,
    title: str(title.id) as string,
    uniqueId: uniqueId ? (str(uniqueId.id) as string) : null,
    links: link.props.map((p) => ({
      id: str(p.id) as string,
      type: p.type as 'relation' | 'url',
      target: relationTarget(p),
    })),
    project: projectProp
      ? { id: str(projectProp.id) as string, target: relationTarget(projectProp) }
      : null,
    warnings,
  };
}

export const openStatuses = (schema: Schema) =>
  [...schema.status.groupOf].filter(([, state]) => isOpen(state)).map(([name]) => name);

/** The query: assigned to the owner (a user id), status in To-do or In progress. */
export function taskFilter(schema: Schema, owner: string): Json {
  return {
    and: [
      { property: schema.assignee, people: { contains: owner } },
      {
        or: openStatuses(schema).map((name) => ({
          property: schema.status.id,
          status: { equals: name },
        })),
      },
    ],
  };
}

/** What the owner must know when cockpit cannot tell which tasks are theirs. */
export const WHO_HINT =
  'cockpit lists the tasks assigned to the person who connected it, and cannot tell which are yours. Notion\'s docs list no capability for this beyond Read content; if you changed the connection\'s capabilities, allow "Read user information without email addresses" and run the sync again';

/**
 * The person who connected cockpit: as `users/me` names the bot's owner, or for an internal
 * integration's token, the person `connect` found; throws saying why not.
 */
export async function ownerId(call: Call, connection: Connection): Promise<string> {
  if (connection.kind === 'internal') return connection.owner;
  let body: Json;
  try {
    body = await call('GET', '/v1/users/me');
  } catch (e) {
    if (e instanceof NotionError && e.status !== 401)
      throw new Error(`Notion did not say who connected cockpit (${e.message}). ${WHO_HINT}`);
    throw e;
  }
  return connectedOwner(body);
}

function connectedOwner(body: Json): string {
  const owner = obj(obj(body.bot)?.owner);
  const id = str(obj(owner?.user)?.id);
  if (owner?.type !== 'user' || !id || !NOTION_ID.test(id)) {
    throw new Error(
      `Notion did not name the person who connected cockpit (the connection's owner is ${owner?.type === 'workspace' ? 'a workspace, not a person' : 'not given'}). ${WHO_HINT}`,
    );
  }
  return id;
}

/** A pull request page of the GitHub pull requests database, by its page id (`notionKey`). */
export type ReviewPages = Map<string, { pageId: string; pr: PullRequest }>;

/**
 * The pages of one GitHub pull requests database that are pull requests to review: queried by
 * their numbers, asking for the number alone; each page's address must be a review request's
 * (another repository can have the same number).
 */
export async function reviewPages(
  call: Call,
  dataSource: string,
  reviews: PullRequest[],
  numberName: string = DEFAULT_PR_NUMBER,
): Promise<{ pages: ReviewPages; complete: boolean }> {
  const wanted = new Set(reviews.map(prKey));
  const numbers = [...new Set(reviews.map((r) => r.number))];
  const out: ReviewPages = new Map();
  let complete = true;
  const qs = `filter_properties=${encodeURIComponent(numberName)}`;
  for (let i = 0; i < numbers.length; i += MAX_CONDITIONS) {
    const filter = {
      or: numbers
        .slice(i, i + MAX_CONDITIONS)
        .map((n) => ({ property: numberName, number: { equals: n } })),
    };
    let pages: { pages: Json[]; complete: boolean };
    try {
      pages = await queryAll(call, `/v1/data_sources/${dataSource}/query?${qs}`, filter);
    } catch (e) {
      if (e instanceof NotionError && e.status !== 401)
        throw new Error(
          `Notion did not search the GitHub pull requests database its link leads to by "${numberName}" (${e.message})${e.status === 403 || e.status === 404 ? '; share that database with the connection in Notion' : e.status === 400 ? '; if that database names its pull request number otherwise, set "prNumber" in the board\'s tasks entry' : ''}`,
        );
      throw e;
    }
    complete &&= pages.complete;
    for (const page of pages.pages) {
      const id = str(page.id);
      const pr = pullRequest(obj(obj(page.properties)?._external_object_url)?.url);
      if (id && NOTION_ID.test(id) && pr && wanted.has(prKey(pr)))
        out.set(notionKey(id), { pageId: id, pr });
    }
  }
  return { pages: out, complete };
}
