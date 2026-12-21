/**
 * The invented data of `pnpm preview` (`preview.ts`): pull requests, workspaces, events, mail,
 * tasks and tickets ready for dev, as their collectors would answer. More in `preview-work.ts`
 * and `preview-personal.ts`. Every name, title and number is made up.
 */
import { localDay, withOffset } from '../src/collectors/google-calendar.js';
import type { ItemInput } from '../src/collectors/types.js';
import { type TaskRow, WORK_PRS, WORK_TASKS, WORK_WORKSPACES } from './preview-work.js';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const at = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

export interface Pr {
  repo: string;
  number: number;
  title: string;
  author: string;
  /** How long ago cockpit first saw it: the demo store's syncs run at these times. */
  seen: number;
  opened: number;
  checks?: 'success' | 'failure' | 'pending';
  conflict?: boolean;
  draft?: boolean;
  review?: 'approved' | 'changes_requested' | 'review_required';
  team?: boolean;
  /** Mine only: review threads waiting for my answer. */
  toAnswer?: number;
  /** Mine only: the reviewers asked and not answered yet, and how long since the last ask. */
  waiting?: { on: { login: string; name: string | null; team?: boolean }[]; since: number };
  /** Reviewed only: my review as it stands (`data.myReview`). */
  myReview?: 'approved' | 'changes_requested' | 'commented';
  /** To review only: back to me since my last review or comment (`data.backToYou`). */
  back?: {
    ago: number;
    comments?: number;
    replies?: number;
    askedAgain?: boolean;
    commits?: number;
  };
}

export const TO_REVIEW: Pr[] = [
  {
    repo: 'northwind/atlas',
    number: 412,
    title: 'Cache tile lookups between map renders',
    author: 'river-k',
    seen: 3 * HOUR,
    opened: 1 * DAY,
    back: { ago: 9 * 60_000, replies: 3, askedAgain: true },
  },
  {
    repo: 'northwind/atlas',
    number: 408,
    title: 'Move the legend into its own component',
    author: 'jun-p',
    seen: 2 * DAY,
    opened: 4 * DAY,
    checks: 'failure',
  },
  {
    repo: 'northwind/ledger',
    number: 77,
    title: 'Round currency totals at the edge only',
    author: 'ada-m',
    seen: 5 * DAY,
    opened: 6 * DAY,
    team: true,
  },
  {
    repo: 'northwind/ledger',
    number: 61,
    title: 'Split the importer into read and apply',
    author: 'river-k',
    seen: 30 * DAY,
    opened: 31 * DAY,
    conflict: true,
    back: { ago: 2 * HOUR, comments: 1, commits: 7 },
  },
  {
    repo: 'northwind/build-tools',
    number: 19,
    title: 'Lint markdown in CI',
    author: 'sol-v',
    seen: 30 * DAY,
    opened: 25 * DAY,
    draft: true,
    team: true,
  },
  // Two more than To review shows at first: its "Show 2 more".
  {
    repo: 'northwind/build-tools',
    number: 23,
    title: 'Pin the formatter version',
    author: 'jun-p',
    seen: 6 * DAY,
    opened: 7 * DAY,
  },
  {
    repo: 'northwind/atlas',
    number: 401,
    title: 'Drop the old tile cache flag',
    author: 'ada-m',
    seen: 9 * DAY,
    opened: 10 * DAY,
  },
];

/** Reviewed by me, no longer asking me, not back to me: To review's Waiting on author. */
export const REVIEWED: Pr[] = [
  {
    repo: 'northwind/atlas',
    number: 396,
    title: 'Label rivers along their path',
    author: 'jun-p',
    seen: 5 * DAY,
    opened: 6 * DAY,
    myReview: 'changes_requested',
  },
  {
    repo: 'northwind/ledger',
    number: 70,
    title: 'Name the import batches',
    author: 'ada-m',
    seen: 2 * DAY,
    opened: 3 * DAY,
    myReview: 'approved',
    review: 'approved',
  },
  // Approved, with no workspace left: nothing asked of me, so not listed.
  {
    repo: 'northwind/ledger',
    number: 68,
    title: 'Retry a failed upload once',
    author: 'river-k',
    seen: 5 * DAY,
    opened: 5 * DAY,
    myReview: 'approved',
    review: 'approved',
  },
];

