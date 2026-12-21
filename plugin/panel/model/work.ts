import { isBotHome } from '../../../src/cleanup-rule.js';
import {
  holdsPr,
  isReviewWorkspace,
  type ReviewTarget,
  repoOfPrUrl,
} from '../../../src/review-rule.js';
import type { JsonItem } from './contract.js';
import { type PrState, prStates } from './places.js';
import { type RepoProjects, repoProjects } from './repos.js';
import { type ReviewView, reviewState, reviewsOf } from './review.js';
import { keyOf, prKey, reviewTasks, type TaskView, tasksOf, text } from './tasks.js';
import { type PrView, prView, type WorkspaceView, workspaceView } from './view.js';
import { othersWorkspaces, reviewedOf, type WaitingRow, workspaceRow } from './waiting.js';

const rec = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/**
 * "My work": the owner's tickets, pull requests and Orca workspaces as one list, a row per piece
 * of work. Pure: no clock, no browser. It only reads the store's items: what bots read is
 * unchanged.
 *
 * A row is everything the sources tie together, whatever state a pull request is in. Only these
 * links count, never a title nor a branch name:
 * - a ticket and a pull request: Notion's "Github PR" field (`data.prs`);
 * - a workspace and a pull request: the rule the review uses (`holdsPr`, `src/review-rule.ts`):
 *   GitHub says the workspace points to it (`data.pr`), and its answer decides; until GitHub has
 *   answered, Orca's link to a pull request whose branch cockpit knows (one of the owner's open
 *   ones, or one linked to a ticket, `linked_pr`, merged or closed too), while the workspace is
 *   on that branch. A main checkout is grouped by Orca's link alone, as GitHub is not asked about
 *   it. Orca's link to any other pull request is not followed: its branch is not known, so the
 *   link cannot be checked. A pull request under "To review" is listed there only: another
 *   workspace on it is a row of its own under Waiting on author (`waiting.ts`), or here until
 *   GitHub has said whose the pull request is;
 * - Start work: a ticket and the workspace it made (`data.startWork.workspace`), and the pull
 *   request that workspace last pointed to (`linked_pr`, `data.startedFor`);
 * - Add ticket: a ticket and the block it was added to (`data.tie`: its workspace, its pull
 *   request), and the pull request that workspace last pointed to, likewise.
 * Links chain: a ticket with three pull requests is one row with all three; two tickets on one
 * pull request are one row; a merged pull request keeps its workspaces and its ticket. Nothing
 * is left out of a row: every pull request and workspace of it is listed.
 *
 * A ticket (`task`, from `notion-tasks`) is listed only when it is the owner's (`data.mine`) and
 * not linked to a pull request under "To review", where it is shown instead (`reviewTasks`). A
 * review workspace (someone else's pull request) belongs to its "To review" row (`inReview`; see
 * `othersReviews`), Waiting on author's once the review is posted (`waiting.ts`), and is left out
 * here. Bots' homes are not listed here: they are the Bots line
 * (`bots.ts`). Folders that are not git and main checkouts with no agent on them are never
 * grouped: they are rows of their own, listed on demand (`hidden`). A main checkout Orca lists
 * an agent on is listed like any workspace.
 *
 * Order: the most recent activity first (the newest of its pull requests' last update, its
 * workspaces' last activity and its tickets' last edit in Notion); within a row, the same for
 * each pull request with its workspaces.
 */

/** A pull request of a row. */
export interface PrPart {
  /** `owner/name#12` lower-cased: how every source's link to it is compared. */
  key: string;
  repo: string;
  number: number;
  /** `owner/name#12`, written as GitHub writes it when cockpit has seen it so. */
  ref: string;
  /** Its page on GitHub, checked (`githubUrl`); null: shown as text. */
  url: string | null;
  /** One cockpit follows as open (the owner's, or one to review); null: not followed as open. */
  open: PrView | null;
  /**
   * Its title: GitHub's for one followed as open, else the one Orca's link to that same pull
   * request carries; null when cockpit holds none.
   */
  title: string | null;
  /** Its state: the open one's (`prStates`), else what GitHub last said (merged, closed...). */
  states: PrState[];
}

/** A part of a row: a pull request with the workspaces on it, or a workspace on none. */
export interface WorkPart {
  /** Null: a workspace on no pull request, alone in its part. */
  pr: PrPart | null;
  /** The most recently active first; empty: a pull request no workspace is on. */
  workspaces: WorkspaceView[];
  activeAt: string | null;
}

export interface WorkRow {
  /** Stable while the row's parts are: the first of its parts' and tickets' ids. */
  id: string;
  /** The newest activity of any of its parts. */
  activeAt: string | null;
  /** Its tickets, the most recently edited first; empty when there is none. */
  tasks: TaskView[];
  /** The most recently active first; empty on a ticket alone. */
  parts: WorkPart[];
}

