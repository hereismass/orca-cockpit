import type { JsonItem } from '../../plugin/panel/model/contract.js';
import type { WorkspaceView } from '../../plugin/panel/model/view.js';
import { myWork, rowWorkspaces } from '../../plugin/panel/model/work.js';

/** Invented store items in the documented shape, for the page's model tests. */

export const NOW = new Date('2026-11-25T12:00:00.000Z');
export const FIRST_SYNC = '2026-11-01T09:00:00.000Z';
export const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

function base(id: string, kind: string, over: Partial<JsonItem>): JsonItem {
  return {
    id,
    source:
      kind === 'workspace' ? 'orca-workspaces' : kind === 'task' ? 'notion-tasks' : 'github-prs',
    kind,
    title: id,
    url: null,
    state: 'open',
    createdAt: null,
    updatedAt: null,
    firstSeenAt: FIRST_SYNC,
    fetchedAt: NOW.toISOString(),
    changedAt: NOW.toISOString(),
    goneAt: null,
    data: {},
    ...over,
  };
}

export function pr(
  kind: 'pr_to_review' | 'pr_waiting' | 'pr_reviewed',
  repo: string,
  number: number,
  over: Partial<JsonItem> = {},
  data: Record<string, unknown> = {},
): JsonItem {
  return base(`github-prs:${kind}:${repo}#${number}`, kind, {
    title: `Change ${number}`,
    url: `https://github.com/${repo}/pull/${number}`,
    createdAt: daysAgo(30),
    updatedAt: daysAgo(1),
    ...over,
    data: {
      repo,
      number,
      author: 'someone',
      isDraft: false,
      reviewDecision: 'review_required',
      checks: { state: 'success', total: 3, counts: { success: 3 } },
      mergeable: 'mergeable',
      hasConflicts: false,
      requestedFrom: kind === 'pr_to_review' ? 'user' : undefined,
      ...data,
    },
  });
}

export function workspace(
  name: string,
  data: Record<string, unknown> = {},
  over: Partial<JsonItem> = {},
): JsonItem {
  return base(`orca-workspaces:workspace:repo-1::/work/${name}`, 'workspace', {
    title: name,
    state: 'active',
    updatedAt: daysAgo(1),
    ...over,
    data: {
      project: 'widgets',
      branch: `feature/${name}`,
      isMain: false,
      workspaceKind: 'git',
      bot: null,
      botHome: null,
      agents: [],
      agentsReported: true,
      hasUnread: false,
      linkedPr: null,
      pr: null,
      ...data,
    },
  });
}

let taskN = 0;
/**
 * A Notion task assigned to the owner, as `notion-tasks` stores it; `prs` are the pull requests
 * Notion links it to, as `owner/name#n`.
 */
export function task(
  title: string,
  prs: string[] = [],
  over: Partial<JsonItem> = {},
  data: Record<string, unknown> = {},
): JsonItem {
  const hex = (++taskN).toString(16).padStart(32, '0');
  return base(`notion-tasks:task:${hex}`, 'task', {
    title,
    url: `https://www.notion.so/${hex}`,
    state: 'to_do',
    updatedAt: daysAgo(1),
    ...over,
    data: {
      database: 'Atlas',
      dataSource: 'aaaaaaaa-0000-4000-8000-00000000000a',
      kind: 'work',
      status: 'Not started',
      taskId: `AT-${taskN}`,
      prs: prs.map((ref) => {
        const [repo, n] = ref.split('#') as [string, string];
        return { id: ref, repo, number: Number(n), url: `https://github.com/${repo}/pull/${n}` };
      }),
      ...data,
    },
  });
}

/** The workspaces "My work" lists, in its order: those with a Clean up, and those it hides. */
export function workspacesOf(items: JsonItem[]): {
  shown: WorkspaceView[];
  hidden: WorkspaceView[];
} {
  const view = myWork(items);
  return {
    shown: view.rows.flatMap(rowWorkspaces),
    hidden: view.hidden.flatMap(rowWorkspaces),
  };
}

/** What GitHub says of a pull request a ticket links to that the store does not follow as open. */
export function linkedPr(ref: string, state: string, startedFor: string[] = []): JsonItem {
  const [repo, n] = ref.split('#') as [string, string];
  return base(`github-prs:linked_pr:${ref.toLowerCase()}`, 'linked_pr', {
    title: ref.toLowerCase(),
    state,
    data: { repo, number: Number(n), startedFor },
  });
}
