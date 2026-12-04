import { EventEmitter } from 'node:events';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect, createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Io, main } from '../src/cli.js';
import {
  exchangeCode,
  NOTION_VERSION,
  type NotionDeps,
  REDIRECT_URI,
  safeText,
} from '../src/notion/api.js';
import type { NotionIo } from '../src/notion/commands.js';
import { askHidden, listenForCallback, openInBrowser } from '../src/notion/connect.js';
import { type Keychain, type SecurityRunner, securityKeychain } from '../src/notion/keychain.js';
import { pageIdFrom } from '../src/notion/page.js';
import {
  type Connection,
  type OAuthConnection,
  parseConnection,
  serializeConnection,
} from '../src/notion/token.js';
import { openStore } from '../src/store/db.js';
import { fakeRunner, tempStore } from './helpers.js';
import {
  TOKEN as ACCESS_1,
  CLIENT_ID,
  CLIENT_SECRET,
  CODE,
  DS_A,
  fakeNotion,
  type NotionFake,
  REFRESH as REFRESH_1,
  schema,
  WORKSPACE,
} from './notion-fake.js';

// ---- invented values --------------------------------------------------------------------

const DB_TASKS = '11111111-1111-4111-8111-111111111111';
const DS_TASKS = '22222222-2222-4222-8222-222222222222';
const DB_NOTES = '33333333-3333-4333-8333-333333333333';
const DS_PARTIAL = '55555555-5555-4555-8555-555555555555';
const PERSON_ID = '99999999-9999-4999-8999-999999999999';

/** Every secret any test hands out; none may appear in any output (checked at the end). */
const SECRETS = new Set<string>([CLIENT_SECRET, CODE, ACCESS_1, REFRESH_1, CLIENT_ID]);
const outputs: string[] = [];
afterAll(() => {
  const all = outputs.join('\n');
  for (const t of notion.issuedTokens) SECRETS.add(t);
  for (const s of SECRETS) expect(all, `a secret was printed: ${s.slice(0, 8)}…`).not.toContain(s);
  // And no token-shaped run of characters at all.
  expect(all).not.toMatch(/ntn_|secret_|code-TEST/);
});

// ---- stand-ins --------------------------------------------------------------------------

class MemoryKeychain implements Keychain {
  value: string | null = null;
  writes = 0;
  async read() {
    return this.value;
  }
  async exists() {
    return this.value !== null;
  }
  async write(text: string) {
    expect(text).toMatch(/^[\x20-\x7e]*$/);
    this.writes++;
    this.value = text;
  }
  async remove() {
    const had = this.value !== null;
    this.value = null;
    return had;
  }
  connection(): Connection {
    return parseConnection(this.value as string);
  }
  oauth(): OAuthConnection {
    const c = this.connection();
    if (c.kind !== 'oauth') throw new Error('not an OAuth connection');
    return c;
  }
}

function richText(text: string) {
  return [{ type: 'text', plain_text: text, text: { content: text } }];
}

function tasksDataSource(title = 'Tasks') {
  return {
    object: 'data_source',
    id: DS_TASKS,
    title: richText(title),
    parent: { type: 'database_id', database_id: DB_TASKS },
    created_by: { object: 'user', id: PERSON_ID },
    last_edited_by: { object: 'user', id: PERSON_ID },
    in_trash: false,
    properties: {
      Name: { id: 'title', name: 'Name', type: 'title', title: {} },
      Status: {
        id: 'a%3Ab',
        name: 'Status',
        type: 'status',
        status: {
          options: [
            { id: 's1', name: 'Not started', color: 'default' },
            { id: 's2', name: 'In progress', color: 'blue' },
            { id: 's3', name: 'Done', color: 'green' },
          ],
          groups: [
            { id: 'g1', name: 'To-do', color: 'gray', option_ids: ['s1'] },
            { id: 'g2', name: 'In progress', color: 'blue', option_ids: ['s2'] },
            { id: 'g3', name: 'Complete', color: 'green', option_ids: ['s3'] },
          ],
        },
      },
      Priority: {
        id: 'c%3Dd',
        name: 'Priority',
        type: 'select',
        select: { options: [{ id: 'p1', name: 'High', color: 'red' }] },
      },
      Assignee: { id: 'e', name: 'Assignee', type: 'people', people: {} },
      Due: { id: 'f', name: 'Due', type: 'date', date: {} },
    },
  };
}

