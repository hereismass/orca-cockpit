import { arr, bool, type Json, num, obj, str } from '../lib/json.js';
import type { ItemRow } from '../store/rows.js';
import {
  graphql,
  graphqlError,
  graphqlErrors,
  isRefusal,
  lookupPrs,
  ownerOf,
  type Refusal,
  refusal,
  refusalAdvice,
} from './github-api.js';
import { type PrRef, parsePrRef } from './github-pr-item.js';
import type { CollectorContext } from './types.js';

/**
 * The two searches of the owner's pull requests, and what their answer covers: whether a pull
 * request missing from it is gone, and which organisations refused to show theirs.
 */

// Sorted by creation time so offset paging stays steady while PRs are updated mid-sync.
export const REVIEW_QUERY = 'is:pr is:open archived:false review-requested:@me sort:created-asc';
const AUTHOR_QUERY = 'is:pr is:open archived:false author:@me sort:created-asc';
/** Reviewed by the owner, no longer asking them, not theirs: shown only once back to them. */
const REVIEWED_QUERY =
  'is:pr is:open archived:false reviewed-by:@me -review-requested:@me -author:@me sort:created-asc';
/** GitHub's largest search page; a result is only a number and a repository. */
const PAGE_SIZE = 100;
/** GitHub search returns at most 1000 results per query. */
const SEARCH_CAP = 1000;

/**
 * One search per call, run side by side, and the fields by number afterwards
 * (`lookupDetails`): GitHub's GraphQL answers HTTP 502 past about 10 s, and on 2026-12-02 one
 * search took about 4 s on its own, two in one call ran one after the other, and the fields of
 * 15 results added 2 to 5 s more.
 */
const searchQuery = (key: ListKey) => `
query($q: String!, $after: String, $pageSize: Int!) {
  viewer { login }
  ${key}: search(type: ISSUE, query: $q, first: $pageSize, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { number repository { nameWithOwner } } }
  }
}`;

interface Connection {
  issueCount: number;
  /** Readable pull requests, with their index in the page's `nodes`. */
  nodes: { index: number; node: Json }[];
  hasNextPage: boolean;
  endCursor: string | null;
}

function connection(v: unknown): Connection | null {
  const c = obj(v);
  if (!c) return null;
  const page = obj(c.pageInfo);
  return {
    issueCount: num(c.issueCount) ?? 0,
    // A node can be null (or empty) when the PR sits in a repo the token cannot fully read.
    // Its index is kept, so an error naming `nodes.<index>` can be matched to it.
    nodes: arr(c.nodes).flatMap((n, index) => {
      const node = obj(n);
      return node !== undefined && num(node.number) !== null ? [{ index, node }] : [];
    }),
    hasNextPage: bool(page?.hasNextPage) ?? false,
    endCursor: str(page?.endCursor),
  };
}

export type ListKey = 'review' | 'authored' | 'reviewed';

export interface SearchOutcome {
  nodes: Json[];
  /**
   * Every PR GitHub counts for the search is in `nodes`, or was refused (see `refused`), so a
   * stored PR missing from the answer is gone, unless its organisation refused.
   */
  complete: boolean;
  warning: string | null;
  /** Pull requests GitHub refused to show, each with its organisation when known. */
  refused: Refusal[];
}

/** One search's results: each a number and a repository, or refused. */
export interface Hits {
  viewer: string | null;
  hits: Json[];
  issueCount: number;
  refused: Refusal[];
}

/**
 * One search, page by page. An error on one search result that GitHub refused to show (an
 * organisation's SAML session expired, an app restriction) leaves that result out and is
 * recorded; any other error fails the search, as a partial answer would mark open pull requests
 * gone.
 */
export async function searchList(ctx: CollectorContext, key: ListKey): Promise<Hits> {
  const hits: Json[] = [];
  const refused: Refusal[] = [];
  let issueCount = 0;
  let after: string | null = null;
  let viewer: string | null = null;

  for (let page = 0; ; page++) {
    if (page > SEARCH_CAP / PAGE_SIZE + 2)
      throw new Error('gh api graphql: pagination did not end');
    const body = await graphql(ctx, searchQuery(key), {
      // `gh` keeps `query` for the query itself.
      q: { review: REVIEW_QUERY, authored: AUTHOR_QUERY, reviewed: REVIEWED_QUERY }[key],
      after,
      pageSize: PAGE_SIZE,
    });
    // Errors on one search result, by index; anything else fails the search.
    const refusedAt = new Map<number, Json>();
    const other: Json[] = [];
    for (const e of graphqlErrors(body)) {
      const [k, nodes, index] = arr(e.path);
      if (k === key && nodes === 'nodes' && typeof index === 'number' && isRefusal(e)) {
        refusedAt.set(index, e);
      } else other.push(e);
    }
    if (other.length > 0) throw graphqlError(other);
    const data = obj(body.data);
    if (!data) throw new Error('gh api graphql: response has no data');
    viewer = str(obj(data.viewer)?.login) ?? viewer;

    const c = connection(data[key]);
    if (!c) throw new Error(`gh api graphql: response has no ${key} search`);
    for (const { index, node } of c.nodes) {
      // A result GitHub returned with part of it refused: its organisation is known, and the
      // whole pull request is left out rather than stored half read.
      const e = refusedAt.get(index);
      if (e) {
        refusedAt.delete(index);
        refused.push(refusal(e, ownerOf(str(obj(node.repository)?.nameWithOwner))));
      } else hits.push(node);
    }
    for (const e of refusedAt.values()) refused.push(refusal(e, null));
    // The largest count seen: a PR leaving the results between pages shifts offset paging and
    // lowers later counts, while a PR at the page boundary is never returned.
    issueCount = Math.max(issueCount, c.issueCount);
    if (!c.hasNextPage || c.endCursor === null) break;
    after = c.endCursor;
  }
  return { viewer, hits, issueCount, refused };
}

