import { isBotHome, type NoCleanUp, noCleanUp } from '../../../src/cleanup-rule.js';
import { githubUrl } from '../../../src/link-rule.js';
import { repoOfPrUrl } from '../../../src/review-rule.js';
import type { CollectorStatus, JsonItem } from './contract.js';
import { ago } from './format.js';

/**
 * From store items (docs/json.md) to what the panel shows. Pure: no clock, no browser. Every
 * field from a source may be missing, so each one is read defensively.
 */

export type Tone = 'bad' | 'warn' | 'good' | 'quiet';
export interface Marker {
  label: string;
  tone: Tone;
}

export interface PrView {
  id: string;
  repo: string;
  number: number | null;
  /** `owner/name#123`, or the repository alone when the number is unknown. */
  ref: string;
  /** `name#123`: the short form used in lists. */
  shortRef: string;
  /** The pull request's branch. */
  headRef: string | null;
  title: string;
  url: string | null;
  author: string | null;
  isDraft: boolean;
  createdAt: string | null;
  updatedAt: string | null;
  checksFailing: boolean;
  hasConflict: boolean;
  changesRequested: boolean;
  approved: boolean;
  /** pr_waiting only: review threads left open whose last comment is not the owner's. */
  toAnswer: number;
  /**
   * pr_waiting only: who a review is asked of and not given yet, in GitHub's order: a person's
   * first name, else their login; a team's name, else its slug.
   */
  waitingOn: string[];
  /** pr_waiting only: when a review was last requested; null when not known. */
  waitingSince: string | null;
  /** pr_to_review only: asked by name (`user`) or only through a team (`team`). */
  requestedFrom: 'user' | 'team' | null;
  /**
   * pr_to_review only: when the review was asked for, as well as cockpit can tell. See
   * `reviewRequests`. Null when nothing is known.
   */
  askedAt: string | null;
  /** True when `askedAt` is when cockpit first saw the request; false when it is the PR's age. */
  askedKnown: boolean;
  /**
   * pr_to_review and pr_reviewed: what happened since the owner's last review or comment, when
   * it is back to them.
   */
  back: {
    at: string;
    by: string | null;
    comments: number;
    replies: number;
    askedAgain: boolean;
    commits: number;
  } | null;
}

const rec = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const byNewest = (a: string | null, b: string | null) => (b ?? '').localeCompare(a ?? '');

/**
 * The URL if it is a Notion page's address as cockpit stores it (`https://www.notion.so/` and the
 * page's 32 hex digits, nothing else), else null. Task text is someone else's words; its link is
 * built from the page id alone, and anything else is not a link.
 */
export function notionUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return /^https:\/\/www\.notion\.so\/[0-9a-f]{32}$/.test(value) ? value : null;
}

/** A `pr_to_review` or `pr_waiting` item as the panel shows it. */
export function prView(item: JsonItem): PrView {
  const d = item.data;
  const repo = str(d.repo) ?? '';
  const number = num(d.number);
  const name = repo.split('/').pop() ?? repo;
  const checks = str(rec(d.checks).state);
  const review = str(d.reviewDecision);
  const from = str(d.requestedFrom);
  const mine = item.kind === 'pr_waiting';
  return {
    id: item.id,
    repo,
    number,
    ref: number === null ? repo : `${repo}#${number}`,
    shortRef: number === null ? name : `${name}#${number}`,
    headRef: str(d.headRef),
    title: item.title,
    url: githubUrl(item.url),
    author: str(d.author),
    isDraft: d.isDraft === true,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    checksFailing: checks === 'failure' || checks === 'error',
    hasConflict: d.hasConflicts === true || str(d.mergeable) === 'conflicting',
    changesRequested: review === 'changes_requested',
    approved: review === 'approved',
    toAnswer: num(d.threadsToAnswer) ?? 0,
    waitingOn: mine ? list(d.reviewRequests).flatMap(reviewerName) : [],
    waitingSince: mine ? str(d.reviewRequestedAt) : null,
    requestedFrom: from === 'user' || from === 'team' ? from : null,
    askedAt: null,
    askedKnown: false,
    back: backToYou(d.backToYou),
  };
}

function backToYou(v: unknown): PrView['back'] {
  const b = rec(v);
  const at = str(b.at);
  if (!at) return null;
  return {
    at,
    by: str(b.by),
    comments: num(b.comments) ?? 0,
    replies: num(b.replies) ?? 0,
    askedAgain: b.askedAgain === true,
    commits: num(b.commits) ?? 0,
  };
}

/** A pending review request's reviewer, as `waitingOn` says them; nothing when unreadable. */
function reviewerName(v: unknown): string[] {
  const r = rec(v);
  const name = str(r.name)?.trim() ?? '';
  const login = str(r.login) ?? '';
  const said = r.type === 'team' ? name || login.split('/').pop() : name.split(/\s+/)[0] || login;
  return said ? [said] : [];
}

