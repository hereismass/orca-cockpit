import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import type { Runner, RunOptions, RunResult } from '../src/lib/exec.js';
import type { Store } from '../src/store/db.js';
import { ITEM_COLUMNS, itemRow, type SqlItem } from '../src/store/rows.js';
import type { TodoistIo } from '../src/todoist/commands.js';

export function storedItems(store: Store) {
  return store.sqlite.prepare<[], SqlItem>(`SELECT ${ITEM_COLUMNS} FROM items`).all().map(itemRow);
}

export function fixture<T = unknown>(name: string): T {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')) as T;
}

/**
 * Todoist as the tests give it by default: not connected, so no test ever reaches the real
 * Keychain (a full sync always asks it) or Todoist.
 */
export const NO_TODOIST: Partial<TodoistIo> = {
  keychain: {
    read: async () => null,
    exists: async () => false,
    write: async () => {
      throw new Error('tests never write the Keychain');
    },
    remove: async () => false,
  },
  fetch: async () => {
    throw new Error('tests never reach Todoist');
  },
};

/** A fresh store path in a temp dir; never the real store. */
export function tempStore(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'cockpit-test-'));
  return {
    path: join(dir, 'cockpit.db'),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export type Handler = (command: string, args: string[]) => RunResult | Promise<RunResult>;

/** A runner that never spawns anything; records calls and answers through `handler`. */
export function fakeRunner(
  handler: Handler,
): Runner & { calls: { command: string; args: string[]; opts?: RunOptions }[] } {
  const calls: { command: string; args: string[]; opts?: RunOptions }[] = [];
  const run = (async (command: string, args: string[], opts?: RunOptions) => {
    calls.push({ command, args, ...(opts ? { opts } : {}) });
    return handler(command, args);
  }) as Runner & { calls: typeof calls };
  run.calls = calls;
  return run;
}

/**
 * Moves a faked `setTimeout` (`vi.useFakeTimers({ toFake: ['setTimeout'] })`) on, `stepMs` at a
 * time, until the action settles. A launch writes its prompt file with real I/O between the
 * looks, so one jump of the clock would come before the looks are scheduled.
 */
export async function settle<T>(action: Promise<T>, stepMs: number): Promise<T> {
  let done = false;
  action.then(
    () => (done = true),
    () => (done = true),
  );
  while (!done) {
    await vi.advanceTimersByTimeAsync(stepMs);
    await new Promise((r) => setImmediate(r));
  }
  return action;
}

export function ok(body: unknown): RunResult {
  return { stdout: JSON.stringify(body), stderr: '', code: 0 };
}

/** Answers `gh` with `gh` and `orca` with `orca`; anything else fails the test. */
export function sourcesRunner(sources: {
  gh?: (args: string[]) => RunResult;
  orca?: () => RunResult;
}) {
  return fakeRunner((command, args) => {
    if (command === 'gh' && sources.gh) return sources.gh(args);
    if (command.endsWith('orca') && sources.orca) return sources.orca();
    throw new Error(`unexpected command in test: ${command}`);
  });
}

export function clone<T>(v: T): T {
  return structuredClone(v);
}

/** The `-f/-F name=value` pairs of a `gh api graphql` call, `query` included. */
export function graphqlVars(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] !== '-f' && args[i] !== '-F') continue;
    const pair = args[i + 1] as string;
    const eq = pair.indexOf('=');
    out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

export const SAML_MESSAGE =
  'Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.';

/** A pull request as the fake GitHub knows it: a node, refused (SAML), or absent. */
export type FakePr = Record<string, unknown> | 'refused';

/**
 * Answers the by-number and by-branch pull request lookups (`fragment lpr` queries) the way
 * GitHub does: one alias per target, with an error naming the alias for a refused or missing
 * one. `prs` is keyed `owner/name#number`, `branches` `owner/name@branch`.
 */
export function answerLookups(
  args: string[],
  prs: Record<string, FakePr>,
  branches: Record<string, Record<string, unknown>[] | 'refused'> = {},
  commits: Record<string, Record<string, unknown>[]> = {},
): RunResult {
  const v = graphqlVars(args);
  const data: Record<string, unknown> = {};
  const errors: unknown[] = [];
  for (let i = 0; `o${i}` in v; i++) {
    const repo = `${v[`o${i}`]}/${v[`n${i}`]}`;
    const alias = `a${i}`;
    const refused = () => {
      data[alias] = null;
      errors.push({
        type: 'FORBIDDEN',
        path: [alias],
        extensions: { saml_failure: true },
        message: SAML_MESSAGE,
      });
    };
    if (`p${i}` in v) {
      const pr = prs[`${repo}#${v[`p${i}`]}`];
      if (pr === 'refused') refused();
      else if (pr) data[alias] = { pullRequest: pr };
      else {
        data[alias] = { pullRequest: null };
        errors.push({
          type: 'NOT_FOUND',
          path: [alias, 'pullRequest'],
          message: `Could not resolve to a PullRequest with the number of ${v[`p${i}`]}.`,
        });
      }
    } else if (`c${i}` in v) {
      // A commit GitHub does not have is null, with no error.
      const list = commits[`${repo}@${v[`c${i}`]}`];
      data[alias] = { object: list ? { associatedPullRequests: { nodes: list } } : null };
    } else {
      const list = branches[`${repo}@${v[`b${i}`]}`] ?? [];
      if (list === 'refused') refused();
      else data[alias] = { pullRequests: { nodes: list } };
    }
  }
  return {
    stdout: JSON.stringify(errors.length ? { data, errors } : { data }),
    stderr: '',
    code: errors.length ? 1 : 0,
  };
}

export function isLookup(args: string[]): boolean {
  return (graphqlVars(args).query ?? '').includes('fragment lpr');
}

/** `gh api notifications?...`: the unread notifications' pages, which the mentions are read from. */
export function isNotifications(args: string[]): boolean {
  return args[0] === 'api' && (args[1] ?? '').startsWith('notifications');
}

/**
 * GitHub for github-prs, holding `body` (the `github-search.json` shape, with its `errors`): a
 * search gets its own list and that list's errors; a lookup by number gets the pull request from
 * the body's nodes, or from `prs` first.
 */
export function answerSearch(
  args: string[],
  body: unknown,
  prs: Record<string, FakePr> = {},
): RunResult {
  const b = body as {
    data?: Record<string, { nodes?: unknown[] } | undefined>;
    errors?: unknown[];
  };
  const lists = b.data ?? {};
  // No unread notification: no mention.
  if (isNotifications(args)) return ok([]);
  if (isLookup(args)) {
    const known: Record<string, FakePr> = {};
    const all = ['review', 'authored', 'reviewed'].flatMap((k) => lists[k]?.nodes ?? []);
    for (const n of all) {
      const pr = n as { number?: number; repository?: { nameWithOwner?: string } } | null;
      if (pr?.repository?.nameWithOwner) known[`${pr.repository.nameWithOwner}#${pr.number}`] = pr;
    }
    return answerLookups(args, { ...known, ...prs });
  }
  const query = graphqlVars(args).query ?? '';
  const key = ['review', 'authored', 'reviewed'].find((k) => query.includes(`${k}: search`)) ?? '';
  const errors = (b.errors ?? []).filter((e) => (e as { path?: unknown[] }).path?.[0] === key);
  const data = { viewer: lists.viewer, [key]: lists[key] };
  return {
    stdout: JSON.stringify(errors.length ? { data, errors } : { data }),
    stderr: '',
    code: errors.length ? 1 : 0,
  };
}
