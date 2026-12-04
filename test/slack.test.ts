import { existsSync } from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Io, main } from '../src/cli.js';
import { redactSecrets } from '../src/lib/redact.js';
import type { Keychain } from '../src/notion/keychain.js';
import { call } from '../src/slack/api.js';
import type { SlackIo } from '../src/slack/commands.js';
import { tempStore } from './helpers.js';

// ---- invented values --------------------------------------------------------------------

const TOKEN = 'xoxp-TEST-00000000';
const WORKSPACE = 'Example Workspace';
const NOTION_SECRET = 'secret_TESTnotionSECRET0123456789abcdef';
/** Todoist's have no prefix: 40 hex digits. */
const TODOIST_TOKEN = '0123456789abcdef0123456789ABCDEF01234567';
const ME = 'U0OWNER001';
const OTHER = 'U0OTHER002';
/** Search and users print other people's words to the bot; never a secret. */
const outputs: string[] = [];
afterAll(() => {
  const all = outputs.join('\n');
  for (const s of [TOKEN, NOTION_SECRET, TODOIST_TOKEN])
    expect(all, `printed: ${s.slice(0, 12)}`).not.toContain(s);
  expect(all).not.toMatch(/(xox[a-z]|xapp)[-.]\w/);
});

const NOW = new Date('2026-11-25T12:00:00.000Z');
const ts = (hoursAgo: number, n = 0) =>
  `${Math.floor(NOW.getTime() / 1000) - hoursAgo * 3600}.${String(100 + n).padStart(6, '0')}`;

// ---- stand-ins --------------------------------------------------------------------------

class MemoryKeychain implements Keychain {
  value: string | null = null;
  async read() {
    return this.value;
  }
  async exists() {
    return this.value !== null;
  }
  async write(text: string) {
    this.value = text;
  }
  async remove() {
    const had = this.value !== null;
    this.value = null;
    return had;
  }
}

const PUBLIC = { id: 'C0PUBLIC01', name: 'invented-channel', is_private: false };

function match(at: string, more: object = {}) {
  return {
    channel: PUBLIC,
    iid: 'aaaaaaaa-0000-4000-8000-000000000000',
    permalink: `https://example.slack.com/archives/C0PUBLIC01/p${at.replace('.', '')}`,
    team: 'T0TEAM0001',
    text: 'Invented words about the meeting',
    ts: at,
    type: 'message',
    user: OTHER,
    username: 'invented.person',
    ...more,
  };
}

function member(n: number, more: object = {}) {
  return {
    id: `U0MEMBER${String(n).padStart(2, '0')}`,
    name: `person${n}`,
    deleted: false,
    real_name: `Invented Person ${n}`,
    is_bot: false,
    profile: { real_name: `Invented Person ${n}`, display_name: `ip${n}`, title: 'Engineer' },
    ...more,
  };
}

/**
 * Slack's Web API in the shapes of its reference pages. Records every call; `answers` overrides
 * one method's answer (a function of the call).
 */
function fakeSlack(answers: Record<string, (p: URLSearchParams) => object> = {}) {
  const calls: { method: string; params: URLSearchParams; auth: string | null }[] = [];
  let limited: { method: string; retryAfter: string } | null = null;
  const routes: Record<string, (p: URLSearchParams) => object> = {
    'auth.test': () => ({
      ok: true,
      team: WORKSPACE,
      user: 'invented.owner',
      team_id: 'T0TEAM0001',
      user_id: ME,
    }),
    'auth.revoke': () => ({ ok: true, revoked: true }),
    'search.messages': (p) => {
      const matches = [
        match(ts(1), {
          text: 'Line one\u001b[31m\nline\u200b two\u{E0041}\u202e\u{E0100}\uFE01\u3164\u2800\u115F\u1160\uFFA0',
        }),
        // A reply whose match has no thread_ts: its permalink carries it.
        match(ts(2), {
          permalink: `https://example.slack.com/archives/C0PUBLIC01/p1?thread_ts=${ts(30)}&cid=C0PUBLIC01`,
        }),
        // A bot's message, and a permalink that is not on Slack.
        match(ts(3), {
          user: undefined,
          bot_id: 'B0BOT00001',
          permalink: 'https://evil.example/x',
        }),
      ];
      return {
        ok: true,
        query: p.get('query'),
        messages: {
          matches,
          pagination: { total_count: 57, page: 1, page_count: 3 },
          paging: { count: 20, page: 1, pages: 3, total: 57 },
          total: 57,
        },
      };
    },
    'users.list': (p) => ({
      ok: true,
      members: p.get('cursor')
        ? [member(3, { profile: { real_name: 'Invented Person 3', email: 'p3@example.com' } })]
        : [member(1), member(2, { deleted: true }), { id: 'USLACKBOT', name: 'slackbot' }],
      response_metadata: { next_cursor: p.get('cursor') ? '' : 'dXNlcjpVMEc5V0ZYTlo=' },
    }),
    ...answers,
  };
  const fetch = async (url: string, init: RequestInit) => {
    const method = url.replace('https://slack.com/api/', '');
    const params = new URLSearchParams(String(init.body ?? ''));
    const auth = new Headers(init.headers).get('authorization');
    calls.push({ method, params, auth });
    expect(url.startsWith('https://slack.com/api/')).toBe(true);
    expect(init.redirect).toBe('error');
    if (method === limited?.method)
      return new Response('', { status: 429, headers: { 'Retry-After': limited.retryAfter } });
    const route = routes[method];
    if (!route) return new Response(JSON.stringify({ ok: false, error: 'unknown_method' }));
    return new Response(JSON.stringify(route(params)), {
      headers: {
        'x-oauth-scopes': 'search:read,users:read,im:read,im:history,mpim:read,mpim:history',
      },
    });
  };
  return {
    fetch,
    calls,
    rateLimit: (method: string, retryAfter: string) => {
      limited = { method, retryAfter };
    },
  };
}