export const MINE: Pr[] = [
  {
    repo: 'northwind/atlas',
    number: 415,
    title: 'Keyboard shortcuts for zoom and pan',
    author: 'me',
    seen: 4 * DAY,
    opened: 5 * DAY,
    waiting: {
      on: [
        { login: 'nora-l', name: 'Nora Lind' },
        { login: 'ana-c', name: 'Ana Costa' },
        { login: 'sol-v', name: null },
        { login: 'northwind/maps', name: 'Maps', team: true },
      ],
      since: 4 * DAY,
    },
  },
  {
    repo: 'northwind/atlas',
    number: 399,
    title: 'Draw country borders with one path',
    author: 'me',
    seen: 5 * DAY,
    opened: 9 * DAY,
    conflict: true,
  },
  {
    repo: 'northwind/ledger',
    number: 80,
    title: 'Show the import progress per file',
    author: 'me',
    seen: 2 * DAY,
    opened: 3 * DAY,
    checks: 'failure',
  },
  {
    repo: 'northwind/build-tools',
    number: 22,
    title: 'Release script: sign the tarball',
    author: 'me',
    seen: 5 * DAY,
    opened: 6 * DAY,
    review: 'approved',
    toAnswer: 2,
  },
  {
    repo: 'northwind/atlas',
    number: 402,
    title: 'Try a canvas renderer',
    author: 'me',
    seen: 5 * DAY,
    opened: 8 * DAY,
    draft: true,
  },
  {
    repo: 'northwind/ledger',
    number: 74,
    title: 'Explore a second ledger format',
    author: 'me',
    seen: 30 * DAY,
    opened: 20 * DAY,
    draft: true,
    conflict: true,
  },
  ...WORK_PRS,
];

/** An invented branch name for a pull request: its author and a slug of its title. */
export function headRefOf(p: Pr): string {
  const slug = p.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 24)
    .replace(/-$/, '');
  return `${p.author}/${slug}`;
}

export function prItem(kind: 'pr_to_review' | 'pr_waiting' | 'pr_reviewed', p: Pr): ItemInput {
  return {
    id: `github-prs:${kind}:${p.repo}#${p.number}`,
    kind,
    title: p.title,
    url: `https://github.com/${p.repo}/pull/${p.number}`,
    state: 'open',
    sourceCreatedAt: at(p.opened),
    sourceUpdatedAt: at(Math.min(p.seen, p.opened) / 2),
    data: {
      repo: p.repo,
      number: p.number,
      author: p.author,
      isDraft: p.draft === true,
      reviewDecision: p.review ?? 'review_required',
      checks: { state: p.checks ?? 'success', total: 4, counts: { [p.checks ?? 'success']: 4 } },
      mergeable: p.conflict ? 'conflicting' : 'mergeable',
      hasConflicts: p.conflict === true,
      reviewRequests: (p.waiting?.on ?? []).map((r) => ({
        id: `${r.team ? 'team' : 'user'}:${r.login}`,
        type: r.team ? 'team' : 'user',
        login: r.login,
        name: r.name,
      })),
      latestReviews: [],
      headRef: headRefOf(p),
      baseRef: 'main',
      ...(kind === 'pr_to_review'
        ? {
            requestedFrom: p.team ? 'team' : 'user',
            backToYou: p.back
              ? {
                  at: at(p.back.ago),
                  by: p.author,
                  comments: p.back.comments ?? 0,
                  replies: p.back.replies ?? 0,
                  askedAgain: p.back.askedAgain === true,
                  commits: p.back.commits ?? 0,
                }
              : null,
          }
        : {}),
      ...(kind === 'pr_reviewed' ? { myReview: p.myReview ?? null, backToYou: null } : {}),
      ...(kind === 'pr_waiting'
        ? {
            threadsToAnswer: p.toAnswer ?? 0,
            reviewRequestedAt: p.waiting ? at(p.waiting.since) : null,
          }
        : {}),
    },
  };
}

/**
 * Unread mentions: one on a pull request to review (it joins Back to you), one on one of mine (a
 * line on its row in My work), one on an issue cockpit does not list (the Mentions group).
 */