/** Every workspace on a row, in its parts' order. */
export const rowWorkspaces = (row: WorkRow): WorkspaceView[] =>
  row.parts.flatMap((p) => p.workspaces);

export interface MyWorkView {
  rows: WorkRow[];
  /** Main checkouts with no agent, folders that are not git: shown on demand. */
  hidden: WorkRow[];
  mainCount: number;
  notGitCount: number;
  /**
   * The review workspaces left out, by the id of the "To review" pull request they belong to; a
   * further one on it by `more:<its id>` (`workLists`).
   */
  inReview: Map<string, WorkspaceView>;
  /** Each repository's Orca project, from every workspace, for both sections' headings. */
  projects: RepoProjects;
}

const newest = (a: string | null, b: string | null) => ((b ?? '') > (a ?? '') ? b : a);
const byActivity = <T extends { activeAt: string | null }>(a: T, b: T) =>
  (b.activeAt ?? '').localeCompare(a.activeAt ?? '');

/** Groups of nodes: what the links tie together, directly or through other parts. */
class Groups {
  private parent = new Map<string, string>();
  add(x: string): void {
    if (!this.parent.has(x)) this.parent.set(x, x);
  }
  root(x: string): string {
    let r = x;
    while (this.parent.get(r) !== r) r = this.parent.get(r) as string;
    this.parent.set(x, r);
    return r;
  }
  join(a: string, b: string): void {
    this.add(a);
    this.add(b);
    this.parent.set(this.root(a), this.root(b));
  }
  nodes(): string[] {
    return [...this.parent.keys()];
  }
}

const GH_STATE: Record<string, PrState> = { merged: 'merged', closed: 'closed', open: 'open' };

/**
 * @param reviewWorkspaces the workspace each listed "To review" row shows, by that pull
 *   request's id (`reviewsOf`'s answer).
 * @param onReview the tasks "To review" shows (`reviewTasks`): not listed here.
 */
