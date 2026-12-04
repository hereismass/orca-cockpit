import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { firstLine, messageOf, type Runner, type RunResult } from '../lib/exec.js';
import { GIT_TIMEOUT_MS, gitEnv } from '../lib/git.js';
import { str } from '../lib/json.js';
import type { JsonItem } from '../output.js';
import { scrub } from './scrub.js';
import { CockpitError } from './store.js';

/**
 * The pull request's local branch, before Review makes its workspace: a local branch of that
 * name that is only behind its remote (an earlier review, pushed to since) is moved forward,
 * fast-forward only, when no folder has it checked out or is rebasing it. One with commits of
 * its own is refused: Orca would make `<head>-2` instead, and cockpit never moves a branch in any
 * other way. git runs in the project's clone, without a shell, and never asks for a password.
 */

/** Fetching the pull request's branch before moving a local branch forward. */
const FETCH_TIMEOUT_MS = 60_000;
/** A full commit id. */
export const OID = /^[0-9a-f]{40}$/;

/** The Orca project a pull request's repository is, and the remote its clone fetches it from. */
export interface Project {
  id: string;
  path: string;
  remote: string;
}

/** What the branch's git commands need: the runner, the environment, the worker's log. */
export interface GitDeps {
  run: Runner;
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
}

/**
 * Makes sure Orca will check out the pull request's own branch at its head:
 * - no local branch of that name: nothing to do (Orca makes it from the remote);
 * - one that a folder has checked out: refused (git cannot check it out twice), naming the
 *   workspace when Orca lists it;
 * - one at the head: nothing to do (Orca checks it out);
 * - one only behind the pull request's branch (an earlier review, pushed to since): moved
 *   forward, fast-forward only, after fetching that branch as Orca would. Says from and to;
 * - one with commits of its own: refused, as they may be someone's work.
 * cockpit never moves a branch in any other way.
 */
export async function prepareLocalBranch(
  o: GitDeps,
  project: Project,
  headRef: string,
  headOid: string,
  live: Pick<JsonItem, 'title' | 'data'>[],
): Promise<{ from: string; to: string } | null> {
  const ref = `refs/heads/${headRef}`;
  const at = await revParse(o, project.path, ref);
  if (at === null) return null;
  const list = await git(o, project.path, ['worktree', 'list', '--porcelain']);
  if (list.code !== 0) throw gitError('could not list the project’s worktrees', list);
  const holder = list.stdout
    .split('\n\n')
    .map((block) => block.split('\n'))
    .find((lines) => lines.includes(`branch ${ref}`));
  if (holder) {
    const path = holder.find((l) => l.startsWith('worktree '))?.slice('worktree '.length);
    const ws = path ? live.find((w) => samePath(str(w.data.path), path)) : undefined;
    throw new CockpitError(
      'branch_checked_out',
      ws
        ? `the branch ${headRef} is checked out in the workspace ${ws.title}, which is not this pull request’s review workspace; review there, or free the branch`
        : `the branch ${headRef} is checked out in a folder Orca does not list; review it there, or free the branch`,
    );
  }
  // A rebase detaches its worktree, so `worktree list` does not name the branch: git keeps it
  // in the worktree's `rebase-merge/head-name` (or `rebase-apply/`) until the rebase ends.
  const rebasing = await rebasingIn(o, project.path, ref);
  if (rebasing !== undefined) {
    const ws = rebasing ? live.find((w) => samePath(str(w.data.path), rebasing)) : undefined;
    throw new CockpitError(
      'branch_checked_out',
      ws
        ? `the branch ${headRef} is being rebased in the workspace ${ws.title}; finish or abort the rebase there, then try again`
        : `the branch ${headRef} is being rebased in another folder; finish or abort the rebase there, then try again`,
    );
  }
  if (at === headOid) return null;
  // The pull request's branch as the remote has it now: the same fetch Orca makes.
  const tracking = `refs/remotes/${project.remote}/${headRef}`;
  const fetched = await git(
    o,
    project.path,
    ['fetch', '--no-tags', '--no-write-fetch-head', project.remote, `+${ref}:${tracking}`],
    FETCH_TIMEOUT_MS,
  );
  if (fetched.code !== 0) throw gitError('could not fetch the pull request’s branch', fetched);
  const to = await revParse(o, project.path, tracking);
  if (to === null) throw gitError('the pull request’s branch is not on the remote', fetched);
  if (to === at) return null;
  const behind = await git(o, project.path, ['merge-base', '--is-ancestor', at, to]);
  if (behind.code === 1) {
    throw new CockpitError(
      'stale_branch',
      `this Mac already has a branch ${headRef} in that project, with commits that are not on the pull request’s branch. cockpit does not move it, as they may be someone’s work: push them, or delete the branch (git branch -D ${headRef}), then try again`,
    );
  }
  if (behind.code !== 0) throw gitError('could not compare the branches', behind);
  // Fast-forward only: without `+`, git refuses anything else, and a branch checked out.
  const moved = await git(o, project.path, [
    'fetch',
    '--no-tags',
    '--no-write-fetch-head',
    '.',
    `${tracking}:${ref}`,
  ]);
  if (moved.code !== 0) throw gitError(`could not move ${headRef} forward`, moved);
  if ((await revParse(o, project.path, ref)) !== to) {
    throw new CockpitError('git_failed', `${headRef} did not move to the pull request’s head`);
  }
  o.log(`review: moved ${headRef} forward from ${at.slice(0, 7)} to ${to.slice(0, 7)}`);
  return { from: at, to };
}

