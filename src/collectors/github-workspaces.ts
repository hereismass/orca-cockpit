import { GIT_TIMEOUT_MS, gitEnv, mapLimited } from '../lib/git.js';
import { bool, type Json, lower, num, obj, str } from '../lib/json.js';
import { toIso } from '../lib/time.js';
import type { ItemRow } from '../store/rows.js';
import { lookupPrs, type PrLookup, type PrTarget, type Refusal } from './github-api.js';
import type { CollectorContext, ItemInput } from './types.js';
import {
  KIND_WORKSPACE_PR,
  ORCA_SOURCE,
  repoOfRemote,
  type Target,
  targetOf,
  workspacePrId,
} from './workspace-pr.js';

/**
 * The `workspace_pr` items: for each Orca workspace, the real state on GitHub of the pull
 * request it is linked to when that pull request's head is the workspace's branch, else of the
 * pull requests whose head is its branch, or, with a detached HEAD (a reviewer's workspace), of
 * the pull request that contains its commit.
 * Every workspace is looked up in one GraphQL call (one per 20 lookups), not one call each,
 * along with the pull requests of `also` (the tickets' linked ones, `github-linked.ts`).
 * A main checkout, or a workspace on its default branch, is not asked about: its item holds only
 * its `origin` repository, read with git, so that My work can group it with its repository.
 */

const FIELDS =
  'number title url state isDraft createdAt updatedAt mergedAt closedAt headRefName headRefOid baseRefName repository { nameWithOwner } headRepository { nameWithOwner } author { login } viewerDidAuthor';

type Lookup = 'linked' | 'branch' | 'commit' | 'none';

export interface WorkspaceLookups {
  items: ItemInput[];
  /** `workspace_pr` ids GitHub refused to answer for: their rows stay as they were. */
  refused: Map<string, Refusal>;
  /** GitHub's answers for `also`, in order. */
  also: PrLookup[];
}

/** Workspace rows (of `orca-workspaces`) still at their source. */
export function liveWorkspaces(ctx: CollectorContext): ItemRow[] {
  return ctx.items(ORCA_SOURCE).filter((r) => r.kind === 'workspace' && r.goneAt === null);
}

interface Plan {
  ws: ItemRow;
  target: Exclude<Target, { by: 'none' }>;
  /** With a detached HEAD, the commit checked out, read with git; else null. */
  oid: string | null;
  /** The repository of the workspace's `origin` remote, when it is on GitHub and readable. */
  origin: string | null;
  /** Indexes into the lookups: the linked pull request by number, and the branch or commit. */
  byNumber: number | null;
  main: number | null;
  /** Where the branch or commit was looked up. */
  repo: string | null;
}