export function myWork(
  items: JsonItem[],
  reviewWorkspaces: Map<string, { workspaceId: string }> = new Map(),
  onReview: ReadonlySet<string> = new Set(),
): MyWorkView {
  const live = items.filter((i) => i.goneAt === null);
  const prsByUrl = new Map<string, PrView>();
  /** The pull requests cockpit follows as open, by key: the owner's win over one to review. */
  const followed = new Map<string, PrView>();
  const mine: string[] = [];
  for (const kind of ['pr_to_review', 'pr_waiting']) {
    for (const i of live.filter((x) => x.kind === kind)) {
      const view = prView(i);
      if (view.url) prsByUrl.set(view.url, view);
      if (view.number === null) continue;
      followed.set(prKey(view.repo, view.number), view);
      if (kind === 'pr_waiting') mine.push(prKey(view.repo, view.number));
    }
  }
  const reviewOf = new Map([...reviewWorkspaces].map(([prId, r]) => [r.workspaceId, prId]));
  /** What GitHub last said of a pull request not followed as open, and how it writes its repo. */
  const said = new Map<string, { repo: string; state: PrState | null }>();
  const saw = (v: Record<string, unknown>, state: unknown) => {
    const k = keyOf(v);
    if (!k || said.has(k)) return;
    const s = state === 'open' && v.isDraft === true ? 'draft' : (GH_STATE[String(state)] ?? null);
    said.set(k, { repo: String(v.repo), state: s });
  };

  // What Orca's link from a workspace is checked against: the owner's open pull requests, and
  // the ones linked to a ticket (`linked_pr`), merged or closed too, each with its branch.
  const branchKnown: { key: string; target: ReviewTarget }[] = [
    ...mine.flatMap((k) => {
      const p = followed.get(k);
      return p?.number != null ? [{ key: k, target: { ...p, number: p.number } }] : [];
    }),
    ...live.flatMap((i) => {
      const key = i.kind === 'linked_pr' ? keyOf(i.data) : null;
      if (!key || followed.has(key)) return [];
      const { repo, number, headRef } = i.data;
      const branch = typeof headRef === 'string' ? headRef : null;
      return [{ key, target: { repo: String(repo), number: Number(number), headRef: branch } }];
    }),
  ];

  const groups = new Groups();
  const inReview = new Map<string, WorkspaceView>();
  const hidden: WorkRow[] = [];
  const workspaces = new Map<string, { w: WorkspaceView; on: string | null; item: JsonItem }>();
  const liveWorkspaces = live
    .filter((i) => i.kind === 'workspace')
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  const all: WorkspaceView[] = [];
  for (const item of liveWorkspaces) {
    saw(rec(item.data.pr), rec(item.data.pr).state);
    const w = workspaceView(item, prsByUrl);
    all.push(w);
    const reviewing = reviewOf.get(w.id);
    if (reviewing !== undefined) {
      inReview.set(reviewing, w);
      continue;
    }
    if (isBotHome(item.data)) continue;
    if (w.hidden) {
      hidden.push({ id: w.id, activeAt: w.activeAt, tasks: [], parts: [part(null, [w])] });
      continue;
    }
    const held = branchKnown.find((p) => holdsPr(p.target, item.data))?.key;
    // A pull request under To review is listed there, with its review workspace: another
    // workspace on it, until GitHub says whose it is, is a row of its own here.
    const gh = keyOf(item.data.pr);
    const on = held ?? (gh && !followed.has(gh) ? gh : null);
    workspaces.set(w.id, { w, on, item });
    groups.add(`ws:${w.id}`);
    if (on) groups.join(`ws:${w.id}`, `pr:${on}`);
  }
  for (const i of live.filter((x) => x.kind === 'linked_pr')) saw(i.data, i.state);
  // Each of the owner's open pull requests is listed, with or without anything on it.
  for (const k of mine) groups.add(`pr:${k}`);

  // Someone else's task, or one on a "To review" row, is never listed here.
  const tasks = new Map(
    tasksOf(items)
      .filter((t) => t.mine && !onReview.has(t.id))
      .map((t) => [t.id, t]),
  );
  const startedFor = live
    .filter((i) => i.kind === 'linked_pr')
    .flatMap((i) => {
      const k = keyOf(i.data);
      const ids = Array.isArray(i.data.startedFor) ? i.data.startedFor : [];
      return k ? ids.map((id) => [String(id), k] as const) : [];
    });
  for (const t of tasks.values()) {
    const node = `task:${t.id}`;
    groups.add(node);
    for (const k of t.prs) groups.join(node, `pr:${k}`);
    for (const ws of [t.startWork?.workspace, t.tie?.workspace])
      if (ws && workspaces.has(ws)) groups.join(node, `ws:${ws}`);
    if (t.tie?.pr) groups.join(node, `pr:${t.tie.pr}`);
    // A ticket whose Start work record went since the last full sync (a refused take) is still
    // named there: not followed.
    if (t.startWork || t.tie)
      for (const [id, k] of startedFor) if (id === t.id) groups.join(node, `pr:${k}`);
  }

  const byRoot = new Map<string, string[]>();
  for (const n of groups.nodes()) {
    const r = groups.root(n);
    byRoot.set(r, [...(byRoot.get(r) ?? []), n]);
  }
  const rows = [...byRoot.values()].map((nodes): WorkRow => {
    const of = (prefix: string) =>
      nodes.filter((n) => n.startsWith(prefix)).map((n) => n.slice(prefix.length));
    const ws = of('ws:').flatMap((id) => workspaces.get(id) ?? []);
    const parts = [
      ...of('pr:').map((k) => {
        const on = ws.filter((x) => x.on === k);
        return part(
          prPart(k, followed.get(k) ?? null, said.get(k), on),
          on.map((x) => x.w),
        );
      }),
      ...ws.filter((x) => !x.on).map((x) => part(null, [x.w])),
    ].sort(byActivity);
    const rowTasks = of('task:')
      .flatMap((id) => tasks.get(id) ?? [])
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
    const ids = [
      ...rowTasks.map((t) => t.id),
      ...parts.flatMap((p) => [
        p.pr?.open?.id ?? p.pr?.key ?? '',
        ...p.workspaces.map((w) => w.id),
      ]),
    ].filter(Boolean);
    return {
      id: [...ids].sort()[0] ?? '',
      activeAt: rowTasks.reduce(
        (a, t) => newest(a, t.updatedAt),
        parts.reduce<string | null>((a, p) => newest(a, p.activeAt), null),
      ),
      tasks: rowTasks,
      parts,
    };
  });

  const kindOf = (r: WorkRow) => r.parts[0]?.workspaces[0]?.noCleanUp;
  return {
    rows: rows.sort(byActivity),
    hidden: hidden.sort(byActivity),
    mainCount: hidden.filter((r) => kindOf(r) === 'main_checkout').length,
    notGitCount: hidden.filter((r) => kindOf(r) === 'not_git').length,
    inReview,
    projects: repoProjects(all),
  };
}