/**
 * Review requests: by name first, then through a team; newest request first in each. Then the
 * pull requests the owner reviewed that no longer ask them but are back to them (`pr_reviewed`),
 * which show under Back to you: never asked, so with no `askedAt`. The others reviewed are
 * Waiting on author's (`waiting.ts`), not counted here.
 *
 * GitHub does not say when a review was requested, so the time cockpit last saw the request
 * appear stands in for it (`appearedAt`: its first sighting, or its return after a review, when
 * the author asks again). Items stored by `github-prs`'s first sync (`firstSyncedAt` in
 * `status`) were already there when cockpit first looked, so that says nothing: for those the
 * pull request's own age is used, and `askedKnown` is false.
 */
export function reviewRequests(items: JsonItem[], firstSyncedAt: string | null): PrView[] {
  const rows = items
    .filter((i) => i.kind === 'pr_to_review' && i.goneAt === null)
    .map((i) => {
      const appeared = i.appearedAt ?? i.firstSeenAt;
      const known = firstSyncedAt !== null && appeared > firstSyncedAt;
      return {
        ...prView(i),
        askedAt: known ? appeared : (i.createdAt ?? appeared),
        askedKnown: known,
      };
    });
  const rank = (p: PrView) => (p.requestedFrom === 'team' ? 1 : 0);
  const reviewed = items
    .filter((i) => i.kind === 'pr_reviewed' && i.goneAt === null)
    .map(prView)
    .filter((p) => p.back !== null);
  return [...rows.sort((a, b) => rank(a) - rank(b) || byNewest(a.askedAt, b.askedAt)), ...reviewed];
}

/** The owner's open pull requests that are not drafts (the status bar counts those blocked). */
export function myReadyPullRequests(items: JsonItem[]): PrView[] {
  return items
    .filter((i) => i.kind === 'pr_waiting' && i.goneAt === null)
    .map(prView)
    .filter((p) => !p.isDraft);
}

/** Blocked: failing checks, a merge conflict, or changes requested. */
export function isBlocked(pr: PrView): boolean {
  return pr.checksFailing || pr.hasConflict || pr.changesRequested;
}

// ---- workspaces ---------------------------------------------------------------------------

export interface WorkspaceView {
  id: string;
  title: string;
  project: string | null;
  /** Its GitHub repository (`owner/name` of its `origin` remote), once a full sync has read it. */
  repository: string | null;
  branch: string | null;
  /**
   * The pull request it points to: GitHub's answer when cockpit has one, else Orca's link.
   * `ref` is `owner/name#123` when the repository is known.
   */
  pr: { repo: string | null; ref: string; url: string | null; markers: Marker[] } | null;
  /** The most recently active agent, `null` when Orca did not report agents. */
  agent: { type: string; working: boolean; since: string | null } | 'none' | null;
  /** Last activity Orca reports for the workspace. */
  activeAt: string | null;
  unread: boolean;
  /**
   * Why it has no Clean up action: the main checkout, a bot's home, a folder that is not git
   * (`src/cleanup-rule.ts`, which the worker uses too). Null: it has the action.
   */
  noCleanUp: NoCleanUp | null;
  /**
   * Listed in My work only on demand: one with no Clean up, but a main checkout Orca lists an
   * agent on, working or idle (the owner works in a repository's main checkout when that
   * repository does not take workspaces well).
   */
  hidden: boolean;
  /** A git workspace: Orca can switch to it (Show). A folder that is not git cannot be. */
  git: boolean;
}