export const MENTIONS: ItemInput[] = (
  [
    ['31', 'northwind/ledger', 77, 'pull', 'Round currency totals at the edge only', 'ada-m', 40],
    ['32', 'northwind/atlas', 415, 'pull', 'Keyboard shortcuts for zoom and pan', 'nora-l', 90],
    [
      '33',
      'northwind/handbook',
      12,
      'issues',
      'Where do new joiners find the map styles?',
      'jun-p',
      200,
    ],
  ] as const
).map(([thread, repo, number, type, title, by, minutes]) => ({
  id: `github-prs:mention:${thread}`,
  kind: 'mention',
  title,
  url: `https://github.com/${repo}/${type}/${number}`,
  state: null,
  sourceUpdatedAt: at(minutes * 60_000),
  data: {
    thread,
    reason: 'mention',
    repo,
    number,
    type: type === 'pull' ? 'pull_request' : 'issue',
    by,
    mentionedAt: at(minutes * 60_000),
  },
}));

export interface Ws {
  name: string;
  project: string;
  pr?: {
    repo: string;
    number: number;
    state: string;
    draft?: boolean;
    title?: string;
    /** Mine on GitHub (`data.pr.mine`); not said: not known yet. */
    mine?: boolean;
  };
  agent?: { type: string; working?: boolean; idle: number };
  unread?: boolean;
  /** Uncommitted changes: the stand-in `orca worktree rm` refuses it without `--force`. */
  dirty?: boolean;
  terminals?: number;
  main?: boolean;
  botHome?: string;
  /** No full sync has read its `origin` remote yet: its repository is not known. */
  fresh?: boolean;
  /** The branch, when not `demo/<name>`: a review workspace is on its pull request's branch. */
  branch?: string;
  active: number;
}

/** A review workspace as the Review action makes it: on the pull request's own branch. */
export function reviewWs(repo: string, number: number, agent: Ws['agent'], unread = false): Ws {
  const p = [...TO_REVIEW, ...REVIEWED].find((x) => x.repo === repo && x.number === number) as Pr;
  return {
    name: `review-pr-${number}`,
    project: repo.split('/')[1] as string,
    pr: { repo, number, state: 'open', mine: false },
    branch: headRefOf(p),
    ...(agent ? { agent } : {}),
    unread,
    terminals: 1,
    active: agent?.idle ?? 0,
  };
}