/** A GET to the listener as a browser sends it: `Host: localhost:<port>`. */
function browserGet(
  port: number,
  path: string,
  opts: { host?: string; method?: string; address?: string } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: opts.address ?? '127.0.0.1',
        port,
        path,
        method: opts.method ?? 'GET',
        headers: { host: opts.host ?? `localhost:${port}` },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d) => {
          body += d;
        });
        res.on('end', () => {
          outputs.push(body);
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

async function portIsFree(port: number): Promise<boolean> {
  const s = createServer();
  return new Promise((resolve) => {
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

function callbackPath(state: string, code = CODE) {
  return `/notion/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
}

// ---- the harness ------------------------------------------------------------------------

let db: string;
let cleanup: () => void;
let notion: NotionFake;
let keychain: MemoryKeychain;
let port: number;
beforeEach(async () => {
  const t = tempStore();
  db = t.path;
  cleanup = t.cleanup;
  notion = fakeNotion({
    [DS_PARTIAL]: {
      schema: {
        ...tasksDataSource('Notes'),
        id: DS_PARTIAL,
        parent: { type: 'database_id', database_id: DB_NOTES },
      },
      tasks: [],
    },
  });
  notion.results = [tasksDataSource()];
  keychain = new MemoryKeychain();
  port = await freePort();
});
afterEach(() => cleanup());

const NOW = new Date('2026-11-25T12:00:00.000Z');

/**
 * Runs `cockpit` with the stand-ins. `browser` plays the browser: it gets the authorization URL
 * and does what the test wants with the listener.
 */
async function cli(
  args: string[],
  opts: {
    browser?: (url: URL) => unknown;
    answers?: string[];
    notion?: Partial<NotionIo>;
  } = {},
) {
  let stdout = '';
  let stderr = '';
  const answers = [...(opts.answers ?? [CLIENT_ID, CLIENT_SECRET])];
  const asked: string[] = [];
  const opened: URL[] = [];
  const interrupt = new AbortController();
  const browsing: Promise<unknown>[] = [];
  const code = await main(args, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: (t) => {
      stderr += t;
    },
    env: { COCKPIT_DB: db },
    now: () => NOW,
    width: 120,
    notion: {
      keychain,
      fetch: notion.fetch,
      ask: async (q) => {
        asked.push(q);
        return answers.shift() ?? '';
      },
      openBrowser: async (url) => {
        const u = new URL(url);
        opened.push(u);
        // Like the real browser: the page comes back later, not during the call.
        browsing.push(new Promise<void>((r) => setTimeout(r, 0)).then(() => opts.browser?.(u)));
      },
      port,
      timeoutMs: 5_000,
      interrupt: () => ({ signal: interrupt.signal, stop: () => {} }),
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
      ...opts.notion,
    },
  } satisfies Partial<Io>);
  await Promise.all(browsing);
  outputs.push(stdout, stderr);
  return { code, stdout, stderr, asked, opened, interrupt, json: () => JSON.parse(stdout) };
}

function connected(over: Partial<OAuthConnection> = {}): void {
  keychain.value = serializeConnection({
    kind: 'oauth',
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    accessToken: ACCESS_1,
    refreshToken: REFRESH_1,
    workspaceId: '77777777-7777-4777-8777-777777777777',
    workspaceName: WORKSPACE,
    botId: null,
    connectedAt: '2026-11-20T09:00:00.000Z',
    refreshedAt: null,
    ...over,
  });
}

// ---- connect ----------------------------------------------------------------------------

describe('cockpit notion connect', () => {
  it('signs in, stores everything in the Keychain, and says what it can see', async () => {
    let page: { status: number; body: string } | undefined;
    notion.results = [
      tasksDataSource(),
      { object: 'data_source', id: DS_PARTIAL, properties: {} },
      { object: 'page', id: '88888888-8888-4888-8888-888888888888' },
    ];
    const r = await cli(['notion', 'connect'], {
      browser: async (u) => {
        page = await browserGet(port, callbackPath(u.searchParams.get('state') as string));
      },
    });
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`Connected to the Notion workspace "${WORKSPACE}".`);
    expect(r.stdout).toContain('It can see 2 databases.');
    expect(r.asked).toEqual(['OAuth client ID (hidden): ', 'OAuth client secret (hidden): ']);

    // The authorization URL, as https://developers.notion.com/docs/authorization has it.
    const u = r.opened[0] as URL;
    expect(`${u.origin}${u.pathname}`).toBe('https://api.notion.com/v1/oauth/authorize');
    expect(u.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(u.searchParams.get('response_type')).toBe('code');
    expect(u.searchParams.get('owner')).toBe('user');
    expect(u.searchParams.get('redirect_uri')).toBe('http://localhost:8787/notion/callback');
    expect(u.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // The exchange: Basic auth, the code, the same redirect URI, the version header.
    const exchange = notion.calls.find((c) => c.path === '/v1/oauth/token');
    expect(exchange?.body).toEqual({
      grant_type: 'authorization_code',
      code: CODE,
      redirect_uri: REDIRECT_URI,
    });
    expect(notion.calls.every((c) => c.version === NOTION_VERSION)).toBe(true);
    // Read-only: the token endpoint, search, and one data source; nothing else.
    expect(notion.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /v1/oauth/token',
      'POST /v1/search',
      `GET /v1/data_sources/${DS_PARTIAL}`,
    ]);

    const c = keychain.connection();
    expect(c).toMatchObject({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      accessToken: ACCESS_1,
      refreshToken: REFRESH_1,
      workspaceName: WORKSPACE,
      connectedAt: NOW.toISOString(),
    });
    // The person who signed in is not kept.
    expect(keychain.value).not.toContain('Someone Invented');
    expect(page).toEqual({
      status: 200,
      body: 'cockpit is connected to Notion. You can close this tab.\n',
    });
    expect(await portIsFree(port)).toBe(true);
  });

  it('refuses a callback with the wrong state, and stores nothing', async () => {
    let page: { status: number; body: string } | undefined;
    const r = await cli(['notion', 'connect'], {
      browser: async () => {
        page = await browserGet(port, callbackPath('not-the-state'));
      },
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('did not carry the state cockpit sent; nothing was stored');
    expect(page?.status).toBe(400);
    expect(page?.body).not.toContain('not-the-state');
    expect(notion.calls).toEqual([]);
    expect(keychain.value).toBeNull();
    expect(await portIsFree(port)).toBe(true);
  });

  it('answers 404 to any other request, and still takes the real callback', async () => {
    const others: { status: number; body: string }[] = [];
    const r = await cli(['notion', 'connect'], {
      browser: async (u) => {
        const state = u.searchParams.get('state') as string;
        others.push(await browserGet(port, '/'));
        others.push(await browserGet(port, '/favicon.ico'));
        others.push(await browserGet(port, `/notion/callback/?code=x&state=${state}`));
        others.push(await browserGet(port, `/notion/other?code=x&state=${state}`));
        others.push(await browserGet(port, callbackPath(state), { method: 'POST' }));
        // A page on another name that resolves to 127.0.0.1 (DNS rebinding).
        others.push(await browserGet(port, callbackPath(state), { host: 'evil.example:8787' }));
        await browserGet(port, callbackPath(state));
      },
    });
    expect(r.code).toBe(0);
    expect(others.map((o) => o.status)).toEqual([404, 404, 404, 404, 404, 404]);
    expect(new Set(others.map((o) => o.body))).toEqual(new Set(['Not found.\n']));
    expect(notion.count('/v1/oauth/token')).toBe(1);
  });

  it('answers a second callback 404 and exchanges only the first code', async () => {
    let open!: () => void;
    notion.exchangeGate = new Promise((r) => {
      open = r;
    });
    let second: { status: number; body: string } | undefined;
    let first: Promise<{ status: number; body: string }> | undefined;
    const r = await cli(['notion', 'connect'], {
      browser: async (u) => {
        const state = u.searchParams.get('state') as string;
        first = browserGet(port, callbackPath(state));
        // The first is being exchanged (the gate holds it): send another, with its own code.
        while (notion.calls.length === 0) await new Promise((res) => setTimeout(res, 5));
        second = await browserGet(port, callbackPath(state, 'code-TESTsecondCODE0123456789'));
        open();
      },
    });
    expect(r.code).toBe(0);
    expect(second?.status).toBe(404);
    expect((await first)?.status).toBe(200);
    expect(notion.count('/v1/oauth/token')).toBe(1);
    expect(notion.calls[0]?.body?.code).toBe(CODE);
  });

  it('shows a failed exchange without the code, the secret or the client ID', async () => {
    notion.codes.clear();
    let page: { status: number; body: string } | undefined;
    const r = await cli(['notion', 'connect'], {
      browser: async (u) => {
        page = await browserGet(port, callbackPath(u.searchParams.get('state') as string));
      },
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Notion answered HTTP 400 (invalid_grant): Invalid code: …');
    expect(r.stderr).not.toContain(CODE);
    expect(page?.status).toBe(500);
    expect(keychain.value).toBeNull();
  });
});

// ---- the token ----------------------------------------------------------------------------

function _deps(over: Partial<NotionDeps> = {}): NotionDeps {
  return {
    fetch: notion.fetch,
    keychain,
    lockPath: join(dirname(db), 'notion-token.lock'),
    now: () => NOW,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
    ...over,
  };
}

describe('cockpit notion connect --internal', () => {
  const INTERNAL = 'ntn_TESTinternalTOKEN0123456789abcdefghij';
  const EMAIL = 'you@example.com';
  const YOU = '0e0e0e0e-0000-4000-8000-0000000000f1';
  SECRETS.add(INTERNAL);
  const person = (id: string, email?: string) => ({
    object: 'user',
    id,
    type: 'person',
    name: 'Invented Person',
    person: email === undefined ? {} : { email },
  });
  beforeEach(() => {
    notion.access = INTERNAL;
    notion.users = [
      person('0e0e0e0e-0000-4000-8000-0000000000f2', 'someone@example.com'),
      { object: 'user', id: '0e0e0e0e-0000-4000-8000-0000000000f3', type: 'bot', bot: {} },
      person(YOU, 'You@Example.com'),
    ];
  });

  it('stores the token and the person with that email, never the email, and says so in status', async () => {
    const r = await cli(['notion', 'connect', '--internal'], { answers: [INTERNAL, EMAIL] });
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(r.asked).toEqual([
      expect.stringMatching(/token \(hidden\)/),
      expect.stringMatching(/email.*hidden/),
    ]);
    expect(r.opened).toEqual([]);
    expect(r.stdout).toContain(`Connected to the Notion workspace "${WORKSPACE}".`);
    expect(keychain.connection()).toMatchObject({
      kind: 'internal',
      accessToken: INTERNAL,
      owner: YOU,
      workspaceName: WORKSPACE,
    });
    expect(keychain.value?.toLowerCase()).not.toContain(EMAIL);
    expect(notion.calls.every((c) => !c.path.startsWith('/v1/oauth'))).toBe(true);
    // The users' list, page after page (two per page in the fake).
    expect(notion.count('/v1/users')).toBe(2);

    const status = await cli(['notion', 'status', '--json']);
    expect(status.json()).toMatchObject({ connected: true, kind: 'internal' });
    expect((await cli(['notion', 'status'])).stdout).toMatch(/internal integration/);

    // Refused later: no refresh, the way back said.
    notion.access = 'ntn_TESTinternalTOKENrotatedElsewhere0123';
    SECRETS.add(notion.access);
    const refused = await cli(['notion', 'describe', '--json']);
    expect(refused.code).toBe(1);
    expect(refused.stdout).toMatch(/connect --internal/);
    expect(notion.count('/v1/oauth/token')).toBe(0);

    // Disconnect removes it; there is nothing to revoke.
    const off = await cli(['notion', 'disconnect']);
    expect(off.code).toBe(0);
    expect(keychain.value).toBeNull();
    expect(notion.revoked).toEqual([]);
    expect(off.stdout).toMatch(/not revoked from here/);
    for (const out of [r, status, refused, off])
      expect(`${out.stdout}${out.stderr}`.toLowerCase()).not.toContain(EMAIL);
  });

  it.each([
    [
      'a token Notion refuses',
      () => {},
      ['ntn_TESTnotTHEtoken0123456789abcdefghijkl'],
      /does not accept/,
    ],
    ['no one with that email', () => {}, [INTERNAL, 'nobody@example.com'], /none of the 2 people/],
    [
      'two people with that email',
      () =>
        notion.users !== 403 &&
        notion.users.push(person('0e0e0e0e-0000-4000-8000-0000000000f4', EMAIL)),
      [INTERNAL, EMAIL],
      /more than one/,
    ],
    [
      'no email shown',
      () => {
        notion.users = [person(YOU)];
      },
      [INTERNAL, EMAIL],
      /including email addresses/,
    ],
    [
      'no access to the users',
      () => {
        notion.users = 403;
      },
      [INTERNAL, EMAIL],
      /including email addresses/,
    ],
  ] as [string, () => void, string[], RegExp][])(
    'stores nothing for %s, saying why',
    async (_name, setup, answers, why) => {
      setup();
      const r = await cli(['notion', 'connect', '--internal'], { answers });
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(why);
      expect(keychain.value).toBeNull();
      expect(`${r.stdout}${r.stderr}`.toLowerCase()).not.toContain(EMAIL);
    },
  );
});

describe('the access token', () => {
  it('is refreshed and stored when Notion refuses it', async () => {
    connected();
    notion.access = 'ntn_TESTaccessTOKENexpiredElsewhere0123456789';
    SECRETS.add(notion.access);
    const r = await cli(['notion', 'describe', '--json']);
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(notion.count('/v1/oauth/token', 'refresh_token')).toBe(1);
    const c = keychain.oauth();
    expect(c.accessToken).toBe(notion.access);
    expect(c.refreshToken).toBe(notion.refresh);
    expect(c.refreshedAt).toBe(NOW.toISOString());
    expect(c.clientSecret).toBe(CLIENT_SECRET);
    expect(r.json().dataSources).toHaveLength(1);
  });

  it('is refreshed once when two processes find it refused at the same moment', async () => {
    connected();
    notion.access = 'ntn_TESTaccessTOKENrefusedForBoth0123456789';
    SECRETS.add(notion.access);
    notion.refreshDelayMs = 150;
    // Two runs, each with its own deps (as two processes), sharing the Keychain and the lock.
    const [a, b] = await Promise.all([
      cli(['notion', 'describe', '--json']),
      cli(['notion', 'describe', '--json']),
    ]);
    expect([a.code, b.code]).toEqual([0, 0]);
    expect(notion.count('/v1/oauth/token', 'refresh_token')).toBe(1);
    expect(keychain.connection().accessToken).toBe(notion.access);
  });

  it('says what went wrong when a refresh fails, and to connect again only when that would help', async () => {
    const spent = 'ntn_TESTrefreshTOKENspent0123456789abcdef';
    SECRETS.add(spent);
    const cases: [string, () => void, string, boolean][] = [
      [
        'Notion refuses the refresh token',
        () => connected({ refreshToken: spent }),
        "Notion refused to refresh cockpit's token",
        true,
      ],
      [
        'Notion cannot be reached',
        () => {
          connected();
          notion.refreshFault = 'network';
        },
        'could not reach Notion (network error)',
        false,
      ],
      [
        'Notion calls the refresh a bad request',
        () => {
          connected();
          notion.refreshFault = 'validation';
        },
        'Notion answered HTTP 400 (validation_error)',
        false,
      ],
    ];
    for (const [why, setup, says, reconnect] of cases) {
      notion.refreshFault = null;
      setup();
      notion.access = `ntn_TESTaccessTOKEN${why.replace(/\W/g, '')}0123456789`;
      SECRETS.add(notion.access);
      const before = keychain.value;
      const writes = keychain.writes;
      const r = await cli(['notion', 'describe']);
      expect(r.code, why).toBe(1);
      expect(r.stderr, why).toContain(says);
      expect(r.stderr.includes('connect again'), why).toBe(reconnect);
      // The stored pair is left as it was: only `disconnect` removes it.
      expect(keychain.value, why).toBe(before);
      expect(keychain.writes, why).toBe(writes);
    }
    // Notion refuses even the refreshed token: connect again.
    notion.refreshFault = null;
    connected();
    notion.refuseAll = true;
    const r = await cli(['notion', 'describe']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Notion still refuses cockpit's token after refreshing it");
  });
});

// ---- status, describe, disconnect ---------------------------------------------------------

describe('cockpit notion status, describe and disconnect', () => {
  it('status says whether it is connected, with no secret', async () => {
    const off = await cli(['notion', 'status', '--json']);
    expect(off.json()).toEqual({
      version: 3,
      ok: true,
      connected: false,
      kind: null,
      workspace: null,
      connectedAt: null,
    });
    connected();
    const on = await cli(['notion', 'status', '--json']);
    expect(on.json()).toEqual({
      version: 3,
      ok: true,
      connected: true,
      kind: 'oauth',
      workspace: { name: WORKSPACE },
      connectedAt: '2026-11-20T09:00:00.000Z',
    });
    const text = await cli(['notion', 'status']);
    expect(text.stdout).toBe(
      `connected to the Notion workspace "${WORKSPACE}" through your OAuth connection since 2026-11-20T09:00:00.000Z\n`,
    );
    expect(notion.calls).toEqual([]);
  });

  it('describe lists each database with its properties and options, and no people', async () => {
    connected();
    const r = await cli(['notion', 'describe', '--json']);
    expect(r.json()).toEqual({
      version: 3,
      ok: true,
      generatedAt: NOW.toISOString(),
      workspace: { name: WORKSPACE },
      dataSources: [
        {
          databaseId: DB_TASKS,
          dataSourceId: DS_TASKS,
          title: 'Tasks',
          properties: [
            { id: 'title', name: 'Name', type: 'title' },
            {
              id: 'a%3Ab',
              name: 'Status',
              type: 'status',
              options: ['Not started', 'In progress', 'Done'],
              groups: [
                { name: 'To-do', options: ['Not started'] },
                { name: 'In progress', options: ['In progress'] },
                { name: 'Complete', options: ['Done'] },
              ],
            },
            { id: 'c%3Dd', name: 'Priority', type: 'select', options: ['High'] },
            { id: 'e', name: 'Assignee', type: 'people' },
            { id: 'f', name: 'Due', type: 'date' },
          ],
        },
      ],
      boards: [],
    });
    expect(r.stdout).not.toContain(PERSON_ID);
    expect(notion.calls[0]?.body).toEqual({
      filter: { property: 'object', value: 'data_source' },
      page_size: 100,
    });
  });

  it('describe says which names it found on each board in the settings, reading no row', async () => {
    connected();
    notion = fakeNotion({ [DS_A]: { schema: schema(), tasks: [] } });
    const tasks = [{ dataSource: DS_A, label: 'Atlas', kind: 'work', project: 'Epic' }];
    writeFileSync(join(dirname(db), 'settings.json'), JSON.stringify({ tasks }));
    const r = await cli(['notion', 'describe', '--json']);
    const names = r.json().boards[0].names;
    expect(names.find((n: { key: string }) => n.key === 'assignee').found).toBe('Assigned To');
    expect(names.find((n: { key: string }) => n.key === 'project')).toMatchObject({
      found: null,
      missing: expect.stringMatching(/"Epic"/),
    });
    expect(notion.calls.filter((c) => c.path.endsWith('/query'))).toEqual([]);
  });

  it('describe prints titles and names without control characters', async () => {
    connected();
    notion.results = [tasksDataSource('Tasks\u001b]0;evil\u0007\u001b[31m red')];
    const r = await cli(['notion', 'describe']);
    expect(r.code).toBe(0);
    expect(r.stdout).not.toMatch(/\p{Cc}(?<!\n)/u);
    expect(r.stdout).toContain('Tasks]0;evil[31m red');
    expect(r.stdout).toContain('  - Status (status) To-do: Not started; In progress: In progress');
  });

  it('disconnect revokes both tokens and removes the Keychain item', async () => {
    connected();
    const r = await cli(['notion', 'disconnect']);
    expect(r.code).toBe(0);
    expect(notion.revoked).toEqual([ACCESS_1, REFRESH_1]);
    expect(keychain.value).toBeNull();
    expect(r.stdout).toContain(
      "Removed cockpit's Notion item from the Keychain.\nNotion revoked the access token.\nNotion revoked the refresh token.\n",
    );
    expect(r.stdout).toContain("remove the connection on Notion's side");
    const again = await cli(['notion', 'disconnect']);
    expect(again.stdout).toContain('cockpit had no Notion item in the Keychain.');
    // An item it cannot read: removed, and it says nothing was revoked.
    keychain.value = 'not a connection';
    const unread = await cli(['notion', 'disconnect']);
    expect(unread.stdout).toContain('no token was revoked');
    expect(keychain.value).toBeNull();
  });

  it('disconnect forgets the Notion tasks stored in cockpit at once', async () => {
    connected();
    const settings = join(dirname(db), 'settings.json');
    writeFileSync(
      settings,
      JSON.stringify({
        tasks: [
          { dataSource: 'aaaaaaaa-0000-4000-8000-00000000000a', label: 'Atlas', kind: 'work' },
        ],
      }),
    );
    const s = openStore(db);
    const at = NOW.toISOString();
    s.sqlite
      .prepare(
        `INSERT INTO items (id, source, kind, title, data, first_seen_at, fetched_at, fetch_seq, changed_at)
         VALUES (?, 'notion-tasks', 'task', 'Secret plans', '{"dataSource":"aaaaaaaa-0000-4000-8000-00000000000a"}', ?, ?, 0, ?)`,
      )
      .run('notion-tasks:task:00000000000040008000000000000001', at, at, at);
    s.close();
    try {
      const r = await cli(['notion', 'disconnect']);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain('Forgot the 1 Notion task cockpit had stored.');
      const after = openStore(db);
      const row = after.sqlite.prepare('SELECT title, gone_at FROM items').get() as {
        title: string;
        gone_at: string | null;
      };
      after.close();
      expect(row.title).toBe('');
      expect(row.gone_at).not.toBeNull();
    } finally {
      rmSync(settings, { force: true });
    }
  });
});

// ---- the Keychain through `security` --------------------------------------------------------

describe('cockpit notion page', () => {
  const PAGE = '1234567890abcdef1234567890abcdef';
  const block = (id: string, type: string, body: object, children = false) => ({
    object: 'block',
    id,
    type,
    has_children: children,
    in_trash: false,
    [type]: body,
  });
  const CHILD = 'c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0';

  function aPage() {
    notion.pages[PAGE] = {
      object: 'page',
      id: '12345678-90ab-cdef-1234-567890abcdef',
      created_time: '2026-11-01T09:00:00.000Z',
      last_edited_time: '2026-11-24T10:00:00.000Z',
      in_trash: false,
      url: 'https://www.notion.so/Invented-title-1234567890abcdef1234567890abcdef',
      properties: {
        Name: { id: 'title', type: 'title', title: richText('Invented ticket') },
        Status: { id: 's', type: 'status', status: { id: 'o', name: 'In progress' } },
        Labels: {
          id: 'l',
          type: 'multi_select',
          multi_select: [{ name: 'api' }, { name: 'u\u200bi\u{E0041}\u{E01EF}\u2800' }],
        },
        Due: { id: 'd', type: 'date', date: { start: '2026-12-05', end: null } },
        Assignee: { id: 'a', type: 'people', people: [{ object: 'user', id: PERSON_ID }] },
        ID: { id: 'u', type: 'unique_id', unique_id: { prefix: 'ENG', number: 42 } },
        Kind: { id: 'k', type: 'formula', formula: { type: 'string', string: 'Bug' } },
        Late: { id: 'z', type: 'formula', formula: { type: 'boolean', boolean: false } },
        Linked: {
          id: 'r',
          type: 'relation',
          relation: Array.from({ length: 25 }, () => ({ id: CHILD })),
          has_more: true,
        },
      },
    };
    notion.blocks[PAGE] = [
      block('b1', 'heading_2', { rich_text: richText('Context') }),
      block('b2', 'paragraph', {
        rich_text: richText('Some invented\u001b[2J words\u{E0049}\u200b'),
      }),
      block(CHILD, 'toggle', { rich_text: richText('More') }, true),
      block('b4', 'to_do', { rich_text: richText('Ship it'), checked: true }),
      block('b5', 'child_page', { title: 'A subpage' }, true),
    ];
    notion.blocks[CHILD] = [block('b6', 'bulleted_list_item', { rich_text: richText('Nested') })];
  }

  it.each([
    [PAGE, PAGE],
    ['12345678-90ab-cdef-1234-567890abcdef', PAGE],
    [`https://www.notion.so/acme/Invented-title-${PAGE}?pvs=4`, PAGE],
    [`https://notion.so/${PAGE}`, PAGE],
    [`https://www.notion.so/acme/Invented-title-${PAGE}/`, PAGE],
    [`https://acme.notion.site/Invented-${PAGE}`, PAGE],
    [`https://www.notion.so/acme/${'d'.repeat(32)}?v=${'e'.repeat(32)}&p=${PAGE}&pm=s`, PAGE],
    [`http://www.notion.so/${PAGE}`, null],
    [`https://evil.example/${PAGE}`, null],
    [`https://www.notion.so.evil.example/${PAGE}`, null],
    [`https://user:pw@www.notion.so/${PAGE}`, null],
    [`file:///${PAGE}`, null],
    ['Invented title', null],
  ])('takes the page id from %s, or nothing', (input, id) => {
    expect(pageIdFrom(input)).toBe(id);
  });

  it('reads the page, its properties and its content as plain text, and stores nothing', async () => {
    connected();
    aPage();
    const r = await cli([
      'notion',
      'page',
      `https://www.notion.so/acme/Invented-${PAGE}`,
      '--json',
    ]);
    expect(r.code).toBe(0);
    // Reads only, and never the subpage.
    expect(notion.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET /v1/pages/${PAGE}`,
      `GET /v1/blocks/${PAGE}/children`,
      `GET /v1/blocks/${PAGE}/children`,
      `GET /v1/blocks/${CHILD}/children`,
      `GET /v1/blocks/${PAGE}/children`,
    ]);
    expect(r.json().page).toEqual({
      id: PAGE,
      url: `https://www.notion.so/${PAGE}`,
      title: 'Invented ticket',
      createdAt: '2026-11-01T09:00:00.000Z',
      lastEditedAt: '2026-11-24T10:00:00.000Z',
      inTrash: false,
      properties: [
        { name: 'Name', type: 'title', value: 'Invented ticket', valueCut: false },
        { name: 'Status', type: 'status', value: 'In progress', valueCut: false },
        { name: 'Labels', type: 'multi_select', value: ['api', 'ui'], valueCut: false },
        { name: 'Due', type: 'date', value: '2026-12-05', valueCut: false },
        { name: 'Assignee', type: 'people', value: [PERSON_ID], valueCut: false },
        { name: 'ID', type: 'unique_id', value: 'ENG-42', valueCut: false },
        { name: 'Kind', type: 'formula', value: 'Bug', valueCut: false },
        { name: 'Late', type: 'formula', value: false, valueCut: false },
        // Notion gives 25 items at most and says it cut only with has_more.
        {
          name: 'Linked',
          type: 'relation',
          value: Array.from({ length: 25 }, () => CHILD),
          valueCut: true,
        },
      ],
      content:
        '## Context\nSome invented[2J words\nMore\n  - Nested\n[x] Ship it\n(page: A subpage)',
      contentCut: false,
    });
    expect(existsSync(db)).toBe(false);
  });

  it('stops reading a long page after ten reads of its content, and says it is cut', async () => {
    connected();
    aPage();
    notion.blocks[PAGE] = Array.from({ length: 30 }, (_, i) =>
      block(`b${i}`, 'paragraph', { rich_text: richText(`Line ${i}`) }),
    );
    const r = await cli(['notion', 'page', PAGE, '--json']);
    expect(r.code).toBe(0);
    expect(notion.count(`/v1/blocks/${PAGE}/children`)).toBe(10);
    expect(r.json().page.contentCut).toBe(true);
  });

  it('says plainly when the connection cannot see the page', async () => {
    connected();
    const r = await cli(['notion', 'page', PAGE, '--json']);
    expect(r.code).toBe(1);
    expect(r.json().error.code).toBe('failed');
    expect(r.json().error.message).toMatch(/cannot see the page .*share/);
  });

  it('refuses a link that is not to Notion, and calls nothing', async () => {
    connected();
    const r = await cli(['notion', 'page', `https://evil.example/${PAGE}`, '--json']);
    expect(r.code).toBe(2);
    expect(r.json().error.code).toBe('usage');
    expect(notion.calls).toEqual([]);
  });
});

describe('securityKeychain', () => {
  function fakeSecurity(initial: string | null = null) {
    let stored = initial;
    const calls: { args: string[]; input?: string }[] = [];
    const run: SecurityRunner = async (args, input) => {
      calls.push({ args, ...(input !== undefined ? { input } : {}) });
      if (args[0] !== '-q') expect(args.at(-1)).toBe('login.keychain');
      if (args[0] === 'find-generic-password')
        return stored === null ? { code: 44, stdout: '' } : { code: 0, stdout: `${stored}\n` };
      if (args[0] === 'delete-generic-password') {
        const had = stored !== null;
        stored = null;
        return { code: had ? 0 : 44, stdout: '' };
      }
      if (args.join(' ') === '-q -i') {
        const m =
          /^add-generic-password -U -s cockpit-notion -a oauth-connection -X ([0-9a-f]+) login\.keychain\n$/.exec(
            input ?? '',
          );
        if (!m) return { code: 1, stdout: '' };
        stored = Buffer.from(m[1] as string, 'hex').toString('utf8');
        return { code: 0, stdout: '' };
      }
      return { code: 1, stdout: '' };
    };
    return { run, calls, stored: () => stored };
  }

  it('writes through standard input, hex-encoded: the secret is never an argument', async () => {
    const s = fakeSecurity();
    const k = securityKeychain({ run: s.run });
    const value = JSON.stringify({ clientSecret: CLIENT_SECRET, accessToken: ACCESS_1 });
    await k.write(value);
    expect(s.stored()).toBe(value);
    for (const c of s.calls) {
      expect(c.args.join(' ')).not.toContain(CLIENT_SECRET);
      expect(c.input ?? '').not.toContain(CLIENT_SECRET);
    }
    expect(await k.read()).toBe(value);
    expect(await k.remove()).toBe(true);
    expect(await k.read()).toBeNull();
    expect(await k.remove()).toBe(false);
  });

  it.each([
    [undefined, 'cockpit-notion'],
    // Set but blank, as `COCKPIT_KEYCHAIN_PREFIX=$UNSET_VAR` makes it: refused, never the own item.
    ['', null],
    [' ', null],
    ['test', 'test.cockpit-notion'],
    ['me.test-2', 'me.test-2.cockpit-notion'],
    ['-s', null],
    ['a b', null],
    ['a;b', null],
    ['.x', null],
  ])('keeps a contributor’s items apart under COCKPIT_KEYCHAIN_PREFIX=%j', async (prefix, name) => {
    const env = prefix === undefined ? {} : { COCKPIT_KEYCHAIN_PREFIX: prefix };
    if (name === null) {
      expect(() => securityKeychain({ env })).toThrow('COCKPIT_KEYCHAIN_PREFIX');
      return;
    }
    const asked: string[][] = [];
    const lines: string[] = [];
    const run: SecurityRunner = async (args, input) => {
      if (args[0] === '-q') lines.push(input ?? '');
      else asked.push(args);
      return { code: 0, stdout: 'value\n' };
    };
    const k = securityKeychain({ run, env });
    await k.write('value');
    await k.read();
    await k.exists();
    await k.remove();
    for (const args of asked) expect(args[args.indexOf('-s') + 1]).toBe(name);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.split(' ').slice(0, 4)).toEqual(['add-generic-password', '-U', '-s', name]);
  });

  it('reports other failures without what security printed', async () => {
    const run: SecurityRunner = async () => ({ code: 51, stdout: 'whatever' });
    await expect(securityKeychain({ run }).read()).rejects.toThrow(
      'could not read the Keychain item "cockpit-notion" (security exited 51; is the login keychain locked?)',
    );
  });
});