// ---- the harness ------------------------------------------------------------------------

let db: string;
let cleanup: () => void;
let keychain: MemoryKeychain;
let slack: ReturnType<typeof fakeSlack>;
let slept: number[];
beforeEach(() => {
  const t = tempStore();
  db = t.path;
  cleanup = t.cleanup;
  keychain = new MemoryKeychain();
  slack = fakeSlack();
  slept = [];
});
afterEach(() => cleanup());

async function cli(args: string[], opts: { answer?: string; slack?: Partial<SlackIo> } = {}) {
  let stdout = '';
  let stderr = '';
  const asked: string[] = [];
  const code = await main(args, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: (t) => {
      stderr += t;
    },
    // A token in the environment is never read.
    env: { COCKPIT_DB: db, SLACK_TOKEN: TOKEN, SLACK_USER_TOKEN: TOKEN },
    now: () => NOW,
    width: 120,
    slack: {
      keychain,
      fetch: slack.fetch,
      ask: async (q) => {
        asked.push(q);
        return opts.answer ?? TOKEN;
      },
      sleep: async (ms) => void slept.push(ms),
      interrupt: () => ({ signal: new AbortController().signal, stop: () => {} }),
      ...opts.slack,
    },
  } satisfies Partial<Io>);
  outputs.push(stdout, stderr);
  return { code, stdout, stderr, asked, json: () => JSON.parse(stdout) };
}

function connected() {
  keychain.value = JSON.stringify({
    v: 1,
    token: TOKEN,
    workspaceName: WORKSPACE,
    connectedAt: '2026-11-20T09:00:00.000Z',
  });
}

// ---- tests ------------------------------------------------------------------------------

