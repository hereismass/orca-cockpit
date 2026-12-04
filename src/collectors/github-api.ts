import { parseJsonOutput } from '../lib/exec.js';
import { mapLimited } from '../lib/git.js';
import { arr, type Json, obj, str } from '../lib/json.js';
import type { CollectorContext } from './types.js';

/**
 * Calls to GitHub's GraphQL API through `gh api graphql`, and how its errors are read. cockpit
 * never reads or stores a token: `gh` does the auth.
 */

export async function graphql(
  ctx: CollectorContext,
  query: string,
  vars: Record<string, string | number | boolean | null>,
): Promise<Json> {
  const args = ['api', 'graphql', '-f', `query=${query}`];
  for (const [k, v] of Object.entries(vars)) {
    if (v === null) continue;
    // -f sends a string; -F lets gh type numbers and booleans.
    args.push(typeof v === 'string' ? '-f' : '-F', `${k}=${v}`);
  }
  const result = await ctx.run('gh', args);
  const body = obj(parseJsonOutput('gh api graphql', result));
  if (!body) throw new Error('gh api graphql: unexpected response');
  return body;
}

export function graphqlErrors(body: Json): Json[] {
  return arr(body.errors)
    .map(obj)
    .filter((e): e is Json => e !== undefined);
}

export function describeErrors(errors: Json[]): string {
  return errors
    .map((e) => str(e.message) ?? 'unknown error')
    .slice(0, 3)
    .join('; ');
}

export function graphqlError(errors: Json[]): Error {
  return new Error(`GitHub GraphQL error: ${describeErrors(errors)}`);
}

/** GitHub would not show one resource to this session: a SAML session, an app restriction. */
export function isRefusal(e: Json): boolean {
  return (
    e.type === 'FORBIDDEN' ||
    obj(e.extensions)?.saml_failure === true ||
    /SAML/i.test(str(e.message) ?? '')
  );
}

/** One resource GitHub refused, and the organisation it belongs to when known. */
export interface Refusal {
  org: string | null;
  message: string;
}

export function refusal(e: Json, org: string | null): Refusal {
  const message = str(e.message) ?? 'access refused';
  return { org: org ?? orgInMessage(message), message };
}

/** GitHub names the organisation in some refusals (OAuth App access restrictions). */
export function orgInMessage(message: string): string | null {
  const m =
    /\bthe `([\w.-]+)` organization\b/i.exec(message) ??
    /\borganization `([\w.-]+)`/i.exec(message);
  return m?.[1] ?? null;
}

/** What the owner should do about a refusal, in one sentence. */
export function refusalAdvice(org: string | null, message: string): string {
  if (/OAuth App access restrictions/i.test(message)) {
    return `An owner of ${org ?? 'the organisation'} must allow the GitHub CLI app (OAuth App access restrictions).`;
  }
  if (/SAML/i.test(message)) {
    const where = org ? `https://github.com/orgs/${org}/sso` : "the organisation's SSO page";
    return `Its SAML single sign-on session has probably expired: sign in again at ${where}, and if that is not enough run \`gh auth refresh -h github.com\`.`;
  }
  return 'Check that your GitHub account can still read it (`gh auth status`).';
}

/** `owner` of `owner/name`, lowercase so it compares with any spelling. */
export function ownerOf(repo: unknown): string | null {
  return typeof repo === 'string' && repo.includes('/')
    ? (repo.split('/')[0]?.toLowerCase() ?? null)
    : null;
}

// ---- several pull requests in one call ---------------------------------------------------

export interface PrTarget {
  owner: string;
  name: string;
  /**
   * One pull request by number, the pull requests whose head is `branch`, or those GitHub
   * associates with `commit` (the merged one that brought it in, and open ones containing it).
   */
  number?: number;
  branch?: string;
  commit?: string;
  /** An error on it that is neither a refusal nor "not found" is no answer, not a failure. */
  optional?: boolean;
}

export type PrLookup =
  /**
   * `nodes` holds the pull request (by number), the branch's pull requests (newest first), or
   * the commit's; empty for a commit GitHub does not have.
   */
  | { status: 'found'; nodes: Json[] }
  | { status: 'not_found' }
  | { status: 'refused'; refusal: Refusal };

/**
 * Aliases per call. GitHub allows far more, but answers HTTP 502 past about 10 s: on 2026-12-02,
 * 17 pull requests with the panel's fields (`github-prs.ts`) took 3 to 6 s in one call.
 */
