import { age } from './format.js';
import type { ReviewState } from './review.js';
import type { Marker, PrView, WorkspaceView } from './view.js';

/**
 * What the three places of a row under "To review" and "My work" say (ticket, workspace or
 * "from", pull request), in plain words. Pure: no browser; the clock is passed in.
 */

/** A pull request's state, in the few words the pull request place uses. */
export type PrState =
  | 'checks failing'
  | 'conflict'
  | 'changes asked'
  | 'draft'
  | 'approved'
  | 'in review'
  | 'merged'
  | 'closed'
  /** Open, as GitHub last said of one cockpit does not follow as open (someone else's). */
  | 'open'
  /** One of the owner's, in review: who has a review request pending (`whoWaits`). */
  | `waiting on ${string}`
  /** Review threads left open on one of the owner's, waiting for their answer. */
  | `${number} to answer`;

/** What needs the author's hand: said in red. */
const PROBLEMS: ReadonlySet<PrState> = new Set(['checks failing', 'conflict', 'changes asked']);
const isProblem = (s: PrState): boolean => PROBLEMS.has(s) || s.endsWith(' to answer');

/** Reviewers named before the rest are only counted. */
const NAMED = 2;

/** `Nora`, `Nora, Ana`, `Nora, Ana +2`. */
function whoWaits(names: string[]): string {
  const named = names.slice(0, NAMED).join(', ');
  return names.length > NAMED ? `${named} +${names.length - NAMED}` : named;
}

/**
 * Where an open pull request stands (one of the owner's, or one to review), from GitHub's data:
 * what blocks it first (a conflict, failing checks, changes asked by a reviewer), then whether
 * it is a draft; with neither, approved, or else in review, which for one of the owner's with a
 * review request pending says who it waits on. The first word is the one that matters most; the
 * rest is said after it, and last the review threads waiting for the owner's answer, when there
 * are any.
 */
export function prStates(pr: PrView): PrState[] {
  const out: PrState[] = [];
  if (pr.hasConflict) out.push('conflict');
  if (pr.checksFailing) out.push('checks failing');
  if (pr.changesRequested) out.push('changes asked');
  if (pr.isDraft) out.push('draft');
  if (out.length === 0) {
    if (pr.approved) out.push('approved');
    else out.push(pr.waitingOn.length > 0 ? `waiting on ${whoWaits(pr.waitingOn)}` : 'in review');
  }
  if (pr.toAnswer > 0) out.push(`${pr.toAnswer} to answer`);
  return out;
}

/** Waiting on reviewers this long or more: said in amber. */
const WAIT_LONG_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * A state as said at `now`, and its colour: what blocks it in red; waiting on reviewers followed
 * by how long since a review was last requested (`waiting.since`), in amber from 3 days on.
 */
export function stateWord(
  s: PrState,
  waiting?: { since: string | null; now: Date },
): { text: string; tone: 'bad' | 'warn' | undefined } {
  if (isProblem(s)) return { text: s, tone: 'bad' };
  const since = s.startsWith('waiting on ') ? waiting?.since : null;
  if (!since || !waiting) return { text: s, tone: undefined };
  const long = waiting.now.getTime() - new Date(since).getTime() >= WAIT_LONG_MS;
  const ago = age(since, waiting.now);
  return { text: ago ? `${s} · ${ago}` : s, tone: long ? 'warn' : undefined };
}

const WORKSPACE_PR: ReadonlySet<string> = new Set<PrState>([
  'merged',
  'closed',
  'draft',
  'checks failing',
  'conflict',
]);

/**
 * The state of the pull request a workspace on a row of its own points to (`WorkspaceView.pr`:
 * GitHub's state when cockpit asked it, else Orca's): merged, closed or draft, failing checks, a
 * conflict; what blocks it first. Nothing when it is open and nothing is known against it.
 */
export function workspacePrStates(markers: Marker[]): PrState[] {
  const states = markers.map((m) => m.label).filter((l): l is PrState => WORKSPACE_PR.has(l));
  return [...states.filter(isProblem), ...states.filter((s) => !isProblem(s))];
}

const shortName = (repo: string) => (repo.split('/').pop() ?? repo).toLowerCase();

/**
 * The short names (`atlas`) that two or more of these repositories (`owner/name`) share: their
 * pull requests are named with the owner too.
 */
export function sharedNames(repos: Iterable<string>): Set<string> {
  const owners = new Map<string, Set<string>>();
  for (const repo of repos) {
    if (!repo) continue;
    const name = shortName(repo);
    owners.set(name, (owners.get(name) ?? new Set()).add(repo.toLowerCase()));
  }
  return new Set([...owners].filter(([, all]) => all.size > 1).map(([name]) => name));
}

/**
 * A pull request's name in its place: `atlas#415`, or `northwind/atlas#415` when another
 * repository listed has that short name too. A repository not known: `#415`; no number: the
 * repository, else "pull request".
 */
export function prName(repo: string | null, number: number | null, shared: Set<string>): string {
  const name = repo ? (shared.has(shortName(repo)) ? repo : (repo.split('/').pop() ?? repo)) : '';
  if (number === null) return name || 'pull request';
  return `${name}#${number}`;
}

/** The repository and number in a workspace's reference to its pull request (`owner/name#12`). */
export function refParts(ref: string): { repo: string | null; number: number | null } {
  const m = /^(.*)#(\d+)$/.exec(ref);
  if (!m) return { repo: null, number: null };
  return { repo: m[1] || null, number: Number(m[2]) };
}

/** A workspace's agent and its state: `claude working`, `codex idle 3 h`, `no agent`; '' unknown. */
export function agentWords(w: WorkspaceView, now: Date): string {
  if (w.agent === null) return '';
  if (w.agent === 'none') return 'no agent';
  if (w.agent.working) return `${w.agent.type} working`;
  const idle = age(w.agent.since, now);
  return idle ? `${w.agent.type} idle ${idle}` : `${w.agent.type} idle`;
}

/**
 * A review workspace's state, in a word or two at the end of a "To review" row's title line,
 * next to its actions; `reviewMarker` says it in full (its tooltip, and to a screen reader). When
 * Orca lists no agent in it, or did not say, Copy prompt follows it (next to Show).
 */
export function reviewWord(state: ReviewState): { word: string; tone: 'warn' | 'unread' | null } {
  switch (state) {
    case 'working':
      return { word: 'reviewing', tone: null };
    case 'unread':
      return { word: 'unread', tone: 'unread' };
    case 'finished':
      return { word: 'reviewed', tone: null };
    case 'no_agent':
      return { word: 'no agent seen', tone: 'warn' };
    default:
      return { word: 'agent unknown', tone: null };
  }
}