export const WORKSPACES: Ws[] = [
  reviewWs('northwind/atlas', 412, { type: 'opencode', working: true, idle: 2 * 60_000 }),
  reviewWs('northwind/ledger', 77, { type: 'opencode', idle: 40 * 60_000 }, true),
  // Its agent never started: the row offers Copy prompt.
  reviewWs('northwind/ledger', 61, undefined),
  // Approved, its review workspace still there: Waiting on author until cleaned up.
  reviewWs('northwind/ledger', 70, { type: 'opencode', idle: 2 * DAY }),
  // Someone else's, merged since my review: Waiting on author, marked merged, until cleaned up.
  {
    name: 'review-pr-388',
    project: 'atlas',
    pr: {
      repo: 'northwind/atlas',
      number: 388,
      state: 'merged',
      title: 'Smooth the zoom animation',
      mine: false,
    },
    agent: { type: 'opencode', idle: 3 * DAY },
    active: 3 * DAY,
  },
  {
    name: 'zoom-shortcuts',
    project: 'atlas',
    pr: { repo: 'northwind/atlas', number: 415, state: 'open' },
    agent: { type: 'claude', working: true, idle: 0 },
    dirty: true,
    terminals: 1,
    active: 5 * 60_000,
  },
  {
    name: 'import-progress',
    project: 'ledger',
    pr: { repo: 'northwind/ledger', number: 80, state: 'open' },
    agent: { type: 'codex', idle: 3 * HOUR },
    unread: true,
    active: 3 * HOUR,
  },
  {
    name: 'import-progress-retry',
    project: 'ledger',
    pr: { repo: 'northwind/ledger', number: 80, state: 'open' },
    agent: { type: 'claude', working: true, idle: 0 },
    dirty: true,
    active: 4 * HOUR,
  },
  {
    name: 'country-borders',
    project: 'atlas',
    pr: { repo: 'northwind/atlas', number: 399, state: 'open' },
    agent: { type: 'claude', idle: 2 * DAY },
    active: 2 * DAY,
  },
  {
    name: 'sign-tarball',
    project: 'tools',
    pr: { repo: 'northwind/build-tools', number: 21, state: 'merged', title: 'Sign the tarball' },
    active: 4 * DAY,
  },
  {
    name: 'tile-cache',
    project: 'atlas',
    pr: { repo: 'northwind/atlas', number: 391, state: 'merged', title: 'Cache tiles' },
    agent: { type: 'claude', idle: 5 * DAY },
    terminals: 1,
    active: 5 * DAY,
  },
  {
    name: 'legend-refactor',
    project: 'atlas',
    pr: { repo: 'northwind/atlas', number: 380, state: 'merged' },
    agent: { type: 'claude', idle: 6 * DAY },
    active: 6 * DAY,
  },
  {
    name: 'scratch',
    project: 'ledger',
    active: 9 * DAY,
    dirty: true,
    terminals: 2,
  },
  // Started from its ticket (DEMO-12), no pull request yet.
  {
    name: 'import-guide',
    project: 'handbook',
    agent: { type: 'opencode', idle: 4 * HOUR },
    active: 4 * HOUR,
  },
  // A main checkout with an agent: listed, not hidden; its branch is not main.
  {
    name: 'atlas',
    project: 'atlas',
    main: true,
    branch: 'demo/try-tiles',
    agent: { type: 'claude', idle: 1 * DAY },
    active: 1 * DAY,
  },
  { name: 'ledger', project: 'ledger', main: true, active: 2 * DAY },
  { name: 'tools', project: 'tools', main: true, active: 8 * DAY },
  // Only a main checkout and a workspace not synced yet: under the project's own heading.
  { name: 'gazetteer', project: 'gazetteer', main: true, active: 3 * DAY },
  { name: 'place-names', project: 'gazetteer', fresh: true, active: 20 * 60_000 },
  // Bots' homes: the Bots line, one working, one idle, one with output not read.
  {
    name: 'HelperBot',
    project: 'bots',
    botHome: 'HelperBot',
    agent: { type: 'claude', working: true, idle: 0 },
    active: 1 * HOUR,
  },
  {
    name: 'MailBot',
    project: 'bots',
    botHome: 'MailBot',
    agent: { type: 'claude', idle: 1 * HOUR },
    active: 1 * HOUR,
  },
  {
    name: 'ReleaseBot',
    project: 'bots',
    botHome: 'ReleaseBot',
    agent: { type: 'codex', idle: 18 * HOUR },
    unread: true,
    active: 18 * HOUR,
  },
  ...WORK_WORKSPACES,
];

/**
 * A project's repository on GitHub. The tools clone kept its folder's name, which Orca names the
 * project after, when the repository was renamed on GitHub: its heading still says `tools`.
 */
export const githubRepo = (project: string) =>
  `northwind/${project === 'tools' ? 'build-tools' : project}`;

export function workspaceItem(w: Ws): ItemInput {
  const prUrl = w.pr ? `https://github.com/${w.pr.repo}/pull/${w.pr.number}` : null;
  const id = `repo-demo::/demo/${w.project}/${w.name}`;
  return {
    id: `orca-workspaces:workspace:${id}`,
    kind: 'workspace',
    title: w.name,
    url: null,
    state: 'active',
    sourceUpdatedAt: at(w.active),
    data: {
      worktreeId: id,
      project: w.project,
      // As the full sync reads it from the `origin` remote: none on a folder, nor before it.
      repository: w.botHome || w.fresh ? null : githubRepo(w.project),
      path: `/demo/${w.project}/${w.name}`,
      repoId: `repo-${w.project}`,
      branch: w.branch ?? (w.main ? 'main' : `demo/${w.name}`),
      defaultBranch: 'main',
      isMain: w.main === true,
      workspaceKind: w.botHome ? 'folder-workspace' : 'git',
      bot: w.botHome ?? null,
      botHome: w.botHome ? true : null,
      linkedPr: w.pr
        ? {
            number: w.pr.number,
            url: prUrl,
            title: w.pr.title ?? w.name,
            state: w.pr.state,
            checks: null,
          }
        : null,
      agents: w.agent
        ? [
            {
              id: `pane-${w.name}`,
              agentType: w.agent.type,
              state: w.agent.working ? 'working' : 'done',
              activityStatus: w.agent.working ? 'working' : 'done',
              lastActivityAt: at(w.agent.idle),
            },
          ]
        : [],
      agentsReported: true,
      unread: w.unread === true,
      agentUnread: false,
      hasUnread: w.unread === true,
      liveTerminalCount: w.terminals ?? 0,
      unverifiableTerminalCount: 0,
      pr: w.pr
        ? {
            repo: w.pr.repo,
            number: w.pr.number,
            url: prUrl,
            title: w.pr.title ?? null,
            author: w.pr.mine === false ? 'sol-v' : null,
            mine: w.pr.mine ?? null,
            state: w.pr.state,
            isDraft: false,
            mergedAt: null,
            closedAt: null,
            checkedAt: at(0),
          }
        : null,
    },
  };
}

