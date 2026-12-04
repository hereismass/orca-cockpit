import { isBotHome } from '../../../src/cleanup-rule.js';
import { isReviewWorkspace } from '../../../src/review-rule.js';
import type { JsonItem, ReviewStart } from './contract.js';
import type { Marker, PrView } from './view.js';

/**
 * The Review action on a pull request to review: whether it has a review workspace, and how
 * that workspace's agent is doing. Pure: no clock, no browser.
 */

export type ReviewState = 'working' | 'unread' | 'finished' | 'no_agent' | 'unknown';

export interface ReviewView {
  /** The workspace item's id (the panel id: no path in it). */
  workspaceId: string;
  title: string;
  agent: string | null;
  state: ReviewState;
}

const rec = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/**
 * Whether a workspace is the pull request's review workspace: the one rule the worker uses too
 * (`src/review-rule.ts`): never the main checkout; GitHub says it points to it (`data.pr`),
 * or Orca links it to that number while it is on the pull request's branch.
 */
function isReviewOf(pr: PrView, ws: JsonItem): boolean {
  if (pr.number === null) return false;
  return isReviewWorkspace({ repo: pr.repo, number: pr.number, headRef: pr.headRef }, ws.data);
}

/**
 * How the review is doing, as Orca's workspaces said at the last sync: no agent listed (it may
 * still be starting, or a setup is running first, or it never started: the row says only that
 * none is listed, and changes at the next sync that lists one), agents not reported, working,
 * finished with output not read, finished.
 */
export function reviewState(ws: JsonItem): { state: ReviewState; agent: string | null } {
  const d = ws.data;
  const agents = Array.isArray(d.agents) ? d.agents.map(rec) : [];
  if (agents.length === 0) {
    return { state: d.agentsReported === true ? 'no_agent' : 'unknown', agent: null };
  }
  const agent = str(agents[0]?.agentType);
  const working = agents.some(
    (a) => str(a.activityStatus) === 'working' || str(a.state) === 'working',
  );
  if (working) return { state: 'working', agent };
  if (d.hasUnread === true) return { state: 'unread', agent };
  return { state: 'finished', agent };
}

/** Each pull request to review that has a review workspace, by the pull request's item id. */
export function reviewsOf(prs: PrView[], items: JsonItem[]): Map<string, ReviewView> {
  const out = new Map<string, ReviewView>();
  // The most recently active first (the rule never takes the main checkout); a bot's home is
  // its chip on the Bots line only.
  const ws = items
    .filter((i) => i.kind === 'workspace' && i.goneAt === null && !isBotHome(i.data))
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  for (const pr of prs) {
    const found = ws.find((w) => isReviewOf(pr, w));
    if (!found) continue;
    out.set(pr.id, { workspaceId: found.id, title: found.title, ...reviewState(found) });
  }
  return out;
}

/** The chip on the row: the review's state in a few words. */
export function reviewMarker(r: ReviewView): Marker {
  switch (r.state) {
    case 'working':
      return { label: 'review: working', tone: 'quiet' };
    case 'unread':
      return { label: 'review: finished, not read yet', tone: 'good' };
    case 'finished':
      return { label: 'review: finished', tone: 'quiet' };
    case 'no_agent':
      return {
        label:
          'review: Orca lists no agent in it. One may still be starting (a setup can run first); look in Orca before starting one with the prompt',
        tone: 'warn',
      };
    default:
      return {
        label: 'review workspace: Orca did not say which agents run in it; look in Orca',
        tone: 'quiet',
      };
  }
}

/** What the row says after a Review click that worked. */
export function startedNote(r: ReviewStart): { text: string; tone: 'good' | 'warn' } {
  const where = r.workspace.title;
  const moved = r.branchMoved
    ? ` (its local branch moved forward from ${r.branchMoved.from.slice(0, 7)} to ${r.branchMoved.to.slice(0, 7)})`
    : '';
  if (r.outcome === 'exists') {
    return { text: `It already has a review workspace: ${where}.`, tone: 'good' };
  }
  const also = r.warnings.length > 0 ? ` (${r.warnings.join('; ')})` : '';
  if (r.agent === 'not_seen') {
    return {
      text: `Made ${where}${moved}${also}. Orca listed no agent in it within 30 s; it may still be starting. Show it in Orca and look before starting one with the prompt.`,
      tone: 'warn',
    };
  }
  if (r.agent === 'unknown') {
    return {
      text: `Made ${where}${moved}${also}, but cockpit could not tell whether its agent started (Orca did not answer). Show it in Orca to look.`,
      tone: 'warn',
    };
  }
  if (r.warnings.length > 0) {
    return {
      text: `Review started in ${where}${moved}, but ${r.warnings.join('; ')}.`,
      tone: 'warn',
    };
  }
  return { text: `Review started in ${where}${moved}.`, tone: 'good' };
}

/** What the row says once the prompt's text is on the clipboard, or when it could not be. */
export function copiedNote(title: string, copied: boolean, prompt: string): string {
  return copied
    ? `Copied: if no agent runs in ${title}, start one there and paste it.`
    : `Copy this and paste it into the agent in ${title}: ${prompt}`;
}
