import { describe, expect, it } from 'vitest';
import { mentionsOf, toReviewView } from '../../plugin/panel/model/back.js';
import type { JsonItem } from '../../plugin/panel/model/contract.js';
import { reviewRequests } from '../../plugin/panel/model/view.js';
import { daysAgo, FIRST_SYNC, NOW, pr } from './items.js';

const mention = (thread: string, repo: string, number: number, data = {}): JsonItem => ({
  ...pr('pr_waiting', repo, number),
  id: `github-prs:mention:${thread}`,
  kind: 'mention',
  data: { repo, number, by: 'jo-example', mentionedAt: daysAgo(0), dismissedAt: null, ...data },
});

describe('To review: Back to you and Mentions', () => {
  it('lists each pull request and each mention once, and no dismissed mention', () => {
    const back = {
      at: daysAgo(1),
      by: 'jo-example',
      comments: 1,
      replies: 0,
      askedAgain: false,
      commits: 0,
    };
    const items = [
      pr('pr_to_review', 'acme/widgets', 1, {}, { backToYou: back }),
      pr('pr_to_review', 'acme/widgets', 2),
      pr('pr_to_review', 'acme/widgets', 3),
      mention('1', 'Acme/Widgets', 2),
      mention('2', 'acme/tools', 7),
      mention('3', 'acme/handbook', 12),
      mention('4', 'acme/handbook', 13, { dismissedAt: NOW.toISOString() }),
    ];
    const view = toReviewView(reviewRequests(items, FIRST_SYNC), mentionsOf(items), [
      { parts: [{ pr: { key: 'acme/tools#7' } }] },
    ]);
    // Back to you: the one GitHub says is back, and the one with a mention, newest first.
    expect(view.back.map((b) => b.pr.number)).toEqual([2, 1]);
    expect(view.rest.map((p) => p.number)).toEqual([3]);
    // A mention on a pull request of My work is on its row there, not here.
    expect(view.mentions.map((m) => m.number)).toEqual([12]);
    expect([...view.onWork.keys()]).toEqual(['acme/tools#7']);
  });
});