/** Today's invented events: [start hour, end hour, title, kind, link]; no hours: all day. */
export const EVENTS: [number | null, number | null, string, 'work' | 'personal', string | null][] =
  [
    [null, null, 'Pick up the bike from the repair shop', 'personal', null],
    [9.5, 9.75, 'Atlas standup', 'work', 'https://example.zoom.us/j/1000'],
    [11, 12, 'Ledger roadmap review', 'work', 'https://meet.google.com/abc-defg-hij'],
    [13, 14, 'Lunch with Sam', 'personal', null],
    [16.5, 17, '1:1 with River', 'work', 'https://example.zoom.us/j/1001'],
    [19, 21, 'Choir rehearsal', 'personal', null],
  ];

export function eventItem([from, to, title, kind, joinUrl]: (typeof EVENTS)[number]): ItemInput {
  const day = localDay(new Date());
  const time = (h: number) => withOffset(new Date(day.start.getTime() + h * HOUR));
  const next = withOffset(day.end).slice(0, 10);
  return {
    id: `google-calendar:event:demo@example.com:${title}`,
    kind: 'event',
    title,
    state: 'confirmed',
    data: {
      kind,
      day: day.day,
      start: from === null ? day.day : time(from),
      end: to === null ? next : time(to),
      allDay: from === null,
      joinUrl,
    },
  };
}

/** Invented unread mail: [minutes ago, sender, subject, kind, snippet]. */
export const MAIL: [number, string, string, 'work' | 'personal', string][] = [
  [
    12,
    'River Kim',
    'Atlas: sign-off needed on the tile cache rollout',
    'work',
    'Hi! The canary looks good on both regions. Could you sign off before Friday so we can roll it out?',
  ],
  [
    40,
    'Northwind Travel',
    'Your train tickets for Thursday',
    'personal',
    'Your booking is confirmed. Coach 4, seats 31 & 32. Show this email or the app at the gate.',
  ],
  [
    95,
    'Sam Ortega',
    'Ledger roadmap: notes before the review',
    'work',
    "I've put my notes in the doc. Two open questions on the export format; happy to chat tomorrow.",
  ],
  [
    180,
    'City Library',
    'Two books are due back on Monday',
    'personal',
    'You can renew them online once, or drop them in the return box at any branch.',
  ],
  [
    260,
    'Payroll',
    'Your November payslip is ready',
    'work',
    'Your payslip for November is available in the portal.',
  ],
  [
    400,
    'Dana Fox',
    'Budget numbers for Q1',
    'work',
    'Attached are the draft numbers. The travel line is up 12% on last year.',
  ],
  [
    700,
    'Alex Chen',
    'Interview loop for the platform role',
    'work',
    'Can you take the system design slot on Tuesday?',
  ],
  [
    900,
    'Priya N.',
    'Offsite venue options',
    'work',
    'Three venues shortlisted, all within an hour by train.',
  ],
];

export function mailItem(
  [ago, from, subject, kind, snippet]: (typeof MAIL)[number],
  i: number,
): ItemInput {
  const account = kind === 'work' ? 'work@example.com' : 'me@example.com';
  const threadId = `19a00000000000${i.toString(16).padStart(2, '0')}`;
  return {
    id: `gmail:mail:${account}:${threadId}`,
    kind: 'mail',
    title: subject,
    state: 'unread',
    sourceUpdatedAt: at(ago * 60_000),
    data: { account, kind, from, snippet, threadId },
  };
}

