import { createHash } from 'node:crypto';
import { obj, str } from '../lib/json.js';
import type { JsonItem } from '../output.js';
import type { ShowBody, StatusBody } from '../read.js';

/**
 * What the plugin's worker leaves out of the `--json` contract when it answers the panel. The
 * panel gets only what it shows, so a script that ever ran in it could not read more than the
 * dashboard does. Field names are unchanged: the panel's answer is a subset of the same contract
 * (docs/json.md). The command line keeps everything. Ids that hold Orca's worktree id (its
 * folder) are given as a digest instead (`panelId`), the same for a workspace and its PR.
 */

/**
 * Dropped from a `workspace` item's `data`: its folder (`path`, and `worktreeId`, which holds
 * it) and its comment.
 */
const WORKSPACE_FIELDS = ['path', 'worktreeId', 'comment'] as const;
/**
 * Dropped from each of a `workspace` item's `data.agents`: what was asked and answered, and the
 * agent's `name` and `orcaSessionId`, which the panel does not use (names often repeat a prompt).
 */
const AGENT_FIELDS = ['prompt', 'lastMessage', 'title', 'name', 'orcaSessionId'] as const;

/** Item ids that end in Orca's worktree id, `<repoId>::<folder path>`. */
const WORKTREE_ID_PREFIXES = ['orca-workspaces:workspace:', 'github-prs:workspace_pr:'];

/**
 * An id with Orca's worktree id (which holds the folder's path) replaced by `w:` and a digest
 * of it. Stable, and the same for a workspace and its `workspace_pr` item, so the panel can
 * still key and join on it; the worker can map it back to the stored id when it needs to.
 */
export function panelId(id: string): string {
  const prefix = WORKTREE_ID_PREFIXES.find((p) => id.startsWith(p));
  if (!prefix) return id;
  const digest = createHash('sha256').update(id.slice(prefix.length)).digest('hex');
  return `${prefix}w:${digest.slice(0, 16)}`;
}

export function panelItem(item: JsonItem): JsonItem {
  if (item.kind === 'task') {
    const data = { ...item.data };
    for (const k of ['startWork', 'tie']) {
      const link = obj(data[k]);
      const workspace = str(link?.workspace);
      if (link) data[k] = { ...link, workspace: workspace ? panelId(workspace) : null };
    }
    return { ...item, data };
  }
  if (item.kind === 'workspace_pr') {
    const workspaceId = item.data.workspaceId;
    return {
      ...item,
      id: panelId(item.id),
      data: {
        ...item.data,
        workspaceId: typeof workspaceId === 'string' ? panelId(workspaceId) : workspaceId,
      },
    };
  }
  if (item.kind !== 'workspace') return item;
  const data: Record<string, unknown> = { ...item.data };
  for (const f of WORKSPACE_FIELDS) delete data[f];
  if (Array.isArray(data.agents)) {
    data.agents = data.agents.map((a: unknown) => {
      if (a === null || typeof a !== 'object') return a;
      const agent: Record<string, unknown> = { ...(a as Record<string, unknown>) };
      for (const f of AGENT_FIELDS) delete agent[f];
      return agent;
    });
  }
  return { ...item, id: panelId(item.id), data };
}

export function panelShow(body: ShowBody): ShowBody {
  return { ...body, items: body.items.map(panelItem) };
}

/** `status` without `store`, the store file's path. */
export function panelStatus(body: StatusBody): Omit<StatusBody, 'store'> {
  const { store: _store, ...rest } = body;
  return rest;
}
