import { githubUrl } from '../../../src/link-rule.js';
import type { JsonItem } from './contract.js';
import { age } from './format.js';
import type { PrView } from './view.js';

/**
 * To review's "Back to you" and "Mentions", and the mention line on a row of My work. Pure.
 *
 * A pull request to review is back to the owner when GitHub's answer says so
 * (`data.backToYou`, decided by the collector), or when an unread mention of them is on it. A
 * mention on a pull request listed under To review or My work shows on that row; the others are
 * the Mentions group. A dismissed mention (`data.dismissedAt`) shows nowhere.
 */

export interface MentionView {
  id: string;
  /** `owner/name#12` lower-cased, as My work compares pull requests (`PrPart.key`). */
  key: string;
  repo: string;
  number: number;
  title: string;
  /** Its page on GitHub, checked (`githubUrl`); null: shown as text. */
  url: string | null;
  /** Who mentioned the owner; null when not found. */
  by: string | null;
  /** When; the notification's last update when the mention was not found. */
  at: string | null;
}

export interface BackRow {
  pr: PrView;
  /** What happened, without its age (`backLine`). */
  what: string;
  /** The newest of what happened and the mention. */
  at: string | null;
}

export interface ToReviewView {
  /** Newest first. */
  back: BackRow[];
  /** The other pull requests to review, in `reviewRequests`'s order. */
  rest: PrView[];
  /** Mentions on no listed pull request, newest first. */
  mentions: MentionView[];
  /** Mentions on a pull request of My work, by `PrPart.key`: shown on its row. */
  onWork: Map<string, MentionView>;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const newest = (...at: (string | null)[]) =>
  at.reduce<string | null>((a, b) => ((b ?? '') > (a ?? '') ? b : a), null);

/** The unread mentions not dismissed, newest first. */
export function mentionsOf(items: JsonItem[]): MentionView[] {
  return items
    .filter((i) => i.kind === 'mention' && i.goneAt === null && !i.data.dismissedAt)
    .flatMap((i) => {
      const repo = str(i.data.repo);
      const number = num(i.data.number);
      if (!repo || number === null) return [];
      return [
        {
          id: i.id,
          key: `${repo}#${number}`.toLowerCase(),
          repo,
          number,
          title: i.title,
          url: githubUrl(i.url),
          by: str(i.data.by),
          at: str(i.data.mentionedAt) ?? i.updatedAt,
        },
      ];
    })
    .sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''));
}

/**
 * `jo replied to your 3 comments and asked again`, `jo answered you` (the author), `sam
 * commented` (anyone else), `jo asked you again`, ...
 */
function happened(pr: PrView, mention: MentionView | undefined): string {
  const b = pr.back;
  const words: string[] = [];
  if (b) {
    const said =
      b.replies > 0
        ? `replied to your ${b.replies === 1 ? 'comment' : `${b.replies} comments`}`
        : b.comments > 0
          ? b.by !== null && b.by === pr.author
            ? 'answered you'
            : 'commented'
          : null;
    const what = said
      ? `${said}${b.askedAgain ? ' and asked again' : ''}`
      : b.askedAgain
        ? 'asked you again'
        : 'answered';
    words.push(`${b.by ?? 'Someone'} ${what}`);
    if (b.commits > 0) words.push(`${b.commits} commit${b.commits === 1 ? '' : 's'} since`);
  }
  if (mention) {
    const same = b && mention.by === b.by;
    words.push(`@ ${same || !mention.by ? '' : `${mention.by} `}mentioned you`);
  }
  return words.join(' · ');
}

/** To review in its groups, and where each mention shows. */
export function toReviewView(
  prs: PrView[],
  mentions: MentionView[],
  /** My work's rows: a mention on one of their pull requests shows there. */
  work: { parts: { pr: { key: string } | null }[] }[],
): ToReviewView {
  const byKey = new Map(mentions.map((m) => [m.key, m]));
  const key = (p: PrView) => p.ref.toLowerCase();
  const back: BackRow[] = [];
  const rest: PrView[] = [];
  for (const pr of prs) {
    const mention = byKey.get(key(pr));
    if (!pr.back && !mention) rest.push(pr);
    else
      back.push({
        pr,
        what: happened(pr, mention),
        at: newest(pr.back?.at ?? null, mention?.at ?? null),
      });
  }
  back.sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''));
  const onWork = new Set(work.flatMap((r) => r.parts.flatMap((p) => (p.pr ? [p.pr.key] : []))));
  const listed = new Set([...prs.map(key), ...onWork]);
  return {
    back,
    rest,
    mentions: mentions.filter((m) => !listed.has(m.key)),
    onWork: new Map(mentions.filter((m) => onWork.has(m.key)).map((m) => [m.key, m])),
  };
}

/** A Back to you row's line: what happened, and how long ago. */
export function backLine(row: BackRow, now: Date): string {
  return [row.what, age(row.at, now)].filter(Boolean).join(' · ');
}

/** The line on a row of My work with a mention on one of its pull requests. */
export function mentionLine(m: MentionView, now: Date): string {
  return [`@ ${m.by ? `${m.by} ` : ''}mentioned you`, age(m.at, now)].filter(Boolean).join(' · ');
}
