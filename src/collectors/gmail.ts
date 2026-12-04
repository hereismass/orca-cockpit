import { parseJsonOutput } from '../lib/exec.js';
import { arr, num, obj, str, truncate } from '../lib/json.js';
import { orcaCommand, orcaEnv } from '../lib/orca.js';
import { oneLine } from '../lib/words.js';
import { type MailRule, SEARCH_LIMIT } from '../mail-rule.js';
import type { MailSetting } from '../settings.js';
import type { ItemRow } from '../store/rows.js';
import type { Collector, CollectorContext, ItemInput } from './types.js';

/**
 * The owner's unread Primary mail (or important mail, per account: `QUERIES`) from the Gmail
 * accounts named in the settings file (`mail`), read through Orca: one `orca gmail search` per
 * account per sync, and nothing else. Never `orca gmail read`, and never anything that changes
 * the mailbox: no mark as read, archive, label, draft or send.
 *
 * What is stored is what the panel's row needs: the sender's name, the subject (the item's
 * title), the snippet the search gives (cleaned and capped: `cleanSnippet`), the time, the
 * thread's id and whether the account is work or personal. Sender, subject and snippet are
 * someone else's words: stored as text, never acted on.
 *
 * A thread that is read, archived or no longer in Primary (or important) leaves the search, so
 * the next sync marks it gone; so does one older than 7 days. The search gives the newest
 * `SEARCH_LIMIT` threads at most: when an account gives that many, only its mail newer than the
 * oldest given, or older than 7 days, can be marked gone, and the sync warns. A gone mail's subject, sender and
 * snippet are blanked at once (`forget`), and none is ever written to the change log
 * (`volatileFields`): the row keeps only the account, its mark, the thread id and its times.
 */

export const SOURCE = 'gmail';
export const KIND_MAIL = 'mail';

/**
 * Unread, in the inbox, from the last 7 days: in Gmail's Primary tab (what that inbox shows
 * there, which for an inbox without an Updates tab includes its updates), or marked important.
 */
/** How far back the search looks, as `newer_than:7d` says in each query. */
const WINDOW_MS = 7 * 24 * 3_600_000;
export const QUERIES: Record<MailRule, string> = {
  primary: 'is:unread in:inbox category:primary newer_than:7d',
  important: 'is:unread is:important in:inbox newer_than:7d',
};
const SUBJECT_MAX = 300;
const FROM_MAX = 120;
export const SNIPPET_MAX = 200;
const CALL_TIMEOUT_MS = 60_000;

/** Orca's ref of a thread: `gmail:thread:` and Gmail's hex id (`THREAD_ID`). */
const THREAD_REF = /^gmail:thread:([0-9a-f]{1,32})$/;

export function itemId(account: string, threadId: string): string {
  return `${SOURCE}:${KIND_MAIL}:${account.toLowerCase()}:${threadId}`;
}

/**
 * The sender as a person reads it: the name in `Name <address>`, without its quotes, or the
 * address when there is no name.
 */
export function senderName(from: unknown): string | null {
  const v = oneLine(str(from) ?? '');
  if (!v) return null;
  const m = /^(.*?)\s*<([^<>]*)>$/.exec(v);
  const name = (m ? m[1] : v)?.replace(/^"(.*)"$/, '$1').trim();
  return name || m?.[2]?.trim() || null;
}

/** The snippet as one line (`oneLine`), at most `SNIPPET_MAX` characters and then `…`, or null. */
export function cleanSnippet(v: unknown): string | null {
  const s = str(v);
  const text = s ? oneLine(s) : '';
  if (!text) return null;
  const chars = [...text];
  return chars.length > SNIPPET_MAX ? `${chars.slice(0, SNIPPET_MAX).join('').trimEnd()}…` : text;
}

/** One account's matching threads, newest first, as items; `oldest` (epoch ms) when the search
 * gave its full `SEARCH_LIMIT`, so older threads may be left out of the answer. */
