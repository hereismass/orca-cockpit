import { lower, num, obj, str } from '../lib/json.js';
import { openOwnedTicket } from '../start-work-rule.js';
import type { PrLookup, PrTarget } from './github-api.js';
import { liveWorkspaces, lookupWorkspaces, type WorkspaceLookups } from './github-workspaces.js';
import type { CollectorContext, ItemInput } from './types.js';
import { GITHUB_SOURCE, workspacePrId } from './workspace-pr.js';

/**
 * The `linked_pr` items: whether GitHub says a pull request linked to one of the owner's open
 * tickets is open, merged or closed, for the Done suggestion (src/ticket-move-rule.ts), and its
 * branch, for My work to check Orca's link from a main checkout against. The
 * store follows open pull requests only, and a workspace's answer goes with the workspace once
 * it is cleaned up, so these are asked about directly, in the workspaces' lookup call.
 *
 * A ticket's pull requests are those Notion links it to, the one its Start work workspace last
 * pointed to (that workspace's `workspace_pr` row, kept when the workspace goes), and those Add
 * ticket tied it to: the block's pull request, and the one its workspace last pointed to. The
 * tickets are those of the last Notion sync. A pull request the store follows as open is not
 * asked about; nor is anything once no open ticket of the owner's links it, and its row goes.
 */

export const KIND_LINKED_PR = 'linked_pr';

interface LinkedPr {
  repo: string;
  number: number;
  /** Tickets whose Start work workspace pointed to it, or that Add ticket tied to it. */
  startedFor: string[];
}

const key = (repo: string, number: number) => `${repo.toLowerCase()}#${number}`;

/** The workspaces' lookup, with the tickets' linked pull requests in the same call. */
export async function lookupWorkspacesAndLinked(ctx: CollectorContext): Promise<WorkspaceLookups> {
  const linked = linkedPrs(ctx);
  const r = await lookupWorkspaces(ctx, liveWorkspaces(ctx), linked.map(linkedTarget));
  return { ...r, items: [...r.items, ...linkedItems(linked, r.also)] };
}

/** The pull requests to ask about, from the store. */
function linkedPrs(ctx: CollectorContext): LinkedPr[] {
  const own = ctx.items();
  const followed = new Set(
    own
      .filter((r) => (r.kind === 'pr_waiting' || r.kind === 'pr_to_review') && r.goneAt === null)
      .map((r) => key(String(r.data.repo), Number(r.data.number))),
  );
  const workspacePrs = new Map(own.map((r) => [r.id, r]));
  const claims = ctx.workClaims();
  const ties = ctx.ties();
  const out = new Map<string, LinkedPr>();
  const add = (repo: unknown, number: unknown, startedFor: string | null) => {
    const n = num(number);
    // `owner/name`, as notion-tasks and the workspace lookups checked it.
    if (typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo) || n === null) return;
    const k = key(repo, n);
    if (followed.has(k)) return;
    const pr = out.get(k) ?? { repo, number: n, startedFor: [] };
    if (startedFor && !pr.startedFor.includes(startedFor)) pr.startedFor.push(startedFor);
    out.set(k, pr);
  };
  for (const t of ctx.items('notion-tasks')) {
    if (!openOwnedTicket(t)) continue;
    for (const p of Array.isArray(t.data.prs) ? t.data.prs : []) {
      add(obj(p)?.repo, obj(p)?.number, null);
    }
    const tie = ties.find((c) => c.ticket === t.id);
    if (tie?.repo) add(tie.repo, tie.number, t.id);
    for (const ws of [claims.find((c) => c.ticket === t.id)?.workspace, tie?.workspace]) {
      const pr = ws ? workspacePrs.get(workspacePrId(ws)) : undefined;
      // Only a pull request GitHub answered for, as `prOf` takes it: an `unknown` row's number
      // is Orca's link, unconfirmed.
      if (pr && ['open', 'merged', 'closed'].includes(pr.state ?? '')) {
        add(pr.data.repo, pr.data.number, t.id);
      }
    }
  }
  return [...out.values()].map((p) => ({ ...p, startedFor: p.startedFor.sort() }));
}

function linkedTarget(pr: LinkedPr): PrTarget {
  const [owner = '', name = ''] = pr.repo.split('/');
  // A ticket's link must not break the workspaces' lookup it shares a call with.
  return { owner, name, number: pr.number, optional: true };
}

/**
 * One item per pull request GitHub answered for. One it refuses or cannot find has none, so it
 * gives no suggestion, and no warning: a ticket may link a pull request this account cannot see.
 */
function linkedItems(prs: readonly LinkedPr[], answers: readonly PrLookup[]): ItemInput[] {
  return prs.flatMap((pr, i) => {
    const a = answers[i];
    const node = a?.status === 'found' ? a.nodes[0] : undefined;
    if (!node) return [];
    const k = key(pr.repo, pr.number);
    return [
      {
        id: `${GITHUB_SOURCE}:${KIND_LINKED_PR}:${k}`,
        kind: KIND_LINKED_PR,
        title: `${pr.repo}#${pr.number}`,
        url: str(node.url),
        state: lower(node.state),
        // Its branch: My work checks Orca's link from a workspace GitHub is not asked about (a
        // main checkout) against it.
        data: {
          repo: pr.repo,
          number: pr.number,
          startedFor: pr.startedFor,
          headRef: str(node.headRefName),
        },
      },
    ];
  });
}
