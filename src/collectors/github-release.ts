import { obj, str } from '../lib/json.js';
import { toIso } from '../lib/time.js';
import { describeErrors, graphql, graphqlErrors } from './github-api.js';
import type { CollectorContext, ItemInput } from './types.js';
import { GITHUB_SOURCE } from './workspace-pr.js';

/**
 * The `release` items: for each repository whose workflow action asks for it (`showRelease` in
 * the settings' `actions`), its latest release and how many pull requests were merged into its
 * default branch since that release was published. Two small calls per repository, the
 * repositories side by side: the release, then a search that only counts.
 */

export const KIND_RELEASE = 'release';

const releaseId = (repo: string) => `${GITHUB_SOURCE}:${KIND_RELEASE}:${repo}`;

// `latestRelease` is GitHub's "Latest": never a draft or a pre-release.
const RELEASE_QUERY = `
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    latestRelease { tagName url publishedAt }
  }
}`;

const COUNT_QUERY = `
query($q: String!) {
  search(type: ISSUE, query: $q, first: 0) { issueCount }
}`;

interface ReleaseLookup {
  items: ItemInput[];
  /** Repositories GitHub shows no published release for. */
  none: string[];
}

/** The repositories the settings ask about, each once. Settings that cannot be read throw. */
function releaseRepos(ctx: CollectorContext): string[] {
  const out = new Map<string, string>();
  for (const a of ctx.settings().actions)
    if (a.kind === 'workflow' && a.showRelease && !out.has(a.repository.toLowerCase()))
      out.set(a.repository.toLowerCase(), a.repository);
  return [...out.values()];
}

/** Every repository answers, or this throws: a partial answer is no answer. */
export async function lookupReleases(ctx: CollectorContext): Promise<ReleaseLookup> {
  const answers = await Promise.all(releaseRepos(ctx).map((repo) => lookupRelease(ctx, repo)));
  return {
    items: answers.filter((a): a is ItemInput => typeof a !== 'string'),
    none: answers.filter((a): a is string => typeof a === 'string'),
  };
}

async function query(ctx: CollectorContext, repo: string, q: string, vars: Record<string, string>) {
  const body = await graphql(ctx, q, vars);
  const errors = graphqlErrors(body);
  if (errors.length > 0) throw new Error(`${repo}: ${describeErrors(errors)}`);
  return obj(body.data);
}

/** The repository's item, or the repository itself when it has no published release. */
async function lookupRelease(ctx: CollectorContext, repo: string): Promise<ItemInput | string> {
  const [owner = '', name = ''] = repo.split('/');
  const r = obj((await query(ctx, repo, RELEASE_QUERY, { owner, name }))?.repository);
  const release = obj(r?.latestRelease);
  const branch = str(obj(r?.defaultBranchRef)?.name);
  const tag = str(release?.tagName);
  const publishedAt = toIso(release?.publishedAt);
  if (!r || !release || !branch || !tag || !publishedAt) return repo;
  const q = `repo:${repo} is:pr is:merged base:${branch} merged:>${publishedAt}`;
  const count = (await query(ctx, repo, COUNT_QUERY, { q }))?.search;
  const mergedSince = obj(count)?.issueCount;
  if (typeof mergedSince !== 'number')
    throw new Error(`${repo}: GitHub did not count the pull requests merged since ${tag}`);
  return {
    id: releaseId(repo),
    kind: KIND_RELEASE,
    title: tag,
    url: str(release.url),
    state: null,
    sourceCreatedAt: publishedAt,
    sourceUpdatedAt: publishedAt,
    data: { repo, branch, mergedSince },
  };
}
