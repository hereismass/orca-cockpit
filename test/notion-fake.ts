import { expect } from 'vitest';
import type { Json } from '../src/lib/json.js';
import { REDIRECT_URI } from '../src/notion/api.js';
import type { Keychain } from '../src/notion/keychain.js';
import { serializeConnection } from '../src/notion/token.js';
import type { TaskSetting } from '../src/settings.js';

/**
 * One invented Notion for every Notion test: the sign-in's token endpoint and revoke, search, who
 * connected (`users/me`), each data source's structure and pages, and the pull requests database.
 * Every id, title, status, address and secret here is made up, in the shape the API answers (API
 * version 2026-03-11).
 */

export const NOW = new Date('2026-11-27T15:00:00.000Z');
export const CLIENT_ID = '0a1b2c3d-0000-4000-8000-00000000c1d0';
export const CLIENT_SECRET = 'secret_TESTclientSECRETvalue0123456789abcdef';
export const CODE = 'code-TESTauthorizationCODE0123456789';
export const TOKEN = 'ntn_TESTaccessTOKENone0123456789abcdefghij';
export const REFRESH = 'ntn_TESTrefreshTOKENone0123456789abcdefghij';
/** The access token the first refresh gives. */
export const TOKEN_2 = 'ntn_TESTaccessTOKENnumber2x0123456789abcdef';
export const WORKSPACE = 'Example Workspace';
const PERSON = '99999999-9999-4999-8999-999999999999';
/** The person who connected cockpit, as `users/me` names the bot's owner. */
export const OWNER = '0e0e0e0e-0000-4000-8000-0000000000e0';
export const DS_A = 'aaaaaaaa-0000-4000-8000-00000000000a';
export const DS_B = 'bbbbbbbb-0000-4000-8000-00000000000b';
export const DS_C = 'cccccccc-0000-4000-8000-00000000000c';
/** The pull requests database Notion syncs from GitHub, which the "Github PR" relation leads to. */
export const DS_PR = 'dddddddd-0000-4000-8000-00000000000d';
/** The projects database the "Project" relation leads to. */
export const DS_PROJ = 'eeeeeeee-0000-4000-8000-00000000000e';
export const SETTINGS: TaskSetting[] = [
  { dataSource: DS_A, label: 'Atlas', kind: 'work' },
  { dataSource: DS_B, label: 'Beacon', kind: 'work' },
];

/** Invented property ids, percent-encoded as Notion's are. */
export const P = {
  title: 'title',
  status: 'E%5D%40s',
  assigned: 'WYA%40',
  proposed: 'Tdu%7B',
  uid: 'Otw~',
  ghRel: 'zAEq',
  ghUrl: 'Udwt',
  notes: 'nOtE',
  project: 'pRoJ',
};

export const status = (name = 'Status') => ({
  id: P.status,
  name,
  type: 'status',
  status: {
    options: [
      { id: 'o1', name: 'Not started' },
      { id: 'o2', name: 'Ready' },
      { id: 'o3', name: 'In progress' },
      { id: 'o4', name: 'In review' },
      { id: 'o5', name: 'Done' },
      { id: 'o6', name: 'Dropped' },
    ],
    groups: [
      { id: 'g1', name: 'To-do', option_ids: ['o1', 'o2'] },
      { id: 'g2', name: 'In progress', option_ids: ['o3', 'o4'] },
      { id: 'g3', name: 'Complete', option_ids: ['o5', 'o6'] },
    ],
  },
});

/** A board with a "Ready for dev" To-do status and a "Project" relation. */
export function readyBoard(): Json {
  const s = status();
  s.status.options.push({ id: 'o7', name: 'Ready for dev' });
  s.status.groups[0]?.option_ids.push('o7');
  return schema({
    Status: s,
    Project: {
      id: P.project,
      name: 'Project',
      type: 'relation',
      relation: { data_source_id: DS_PROJ, type: 'dual_property' },
    },
  });
}

/** A task database's structure, as `GET /v1/data_sources/{id}` gives it. */
export function schema(over: Record<string, Json | null> = {}): Json {
  const props: Record<string, Json | null> = {
    Name: { id: P.title, name: 'Name', type: 'title', title: {} },
    Status: status(),
    'Assigned To': { id: P.assigned, name: 'Assigned To', type: 'people', people: {} },
    'Proposed by': { id: P.proposed, name: 'Proposed by', type: 'people', people: {} },
    ID: { id: P.uid, name: 'ID', type: 'unique_id', unique_id: { prefix: 'AT' } },
    'Github PR': {
      id: P.ghRel,
      name: 'Github PR',
      type: 'relation',
      relation: { data_source_id: DS_PR, type: 'dual_property' },
    },
    Notes: { id: P.notes, name: 'Notes', type: 'rich_text', rich_text: {} },
    ...over,
  };
  return {
    object: 'data_source',
    id: DS_A,
    properties: Object.fromEntries(Object.entries(props).filter(([, v]) => v !== null)),
  };
}

