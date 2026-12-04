/**
 * Which workspace is a pull request's review workspace. One rule for the plugin's worker
 * (`dashboard/review.ts`, which refuses to make a second one and finds the one to show in Orca)
 * and for the panel (`plugin/panel/model/review.ts`, which shows it on the row), so the two never
 * disagree. No imports: the panel bundles this file as it is.
 *
 * A workspace counts when it holds the pull request's code:
 * - never the main checkout, whatever branch it is on;
 * - GitHub's last answer about what the workspace points to (`data.pr`) is this pull request.
 *   When GitHub has answered with a pull request, its answer decides: Orca's link cannot
 *   overrule it; or, with no such answer,
 * - Orca links it to this pull request (`data.linkedPr`: the same number, and a URL in the same
 *   repository) while it is on the pull request's branch (`data.branch`). A link alone is not
 *   enough: anyone can link a workspace by hand while it is on other work. Nor is a link whose
 *   URL does not name the repository: two repositories can each have a pull request with that
 *   number, on a branch of the same name. Such a workspace counts once GitHub has answered.
 */

export interface ReviewTarget {
  /** `owner/name`. */
  repo: string;
  number: number;
  /** The pull request's branch; null when not known (then only GitHub's answer counts). */
  headRef: string | null;
}

const rec = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** `owner/name` from a GitHub pull request URL, or null. */
export function repoOfPrUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  const m = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/\d+(?:[/?#].*)?$/i.exec(
    url.trim(),
  );
  return m?.[1] && m[2] ? `${m[1]}/${m[2]}` : null;
}

const sameRepo = (a: string | null, b: string) => a !== null && a.toLowerCase() === b.toLowerCase();

/** Whether a `workspace` item's `data` is this pull request's review workspace. */
export function isReviewWorkspace(pr: ReviewTarget, data: Record<string, unknown>): boolean {
  return data.isMain !== true && holdsPr(pr, data);
}

/**
 * Whether a workspace holds this pull request's code, by the rule above, the main checkout too:
 * My work groups it with its branch's pull request. GitHub is not asked about a main checkout
 * (`targetOf`), so for one it is Orca's link on the pull request's branch that counts.
 */
export function holdsPr(pr: ReviewTarget, data: Record<string, unknown>): boolean {
  const ghPr = rec(data.pr);
  const ghNumber = num(ghPr.number);
  const ghRepo = str(ghPr.repo);
  if (ghNumber !== null && ghRepo !== null) {
    return ghNumber === pr.number && sameRepo(ghRepo, pr.repo);
  }
  const link = rec(data.linkedPr);
  if (num(link.number) !== pr.number || pr.headRef === null) return false;
  return sameRepo(repoOfPrUrl(link.url), pr.repo) && str(data.branch) === pr.headRef;
}
