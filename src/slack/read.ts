import { arr, bool, type Json, num, obj, str } from '../lib/json.js';
import { visible } from '../lib/words.js';
import { call, connection, type SlackDeps, SlackError, USER_ID } from './api.js';

/**
 * `cockpit slack search` and `cockpit slack users`: what Slack answers, passed through to the bot
 * that asked and never stored or logged. Messages, names and titles are other people's words.
 */

export const SEARCH_LIMIT = 20;
/** search.messages' own `count` cap: one page, never more. */
export const SEARCH_MAX = 100;
/** A message's text is cut here: enough to brief from, and a 40,000-character paste is not. */
const TEXT_MAX = 4_000;
const NAME_MAX = 200;
const USERS_PAGE = '200';
/** 5,000 members at most: a larger workspace answers `complete: false`. */
const MAX_USER_PAGES = 25;
/** users.list is Tier 2 (20+ a minute): one page every 3 seconds stays under it. */
const USERS_GAP_MS = 3_000;

const CHANNEL_ID = /^[CDG][A-Z0-9]{2,30}$/;
/** A message's `ts`: seconds and microseconds. */
const TS = /^\d{9,11}\.\d{6}$/;

export interface SlackMessage {
  channel: { id: string | null; name: string | null };
  author: { id: string | null; name: string | null };
  at: string | null;
  ts: string | null;
  permalink: string | null;
  threadTs: string | null;
  text: string;
  textCut: boolean;
}

export interface SlackUser {
  id: string;
  name: string | null;
  realName: string | null;
  displayName: string | null;
  title: string | null;
  deleted: boolean;
  bot: boolean;
  email: string | null;
}

/** One line of someone's words: control characters gone, cut at `NAME_MAX`. Empty is null. */
function short(v: unknown): string | null {
  const s = str(v);
  if (s === null) return null;
  const t = visible(s, { oneLine: true }).trim();
  if (!t) return null;
  return t.length > NAME_MAX ? `${t.slice(0, NAME_MAX)}…` : t;
}

/** A permalink only if it is on Slack, over https, with no user or password in it. */
function permalink(v: unknown): URL | null {
  const s = str(v);
  if (!s) return null;
  try {
    const u = new URL(s);
    const onSlack = u.hostname === 'slack.com' || u.hostname.endsWith('.slack.com');
    return u.protocol === 'https:' && onSlack && !u.username && !u.password ? u : null;
  } catch {
    return null;
  }
}

function message(raw: Json): SlackMessage {
  const channel = obj(raw.channel);
  const channelId = str(channel?.id);
  const user = str(raw.user);
  const ts = str(raw.ts);
  const link = permalink(raw.permalink);
  // A reply's match may lack `thread_ts`; its permalink then carries it (`?thread_ts=`).
  const threadTs = str(raw.thread_ts) ?? link?.searchParams.get('thread_ts') ?? null;
  const text = visible(str(raw.text) ?? '');
  const textCut = text.length > TEXT_MAX;
  return {
    channel: {
      id: channelId && CHANNEL_ID.test(channelId) ? channelId : null,
      name: short(channel?.name),
    },
    author: { id: user && USER_ID.test(user) ? user : null, name: short(raw.username) },
    at: ts && TS.test(ts) ? new Date(Number(ts) * 1000).toISOString() : null,
    ts: ts && TS.test(ts) ? ts : null,
    permalink: link?.href ?? null,
    threadTs: threadTs && TS.test(threadTs) ? threadTs : null,
    text: textCut ? `${text.slice(0, TEXT_MAX)}…` : text,
    textCut,
  };
}

/**
 * Slack's own search with the query as given (its syntax: `from:`, `in:`, `after:`, quotes),
 * newest first: one request, at most `SEARCH_MAX` messages. A rate-limit answer throws
 * (`call`); nothing is retried.
 */
export async function searchMessages(
  deps: SlackDeps,
  query: string,
  limit: number,
): Promise<{ total: number | null; messages: SlackMessage[] }> {
  const { token } = await connection(deps.keychain);
  const a = await call(deps, token, 'search.messages', {
    query,
    count: String(limit),
    sort: 'timestamp',
    sort_dir: 'desc',
    highlight: 'false',
  });
  const found = obj(a.body.messages);
  if (!found || !Array.isArray(found.matches))
    throw new SlackError('Slack answered search.messages without its list of messages');
  const matches = found.matches.map(obj).filter((m): m is Json => m !== undefined);
  return {
    total: num(found.total),
    messages: matches.slice(0, limit).map(message),
  };
}

function user(raw: Json): SlackUser | null {
  const id = str(raw.id);
  if (!id || !USER_ID.test(id)) return null;
  const profile = obj(raw.profile);
  return {
    id,
    name: short(raw.name),
    realName: short(profile?.real_name) ?? short(raw.real_name),
    displayName: short(profile?.display_name),
    title: short(profile?.title),
    deleted: bool(raw.deleted) === true,
    // Slackbot is not marked `is_bot`, by Slack's own users.list example.
    bot: bool(raw.is_bot) === true || id === 'USLACKBOT',
    // Given only with `users:read.email`, which cockpit does not ask for.
    email: short(profile?.email),
  };
}

/**
 * Every member of the workspace, one page of 200 every 3 seconds, at most `MAX_USER_PAGES`;
 * `complete` says whether that was all. A rate-limit answer throws (`call`); nothing is retried.
 */
export async function listUsers(
  deps: SlackDeps,
): Promise<{ users: SlackUser[]; complete: boolean }> {
  const { token } = await connection(deps.keychain);
  const users: SlackUser[] = [];
  let cursor = '';
  for (let page = 0; page < MAX_USER_PAGES; page++) {
    if (page > 0) await deps.sleep(USERS_GAP_MS);
    const a = await call(deps, token, 'users.list', {
      limit: USERS_PAGE,
      ...(cursor ? { cursor } : {}),
    });
    if (!Array.isArray(a.body.members))
      throw new SlackError('Slack answered users.list without its list of members');
    for (const m of arr(a.body.members)) {
      const o = obj(m);
      const u = o ? user(o) : null;
      if (u) users.push(u);
    }
    cursor = str(obj(a.body.response_metadata)?.next_cursor) ?? '';
    if (!cursor) return { users, complete: true };
  }
  return { users, complete: false };
}