export interface Task {
  id: string;
  title: string;
  status: string;
  mine?: boolean;
  uid?: number | null;
  rel?: string[];
  url?: string | null;
  edited?: string;
  /** In the trash, though the query still gave it. */
  trashed?: boolean;
  /** The status the answer shows, when it changed after the filter ran (moved to Done, say). */
  answeredStatus?: string;
  /** Assigned to no one (and so never the owner's). */
  unassigned?: boolean;
  /** The page its "Project" relation names. */
  project?: string;
}

/** A page as a query returns it, with the properties `filter_properties` asked for. */
function page(t: Task, fields: string[]): Json {
  const all: Record<string, Json> = {
    Name: { id: P.title, type: 'title', title: [{ plain_text: t.title }] },
    Status: {
      id: decodeURIComponent(P.status),
      type: 'status',
      status: { name: t.answeredStatus ?? t.status },
    },
    ID: { id: P.uid, type: 'unique_id', unique_id: { prefix: 'AT', number: t.uid ?? null } },
    'Github PR': {
      id: P.ghRel,
      type: 'relation',
      relation: (t.rel ?? []).map((id) => ({ id })),
      has_more: false,
    },
    'Github link': { id: P.ghUrl, type: 'url', url: t.url ?? null },
    'Assigned To': {
      id: decodeURIComponent(P.assigned),
      type: 'people',
      people: [{ object: 'user', id: 'someone' }],
    },
    Notes: { id: P.notes, type: 'rich_text', rich_text: [{ plain_text: 'never stored' }] },
    Project: {
      id: P.project,
      type: 'relation',
      relation: t.project ? [{ id: t.project }] : [],
      has_more: false,
    },
  };
  const wanted = new Set(fields.map(decodeURIComponent));
  return {
    object: 'page',
    id: t.id,
    in_trash: t.trashed === true,
    created_time: '2026-11-20T10:00:00.000Z',
    last_edited_time: t.edited ?? '2026-11-26T10:00:00.000Z',
    url: `https://app.notion.com/p/${t.title.replace(/\W+/g, '-')}-${t.id.replace(/-/g, '')}`,
    properties: Object.fromEntries(
      Object.entries(all).filter(([, v]) => wanted.has(decodeURIComponent(String(v.id)))),
    ),
  };
}

let n = 0;
const pid = () => `${(0x10000000 + ++n).toString(16)}-1111-4111-8111-111111111111`;
export const task = (title: string, status: string, over: Partial<Task> = {}): Task => ({
  id: pid(),
  title,
  status,
  mine: true,
  ...over,
});

export interface Db {
  schema: Json | 'fail' | 404;
  tasks: Task[];
  /** The query is refused with this HTTP status. */
  refuse?: 400;
}

export interface FakeOptions {
  /** What `GET /v1/users/me` answers as the bot's owner; default: a person, `OWNER`. */
  owner?: Json | 'fail';
  /** Access tokens Notion refuses (401), as if expired; a refresh then gives `TOKEN_2`. */
  refused?: Set<string>;
  /** Only on these paths (a token that expires in the middle of a sync); default: every path. */
  refusedOn?: RegExp;
  /**
   * The pull requests database refuses the search by number: 'fail', it has no "PR Number"
   * (400); 404, it is not shared with the connection.
   */
  prDb?: 'fail' | 404;
  /** The pull requests database's number property; default "PR Number". */
  prNumber?: string;
  /** A task database refuses the query for linked tasks (500), not the owner's. */
  refuseLinked?: boolean;
  /** A task database refuses the query for tickets ready for dev (500), not the owner's. */
  refuseReady?: boolean;
  /** The projects database's pages: their names, by page id. */
  projects?: Record<string, string>;
}

export interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  auth: string | null;
  version: string | null;
  body: Json | null;
}

/** Rejects as fetch does when `signal` aborts. */
function aborted(signal: AbortSignal | null | undefined): Promise<never> {
  return new Promise((_, reject) => {
    const fail = () => reject(new DOMException('aborted', 'AbortError'));
    if (signal?.aborted) fail();
    else signal?.addEventListener('abort', fail, { once: true });
  });
}

