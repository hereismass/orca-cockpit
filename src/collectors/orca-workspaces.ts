import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, resolve } from 'node:path';
import { parseJsonOutput } from '../lib/exec.js';
import { arr, bool, type Json, num, obj, str, truncate } from '../lib/json.js';
import { orcaCommand, orcaEnv, PS_LIMIT } from '../lib/orca.js';
import { toIso } from '../lib/time.js';
import type { ItemRow } from '../store/rows.js';
import {
  type Collector,
  type CollectorContext,
  type ItemInput,
  ItemNotFoundError,
  type RefreshResult,
} from './types.js';
import { GITHUB_SOURCE, KIND_WORKSPACE_PR, prOf, workspacePrId } from './workspace-pr.js';

/**
 * Orca workspaces, read from `orca worktree ps --json` (or `$ORCA_CLI_COMMAND`).
 *
 * The output changes between Orca versions, so every field is optional: a missing field
 * becomes null, and only a workspace with no id at all is skipped.
 */

export const SOURCE = 'orca-workspaces';
export const KIND_WORKSPACE = 'workspace';

const TEXT_MAX = 500;

export function itemId(worktreeId: string): string {
  return `${SOURCE}:${KIND_WORKSPACE}:${worktreeId}`;
}

interface PsOutput {
  items: ItemInput[];
  /** False when the page was cut short, so absent workspaces may still exist. */
  complete: boolean;
  /** Hosts the answer covers; null when the output does not say. */
  hostIds: string[] | null;
}

async function ps(ctx: CollectorContext): Promise<PsOutput> {
  const command = orcaCommand(ctx.env);
  const result = await ctx.run(command, ['worktree', 'ps', '--json', '--limit', PS_LIMIT], {
    env: orcaEnv(ctx.env),
  });
  const body = obj(parseJsonOutput(`${command} worktree ps`, result));
  if (!body) throw new Error(`${command} worktree ps: output is not a JSON object`);
  if (body.ok === false) {
    const e = obj(body.error);
    throw new Error(
      `${command} worktree ps failed: ${str(e?.message) ?? str(e?.code) ?? 'unknown error'}`,
    );
  }
  if (result.code !== 0) throw new Error(`${command} worktree ps exited with code ${result.code}`);
  const res = obj(body.result) ?? body;
  if (!Array.isArray(res.worktrees)) {
    throw new Error(
      `${command} worktree ps: no "worktrees" list in the output (has the format changed?)`,
    );
  }
  const scope = obj(res.hostScope);
  const hostIds = Array.isArray(scope?.hostIds)
    ? arr(scope.hostIds)
        .map(str)
        .filter((h): h is string => h !== null)
    : null;
  return {
    items: storedWorkspaces(
      ctx,
      arr(res.worktrees)
        .map(obj)
        .filter((w): w is Json => w !== undefined),
    ),
    complete: res.truncated !== true,
    hostIds,
  };
}

function worktreeKey(w: Json): string | null {
  return str(w.worktreeId) ?? str(obj(w.identity)?.key) ?? str(w.path);
}

function linkedPr(w: Json): Json | null {
  const pr = obj(w.linkedPR) ?? obj(w.linkedPr);
  if (!pr) return null;
  const number = num(pr.number);
  // Older or partial rows omit the URL; the linked items list usually has it.
  const fromItems = arr(w.linkedItems)
    .map(obj)
    .find((i) => i && str(i.type) === 'pr' && num(i.number) === number);
  const summary = obj(pr.checksSummary);
  return {
    number,
    url: str(pr.url) ?? str(fromItems?.url),
    title: str(pr.title) ?? str(fromItems?.title),
    state: str(pr.state),
    checks:
      summary || str(pr.checksStatus)
        ? {
            state: str(summary?.state) ?? str(pr.checksStatus),
            total: num(summary?.total),
            passed: num(summary?.passed),
            failed: num(summary?.failed),
            pending: num(summary?.pending),
            cancelled: num(summary?.cancelled),
            neutral: num(summary?.neutral),
          }
        : null,
  };
}

