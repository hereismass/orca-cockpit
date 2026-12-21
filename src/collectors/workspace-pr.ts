import { type Json, num, obj, str } from '../lib/json.js';
import { repoOfPrUrl } from '../review-rule.js';
import type { ItemRow } from '../store/rows.js';

/**
 * The real state on GitHub of the pull request each Orca workspace points to.
 *
 * Orca's own `linkedPr.state` cannot be trusted for this: it has reported `open` for a pull
 * request merged hours before, and may drop the link once a pull request is merged. So
 * `github-prs` looks up what each workspace points to (its linked pull request when its head is
 * the workspace's branch, else the pull requests of that branch, or of the commit of a detached
 * HEAD) and stores it as a `workspace_pr` item per workspace. `orca-workspaces` then copies the
 * answer that is about what the workspace points to now onto the workspace, as `data.pr`, so a
 * reader needs no join.
 */

export const GITHUB_SOURCE = 'github-prs';
export const ORCA_SOURCE = 'orca-workspaces';
export const KIND_WORKSPACE_PR = 'workspace_pr';
const WORKSPACE_PREFIX = `${ORCA_SOURCE}:workspace:`;

/** The `workspace_pr` item for an Orca workspace item: same external id, other source. */
export function workspacePrId(workspaceItemId: string): string {
  const key = workspaceItemId.startsWith(WORKSPACE_PREFIX)
    ? workspaceItemId.slice(WORKSPACE_PREFIX.length)
    : workspaceItemId;
  return `${GITHUB_SOURCE}:${KIND_WORKSPACE_PR}:${key}`;
}

/** What to ask GitHub about a workspace, or why there is nothing to ask. */
export type Target =
  /**
   * A branch: the pull request Orca links when its head is this branch, else the pull
   * requests whose head is this branch.
   */
  | { by: 'branch'; branch: string; linked: { number: number; repo: string | null } | null }
  /**
   * No branch (a reviewer's workspace on a detached HEAD): the pull requests that contain the
   * commit checked out, which `github-prs` reads with git when it asks.
   */
  | { by: 'commit' }
  | { by: 'none'; reason: 'main_checkout' | 'default_branch' | 'not_git' };

export function targetOf(data: Record<string, unknown>): Target {
  if (data.isMain === true) return { by: 'none', reason: 'main_checkout' };
  const kind = str(data.workspaceKind);
  if (kind !== null && kind !== 'git') return { by: 'none', reason: 'not_git' };
  const branch = str(data.branch);
  if (branch) {
    // The default branch is never a pull request's head.
    if (branch === str(data.defaultBranch)) return { by: 'none', reason: 'default_branch' };
    const pr = obj(data.linkedPr);
    const number = num(pr?.number);
    return {
      by: 'branch',
      branch,
      linked: number === null ? null : { number, repo: repoOfPrUrl(pr?.url) },
    };
  }
  // A detached HEAD: a link Orca keeps is not checked against a commit; the commit is.
  return { by: 'commit' };
}

/** `owner/name` from a git remote URL on github.com (https, ssh or scp-like). */
export function repoOfRemote(url: string): string | null {
  const m =
    /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[^@/]+@)github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(
      url.trim(),
    );
  return m?.[1] && m[2] ? `${m[1]}/${m[2]}` : null;
}

/** A workspace's `data.pr`: GitHub's last answer about the pull request it points to. */
export interface WorkspacePr {
  repo: string | null;
  number: number | null;
  url: string | null;
  title: string | null;
  /** Its author's login; null for a deleted account, or before GitHub was asked again. */
  author: string | null;
  /** The owner authored it; null when not known yet. */
  mine: boolean | null;
  /** `open`, `merged` or `closed`, as GitHub says. */
  state: string | null;
  isDraft: boolean | null;
  mergedAt: string | null;
  closedAt: string | null;
  /** When GitHub was last asked (the `workspace_pr` item's `fetchedAt`). */
  checkedAt: string | null;
}

/**
 * The pull request a workspace points to now, as GitHub last answered; null when it has none,
 * GitHub could not tell, or GitHub has not been asked about what it points to now.
 */
export function prOf(
  workspaceItemId: string,
  data: Record<string, unknown>,
  githubRows: readonly ItemRow[],
): WorkspacePr | null {
  const row = matchingRow(workspaceItemId, data, githubRows);
  if (!row || (row.state !== 'open' && row.state !== 'merged' && row.state !== 'closed')) {
    return null;
  }
  const d = row.data as Json;
  if (num(d.number) === null) return null;
  return {
    repo: str(d.repo),
    number: num(d.number),
    url: row.url,
    title: row.title,
    author: str(d.author),
    mine: typeof d.mine === 'boolean' ? d.mine : null,
    state: row.state,
    isDraft: typeof d.isDraft === 'boolean' ? d.isDraft : null,
    mergedAt: str(d.mergedAt),
    closedAt: str(d.closedAt),
    checkedAt: row.fetchedAt,
  };
}

/** The stored `workspace_pr` row that answers for what the workspace points to now, if any. */
export function matchingRow(
  workspaceItemId: string,
  data: Record<string, unknown>,
  githubRows: readonly ItemRow[],
): ItemRow | null {
  const target = targetOf(data);
  if (target.by === 'none') return null;
  const id = workspacePrId(workspaceItemId);
  const row = githubRows.find((r) => r.id === id && r.goneAt === null);
  return row && answers(row, target) ? row : null;
}

function answers(row: ItemRow, target: Exclude<Target, { by: 'none' }>): boolean {
  const d = row.data as Json;
  // A detached HEAD: the lookup of the commit it had when GitHub was last asked.
  if (target.by === 'commit') return d.lookup === 'commit';
  if (d.lookup === 'commit') return false;
  // About this branch: a pull request whose head is this branch (also one found through a
  // link Orca has since dropped, as it may once a pull request is merged), or a lookup of
  // this branch that found none or could not tell.
  const head = str(d.headRef);
  if (head !== null ? head !== target.branch : d.branch !== target.branch) return false;
  // Found through a link Orca still shows: it must be that pull request.
  if (target.linked && d.lookup === 'linked') {
    const sameRepo =
      target.linked.repo === null ||
      (typeof d.repo === 'string' && d.repo.toLowerCase() === target.linked.repo.toLowerCase());
    return num(d.number) === target.linked.number && sameRepo;
  }
  return true;
}
