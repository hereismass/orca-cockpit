import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { expect } from 'vitest';
import type { RunResult } from '../src/lib/exec.js';
import type { Json } from '../src/lib/json.js';
import {
  answerLookups,
  type FakePr,
  fakeRunner,
  fixture,
  isLookup,
  isNotifications,
  ok,
} from './helpers.js';

/**
 * An invented Mac for the workspace tests: Orca's `worktree ps` (test/fixtures/orca-ps-cleanup.json),
 * GitHub's answers about each workspace's pull request, the little local git the lookups use,
 * and `orca worktree rm`. Nothing here runs a real command.
 */

export type Ps = { result: { worktrees: Json[] } };

/** An invented commit id, the same for the same name. */
export const sha = (name: string) => createHash('sha1').update(name).digest('hex');

export const EMPTY_SEARCH = {
  data: {
    viewer: { login: 'octo-dev' },
    review: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
    authored: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
    reviewed: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
  },
};

/**
 * An invented pull request node in the shape GitHub returns for the lookups. Its last head
 * commit is `sha(head)`, which is also what the fake folder of that branch has checked out.
 */
export function pr(
  repo: string,
  number: number,
  state: 'OPEN' | 'MERGED' | 'CLOSED',
  head: string,
  extra: Json = {},
): Json {
  return {
    number,
    title: `Example change ${number}`,
    url: `https://github.com/${repo}/pull/${number}`,
    state,
    isDraft: false,
    createdAt: '2026-11-20T09:00:00Z',
    updatedAt: '2026-11-24T10:00:00Z',
    mergedAt: state === 'MERGED' ? '2026-11-24T10:00:00Z' : null,
    closedAt: state === 'OPEN' ? null : '2026-11-24T10:00:00Z',
    headRefName: head,
    headRefOid: sha(head),
    baseRefName: 'main',
    repository: { nameWithOwner: repo },
    headRepository: { nameWithOwner: repo },
    author: { login: 'octo-dev' },
    viewerDidAuthor: true,
    ...extra,
  };
}

export const PRS: Record<string, FakePr> = {
  'acme/widgets#41': pr('acme/widgets', 41, 'MERGED', 'example/shipped'),
  'acme/widgets#43': pr('acme/widgets', 43, 'OPEN', 'example/in-review'),
  'acme/widgets#44': pr('acme/widgets', 44, 'MERGED', 'example/busy'),
  'acme/widgets#45': pr('acme/widgets', 45, 'MERGED', 'example/unread'),
  'secret-org/app#7': 'refused',
  // acme/widgets#9 is absent: GitHub answers NOT_FOUND.
};
export const BRANCHES: Record<string, Json[]> = {
  // Closed without merging, and a fork's pull request from a branch of the same name.
  'acme/widgets@example/abandoned': [
    pr('acme/widgets', 50, 'OPEN', 'example/abandoned', {
      headRepository: { nameWithOwner: 'someone/widgets' },
    }),
    pr('acme/widgets', 42, 'CLOSED', 'example/abandoned'),
  ],
  'acme/widgets@example/spike': [],
};
export const COMMITS: Record<string, Json[]> = {
  // review-a sits at #47's last head commit; GitHub also lists another PR containing it.
  [`acme/widgets@${sha('example/review-a')}`]: [
    pr('acme/widgets', 47, 'MERGED', 'example/review-a'),
    pr('acme/widgets', 48, 'OPEN', 'example/stacked-on-a'),
  ],
  // review-b's commit is in two pull requests, neither at that head: ambiguous.
  [`acme/widgets@${sha('example/review-b')}`]: [
    pr('acme/widgets', 51, 'MERGED', 'example/one'),
    pr('acme/widgets', 52, 'CLOSED', 'example/two'),
  ],
};

/** A workspace folder as fake git sees it. */
export interface Folder {
  /** The commit checked out; by default `sha('example/<name>')`. */
  head?: string;
  /** The branch checked out (only the Review tests read it); null when detached. */
  branch?: string | null;
  /** The `origin` remote, `owner/name` on github.com (default `acme/widgets`). */
  remote?: string;
  /** git fails like this (exit 128). */
  fail?: string;
}

/**
 * Local git as the workspace lookups use it under /Users/example: `git remote get-url origin`,
 * and `git rev-parse --verify --quiet HEAD` for a detached HEAD. Anything else is an error:
 * nothing reads a workspace's folder for clean-up any more.
 */