const LOOKUPS_PER_CALL = 20;
/**
 * Calls at once. On 2026-12-04, 100 pull requests in 5 calls took 7 to 13 s side by side, 21 to
 * 26 s one after another; each call as long either way (2 to 10 s, by what its 20 hold).
 */
const CALLS_AT_ONCE = 3;

/**
 * Looks up every target in as few calls as possible (one per 20, 3 at once), each under its own
 * alias, so one target that GitHub refuses or cannot find does not hide the others. Any error
 * that is not about one target, or is neither a refusal nor "not found", throws.
 */
export async function lookupPrs(
  ctx: CollectorContext,
  targets: PrTarget[],
  fields: string,
): Promise<PrLookup[]> {
  const chunks: PrTarget[][] = [];
  for (let start = 0; start < targets.length; start += LOOKUPS_PER_CALL)
    chunks.push(targets.slice(start, start + LOOKUPS_PER_CALL));
  return (await mapLimited(chunks, (c) => lookupChunk(ctx, c, fields), CALLS_AT_ONCE)).flat();
}

async function lookupChunk(
  ctx: CollectorContext,
  targets: PrTarget[],
  fields: string,
): Promise<PrLookup[]> {
  const decls: string[] = [];
  const parts: string[] = [];
  const vars: Record<string, string | number> = {};
  targets.forEach((t, i) => {
    decls.push(`$o${i}: String!`, `$n${i}: String!`);
    vars[`o${i}`] = t.owner;
    vars[`n${i}`] = t.name;
    if (t.number !== undefined) {
      decls.push(`$p${i}: Int!`);
      vars[`p${i}`] = t.number;
      parts.push(
        `a${i}: repository(owner: $o${i}, name: $n${i}) { pullRequest(number: $p${i}) { ...lpr } }`,
      );
    } else if (t.commit !== undefined) {
      decls.push(`$c${i}: GitObjectID!`);
      vars[`c${i}`] = t.commit;
      parts.push(
        `a${i}: repository(owner: $o${i}, name: $n${i}) { object(oid: $c${i}) { ... on Commit { associatedPullRequests(first: 10) { nodes { ...lpr } } } } }`,
      );
    } else {
      decls.push(`$b${i}: String!`);
      vars[`b${i}`] = t.branch ?? '';
      parts.push(
        `a${i}: repository(owner: $o${i}, name: $n${i}) { pullRequests(headRefName: $b${i}, first: 10, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { ...lpr } } }`,
      );
    }
  });
  const query = `query(${decls.join(', ')}) {\n  ${parts.join('\n  ')}\n}\nfragment lpr on PullRequest { ${fields} }`;
  const body = await graphql(ctx, query, vars);
  const data = obj(body.data);
  const byAlias = new Map<string, Json[]>();
  const unplaced: Json[] = [];
  for (const e of graphqlErrors(body)) {
    const alias = str(arr(e.path)[0]);
    if (alias && /^a\d+$/.test(alias) && Number(alias.slice(1)) < targets.length) {
      byAlias.set(alias, [...(byAlias.get(alias) ?? []), e]);
    } else unplaced.push(e);
  }
  if (unplaced.length > 0) throw graphqlError(unplaced);
  if (!data) throw new Error('gh api graphql: response has no data');

  return targets.map((t, i) => {
    const errors = byAlias.get(`a${i}`) ?? [];
    if (errors.length > 0) {
      const refused = errors.find(isRefusal);
      if (refused) return { status: 'refused', refusal: refusal(refused, t.owner) };
      if (t.optional || errors.every((e) => e.type === 'NOT_FOUND')) return { status: 'not_found' };
      throw graphqlError(errors);
    }
    const repo = obj(data[`a${i}`]);
    if (!repo) return { status: 'not_found' };
    if (t.number !== undefined) {
      const pr = obj(repo.pullRequest);
      return pr ? { status: 'found', nodes: [pr] } : { status: 'not_found' };
    }
    const list =
      t.commit !== undefined
        ? obj(obj(repo.object)?.associatedPullRequests)
        : obj(repo.pullRequests);
    const nodes = arr(list?.nodes)
      .map(obj)
      .filter((n): n is Json => n !== undefined);
    return { status: 'found', nodes };
  });
}