/**
 * Notion, invented. The token endpoint takes the one code `CODE` from `CLIENT_ID`/`CLIENT_SECRET`
 * and rotates the pair on each refresh; data requests need the current access token. Data
 * sources answer from `dbs`, their queries filter as Notion does (assigned to the owner, one of
 * the statuses named; or linked to a pull request page or address), two results per page so paging
 * shows. Any request it does not know fails the test.
 */
export class NotionFake {
  access = TOKEN;
  refresh = REFRESH;
  issued = 1;
  /** Every token it handed out, for the tests that check none is ever printed. */
  issuedTokens: string[] = [];
  codes = new Set([CODE]);
  calls: Call[] = [];
  revoked: string[] = [];
  /** When set, the code exchange waits for it. */
  exchangeGate: Promise<void> | null = null;
  refreshDelayMs = 0;
  /** How a refresh goes wrong, if it does. */
  refreshFault: 'network' | 'validation' | null = null;
  /** After a refresh, keep refusing the new token too. */
  refuseAll = false;
  /** What a search answers. */
  results: unknown[] = [];
  /** Pages `GET /v1/pages/{id}` answers, besides the pull requests', by id without dashes. */
  pages: Record<string, Json> = {};
  /** Each block's children, by its id without dashes: two per answer, so paging shows. */
  blocks: Record<string, Json[]> = {};
  /** The workspace's users, as `GET /v1/users` lists them: two per answer, so paging shows. */
  users: Json[] | 403 = [];

  constructor(
    private readonly dbs: Record<string, Db> = {},
    private readonly pulls: Record<string, string | 404 | 500> = {},
    private readonly opts: FakeOptions = {},
  ) {}

  count(path: string, grant?: string): number {
    return this.calls.filter(
      (c) => c.path === path && (grant === undefined || c.body?.grant_type === grant),
    ).length;
  }

  fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const u = new URL(url);
    expect(u.origin).toBe('https://api.notion.com');
    expect(init.redirect).toBe('error');
    const headers = new Headers(init.headers);
    const body = init.body ? (JSON.parse(String(init.body)) as Json) : null;
    const call: Call = {
      method: String(init.method ?? 'GET'),
      path: u.pathname,
      query: u.searchParams,
      auth: headers.get('authorization'),
      version: headers.get('notion-version'),
      body,
    };
    this.calls.push(call);
    const json = (status: number, b: unknown) =>
      new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    const error = (status: number, code: string, message = code) =>
      json(status, { object: 'error', status, code, message });
    const notFound = () => error(404, 'object_not_found', 'Not found.');

    if (u.pathname === '/v1/oauth/token' || u.pathname === '/v1/oauth/revoke') {
      const basic = `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`;
      if (call.auth !== basic) return error(401, 'invalid_client', 'Client authentication failed.');
      const b = body ?? {};
      if (u.pathname === '/v1/oauth/revoke') {
        this.revoked.push(String(b.token));
        return json(200, { request_id: 'r' });
      }
      if (b.grant_type === 'authorization_code') {
        if (this.exchangeGate) await Promise.race([this.exchangeGate, aborted(init.signal)]);
        // Notion's message may name what it got: it must never be shown as is.
        if (!this.codes.has(String(b.code)) || b.redirect_uri !== REDIRECT_URI)
          return error(400, 'invalid_grant', `Invalid code: ${String(b.code)}.`);
        this.codes.delete(String(b.code));
        return json(200, this.tokenBody());
      }
      if (b.grant_type === 'refresh_token') {
        if (this.refreshDelayMs) await new Promise((r) => setTimeout(r, this.refreshDelayMs));
        if (this.refreshFault === 'network') throw new TypeError('fetch failed');
        if (this.refreshFault === 'validation')
          return error(400, 'validation_error', 'body.refresh_token should be a string.');
        // Rotating: a refresh token works once.
        if (b.refresh_token !== this.refresh)
          return error(400, 'invalid_grant', `Invalid refresh token: ${String(b.refresh_token)}`);
        this.issued++;
        this.access =
          this.issued === 2 ? TOKEN_2 : `ntn_TESTaccessTOKENnumber${this.issued}x0123456789abcdef`;
        this.refresh = `ntn_TESTrefreshTOKENnumber${this.issued}x0123456789abcdef`;
        this.issuedTokens.push(this.access, this.refresh);
        return json(200, this.tokenBody());
      }
      return error(400, 'unsupported_grant_type');
    }