export function fakeGit(args: string[], folders: Record<string, Folder>): RunResult {
  const at = args.indexOf('-C');
  const path = args[at + 1] as string;
  const rest = args.slice(at + 2);
  expect(path.startsWith('/Users/example/')).toBe(true);
  expect(args[0]).toBe('--no-optional-locks');
  const name = basename(path);
  const f = folders[name] ?? {};
  if (f.fail) return { stdout: '', stderr: f.fail, code: 128 };
  if (rest[0] === 'remote') {
    expect(rest).toEqual(['remote', 'get-url', 'origin']);
    return { stdout: `git@github.com:${f.remote ?? 'acme/widgets'}.git\n`, stderr: '', code: 0 };
  }
  if (rest[0] === 'rev-parse') {
    expect(rest).toEqual(['rev-parse', '--verify', '--quiet', 'HEAD']);
    return { stdout: `${f.head ?? sha(`example/${name}`)}\n`, stderr: '', code: 0 };
  }
  throw new Error(`unexpected git ${rest.join(' ')}`);
}

/** `locked` is a clone of a repository in an organisation that may refuse access. */
export const FOLDERS: Record<string, Folder> = { locked: { remote: 'secret-org/app' } };

export interface World {
  ps?: unknown;
  prs?: Record<string, FakePr>;
  branches?: Record<string, Json[]>;
  commits?: Record<string, Json[]>;
  folders?: Record<string, Folder>;
}

/** One runner for Orca, GitHub and local git, as on the Mac. */
export function world(w: World = {}) {
  return fakeRunner((command, args) => {
    if (command === 'git') return fakeGit(args, { ...FOLDERS, ...w.folders });
    if (command === 'orca') {
      expect(args.slice(0, 2)).toEqual(['worktree', 'ps']);
      return ok(w.ps ?? fixture('orca-ps-cleanup.json'));
    }
    if (command !== 'gh') throw new Error(`unexpected command ${command}`);
    if (isNotifications(args)) return ok([]);
    if (!isLookup(args)) return ok(EMPTY_SEARCH);
    return answerLookups(
      args,
      w.prs ?? PRS,
      w.branches ?? BRANCHES,
      (w.commits ?? COMMITS) as Record<string, Record<string, unknown>[]>,
    );
  });
}

/**
 * A Mac whose state tests can change between two requests: Orca's list, the folders, and how
 * `orca worktree rm` answers. By default `rm` removes exactly the workspace whose Orca id it is
 * given (`--worktree id:<worktreeId>`), refuses any other selector, and refuses one listed in
 * `dirty` unless `--force`, as git does. Every `rm` is recorded.
 */
export interface Mac {
  run: ReturnType<typeof fakeRunner>;
  ps: Ps;
  folders: Record<string, Folder>;
  removals: string[][];
  /** How `orca worktree rm` answers; it may throw (a timeout, a missing command). */
  rm: (args: string[]) => RunResult | Promise<RunResult>;
  /** Set to make `orca worktree ps` fail (Orca not running). */
  psFails: boolean;
  /** Workspaces (by display name) with uncommitted or untracked changes. */
  dirty: Set<string>;
}

/** `orca worktree rm` as the fake answers it by default: removes exactly the workspace named. */
export function removeFromPs(m: Mac, args: string[]): RunResult {
  const selector = args[args.indexOf('--worktree') + 1] ?? '';
  const list = m.ps.result.worktrees;
  const i = list.findIndex((w) => `id:${w.worktreeId}` === selector);
  const refuse = (code: string, message: string): RunResult => ({
    stdout: JSON.stringify({ ok: false, error: { code, message } }),
    stderr: '',
    code: 1,
  });
  if (i < 0) return refuse('not_found', 'no match');
  const w = list[i] as Json;
  if (m.dirty.has(String(w.displayName)) && !args.includes('--force')) {
    return refuse(
      'runtime_error',
      `fatal: '${String(w.path)}' contains modified or untracked files, use --force to delete it`,
    );
  }
  list.splice(i, 1);
  return ok({ ok: true, result: { removed: true } });
}

export function mac(): Mac {
  const m: Mac = {
    run: fakeRunner(() => ok({})),
    ps: structuredClone(fixture<Ps>('orca-ps-cleanup.json')),
    folders: { ...FOLDERS },
    removals: [],
    psFails: false,
    dirty: new Set(),
    rm: (args) => removeFromPs(m, args),
  };
  m.run = fakeRunner((command, args) => {
    if (command === 'git') return fakeGit(args, m.folders);
    if (command === 'orca') {
      if (args[0] === 'worktree' && args[1] === 'ps') {
        if (m.psFails) {
          return {
            stdout: JSON.stringify({ ok: false, error: { message: 'Orca is not running' } }),
            stderr: '',
            code: 1,
          };
        }
        return ok(m.ps);
      }
      if (args[0] === 'worktree' && args[1] === 'rm') {
        m.removals.push(args);
        return m.rm(args);
      }
      throw new Error(`unexpected orca ${args.join(' ')}`);
    }
    if (command !== 'gh') throw new Error(`unexpected command ${command}`);
    if (isNotifications(args)) return ok([]);
    if (!isLookup(args)) return ok(EMPTY_SEARCH);
    return answerLookups(args, PRS, BRANCHES, COMMITS as Record<string, Record<string, unknown>[]>);
  });
  return m;
}