export async function lookupWorkspaces(
  ctx: CollectorContext,
  workspaces: readonly ItemRow[],
  also: readonly PrTarget[] = [],
): Promise<WorkspaceLookups> {
  const items: ItemInput[] = [];
  const refused = new Map<string, Refusal>();
  const remotes = new Map<string, Promise<string | null>>();
  const lookups: PrTarget[] = [];
  const add = (repo: string, t: Omit<PrTarget, 'owner' | 'name'>): number => {
    const [owner = '', name = ''] = repo.split('/');
    lookups.push({ owner, name, ...t });
    return lookups.length - 1;
  };

  const toLookUp = workspaces.flatMap((ws) => {
    const target = targetOf(ws.data);
    return target.by === 'none' ? [] : [{ ws, target }];
  });
  const originOnly = workspaces.filter((ws) => {
    const target = targetOf(ws.data);
    return target.by === 'none' && target.reason !== 'not_git';
  });
  const [origins, heads, onlyOrigins] = await Promise.all([
    mapLimited(toLookUp, (c) => remoteRepo(ctx, c.ws, remotes)),
    mapLimited(toLookUp, (c) =>
      c.target.by === 'commit' ? headOf(ctx, c.ws) : Promise.resolve(null),
    ),
    mapLimited(originOnly, (ws) => remoteRepo(ctx, ws, remotes)),
  ]);
  originOnly.forEach((ws, i) => {
    const origin = onlyOrigins[i];
    if (origin) items.push(originItem(ws, origin));
  });
  const plans: Plan[] = toLookUp.map(({ ws, target }, i) => {
    const origin = origins[i] ?? null;
    if (target.by === 'commit') {
      // A detached HEAD: only the commit is looked up, in the origin repository.
      const oid = heads[i] ?? null;
      return {
        ws,
        target,
        oid,
        origin,
        byNumber: null,
        main: origin && oid ? add(origin, { commit: oid }) : null,
        repo: origin,
      };
    }
    // A linked pull request is looked up by number, and the branch by name in the same call:
    // the link is used only if that pull request's head is this branch.
    const numberRepo = target.linked?.repo ?? origin;
    const repo = origin ?? target.linked?.repo ?? null;
    return {
      ws,
      target,
      oid: null,
      origin,
      byNumber:
        target.linked && numberRepo ? add(numberRepo, { number: target.linked.number }) : null,
      main: repo ? add(repo, { branch: target.branch }) : null,
      repo,
    };
  });

  const first = lookups.length;
  lookups.push(...also);
  const answers = await lookupPrs(ctx, lookups, FIELDS);
  for (const p of plans) {
    // The workspace's own repository, whatever the answer: Add ticket matches it to a board.
    const push = (i: ItemInput) => items.push({ ...i, data: { ...i.data, origin: p.origin } });
    const linked = p.target.by === 'branch' ? p.target.linked : null;
    if (p.main === null || p.repo === null) {
      push(unknownItem(p, linked?.number ?? null));
      continue;
    }
    const byNumber = p.byNumber === null ? undefined : answers[p.byNumber];
    if (byNumber?.status === 'refused') {
      refused.set(workspacePrId(p.ws.id), byNumber.refusal);
      continue;
    }
    if (p.target.by === 'branch' && byNumber?.status === 'found') {
      const node = byNumber.nodes[0];
      if (node && headIsBranch(node, p.target.branch, p.origin)) {
        push(prItem(p.ws, 'linked', node, null));
        continue;
      }
    }
    const answer = answers[p.main];
    if (!answer || answer.status === 'not_found') {
      push(unknownItem(p, linked?.number ?? null, p.repo, 'pr_not_found'));
    } else if (answer.status === 'refused') {
      refused.set(workspacePrId(p.ws.id), answer.refusal);
    } else if (p.target.by === 'commit') {
      const picked = pickForCommit(answer.nodes, p.repo, p.oid ?? '');
      push(
        typeof picked === 'string'
          ? unknownItem(p, null, p.repo, picked)
          : prItem(p.ws, 'commit', picked, p.oid),
      );
    } else {
      const node = pickForBranch(answer.nodes, p.repo, p.target.branch);
      push(node ? prItem(p.ws, 'branch', node, null) : noPrItem(p.ws, p.repo));
    }
  }
  return { items, refused, also: answers.slice(first) };
}

/**
 * A linked pull request counts only if its head is the workspace's branch, pushed from the
 * workspace's own repository when that is known: Orca's link can be stale (the workspace
 * switched branch), point to another repository, or, with no URL, have a number looked up in
 * a fork.
 */
function headIsBranch(pr: Json, branch: string, origin: string | null): boolean {
  if (str(pr.headRefName) !== branch) return false;
  if (origin === null) return true;
  return str(obj(pr.headRepository)?.nameWithOwner)?.toLowerCase() === origin.toLowerCase();
}

/**
 * Of the pull requests whose head is `branch`, those from this repository (not a fork with a
 * branch of the same name): an open one if there is one, else the newest.
 */
function pickForBranch(nodes: Json[], repo: string, branch: string): Json | null {
  const mine = nodes.filter(
    (n) =>
      str(n.headRefName) === branch &&
      str(obj(n.headRepository)?.nameWithOwner)?.toLowerCase() === repo.toLowerCase(),
  );
  return mine.find((n) => lower(n.state) === 'open') ?? mine[0] ?? null;
}

/**
 * The pull request a detached HEAD belongs to, only when GitHub's answer is unambiguous: the
 * one whose last head commit it is, or else the only one GitHub associates with the commit
 * in this repository. Otherwise why not, as an `unknown` reason. GitHub associates a commit
 * with the merged pull request that brought it in and with open ones that contain it, not
 * with one closed without merging: such a workspace stays unknown.
 */
function pickForCommit(nodes: Json[], repo: string, oid: string): Json | string {
  const here = nodes.filter(
    (n) => str(obj(n.repository)?.nameWithOwner)?.toLowerCase() === repo.toLowerCase(),
  );
  const atHead = here.filter((n) => str(n.headRefOid) === oid);
  if (atHead.length === 1) return atHead[0] as Json;
  if (atHead.length === 0 && here.length === 1) return here[0] as Json;
  return here.length === 0 ? 'no_pr_for_commit' : 'ambiguous_commit';
}

