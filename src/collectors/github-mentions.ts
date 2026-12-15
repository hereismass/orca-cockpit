import { parseJsonOutput } from '../lib/exec.js';
import { mapLimited } from '../lib/git.js';
import { arr, type Json, obj, str } from '../lib/json.js';
import { toIso } from '../lib/time.js';
import { graphql, graphqlError, graphqlErrors, isRefusal } from './github-api.js';
import { isBot } from './github-pr-item.js';
import type { CollectorContext, ItemInput } from './types.js';
import { GITHUB_SOURCE } from './workspace-pr.js';

/**
 * The `mention` items: GitHub's own unread notifications of a mention of the owner, or of a
 * team of theirs, on a pull request or an issue. One leaves when GitHub marks it read (the owner
 * opened it there). Who mentioned them, and when, is the newest comment, review or description
 * that holds the mention since the notification was last read, looked up in a call per 5
 * mentions; nothing of its words is kept.
 */

export const KIND_MENTION = 'mention';

const REASONS = new Set(['mention', 'team_mention']);
/** GitHub's largest notifications page. */
const PAGE_SIZE = 50;
/** Pages read at most: past this many unread notifications, none is marked gone. */
const MAX_PAGES = 10;
/**
 * Pull requests and issues per call: their comments' words make a heavy answer. On 2026-12-15,
 * 10 busy pull requests (up to 44 comments and 67 reviews) took 2 s and 413 KiB in one call, 5
 * took 1.1 s and 165 KiB.
 */
const PER_CALL = 5;
/** A notification thread's id, which the item's id holds. */
const THREAD_ID = /^\d+$/;
/** The API address of a notification's pull request or issue. */
const SUBJECT_URL =
  /^https:\/\/api\.github\.com\/repos\/([\w.-]+)\/([\w.-]+)\/(pulls|issues)\/(\d+)$/;
const LOGIN = /^[A-Za-z0-9-]+$/;

const mentionId = (thread: string) => `${GITHUB_SOURCE}:${KIND_MENTION}:${thread}`;

interface Mention {
  thread: string;
  reason: string;
  owner: string;
  name: string;
  number: number;
  type: 'pull_request' | 'issue';
  title: string;
  updatedAt: string | null;
  /** When the owner last read the notification: a mention before it was read already. */
  lastReadAt: string | null;
}

export interface MentionLookup {
  items: ItemInput[];
  /** Every unread notification was read: a mention missing from `items` is gone. */
  complete: boolean;
  warnings: string[];
}

/** The unread notifications the owner takes part in, page by page (mentions are among them). */
async function unread(ctx: CollectorContext): Promise<{ list: Json[]; complete: boolean }> {
  const list: Json[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const path = `notifications?participating=true&per_page=${PAGE_SIZE}&page=${page}`;
    const body = parseJsonOutput('gh api notifications', await ctx.run('gh', ['api', path]));
    if (!Array.isArray(body)) throw new Error('gh api notifications: unexpected response');
    list.push(...body.map(obj).filter((n): n is Json => n !== undefined));
    if (body.length < PAGE_SIZE) return { list, complete: true };
  }
  return { list, complete: false };
}

function mention(n: Json): Mention | 'other' | null {
  const reason = str(n.reason);
  const thread = str(n.id);
  if (!reason || !REASONS.has(reason) || n.unread !== true || !thread || !THREAD_ID.test(thread))
    return null;
  const subject = obj(n.subject);
  const m = SUBJECT_URL.exec(str(subject?.url) ?? '');
  if (!m?.[1] || !m[2] || !m[4]) return 'other';
  return {
    thread,
    reason,
    owner: m[1],
    name: m[2],
    number: Number(m[4]),
    type: m[3] === 'pulls' ? 'pull_request' : 'issue',
    title: str(subject?.title) ?? `${m[1]}/${m[2]}#${m[4]}`,
    updatedAt: toIso(n.updated_at),
    lastReadAt: toIso(n.last_read_at),
  };
}

const AUTHOR = 'author { __typename login }';
const SAID = `${AUTHOR} body`;
const FIELDS = `${SAID} createdAt comments(last: 30) { nodes { ${SAID} createdAt } }`;
const PR_FIELDS = `reviews(last: 20) { nodes { ${SAID} submittedAt comments(first: 30) { nodes { ${SAID} createdAt } } } }`;