function agent(a: Json): Json {
  const activity = obj(a.activity);
  const main = obj(a.mainAgent);
  return {
    // Orca's pane key: stable for the agent's life, and the key the change log uses.
    id: str(a.paneKey) ?? str(a.orcaSessionId),
    agentType: str(a.agentType),
    name: str(a.displayName) ?? str(a.conversationName),
    state: str(a.state) ?? str(main?.state),
    activityStatus: str(activity?.status),
    outcome: str(main?.outcome),
    unread: bool(activity?.unread) ?? false,
    interrupted: bool(a.interrupted),
    title: truncate(str(activity?.title) ?? str(a.taskTitle), TEXT_MAX),
    prompt: truncate(str(a.prompt), TEXT_MAX),
    lastMessage: truncate(str(a.lastAssistantMessage), TEXT_MAX),
    lastActivityAt: toIso(activity?.sortAt) ?? toIso(a.updatedAt),
    stateStartedAt: toIso(a.stateStartedAt) ?? toIso(main?.stateStartedAt),
    orcaSessionId: str(a.orcaSessionId),
  };
}

/** Maps one `ps` row to an item; null if it has no usable id. */
export function toItem(w: Json): ItemInput | null {
  const key = worktreeKey(w);
  if (!key) return null;
  const agents = arr(w.agents)
    .map(obj)
    .filter((a): a is Json => a !== undefined)
    .map(agent);
  // Orca reports the full ref (`refs/heads/feature/x`); keep the branch name.
  const branch = str(w.branch)?.replace(/^refs\/heads\//, '') || null;
  const name = str(w.displayName) ?? branch ?? str(w.path) ?? key;
  const unread = bool(w.unread);
  const agentUnread = agents.some((a) => a.unread === true);
  // Values already in the shared columns (name → title, status → state, last activity →
  // updatedAt) are not repeated here.
  const data: Record<string, unknown> = {
    worktreeId: str(w.worktreeId),
    identityKey: str(obj(w.identity)?.key),
    project: str(w.repo),
    repoId: str(w.repoId),
    path: str(w.path),
    branch,
    detachedHead: bool(w.detachedHead),
    defaultBranch: str(w.defaultBranch),
    isMain: bool(w.isMainWorktree),
    workspaceKind: str(w.workspaceKind),
    workspaceStatus: str(w.workspaceStatus),
    isArchived: bool(w.isArchived),
    sidebarStatus: str(w.sidebarStatus),
    hostId: str(w.hostId) ?? str(obj(w.identity)?.executionHostId),
    bot: str(w.bot),
    botHome: bool(w.botHome),
    comment: str(w.comment) || null,
    linkedPr: linkedPr(w),
    linkedItems: arr(w.linkedItems)
      .map(obj)
      .filter((i): i is Json => i !== undefined)
      .map((i) => ({
        id: `${str(i.type) ?? '?'}:${str(i.provider) ?? '?'}:${num(i.number) ?? str(i.url) ?? '?'}`,
        type: str(i.type),
        provider: str(i.provider),
        number: num(i.number),
        url: str(i.url),
      })),
    agents,
    // Whether Orca gave an agents list at all: an empty list is not "no agent" if it did not.
    agentsReported: Array.isArray(w.agents),
    unread,
    agentUnread,
    hasUnread: unread === true || agentUnread,
    lastOutputAt: toIso(w.lastOutputAt),
    liveTerminalCount: num(w.liveTerminalCount),
    // Terminals Orca cannot prove safe to stop: a removal without `--force` waits for them.
    unverifiableTerminalCount: num(w.unverifiableTerminalCount),
  };
  return {
    id: itemId(key),
    kind: KIND_WORKSPACE,
    title: name,
    url: null,
    state: str(w.status),
    sourceCreatedAt: toIso(w.createdAt),
    sourceUpdatedAt: toIso(w.lastActivityAt),
    data,
  };
}

/** Redact at ingestion, even on the first partial ps row, before the store can log a change. */
function storedWorkspaces(ctx: CollectorContext, worktrees: Json[]): ItemInput[] {
  const known = new Set<string>();
  const pending = new Set<string>();
  for (const claim of ctx.workClaims()) {
    if (claim.workspace) known.add(claim.workspace);
    else pending.add(`${claim.project}/${claim.name}`);
  }
  return worktrees.flatMap((w) => {
    const i = toItem(w);
    if (!i) return [];
    // A missing host does not disprove ownership. Before the receipt, use the real
    // display name or checkout directory, never the item title (which falls back to branch).
    const worktree = str(w.worktreeId) ?? '';
    const project = str(w.repoId) ?? worktree.split('::/')[0];
    if (
      (!i.data.hostId || i.data.hostId === 'local') &&
      (known.has(i.id) ||
        [str(w.displayName), basename(str(w.path) ?? ''), basename(worktree)].some(
          (name) => name && pending.has(`${project}/${name}`),
        ))
    ) {
      i.data.agents = arr(i.data.agents).map((a) => ({
        ...obj(a),
        prompt: null,
        lastMessage: null,
        title: null,
        name: null,
      }));
    }
    return [i];
  });
}

/** GitHub's last answer about each workspace's PR, and the repository of its `origin` remote
 * as that lookup read it (`owner/name` on GitHub; null until a full sync has looked). */
function withPr(ctx: CollectorContext, items: ItemInput[]): ItemInput[] {
  const prs = ctx.items(GITHUB_SOURCE).filter((r) => r.kind === KIND_WORKSPACE_PR);
  return items.map((i) => {
    const row = prs.find((r) => r.id === workspacePrId(i.id) && r.goneAt === null);
    return {
      ...i,
      data: { ...i.data, pr: prOf(i.id, i.data, prs), repository: str(row?.data.origin) },
    };
  });
}

function covers(hostIds: string[] | null, complete: boolean) {
  return (row: ItemRow): boolean => {
    if (!complete) return false;
    if (hostIds === null) return true;
    const host = str(row.data.hostId) ?? 'local';
    return hostIds.includes(host);
  };
}

export const orcaWorkspaces: Collector = {
  name: SOURCE,
  kinds: [KIND_WORKSPACE],
  // Heartbeats: stored on every sync, but not worth a line in the change log by themselves.
  volatileFields: [
    /^updatedAt$/,
    /^data\.lastOutputAt$/,
    /^data\.liveTerminalCount$/,
    /^data\.unverifiableTerminalCount$/,
    // When GitHub was last asked; moves on every sync.
    /^data\.pr\.checkedAt$/,
    // Keyed by pane key (`agents[...]`), or by position when an agent has none (`agents.0`).
    // An agent's name, title, prompt and last message can repeat private prompt or ticket text.
    /^data\.agents(?:\[(?:\\.|[^\]\\])*\]|\.\d+)\.(lastActivityAt|stateStartedAt|lastMessage|name|title|prompt)$/,
  ],

  async sync(ctx) {
    const out = await ps(ctx);
    const items = withPr(ctx, out.items);
    const covered = covers(out.hostIds, out.complete);
    const held = ctx.items().filter((r) => r.goneAt === null && covered(r)).length;
    if (items.length === 0 && held > 0) {
      // Orca may answer with nothing while it starts up; do not wipe the dashboard for that.
      return {
        items,
        covers: () => false,
        warnings: [
          `Orca listed no workspaces while the store holds ${held}; none were marked gone`,
        ],
      };
    }
    return { items, covers: covered };
  },

  handles(ref) {
    if (ref.startsWith(`${SOURCE}:`) || ref.includes('::')) return true;
    if (isAbsolute(ref) || ref === '~' || ref.startsWith('~/')) return true;
    return /^\.\.?(\/|$)/.test(ref) || existsSync(ref);
  },

  async refresh(ctx, ref): Promise<RefreshResult> {
    const path = asPath(ref);
    const matches = (i: { id: string; data: Record<string, unknown> }) =>
      i.id === ref ||
      i.data.worktreeId === ref ||
      i.data.identityKey === ref ||
      (path !== null && typeof i.data.path === 'string' && samePath(i.data.path, path));
    const existing = ctx.items();
    const out = await ps(ctx);
    const items = out.items;
    const found = items.find(matches);
    if (found) return { items: withPr(ctx, [found]), gone: [] };
    const known = existing.find(matches);
    if (!known) throw new ItemNotFoundError(`no Orca workspace matches ${ref}`);
    // As in `sync`: Orca may answer with nothing while it starts up. An empty list while the
    // store holds workspaces marks nothing gone.
    const held = existing.filter((r) => r.goneAt === null).length;
    if (items.length === 0 && held > 0) return { items: [], gone: [] };
    return { items: [], gone: covers(out.hostIds, out.complete)(known) ? [{ id: known.id }] : [] };
  },
};

/** `ref` as an absolute, normalised path (`~`, `.`, `..` and trailing `/` resolved), or null. */
function asPath(ref: string): string | null {
  if (ref.startsWith(`${SOURCE}:`) || ref.includes('::')) return null;
  const expanded = ref === '~' || ref.startsWith('~/') ? homedir() + ref.slice(1) : ref;
  return canonical(resolve(expanded));
}

function canonical(path: string): string {
  const trimmed = path.length > 1 ? path.replace(/\/+$/, '') : path;
  try {
    return realpathSync(trimmed);
  } catch {
    return trimmed;
  }
}

function samePath(stored: string, wanted: string): boolean {
  return canonical(resolve(stored)) === wanted;
}