async function accountItems(
  ctx: CollectorContext,
  m: MailSetting,
): Promise<{ items: ItemInput[]; oldest: number | null }> {
  const command = orcaCommand(ctx.env);
  const what = `${command} gmail search`;
  const result = await ctx.run(
    command,
    // `--name=value`: a value can never be read as a flag. The query is one of two fixed ones.
    [
      'gmail',
      'search',
      QUERIES[m.rule],
      `--account=${m.account}`,
      `--limit=${SEARCH_LIMIT}`,
      '--json',
    ],
    { timeoutMs: CALL_TIMEOUT_MS, env: orcaEnv(ctx.env) },
  );
  const body = obj(parseJsonOutput(what, result));
  if (!body) throw new Error(`${what}: output is not a JSON object`);
  if (body.ok === false) {
    const e = obj(body.error);
    throw new Error(`${what} failed: ${str(e?.message) ?? str(e?.code) ?? 'unknown error'}`);
  }
  if (result.code !== 0) throw new Error(`${what} exited with code ${result.code}`);
  const res = obj(body.result);
  if (!res || !Array.isArray(res.threads)) {
    throw new Error(`${what}: no "threads" list in the output (has the format changed?)`);
  }
  const out: ItemInput[] = [];
  for (const t of arr(res.threads)) {
    const thread = obj(t);
    const id = THREAD_REF.exec(str(thread?.ref) ?? '')?.[1];
    if (!thread || !id || thread.unread === false) continue;
    const at = num(thread.at);
    out.push({
      id: itemId(m.account, id),
      kind: KIND_MAIL,
      title: truncate(oneLine(str(thread.subject) ?? '') || null, SUBJECT_MAX) ?? '(no subject)',
      url: null,
      state: 'unread',
      sourceUpdatedAt: at !== null ? new Date(at).toISOString() : null,
      data: {
        account: m.account,
        kind: m.kind,
        from: truncate(senderName(thread.from), FROM_MAX),
        snippet: cleanSnippet(thread.snippet),
        threadId: id,
      },
    });
  }
  const capped = res.threads.length >= SEARCH_LIMIT;
  const times = arr(res.threads).map((t) => num(obj(t)?.at));
  // A thread with no time could be the oldest: then the answer speaks for none of the rest.
  const oldest = times.includes(null) ? Number.POSITIVE_INFINITY : Math.min(...(times as number[]));
  return { items: out, oldest: capped ? oldest : null };
}

const sameAccount = (a: unknown, b: string) =>
  typeof a === 'string' && a.toLowerCase() === b.toLowerCase();

export const gmail: Collector = {
  name: SOURCE,
  kinds: [KIND_MAIL],
  // Someone else's words: stored on the row while the mail is listed, never in `changes`.
  volatileFields: [/^title$/, /^data\.from$/, /^data\.snippet$/],
  forget: (row) => ({ title: '', data: { ...row.data, from: null, snippet: null } }),

  async sync(ctx) {
    const { mail: accounts, ignored } = ctx.settings();
    // An account left out for an error in the settings keeps its rows, as a failed one does.
    const held = ignored.includes('mail');
    const read = (row: { data: Record<string, unknown> }) =>
      !held || accounts.some((m) => sameAccount(row.data.account, m.account));
    // Nothing configured: no call, and any mail stored before is marked gone.
    if (accounts.length === 0) return held ? { items: [], covers: () => false } : { items: [] };
    const answers = await Promise.all(
      accounts.map((m) =>
        accountItems(ctx, m).then(
          (r) => ({ m, ...r, error: null as string | null }),
          (err: unknown) => ({
            m,
            items: [] as ItemInput[],
            oldest: null,
            error: err instanceof Error ? err.message : String(err),
          }),
        ),
      ),
    );
    const failed = answers.filter((a) => a.error !== null);
    // A failed account keeps its rows as they were; an account no longer configured keeps none.
    // An account that gave its full search speaks only for mail newer than the oldest it gave,
    // and for mail past the search's 7 days, which it can no longer list.
    const capped = answers.filter((a) => a.oldest !== null);
    const outOfWindow = ctx.now.getTime() - WINDOW_MS;
    const covers = (row: ItemRow) => {
      const at = Date.parse(row.sourceUpdatedAt ?? '');
      return (
        read(row) &&
        !failed.some((a) => sameAccount(row.data.account, a.m.account)) &&
        capped.every(
          (a) =>
            !sameAccount(row.data.account, a.m.account) ||
            at > (a.oldest as number) ||
            at < outOfWindow,
        )
      );
    };
    const errors = failed.map((a) => `${a.m.account}: ${a.error}`);
    if (failed.length === accounts.length) return { items: [], covers, error: errors.join('; ') };
    const warnings = [
      ...errors.map((e) => `${e.replace(/\.$/, '')}; its mail is as of its last sync`),
      ...capped.map(
        (a) =>
          `${a.m.account}: more than ${SEARCH_LIMIT} unread threads; mail older than the newest ${SEARCH_LIMIT} is as of the last sync that listed it`,
      ),
    ];
    return {
      items: answers.flatMap((a) => a.items),
      covers,
      ...(warnings.length ? { warnings } : {}),
    };
  },

  // Mail is read one search per account: there is no single-thread refresh.
  handles: () => false,
  async refresh() {
    throw new Error(`${SOURCE} has no single-item refresh; run \`cockpit sync ${SOURCE}\``);
  },
};