describe('the rest', () => {
  it('hides the secrets it sent from Notion’s error messages, short ones too', async () => {
    const short = 'pw-1!';
    const fetch = async () =>
      new Response(
        JSON.stringify({
          object: 'error',
          code: 'invalid_client',
          message: `bad ${short} and ${CODE}`,
        }),
        {
          status: 401,
        },
      );
    const err = await exchangeCode(
      { fetch, sleep: async () => {} },
      { clientId: 'cid', clientSecret: short },
      CODE,
    ).catch((e: Error) => e);
    expect(String((err as Error).message)).toMatch(/^Notion answered HTTP 401 \(invalid_client\)/);
    expect(String((err as Error).message)).not.toContain(short);
  });

  it('safeText hides known secrets and anything token-shaped', () => {
    expect(safeText(`bad ${CLIENT_SECRET} and ntn_${'x'.repeat(40)}\u001b[2J!`, [])).toBe(
      'bad … and …[2J!',
    );
    expect(safeText('short abc', ['abc'])).toBe('short abc');
    expect(safeText('has abcd', ['abcd'])).toBe('has …');
  });

  /** A terminal stand-in that records raw mode and lets the test type. */
  function fakeTty() {
    const stream = new EventEmitter() as EventEmitter & {
      isTTY: boolean;
      raw: boolean[];
      setRawMode: (on: boolean) => void;
      resume: () => void;
      pause: () => void;
    };
    stream.isTTY = true;
    stream.raw = [];
    stream.setRawMode = (on) => void stream.raw.push(on);
    stream.resume = () => {};
    stream.pause = () => {};
    return stream;
  }

  it('the hidden prompt shows nothing typed, stops on Ctrl-C, gives the terminal back, and needs a terminal', async () => {
    const tty = fakeTty();
    const shown: string[] = [];
    const answer = askHidden('Secret: ', (t) => shown.push(t), tty as unknown as NodeJS.ReadStream);
    expect(tty.raw).toEqual([true]); // raw mode: the terminal itself echoes nothing
    tty.emit('data', Buffer.from('se'));
    tty.emit('data', Buffer.from('cx\u007fret\r'));
    expect(await answer).toBe('secret');
    expect(shown).toEqual(['Secret: ', '\n']);
    expect(tty.raw).toEqual([true, false]);
    expect(tty.listenerCount('data')).toBe(0);
    const stopped = fakeTty();
    const asked = askHidden('Secret: ', () => {}, stopped as unknown as NodeJS.ReadStream);
    stopped.emit('data', Buffer.from('ab\u0003'));
    await expect(asked).rejects.toThrow('stopped; nothing was stored');
    expect(stopped.raw).toEqual([true, false]);
    const notTty = { isTTY: false } as unknown as NodeJS.ReadStream;
    await expect(askHidden('q', () => {}, notTty)).rejects.toThrow('in a terminal');
  });

  it('the listener is on the loopback interface only', async () => {
    const outside = Object.values(networkInterfaces())
      .flat()
      .find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
    if (!outside) return; // no other interface here to try
    const l = await listenForCallback({
      port,
      state: 's',
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    });
    try {
      const reached = await new Promise<boolean>((resolve) => {
        const sock = connect({ host: outside, port }, () => {
          sock.destroy();
          resolve(true);
        });
        sock.on('error', () => resolve(false));
      });
      expect(reached).toBe(false);
    } finally {
      await l.close();
    }
  });

  it('opens the browser with /usr/bin/open, the URL as its one argument', async () => {
    const run = fakeRunner(() => ({ stdout: '', stderr: '', code: 0 }));
    await openInBrowser('https://api.notion.com/v1/oauth/authorize?state=x', run);
    expect(run.calls).toEqual([
      { command: '/usr/bin/open', args: ['https://api.notion.com/v1/oauth/authorize?state=x'] },
    ]);
    const failing = fakeRunner(() => ({ stdout: '', stderr: 'no', code: 1 }));
    await expect(openInBrowser('https://api.notion.com/', failing)).rejects.toThrow(
      'could not open your browser (open exited 1)',
    );
  });
});