/**
 * Compares what the search returned with what GitHub says it holds. Fewer (nodes it could
 * not read, paging that shifted, more than the search cap) means a missing PR may still be
 * open, so the result must not mark anything gone. Results GitHub refused are accounted for
 * separately, by organisation.
 */
export function outcome(
  label: string,
  nodes: Json[],
  issueCount: number,
  refused: Refusal[],
): SearchOutcome {
  const unique = new Map<string, Json>();
  for (const n of nodes) {
    unique.set(`${str(obj(n.repository)?.nameWithOwner)}#${num(n.number)}`, n);
  }
  const expected = Math.min(issueCount, SEARCH_CAP);
  const complete = issueCount <= SEARCH_CAP && unique.size + refused.length >= expected;
  return {
    nodes: [...unique.values()],
    complete,
    refused,
    warning: complete
      ? null
      : `GitHub returned ${unique.size} of ${issueCount} ${label}; pull requests missing from the answer were not marked gone`,
  };
}

const VERIFY_FIELDS = 'number';

/**
 * Names the organisations behind refused results that GitHub did not name. Every stored pull
 * request of a list with such results that is missing from the answer is looked up by number,
 * in one call: GitHub refuses again for those of a refusing organisation (which are then kept
 * as they are), and answers for the others, which are really gone from the list.
 */
export async function nameRefusals(
  ctx: CollectorContext,
  rows: ItemRow[],
  returned: Set<string>,
  lists: { kind: string; outcome: SearchOutcome }[],
  refusedOrgs: Map<string, Refusal>,
): Promise<void> {
  const kinds = new Set(
    lists.filter((l) => l.outcome.refused.some((r) => r.org === null)).map((l) => l.kind),
  );
  const unseen = new Map<string, PrRef>();
  for (const row of rows) {
    if (row.goneAt !== null || !kinds.has(row.kind) || returned.has(row.id)) continue;
    const owner = ownerOf(row.data.repo);
    const number = num(row.data.number);
    if (!owner || number === null || refusedOrgs.has(owner)) continue;
    const ref = parsePrRef(`${String(row.data.repo)}#${number}`);
    if (ref) unseen.set(`${ref.repo.toLowerCase()}#${number}`, ref);
  }
  const refs = [...unseen.values()];
  const answers = await lookupPrs(
    ctx,
    refs.map((r) => ({ owner: r.owner, name: r.name, number: r.number })),
    VERIFY_FIELDS,
  );
  answers.forEach((a, i) => {
    const owner = ownerOf(refs[i]?.repo);
    if (a.status === 'refused' && owner && !refusedOrgs.has(owner)) {
      refusedOrgs.set(owner, { ...a.refusal, org: refs[i]?.owner ?? owner });
    }
  });
}

/** One warning per organisation that refused, and one for refusals no organisation explains. */
export function refusalWarnings(
  refusedOrgs: Map<string, Refusal>,
  unexplained: Refusal[],
): string[] {
  const out = [...refusedOrgs.values()].map(
    (r) =>
      `GitHub refused access to pull requests of ${r.org} ("${r.message}"): those it did not return were kept as last seen, not marked gone; the others were refreshed. ${refusalAdvice(r.org, r.message)}`,
  );
  // Every stored pull request missing from a list with such refusals was looked up, so with no
  // organisation named, none of them belongs to one cockpit holds.
  if (unexplained.length > 0 && refusedOrgs.size === 0) {
    const first = unexplained[0] as Refusal;
    out.push(
      `GitHub refused to show ${unexplained.length} pull request${unexplained.length === 1 ? '' : 's'} without naming the organisation ("${first.message}"); none of them is one cockpit already holds. ${refusalAdvice(null, first.message)}`,
    );
  }
  return out;
}