/** Each mention's pull request or issue: who wrote what, when. Null: GitHub refused or has none. */
async function lookup(ctx: CollectorContext, list: Mention[]): Promise<(Json | null)[]> {
  const chunks: Mention[][] = [];
  for (let i = 0; i < list.length; i += PER_CALL) chunks.push(list.slice(i, i + PER_CALL));
  const answers = await mapLimited(
    chunks,
    async (chunk) => {
      const decls: string[] = [];
      const parts: string[] = [];
      const vars: Record<string, string | number> = {};
      chunk.forEach((m, i) => {
        decls.push(`$o${i}: String!`, `$n${i}: String!`, `$p${i}: Int!`);
        Object.assign(vars, { [`o${i}`]: m.owner, [`n${i}`]: m.name, [`p${i}`]: m.number });
        parts.push(
          `a${i}: repository(owner: $o${i}, name: $n${i}) { issueOrPullRequest(number: $p${i}) { ... on Issue { ${FIELDS} } ... on PullRequest { ${FIELDS} ${PR_FIELDS} } } }`,
        );
      });
      const body = await graphql(
        ctx,
        `query(${decls.join(', ')}) {\n  ${parts.join('\n  ')}\n}`,
        vars,
      );
      // A refused or missing one is told by its alias: its mention shows without who and when.
      const other = graphqlErrors(body).filter((e) => {
        const alias = str(arr(e.path)[0]);
        return !(alias && /^a\d+$/.test(alias) && (isRefusal(e) || e.type === 'NOT_FOUND'));
      });
      if (other.length > 0) throw graphqlError(other);
      const data = obj(body.data);
      return chunk.map((_, i) => obj(obj(data?.[`a${i}`])?.issueOrPullRequest) ?? null);
    },
    3,
  );
  return answers.flat();
}

/** `@login`, or for a team mention `@owner/team`, standing alone. */
function pattern(m: Mention, viewer: string): RegExp {
  const who = m.reason === 'team_mention' ? `${m.owner.replace(/\./g, '\\.')}/[\\w-]+` : viewer;
  return new RegExp(`(^|[^\\w/])@${who}(?![\\w/-])`, 'i');
}

/**
 * The newest comment, review or description that holds the mention, written since the
 * notification was last read (a thread keeps its reason `mention` for later comments): a
 * person's before a bot's, as a bot often quotes a description. Null when none read holds it.
 */
function whoMentioned(
  node: Json,
  m: Mention,
  viewer: string,
): { by: string | null; at: string } | null {
  const said: { author: Json | undefined; body: string; at: string | null }[] = [];
  const add = (n: Json | undefined, at: unknown) =>
    said.push({ author: obj(n?.author), body: str(n?.body) ?? '', at: toIso(at) });
  add(node, node.createdAt);
  for (const c of arr(obj(node.comments)?.nodes).map(obj)) add(c, c?.createdAt);
  for (const r of arr(obj(node.reviews)?.nodes).map(obj)) {
    add(r, r?.submittedAt);
    for (const c of arr(obj(r?.comments)?.nodes).map(obj)) add(c, c?.createdAt);
  }
  const re = pattern(m, viewer);
  const found = said
    .filter(
      (s): s is typeof s & { at: string } =>
        s.at !== null && s.at > (m.lastReadAt ?? '') && re.test(s.body),
    )
    .map((s) => ({
      by: str(s.author?.login),
      at: s.at,
      bot: isBot(s.author),
    }))
    .sort((a, b) => Number(a.bot) - Number(b.bot) || b.at.localeCompare(a.at));
  const first = found[0];
  return first ? { by: first.by, at: first.at } : null;
}

/** The owner's unread mentions. A failed read throws: the caller keeps the stored ones. */
export async function lookupMentions(
  ctx: CollectorContext,
  viewer: string | null,
): Promise<MentionLookup> {
  const { list, complete } = await unread(ctx);
  const read = list.map(mention);
  const mentions = read.filter((m): m is Mention => m !== null && m !== 'other');
  const others = read.filter((m) => m === 'other').length;
  // Without the owner's login, who mentioned them cannot be found.
  const known = viewer !== null && LOGIN.test(viewer);
  const nodes = known ? await lookup(ctx, mentions) : mentions.map(() => null);
  const items = mentions.flatMap((m, i): ItemInput[] => {
    const node = nodes[i];
    const found = node && known ? whoMentioned(node, m, viewer) : null;
    // Read since its last mention, and unread again by a later comment that holds none: GitHub
    // keeps the thread's reason, but there is no new mention to show.
    if (node && known && !found && m.lastReadAt) return [];
    const repo = `${m.owner}/${m.name}`;
    const item: ItemInput = {
      id: mentionId(m.thread),
      kind: KIND_MENTION,
      title: m.title,
      url: `https://github.com/${repo}/${m.type === 'pull_request' ? 'pull' : 'issues'}/${m.number}`,
      state: null,
      sourceUpdatedAt: m.updatedAt,
      data: {
        thread: m.thread,
        reason: m.reason,
        repo,
        number: m.number,
        type: m.type,
        by: found?.by ?? null,
        mentionedAt: found?.at ?? null,
      },
    };
    return [item];
  });
  return {
    items,
    complete,
    warnings: [
      complete
        ? null
        : `More than ${MAX_PAGES * PAGE_SIZE} unread GitHub notifications: only the newest were read for mentions, and none was marked gone.`,
      others > 0
        ? `${others} unread mention${others === 1 ? '' : 's'} on GitHub not on a pull request or an issue (a discussion, a commit) ${others === 1 ? 'is' : 'are'} not shown: see them in GitHub's notifications.`
        : null,
    ].filter((w): w is string => w !== null),
  };
}