describe('cockpit slack connect', () => {
  it('takes the token at the hidden prompt, checks it with Slack, and keeps it only in the Keychain', async () => {
    const r = await cli(['slack', 'connect']);
    expect(r.code).toBe(0);
    expect(r.asked).toHaveLength(1);
    expect(slack.calls.map((c) => c.method)).toEqual(['auth.test']);
    // The token goes in the Authorization header, never in the body.
    expect(slack.calls[0]?.auth).toBe(`Bearer ${TOKEN}`);
    expect(slack.calls[0]?.params.toString()).not.toContain('xoxp');
    expect(JSON.parse(keychain.value as string)).toEqual({
      v: 1,
      token: TOKEN,
      workspaceName: WORKSPACE,
      connectedAt: NOW.toISOString(),
    });
    expect(r.stdout).toContain(WORKSPACE);
    const status = await cli(['slack', 'status', '--json']);
    expect(status.json()).toEqual({
      version: 3,
      ok: true,
      connected: true,
      workspace: { name: WORKSPACE },
      connectedAt: NOW.toISOString(),
    });
  });

  it('hides a token in any letter case, and keeps the advice that names a prefix', () => {
    for (const secret of [
      TOKEN,
      TOKEN.toUpperCase(),
      `Xoxb-${'1'.repeat(12)}`,
      NOTION_SECRET,
      TODOIST_TOKEN,
    ])
      expect(redactSecrets(`got ${secret} now`)).toBe('got … now');
    const advice =
      'paste the User OAuth Token (xoxp-) from the app, not a bot token (xoxb-) or xapp-, ntn_ or secret_';
    expect(redactSecrets(advice)).toBe(advice);
  });

  // The reviewer's reproductions: Commander, and cockpit's own usage errors, repeat the argument
  // they refuse. None may print a secret, in text or in --json.
  it.each([
    [['slack', 'connect', TOKEN]],
    [['slack', 'connect', `--token=${TOKEN}`]],
    [['slack', '--token=xoxe.xoxp-TEST-00000000']],
    [['slack', TOKEN]],
    [[TOKEN]],
    [['slack', 'status', TOKEN]],
    [['slack', 'users', TOKEN]],
    [['slack', 'disconnect', TOKEN]],
    [['sync', TOKEN]],
    [['notion', 'connect', `--secret=${NOTION_SECRET}`]],
    [['notion', 'connect', NOTION_SECRET]],
    [['todoist', 'connect', TODOIST_TOKEN]],
    [['todoist', 'connect', `--token=${TODOIST_TOKEN}`]],
    [['todoist', TODOIST_TOKEN]],
    [['todoist', 'connect', `${TODOIST_TOKEN}${TODOIST_TOKEN}`]],
  ])('never prints a secret given on the command line: %j', async (argv) => {
    for (const args of [argv, [...argv, '--json']]) {
      const r = await cli(args);
      expect(r.code).toBe(2);
      expect(r.asked).toEqual([]);
      for (const secret of [TOKEN, NOTION_SECRET, TODOIST_TOKEN, 'xoxe.xoxp']) {
        expect(r.stdout).not.toContain(secret);
        expect(r.stderr).not.toContain(secret);
      }
    }
    expect(slack.calls).toEqual([]);
    expect(keychain.value).toBeNull();
  });

  it.each([
    ['a bot token', 'xoxb-TEST-1', false],
    ['an app-level token', 'xapp-TEST-1', false],
    ['a rotating user token', 'xoxe.xoxp-TEST-1', false],
    ['a refresh token', 'xoxe-TEST-1', false],
    ['anything else', 'hunter2', false],
    ['a user-looking token Slack says is a bot', TOKEN, true],
    ['a token Slack refuses', TOKEN, true],
  ])('refuses %s and stores nothing', async (what, answer, callsSlack) => {
    if (what === 'a user-looking token Slack says is a bot')
      slack = fakeSlack({
        'auth.test': () => ({ ok: true, team: WORKSPACE, user_id: ME, bot_id: 'B0BOT00001' }),
      });
    if (what === 'a token Slack refuses')
      // Slack's text is never shown, only an error code that looks like one.
      slack = fakeSlack({ 'auth.test': () => ({ ok: false, error: `bad ${TOKEN} <x>` }) });
    const r = await cli(['slack', 'connect'], { answer });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/Slack/);
    expect(r.stderr).not.toContain(answer);
    expect(keychain.value).toBeNull();
    expect(slack.calls.length > 0).toBe(callsSlack);
  });
});

describe('cockpit slack disconnect', () => {
  it('revokes the token at Slack and removes the Keychain item', async () => {
    connected();
    const r = await cli(['slack', 'disconnect']);
    expect(r.code).toBe(0);
    expect(slack.calls.map((c) => [c.method, c.auth])).toEqual([
      ['auth.revoke', `Bearer ${TOKEN}`],
    ]);
    expect(keychain.value).toBeNull();
  });

  it.each([
    ['Slack refuses to revoke', () => ({ ok: false, error: 'invalid_auth' }), true],
    ['Slack does not say it revoked', () => ({ ok: true }), true],
    ['the Keychain item cannot be read', () => ({ ok: true, revoked: true }), false],
  ])(
    'removes the Keychain item and does not claim a revoke when %s',
    async (_what, answer, readable) => {
      connected();
      if (!readable) keychain.value = 'not what cockpit wrote';
      slack = fakeSlack({ 'auth.revoke': answer });
      const r = await cli(['slack', 'disconnect']);
      expect(r.code).toBe(0);
      expect(r.stdout).not.toMatch(/^Slack revoked the token/m);
      expect(r.stdout).toContain('api.slack.com/apps');
      expect(keychain.value).toBeNull();
    },
  );
});

