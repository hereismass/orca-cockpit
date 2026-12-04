import { describe, expect, it } from 'vitest';
import { isReviewWorkspace } from '../src/review-rule.js';
import { workspace } from './panel/items.js';

/** Which workspace is a pull request's review workspace: one rule for the worker and the panel. */

const PR = { repo: 'acme/widgets', number: 101, headRef: 'jo/retry' };
/** Orca's link to it: its URL names the repository. */
const LINK = { number: 101, url: 'https://github.com/acme/widgets/pull/101' };

describe('a review workspace', () => {
  it('is one GitHub says points to it, or one Orca links to it on its branch, and nothing else', () => {
    const other = { number: 101, url: 'https://github.com/acme/tools/pull/101' };
    const cases: [string, Record<string, unknown>, boolean][] = [
      ['GitHub says it points to it', { pr: { repo: 'Acme/Widgets', number: 101 } }, true],
      ['Orca links it, on its branch', { linkedPr: LINK, branch: 'jo/retry' }, true],
      ['linked to the same number on another branch', { linkedPr: LINK, branch: 'other' }, false],
      [
        'another repository’s, by GitHub',
        { pr: { repo: 'acme/tools', number: 101 }, branch: 'x' },
        false,
      ],
      ['on its branch, with no link', { branch: 'jo/retry' }, false],
      [
        'linked to the same number and branch in another repository',
        { linkedPr: other, branch: 'jo/retry' },
        false,
      ],
      // A link with no URL does not say which repository: GitHub's answer decides, once it comes.
      ['linked without a URL', { linkedPr: { number: 101 }, branch: 'jo/retry' }, false],
      [
        'linked by Orca, but GitHub says another repository’s',
        { linkedPr: LINK, branch: 'jo/retry', pr: { repo: 'acme/tools', number: 101 } },
        false,
      ],
      [
        'the main checkout (S3)',
        {
          isMain: true,
          branch: 'jo/retry',
          linkedPr: LINK,
          pr: { repo: 'acme/widgets', number: 101 },
        },
        false,
      ],
      ['linked by hand on other work (S3)', { linkedPr: LINK, branch: 'x/other' }, false],
      // Only the branch Orca reports counts: cockpit no longer reads the folder with git.
      [
        'on the branch only by git',
        { linkedPr: LINK, branch: 'stale', local: { branch: 'jo/retry' } },
        false,
      ],
    ];
    for (const [why, data, is] of cases)
      expect(isReviewWorkspace(PR, workspace('w', data).data), why).toBe(is);
  });
});