    const token = (call.auth ?? '').replace(/^Bearer /, '');
    const refused = this.opts.refused?.has(token) && (this.opts.refusedOn ?? /./).test(u.pathname);
    if (this.refuseAll || token !== this.access || refused)
      return error(401, 'unauthorized', 'API token is invalid.');
    if (u.pathname === '/v1/search' && call.method === 'POST') {
      return json(200, {
        object: 'list',
        type: 'page_or_data_source',
        results: this.results,
        has_more: false,
        next_cursor: null,
      });
    }
    if (u.pathname === '/v1/users/me' && call.method === 'GET') {
      if (this.opts.owner === 'fail')
        return error(403, 'restricted_resource', 'Insufficient permissions.');
      return json(200, {
        object: 'user',
        id: 'b0b0b0b0-0000-4000-8000-0000000000b0',
        type: 'bot',
        bot: {
          owner: this.opts.owner ?? { type: 'user', user: { object: 'user', id: OWNER } },
          workspace_name: WORKSPACE,
        },
      });
    }
    if (u.pathname === '/v1/users' && call.method === 'GET') {
      if (this.users === 403) return error(403, 'restricted_resource', 'Insufficient permissions.');
      const start = Number(u.searchParams.get('start_cursor') ?? 0);
      const more = start + 2 < this.users.length;
      return json(200, {
        object: 'list',
        results: this.users.slice(start, start + 2),
        has_more: more,
        next_cursor: more ? String(start + 2) : null,
      });
    }
    let m = /^\/v1\/data_sources\/([0-9a-f-]+)$/.exec(u.pathname);
    if (m && call.method === 'GET') {
      const db = this.dbs[m[1] as string];
      if (!db || db.schema === 404) return notFound();
      if (db.schema === 'fail') return error(500, 'internal_server_error');
      return json(200, db.schema);
    }
    m = /^\/v1\/data_sources\/([0-9a-f-]+)\/query$/.exec(u.pathname);
    if (m && call.method === 'POST' && m[1] === DS_PR) {
      // The pull requests database: by number, only the number asked for (the address always).
      if (this.opts.prDb === 'fail')
        return error(400, 'validation_error', 'Could not find property with name or id: PR Number');
      if (this.opts.prDb === 404) return notFound();
      const number = this.opts.prNumber ?? 'PR Number';
      expect(u.searchParams.getAll('filter_properties')).toEqual([number]);
      const or = (body as { filter: { or: { property: string; number: { equals: number } }[] } })
        .filter.or;
      expect(or.every((c) => c.property === number)).toBe(true);
      const numbers = or.map((c) => c.number.equals);
      const results = Object.entries(this.pulls).flatMap(([id, url]) => {
        if (typeof url !== 'string') return [];
        const n = Number(/\/pull\/(\d+)$/.exec(url)?.[1]);
        if (!numbers.includes(n)) return [];
        return [
          {
            object: 'page',
            id,
            properties: {
              [number]: { id: 'nUm', type: 'number', number: n },
              _external_object_url: { id: '_external_object_url', type: 'url', url },
            },
          },
        ];
      });
      return json(200, { object: 'list', results, has_more: false, next_cursor: null });
    }
    if (m && call.method === 'POST' && m[1] === DS_PROJ) {
      // The projects database: every page, its title alone.
      expect(u.searchParams.getAll('filter_properties')).toEqual(['title']);
      expect(body?.filter).toBeUndefined();
      const results = Object.entries(this.opts.projects ?? {}).map(([id, name]) => ({
        object: 'page',
        id,
        properties: { title: { id: 'title', type: 'title', title: [{ plain_text: name }] } },
      }));
      return json(200, { object: 'list', results, has_more: false, next_cursor: null });
    }
    if (m && call.method === 'POST') {
      const db = this.dbs[m[1] as string];
      if (!db) return notFound();
      if (db.refuse === 400) return error(400, 'validation_error', 'Invalid filter.');
      const filter = body?.filter as Json;
      let matching: Task[];
      const and0 = 'and' in filter ? (filter.and as Json[])[0] : null;
      if (and0 && 'people' in and0 && 'is_empty' in (and0.people as Json)) {
        // The tickets ready for dev: nobody assigned, one status.
        if (this.opts.refuseReady) return error(500, 'internal_server_error');
        const [who, st] = filter.and as [Json, { property: string; status: { equals: string } }];
        expect(who).toEqual({ property: P.assigned, people: { is_empty: true } });
        expect(st.property).toBe(P.status);
        matching = db.tasks.filter((t) => t.unassigned && t.status === st.status.equals);
      } else if ('and' in filter) {
        // The owner's open tasks.
        const and = filter.and as [Json, { or: { status: { equals: string } }[] }];
        expect(and[0]).toEqual({ property: P.assigned, people: { contains: OWNER } });
        const open = and[1].or.map((o) => o.status.equals);
        matching = db.tasks.filter(
          (t) => t.mine !== false && !t.unassigned && open.includes(t.status),
        );
      } else {
        // The tasks linked to pull requests to review: a relation holding a page, or an address.
        if (this.opts.refuseLinked) return error(500, 'internal_server_error');
        const or = filter.or as { property: string; relation?: Json; url?: Json }[];
        const bare = (id: string) => id.replace(/-/g, '');
        matching = db.tasks.filter((t) =>
          or.some((c) =>
            c.relation
              ? c.property === P.ghRel &&
                (t.rel ?? []).some((r) => bare(r) === bare(String(c.relation?.contains)))
              : c.property === P.ghUrl && t.url === c.url?.equals,
          ),
        );
      }
      const start = Number(body?.start_cursor ?? 0);
      const fields = u.searchParams.getAll('filter_properties');
      return json(200, {
        object: 'list',
        results: matching.slice(start, start + 2).map((t) => page(t, fields)),
        has_more: start + 2 < matching.length,
        next_cursor: start + 2 < matching.length ? String(start + 2) : null,
      });
    }
    m = /^\/v1\/blocks\/([0-9a-f]{32})\/children$/.exec(u.pathname);
    if (m && call.method === 'GET') {
      const all = this.blocks[m[1] as string];
      if (!all) return notFound();
      const start = Number(u.searchParams.get('start_cursor') ?? 0);
      const more = start + 2 < all.length;
      return json(200, {
        object: 'list',
        results: all.slice(start, start + 2),
        has_more: more,
        next_cursor: more ? String(start + 2) : null,
      });
    }
    m = /^\/v1\/pages\/([0-9a-f-]+)$/.exec(u.pathname);
    if (m && call.method === 'GET' && this.pages[m[1] as string])
      return json(200, this.pages[m[1] as string]);
    if (m && call.method === 'GET') {
      const pr = this.pulls[m[1] as string];
      if (pr === undefined || pr === 404) return notFound();
      if (pr === 500) return error(500, 'internal_server_error');
      return json(200, {
        object: 'page',
        id: m[1],
        properties: {
          Title: { id: '%20title', type: 'title', title: [{ plain_text: 'A pull request' }] },
          _external_object_url: { id: '_external_object_url', type: 'url', url: pr },
        },
      });
    }
    throw new Error(`unexpected request: ${call.method} ${u.pathname}`);
  };

  tokenBody() {
    return {
      access_token: this.access,
      token_type: 'bearer',
      refresh_token: this.refresh,
      bot_id: '66666666-6666-4666-8666-666666666666',
      workspace_id: '77777777-7777-4777-8777-777777777777',
      workspace_name: WORKSPACE,
      workspace_icon: null,
      owner: { type: 'user', user: { object: 'user', id: PERSON, name: 'Someone Invented' } },
      duplicated_template_id: null,
    };
  }
}

export const fakeNotion = (
  dbs: Record<string, Db> = {},
  pulls: Record<string, string | 404 | 500> = {},
  opts: FakeOptions = {},
) => new NotionFake(dbs, pulls, opts);

/**
 * cockpit's Keychain item, connected; a refresh writes the new pair into it. `internal`: with an
 * internal integration's token (`TOKEN`), for the person `connect` found (`OWNER`).
 */
export function keychain(internal = false): Keychain & { writes: string[] } {
  const stored = {
    accessToken: TOKEN,
    workspaceId: null,
    workspaceName: 'Example',
    botId: null,
    connectedAt: NOW.toISOString(),
  };
  let text: string | null = serializeConnection(
    internal
      ? { kind: 'internal', ...stored, owner: OWNER }
      : {
          kind: 'oauth',
          clientId: CLIENT_ID,
          clientSecret: CLIENT_SECRET,
          ...stored,
          refreshToken: REFRESH,
          refreshedAt: null,
        },
  );
  const writes: string[] = [];
  return {
    writes,
    read: async () => text,
    exists: async () => text !== null,
    write: async (t) => {
      writes.push(t);
      text = t;
    },
    remove: async () => {
      const had = text !== null;
      text = null;
      return had;
    },
  };
}
