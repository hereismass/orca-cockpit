import { URL_PLACEHOLDER } from '../settings.js';

/**
 * What Review hands Orca: the pull request's link, the prompt with it, the workspace's name and
 * the arguments that make it.
 */

/** The pull request's link, built from its repository and number (never taken as given). */
export function prUrl(repo: string, number: number): string {
  return `https://github.com/${repo}/pull/${number}`;
}

/** The prompt with `{url}` replaced by the pull request's link, everywhere it appears. */
export function reviewPrompt(template: string, url: string): string {
  return template.split(URL_PLACEHOLDER).join(url);
}

/**
 * The review workspace's name. Not `review-pr-<n>`: Orca's own review workers use that name in
 * the same project, and a name Orca already has makes it pick another folder and branch.
 */
export function reviewName(number: number): string {
  return `cockpit-review-pr-${number}`;
}

/**
 * The arguments of `orca worktree create`, each value in its own `--flag=value` element: Orca
 * splits at the first `=`, so a value starting with `--` stays one value. No `--agent`: the
 * agent starts once the workspace is made (`launch.ts`). No `--activate`: Orca stays where it
 * is. No `--setup`: the repository's own setup policy applies, as for a workspace the owner
 * opens by hand.
 */
export function createArgs(o: {
  projectId: string;
  name: string;
  remote: string;
  headRef: string;
  number: number;
}): string[] {
  return [
    'worktree',
    'create',
    `--repo=id:${o.projectId}`,
    `--name=${o.name}`,
    `--branch=${o.headRef}`,
    `--base-branch=${o.remote}/${o.headRef}`,
    `--pr=${o.number}`,
    '--no-parent',
    '--json',
  ];
}