describe('cockpit slack search and users', () => {
  it('search sends the query to Slack as it is, newest first, and passes each message through', async () => {
    connected();
    const query = 'from:<@U0OTHER002> in:#invented "quoted words" $(touch x); after:2026-11-01';
    const r = await cli(['slack', 'search', query, '--limit', '5', '--json']);
    expect(r.code).toBe(0);
    expect(slack.calls).toHaveLength(1);
    const c = slack.calls[0];
    expect(c?.method).toBe('search.messages');
    expect(c?.auth).toBe(`Bearer ${TOKEN}`);
    expect(Object.fromEntries(c?.params ?? [])).toEqual({
      query,
      count: '5',
      sort: 'timestamp',
      sort_dir: 'desc',
      highlight: 'false',
    });
    const j = r.json();
    expect(j).toMatchObject({ version: 3, ok: true, total: 57 });
    expect(j.messages[0]).toEqual({
      channel: { id: 'C0PUBLIC01', name: 'invented-channel' },
      author: { id: OTHER, name: 'invented.person' },
      at: new Date(Number(ts(1)) * 1000).toISOString(),
      ts: ts(1),
      permalink: `https://example.slack.com/archives/C0PUBLIC01/p${ts(1).replace('.', '')}`,
      threadTs: null,
      // Other people's words, as data: control and invisible format characters gone, lines kept.
      text: 'Line one[31m\nline two',
      textCut: false,
    });
    expect(j.messages[1].threadTs).toBe(ts(30));
    expect(j.messages[2]).toMatchObject({ author: { id: null }, permalink: null });
    // Passed through only: no store was even opened.
    expect(existsSync(db)).toBe(false);
  });

  it('users lists every member, a page every 3 seconds, with an email only when Slack gives one', async () => {
    connected();
    const r = await cli(['slack', 'users', '--json']);
    expect(r.code).toBe(0);
    expect(slack.calls.map((c) => [c.method, c.params.get('cursor')])).toEqual([
      ['users.list', null],
      ['users.list', 'dXNlcjpVMEc5V0ZYTlo='],
    ]);
    expect(slept).toEqual([3000]);
    const j = r.json();
    expect(j.complete).toBe(true);
    expect(j.users).toEqual([
      {
        id: 'U0MEMBER01',
        name: 'person1',
        realName: 'Invented Person 1',
        displayName: 'ip1',
        title: 'Engineer',
        deleted: false,
        bot: false,
        email: null,
      },
      expect.objectContaining({ id: 'U0MEMBER02', deleted: true }),
      expect.objectContaining({ id: 'USLACKBOT', bot: true }),
      expect.objectContaining({ id: 'U0MEMBER03', email: 'p3@example.com' }),
    ]);
    expect(existsSync(db)).toBe(false);
  });

  it.each([
    ['search', ['slack', 'search', 'words'], 'search.messages', 1],
    ['users', ['slack', 'users'], 'users.list', 2],
  ])(
    '%s stops at a rate-limit answer with a clear error, and retries nothing',
    async (_what, args, method, calls) => {
      connected();
      if (method === 'search.messages') slack.rateLimit(method, '30');
      else
        slack = fakeSlack({
          'users.list': (p) =>
            p.get('cursor')
              ? { ok: false, error: 'ratelimited' }
              : { ok: true, members: [member(1)], response_metadata: { next_cursor: 'next' } },
        });
      const r = await cli([...args, '--json']);
      expect(r.code).toBe(1);
      const j = r.json();
      expect(j.ok).toBe(false);
      expect(j.error.code).toBe('failed');
      expect(j.error.message).toMatch(new RegExp(`Slack rate-limited ${method}`));
      // No partial answer: the error is all that is printed.
      expect(j.users).toBeUndefined();
      expect(slack.calls).toHaveLength(calls);
    },
  );

  it.each([
    [['slack', 'search', '  ']],
    [['slack', 'search', 'words', '--limit', '0']],
    [['slack', 'search', 'words', '--limit', '101']],
    [['slack', 'search', 'words', '--limit', '5x']],
  ])('refuses bad usage before calling Slack: %j', async (args) => {
    connected();
    const r = await cli([...args, '--json']);
    expect(r.code).toBe(2);
    expect(r.json().error.code).toBe('usage');
    expect(slack.calls).toEqual([]);
  });

  it('refuses to call any method that is not a read', async () => {
    const deps = { fetch: slack.fetch };
    for (const method of [
      'chat.postMessage',
      'conversations.mark',
      'conversations.join',
      'reactions.add',
    ])
      await expect(call(deps, TOKEN, method as never)).rejects.toThrow(/does not call/);
    expect(slack.calls).toEqual([]);
  });

  it('says to connect when there is no token', async () => {
    const r = await cli(['slack', 'search', 'words', '--json']);
    expect(r.code).toBe(1);
    expect(r.json().error.message).toMatch(/cockpit slack connect/);
    expect(slack.calls).toEqual([]);
  });
});