function part(pr: PrPart | null, workspaces: WorkspaceView[]): WorkPart {
  return {
    pr,
    workspaces,
    activeAt: workspaces.reduce((a, w) => newest(a, w.activeAt), pr?.open?.updatedAt ?? null),
  };
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function prPart(
  key: string,
  open: PrView | null,
  said: { repo: string; state: PrState | null } | undefined,
  on: { item: JsonItem }[],
): PrPart {
  const at = key.lastIndexOf('#');
  const number = Number(key.slice(at + 1));
  const repo = open?.repo ?? said?.repo ?? key.slice(0, at);
  // Orca's link names the pull request's title too: only when it is this very pull request.
  const linked = on
    .map((x) => rec(x.item.data.linkedPr))
    .find((l) => l.number === number && repoOfPrUrl(l.url)?.toLowerCase() === key.slice(0, at));
  return {
    key,
    repo,
    number,
    ref: `${repo}#${number}`,
    url: open?.url ?? (REPO.test(repo) ? `https://github.com/${repo}/pull/${number}` : null),
    open,
    title: open?.title ?? text(linked?.title, 300),
    states: open ? prStates(open) : said?.state ? [said.state] : [],
  };
}

/**
 * The review requests whose workspace "To review" shows: all but the owner's own pull requests
 * (GitHub can ask the owner to review their own through a team). A workspace on one of those
 * is the owner's work, under its row here, not a review workspace.
 */
function othersReviews(reviews: PrView[], items: JsonItem[]): PrView[] {
  const key = (repo: string, n: number | null) => `${repo.toLowerCase()}#${n}`;
  const mine = new Set(
    items
      .filter((i) => i.kind === 'pr_waiting' && i.goneAt === null)
      .map(prView)
      .map((p) => key(p.repo, p.number)),
  );
  return reviews.filter((p) => !mine.has(key(p.repo, p.number)));
}

/**
 * "To review"'s review workspaces and tasks, its Waiting on author group, and "My work", as the
 * panel shows them: each review request from someone else, and each pull request the owner
 * reviewed, shows its review workspace (`reviewsOf`), its further workspaces (`more`) and the
 * tasks linked to it (`reviewTasks`); a workspace on someone else's pull request that none of
 * them holds, and no ticket of the owner's is tied to, is a Waiting on author row of its own; My
 * work lists everything else.
 */
export function workLists(
  reviews: PrView[],
  items: JsonItem[],
): {
  reviewing: Map<string, ReviewView>;
  tasks: Map<string, TaskView[]>;
  waiting: WaitingRow[];
  /** Further workspaces on a To review row's pull request, by its id: one row per pull request. */
  more: Map<string, WorkspaceView[]>;
  work: MyWorkView;
} {
  const reviewed = reviewedOf(items, reviews);
  const reviewing = reviewsOf(
    othersReviews([...reviews, ...reviewed.map((r) => r.pr)], items),
    items,
  );
  // An approval asks nothing more of the owner: listed only while their workspace is on it.
  const kept = reviewed.filter((r) => r.verdict !== 'you approved' || reviewing.has(r.pr.id));
  const held = new Set([...reviewing.values()].map((r) => r.workspaceId));
  // Start work or Add ticket tied it to a ticket of the owner's: it stays with it in My work.
  for (const t of tasksOf(items).filter((x) => x.mine))
    for (const w of [t.startWork?.workspace, t.tie?.workspace]) if (w) held.add(w);
  const listed = [...reviews, ...kept.map((r) => r.pr)];
  const more = new Map<string, string[]>();
  const alone: WaitingRow[] = [];
  for (const ws of othersWorkspaces(items, held)) {
    const on = listed.find(
      (p) => p.number !== null && isReviewWorkspace({ ...p, number: p.number }, ws.data),
    );
    if (on) more.set(on.id, [...(more.get(on.id) ?? []), ws.id]);
    else {
      const row = workspaceRow(ws);
      reviewing.set(row.pr.id, { workspaceId: ws.id, title: ws.title, ...reviewState(ws) });
      listed.push(row.pr);
      alone.push(row);
    }
  }
  const waiting = [...kept, ...alone].sort((a, b) =>
    (b.pr.updatedAt ?? '').localeCompare(a.pr.updatedAt ?? ''),
  );
  const tasks = reviewTasks(reviews, items);
  // A ticket on one of the owner's own pull requests stays on that row of My work.
  const placed = new Set([...tasks.values()].flat().map((t) => t.id));
  const own = new Set(
    items.flatMap((i) =>
      i.kind === 'pr_waiting' && i.goneAt === null ? (keyOf(i.data) ?? []) : [],
    ),
  );
  for (const [id, ts] of reviewTasks(
    kept.map((r) => r.pr),
    items,
  )) {
    const left = ts.filter((t) => !placed.has(t.id) && !t.prs.some((k) => own.has(k)));
    if (left.length > 0) tasks.set(id, left);
  }
  const onReview = new Set([...tasks.values()].flat().map((t) => t.id));
  const extra = [...more.values()].flat().map((id) => [`more:${id}`, { workspaceId: id }] as const);
  const work = myWork(items, new Map([...reviewing, ...extra]), onReview);
  const views = new Map(
    [...more].map(([id, ws]) => [id, ws.flatMap((w) => work.inReview.get(`more:${w}`) ?? [])]),
  );
  return { reviewing, tasks, waiting, more: views, work };
}
