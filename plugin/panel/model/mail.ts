import { SEARCH_LIMIT } from '../../../src/mail-rule.js';
import type { JsonItem } from './contract.js';

/**
 * The owner's unread mail (`gmail` items, docs/json.md) as the Mail section shows it:
 * one list, newest first, at most `PER_ACCOUNT` rows per account, and a line saying how many
 * more an account has. Pure.
 *
 * Sender, subject and snippet are someone else's words: they are only ever shown as text.
 */

/** Rows shown per account. */
const PER_ACCOUNT = 5;

interface MailRow {
  id: string;
  from: string;
  subject: string;
  /** A line of the mail's text; empty when the search gave none. */
  snippet: string;
  kind: 'work' | 'personal' | null;
}

export interface MailView {
  rows: MailRow[];
  /** One line per account with more than it shows: `8 more personal`, `45+ more work`. */
  more: { account: string; text: string }[];
  /** Every unread thread listed, shown or not. */
  total: number;
}

const time = (v: unknown): number => {
  const t = typeof v === 'string' ? new Date(v).getTime() : Number.NaN;
  return Number.isNaN(t) ? 0 : t;
};

export function mailView(items: JsonItem[]): MailView {
  const all = items
    .filter((i) => i.kind === 'mail' && i.goneAt === null)
    .sort((a, b) => time(b.updatedAt) - time(a.updatedAt) || a.id.localeCompare(b.id));
  const byAccount = new Map<string, JsonItem[]>();
  for (const i of all) {
    const account = String(i.data.account ?? '').toLowerCase();
    byAccount.set(account, [...(byAccount.get(account) ?? []), i]);
  }
  const shown = new Set<string>();
  const more: MailView['more'] = [];
  for (const [account, list] of byAccount) {
    for (const i of list.slice(0, PER_ACCOUNT)) shown.add(i.id);
    const extra = list.length - PER_ACCOUNT;
    if (extra <= 0) continue;
    const kind = kindOf(list[0]?.data.kind);
    // A full search may have left some out: say "at least".
    const n = list.length >= SEARCH_LIMIT ? `${extra}+` : String(extra);
    more.push({ account, text: `${n} more${kind ? ` ${kind}` : ''}` });
  }
  const rows = all
    .filter((i) => shown.has(i.id))
    .map((i) => ({
      id: i.id,
      from: typeof i.data.from === 'string' && i.data.from ? i.data.from : '(unknown sender)',
      subject: i.title,
      snippet: typeof i.data.snippet === 'string' ? i.data.snippet : '',
      kind: kindOf(i.data.kind),
    }));
  return { rows, more, total: all.length };
}

function kindOf(v: unknown): 'work' | 'personal' | null {
  return v === 'work' || v === 'personal' ? v : null;
}