/** The workspace's GitHub repository from its `origin` remote, for workspaces on this Mac. */
async function remoteRepo(
  ctx: CollectorContext,
  ws: ItemRow,
  cache: Map<string, Promise<string | null>>,
): Promise<string | null> {
  const path = str(ws.data.path);
  const host = str(ws.data.hostId);
  if (!path || (host !== null && host !== 'local')) return null;
  const key = str(ws.data.repoId) ?? path;
  let found = cache.get(key);
  if (!found) {
    found = ctx
      .run('git', ['--no-optional-locks', '-C', path, 'remote', 'get-url', 'origin'], {
        timeoutMs: GIT_TIMEOUT_MS,
        env: gitEnv(ctx.env),
      })
      .then((r) => (r.code === 0 ? repoOfRemote(r.stdout) : null))
      // No git, no folder, no remote: the repository is unknown, which is not an error.
      .catch(() => null);
    cache.set(key, found);
  }
  return found;
}

/**
 * The commit a detached workspace has checked out (`git rev-parse --verify HEAD`), for
 * workspaces on this Mac; null when it cannot be read.
 */
async function headOf(ctx: CollectorContext, ws: ItemRow): Promise<string | null> {
  const path = str(ws.data.path);
  const host = str(ws.data.hostId);
  if (!path || (host !== null && host !== 'local')) return null;
  return ctx
    .run('git', ['--no-optional-locks', '-C', path, 'rev-parse', '--verify', '--quiet', 'HEAD'], {
      timeoutMs: GIT_TIMEOUT_MS,
      env: gitEnv(ctx.env),
    })
    .then((r) => {
      const oid = r.stdout.trim();
      return r.code === 0 && /^[0-9a-f]{40}$/.test(oid) ? oid : null;
    })
    .catch(() => null);
}

function base(ws: ItemRow, lookup: Lookup, commit: string | null) {
  return {
    id: workspacePrId(ws.id),
    kind: KIND_WORKSPACE_PR,
    data: {
      workspaceId: ws.id,
      lookup,
      branch: str(ws.data.branch),
      // The commit looked up, for a detached HEAD.
      commit: lookup === 'commit' ? commit : null,
    },
  };
}

function prItem(ws: ItemRow, lookup: Lookup, pr: Json, commit: string | null): ItemInput {
  const b = base(ws, lookup, commit);
  const repo = str(obj(pr.repository)?.nameWithOwner);
  const number = num(pr.number);
  return {
    id: b.id,
    kind: b.kind,
    title: str(pr.title) ?? `${repo}#${number}`,
    url: str(pr.url),
    state: lower(pr.state),
    sourceCreatedAt: toIso(pr.createdAt),
    sourceUpdatedAt: toIso(pr.updatedAt),
    data: {
      ...b.data,
      repo,
      number,
      isDraft: bool(pr.isDraft),
      author: str(obj(pr.author)?.login),
      // Whose it is decides where a workspace on it is listed, merged or closed too.
      mine: bool(pr.viewerDidAuthor),
      mergedAt: toIso(pr.mergedAt),
      closedAt: toIso(pr.closedAt),
      headRef: str(pr.headRefName),
      headOid: str(pr.headRefOid),
      baseRef: str(pr.baseRefName),
      reason: null,
    },
  };
}

function noPrItem(ws: ItemRow, repo: string): ItemInput {
  const b = base(ws, 'branch', null);
  return {
    id: b.id,
    kind: b.kind,
    title: `${str(ws.data.branch) ?? ws.title}: no pull request`,
    url: null,
    state: 'none',
    data: { ...b.data, ...empty(repo, null), reason: null },
  };
}

/** A workspace GitHub is not asked about (`targetOf`): only its repository. */
function originItem(ws: ItemRow, origin: string): ItemInput {
  const b = base(ws, 'none', null);
  return {
    id: b.id,
    kind: b.kind,
    title: `${ws.title}: not looked up`,
    url: null,
    state: 'none',
    data: { ...b.data, ...empty(null, null), reason: null, origin },
  };
}

function unknownItem(
  p: Plan,
  number: number | null,
  repo: string | null = null,
  reason = p.target.by === 'commit' && p.oid === null ? 'no_commit' : 'no_github_repo',
): ItemInput {
  const ws = p.ws;
  const b = base(ws, p.target.by, p.oid);
  return {
    id: b.id,
    kind: b.kind,
    title: `${ws.title}: pull request state unknown`,
    url: null,
    state: 'unknown',
    data: { ...b.data, ...empty(repo, number), reason },
  };
}

function empty(repo: string | null, number: number | null) {
  return {
    repo,
    number,
    isDraft: null,
    mergedAt: null,
    closedAt: null,
    headRef: null,
    headOid: null,
    baseRef: null,
  };
}