/**
 * The folder of a worktree of this clone in the middle of a rebase of `ref` (null when its
 * folder is not known), or undefined when none is. Reads git's own files, read-only.
 */
async function rebasingIn(
  o: GitDeps,
  path: string,
  ref: string,
): Promise<string | null | undefined> {
  const common = await git(o, path, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const dir = common.code === 0 ? common.stdout.trim() : '';
  if (!dir.startsWith('/')) return undefined;
  const gitDirs: { gitDir: string; folder: () => string | null }[] = [
    { gitDir: dir, folder: () => (basename(dir) === '.git' ? dirname(dir) : null) },
  ];
  let names: string[] = [];
  try {
    names = readdirSync(join(dir, 'worktrees'));
  } catch {
    names = [];
  }
  for (const name of names) {
    const gitDir = join(dir, 'worktrees', name);
    gitDirs.push({
      gitDir,
      folder: () => {
        try {
          // `gitdir` holds the path of the worktree's `.git` file.
          return dirname(readFileSync(join(gitDir, 'gitdir'), 'utf8').trim());
        } catch {
          return null;
        }
      },
    });
  }
  for (const { gitDir, folder } of gitDirs) {
    for (const kind of ['rebase-merge', 'rebase-apply']) {
      try {
        if (readFileSync(join(gitDir, kind, 'head-name'), 'utf8').trim() === ref) return folder();
      } catch {
        // no rebase of this kind here
      }
    }
  }
  return undefined;
}

/** The commit a ref names, or null when there is no such ref. */
async function revParse(o: GitDeps, path: string, ref: string): Promise<string | null> {
  const out = await git(o, path, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (out.code === 1 || (out.code === 0 && out.stdout.trim() === '')) return null;
  if (out.code !== 0) throw gitError('could not read the project’s branches', out);
  const oid = out.stdout.trim();
  if (!OID.test(oid)) throw new CockpitError('git_failed', 'git gave no commit id');
  return oid;
}

function gitError(what: string, out: RunResult): CockpitError {
  return new CockpitError(
    'git_failed',
    scrub(`${what}: ${firstLine(out.stderr || out.stdout || `exit ${out.code}`)}`, undefined),
  );
}

async function git(
  o: GitDeps,
  path: string,
  args: string[],
  timeoutMs = GIT_TIMEOUT_MS,
): Promise<RunResult> {
  try {
    return await o.run('git', ['--no-optional-locks', '-C', path, ...args], {
      timeoutMs,
      // Never a password prompt: under launchd nobody could answer it.
      env: { ...gitEnv(o.env), GIT_TERMINAL_PROMPT: '0' },
    });
  } catch (err) {
    throw new CockpitError('git_failed', scrub(`git failed: ${messageOf(err)}`, undefined));
  }
}

function samePath(a: string | null, b: string): boolean {
  if (a === null) return false;
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return p.replace(/\/+$/, '');
    }
  };
  return a === b || real(a) === real(b);
}