/** Invented Notion tasks (`TaskRow`); more in `preview-work.ts`. */
export const TASKS: TaskRow[] = [
  [
    1,
    'Zoom and pan from the keyboard',
    'In review',
    'in_progress',
    'Atlas',
    'ATL-41',
    'northwind/atlas#415',
  ],
  [5, 'Write the import guide for finance', 'Not started', 'to_do', 'Ledger', 'DEMO-12', null],
  // Its pull request is open and ready: the row suggests "→ In review".
  [
    4,
    'Country borders as one path',
    'In progress',
    'in_progress',
    'Atlas',
    'ATL-44',
    'northwind/atlas#399',
  ],
  [
    20,
    'Importer: read, then apply',
    'In review',
    'in_progress',
    'Ledger',
    'LED-27',
    'northwind/ledger#61',
    false,
  ],
  [
    30,
    'Tarball signing in the release',
    'In progress',
    'in_progress',
    'Tools',
    'TL-7',
    'northwind/build-tools#21',
  ],
  [
    3,
    'Keep tiles between renders',
    'In review',
    'in_progress',
    'Atlas',
    'ATL-38',
    'northwind/atlas#412',
    false,
  ],
  [
    50,
    'Legend as a component',
    'Done',
    'complete',
    'Atlas',
    'ATL-30',
    'northwind/atlas#408',
    false,
  ],
  ...WORK_TASKS,
];

export function taskItem(
  [hours, title, status, state, label, taskId, pr, mine = true]: (typeof TASKS)[number],
  i: number,
): ItemInput {
  const pageId = `0000000000004000800000000000${i.toString(16).padStart(4, '0')}`;
  const prs = (pr === null ? [] : Array.isArray(pr) ? pr : [pr]).map((ref) => {
    const [repo, number] = ref.split('#') as [string, string];
    return {
      id: ref,
      repo,
      number: Number(number),
      url: `https://github.com/${repo}/pull/${number}`,
    };
  });
  return {
    id: `notion-tasks:task:${pageId}`,
    kind: 'task',
    title,
    url: `https://www.notion.so/${pageId}`,
    state,
    sourceUpdatedAt: at(hours * HOUR),
    data: {
      database: label,
      dataSource: '00000000-0000-4000-8000-00000000da7a',
      kind: 'work',
      status,
      // The board's statuses a suggested move goes to.
      startedStatus: 'In progress',
      reviewStatus: 'In review',
      doneStatus: 'Done',
      taskId,
      prFields: [{ id: 'demo-pr', empty: !pr }],
      prs,
      mine,
      // The import guide's ticket: Start work made its workspace.
      ...(taskId === 'DEMO-12'
        ? {
            startWork: {
              repo: 'northwind/handbook',
              phase: 'done',
              workspace: 'orca-workspaces:workspace:repo-demo::/demo/handbook/import-guide',
            },
          }
        : {}),
    },
  };
}

/** Tickets nobody has taken, ready for dev: [board, number, title, project]. */
export const READY: [string, number, string, string | null][] = [
  ['Ledger', 812, 'Date picker: keyboard navigation across months', 'Accessibility pass'],
  ['Ledger', 798, 'Tooltip: respect reduced motion', 'Accessibility pass'],
  ['Ledger', 805, 'Table: sticky first column', 'Data tables'],
  ['Ledger', 790, 'Table: empty state slot', 'Data tables'],
  ['Ledger', 777, 'Badge: document the neutral tone', null],
  ['Atlas', 141, 'Cache the lap list between visits', 'Offline mode'],
  ['Atlas', 139, 'Retry a failed upload once', 'Offline mode'],
];

export function readyItem(
  [label, number, title, project]: (typeof READY)[number],
  i: number,
): ItemInput {
  const pageId = `00000000000040008000000000ee${i.toString(16).padStart(4, '0')}`;
  return {
    id: `notion-tasks:task:${pageId}`,
    kind: 'task',
    title,
    url: `https://www.notion.so/${pageId}`,
    state: 'to_do',
    sourceUpdatedAt: at((20 + i) * HOUR),
    data: {
      database: label,
      dataSource: `00000000-0000-4000-8000-0000000${label === 'Ledger' ? 'c0' : 'b0'}da7a`,
      kind: 'work',
      status: 'Ready for dev',
      startedStatus: 'In progress',
      reviewStatus: 'Code review',
      doneStatus: 'Done',
      taskId: `${label === 'Ledger' ? 'LED' : 'ATL'}-${number}`,
      prFields: [{ id: 'demo-pr', empty: true }],
      prs: [],
      mine: false,
      ready: true,
      project,
    },
  };
}