export function workspaceView(item: JsonItem, prsByUrl: Map<string, PrView>): WorkspaceView {
  const d = item.data;
  const ghPr = rec(d.pr);
  const linked = rec(d.linkedPr);

  let pr: WorkspaceView['pr'] = null;
  const rawUrl = str(ghPr.url) ?? str(linked.url);
  const url = githubUrl(rawUrl);
  const number = num(ghPr.number) ?? num(linked.number);
  if (number !== null || rawUrl !== null) {
    const repo = str(ghPr.repo) ?? repoOfPrUrl(linked.url);
    const ref = number === null ? 'pull request' : repo ? `${repo}#${number}` : `#${number}`;
    const known = url ? prsByUrl.get(url) : undefined;
    const markers: Marker[] = [];
    // GitHub's state when cockpit asked it, else Orca's (which can lag; only for display).
    const state = str(ghPr.state) ?? str(linked.state);
    const draft = ghPr.isDraft === true || state === 'draft' || known?.isDraft === true;
    if (state === 'merged') markers.push({ label: 'merged', tone: 'good' });
    else if (state === 'closed') markers.push({ label: 'closed', tone: 'quiet' });
    else if (draft) markers.push({ label: 'draft', tone: 'quiet' });
    if (state !== 'merged' && state !== 'closed') {
      const checks = rec(linked.checks);
      const failing = known ? known.checksFailing : (num(checks.failed) ?? 0) > 0;
      if (failing) markers.push({ label: 'checks failing', tone: 'bad' });
      if (known?.hasConflict) markers.push({ label: 'conflict', tone: 'warn' });
    }
    pr = { repo, ref, url, markers };
  }

  let agent: WorkspaceView['agent'] = null;
  const agents = list(d.agents).map(rec);
  if (agents.length > 0) {
    const latest = [...agents].sort((a, b) =>
      byNewest(str(a.lastActivityAt), str(b.lastActivityAt)),
    )[0] as Record<string, unknown>;
    const working = agents.some(
      (a) => str(a.activityStatus) === 'working' || str(a.state) === 'working',
    );
    agent = {
      type: str(latest.agentType) ?? 'agent',
      working,
      since: str(latest.lastActivityAt) ?? str(latest.stateStartedAt),
    };
  } else if (d.agentsReported === true) {
    agent = 'none';
  }

  const reason = noCleanUp(d);
  // Only a workspace Orca clearly marks as a git main checkout, not a bot's home: `noCleanUp` also
  // says main checkout when Orca does not say, and a bot's home may be marked main too.
  const mainWithAgent =
    d.isMain === true &&
    str(d.workspaceKind) === 'git' &&
    !isBotHome(d) &&
    agent !== null &&
    agent !== 'none';
  return {
    id: item.id,
    title: item.title,
    project: str(d.project),
    repository: str(d.repository),
    branch: str(d.branch),
    pr,
    agent,
    activeAt: item.updatedAt,
    unread: d.hasUnread === true,
    noCleanUp: reason,
    hidden: reason !== null && !mainWithAgent,
    git: str(d.workspaceKind) === 'git',
  };
}

// ---- sources ------------------------------------------------------------------------------

const SOURCE_LABELS: Record<string, string> = {
  'github-prs': 'GitHub',
  'orca-workspaces': 'Orca',
  'google-calendar': 'Calendar',
  gmail: 'Mail',
  'notion-tasks': 'Notion',
  'todoist-tasks': 'Todoist',
};

export interface SourceView {
  name: string;
  label: string;
  /** `ok`, `failed` (the last full sync failed: its data is stale), or `never` synced. */
  health: 'ok' | 'failed' | 'never';
  running: boolean;
  lastSucceededAt: string | null;
  error: string | null;
  errorAt: string | null;
  warnings: string[];
}

export function sources(collectors: CollectorStatus[]): SourceView[] {
  return collectors.map((c) => ({
    name: c.name,
    label: SOURCE_LABELS[c.name] ?? c.name,
    health: c.status === 'ok' ? 'ok' : c.status === 'error' ? 'failed' : 'never',
    running: c.inProgress,
    lastSucceededAt: c.lastSucceededAt,
    error: c.status === 'error' ? c.lastError : null,
    errorAt: c.status === 'error' ? c.lastErrorAt : null,
    warnings: c.warnings ?? [],
  }));
}

/** True when no source has ever synced: the store is new. */
export function neverSynced(collectors: CollectorStatus[]): boolean {
  return collectors.length > 0 && collectors.every((c) => c.status === 'never');
}

/**
 * How a source's freshness reads in the header. Data as old as the interval of the timer that
 * syncs this source is normal; a little past it (a slow sync) too: as long again, 5 minutes at
 * most. Later than that it is `late`. Without a timer (`syncEveryMs` 0), data turns `late`
 * after 35 minutes. While the timers are paused, the data is judged as it was when they paused:
 * it does not turn late only because nothing syncs.
 */
export function freshness(
  source: SourceView,
  now: Date,
  syncEveryMs: number,
  pausedSince: string | null = null,
): 'fresh' | 'late' | 'failed' | 'never' {
  if (source.health === 'never') return 'never';
  if (source.health === 'failed') return 'failed';
  const every = syncEveryMs > 0 ? syncEveryMs : 30 * 60_000;
  const limit = every + Math.min(every, 5 * 60_000);
  const at = source.lastSucceededAt ? new Date(source.lastSucceededAt).getTime() : Number.NaN;
  const paused = pausedSince ? Date.parse(pausedSince) : Number.NaN;
  const judgedAt = Number.isNaN(paused) ? now.getTime() : Math.min(now.getTime(), paused);
  return judgedAt - at <= limit ? 'fresh' : 'late';
}

const FRESHNESS_WORDS = {
  fresh: 'up to date',
  late: 'late',
  failed: 'last sync failed',
  never: 'never synced',
};

/**
 * A source in words, for its icon in the header (the tooltip and what a screen reader says):
 * `Mail, late, synced 18 min ago`. The icon's dot shows the same in colour.
 */
export function sourceSummary(
  source: SourceView,
  now: Date,
  syncEveryMs: number,
  pausedSince: string | null = null,
): string {
  const words = [source.label, FRESHNESS_WORDS[freshness(source, now, syncEveryMs, pausedSince)]];
  if (source.running) words.push('syncing now');
  else if (source.lastSucceededAt) words.push(`synced ${ago(source.lastSucceededAt, now)}`);
  return words.join(', ');
}
