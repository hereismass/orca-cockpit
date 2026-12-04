import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoreAccess } from '../src/dashboard/store.js';
import { startSyncs } from '../src/dashboard/syncs.js';
import { settingsWith } from './dashboard-harness.js';

/** The worker's timers: each source on its own timing, and the Agenda's turn at midnight. */

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the day check', () => {
  it('reads the calendars again once the local day changes, and nothing else', async () => {
    // 23:58 on Friday in New York (the tests' zone); the clock is the worker's, injected.
    let now = new Date('2026-11-28T04:58:00.000Z');
    const synced: string[] = [];
    const store = {
      sync: async (collector: string) => {
        synced.push(collector);
        return { ok: true, results: [] };
      },
    } as unknown as StoreAccess;
    const syncs = startSyncs({
      store,
      now: () => now,
      log: () => undefined,
      settings: settingsWith({
        syncEveryMs: 600_000,
        calendars: [{ account: 'work@example.com', calendar: null, kind: 'work' }],
      }),
      post: () => undefined,
      changed: () => undefined,
      current: async () => ({ show: { items: [] } }) as never,
      timed: async () => true,
    });
    const calendar = () => synced.filter((c) => c === 'google-calendar').length;
    // The first full sync reads the calendars once; the same day, the minute's look reads nothing.
    await vi.advanceTimersByTimeAsync(65_000);
    expect(calendar()).toBe(1);
    const github = synced.filter((c) => c === 'github-prs').length;
    // 00:00:30 on Saturday: the next look reads the new day, and GitHub is not asked again.
    now = new Date('2026-11-28T05:00:30.000Z');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calendar()).toBe(2);
    expect(synced.filter((c) => c === 'github-prs')).toHaveLength(github);
    await syncs.close();
  });
});

/**
 * The worker's syncs, GitHub's taking these seconds in turn and the others 1 s: when each began
 * and ended, in s.
 */
function recorded(sync: Record<string, number>, syncEveryMs = 600_000, github = [3]) {
  const runs: { name: string; start: number; end: number }[] = [];
  let githubs = 0;
  const store = {
    sync: (collector: string) => {
      const run = { name: collector, start: Date.now() / 1000, end: Number.POSITIVE_INFINITY };
      runs.push(run);
      return new Promise((done) =>
        setTimeout(
          () => {
            run.end = Date.now() / 1000;
            done({ ok: true, results: [] });
          },
          collector === 'github-prs' ? (github[githubs++ % github.length] ?? 0) * 1000 : 1_000,
        ),
      );
    },
  } as unknown as StoreAccess;
  const syncs = startSyncs({
    store,
    now: () => new Date(),
    log: () => undefined,
    settings: settingsWith({ syncEveryMs, sync }),
    post: () => undefined,
    changed: () => undefined,
    // Tasks from before: the tasks' collector runs.
    current: async () => ({ show: { items: [{ kind: 'task', goneAt: null }] } }) as never,
    timed: async () => true,
  });
  return { runs, syncs };
}

describe('the timers', () => {
  const floors = { 'orca-workspaces': 30_000, 'github-prs': 60_000 };
  it.each<[Record<string, number>, number, number[]]>([
    [{}, 600_000, [3]],
    [floors, 600_000, [3]],
    // Their turns fall on GitHub's every 20 minutes.
    [{ 'orca-workspaces': 240_000, 'notion-tasks': 240_000 }, 600_000, [3]],
    [{ 'orca-workspaces': 600_000, 'todoist-tasks': 120_000, 'github-prs': 90_000 }, 600_000, [3]],
    [{ 'github-prs': 3_600_000 }, 0, [3]],
    // Every source at its floor, GitHub's syncs from 1 s to longer than its timing.
    [
      { ...floors, 'notion-tasks': 60_000, 'todoist-tasks': 60_000 },
      600_000,
      [1.5, 3, 71, 40, 1, 65, 2.5],
    ],
    // A GitHub sync that hangs to the store's 10-minute timeout.
    [{}, 600_000, [3, 600]],
  ])(
    'keeps each source to its timing and floor, and the tasks to GitHub’s answer (%o, %d ms, GitHub %o s)',
    async (sync, syncEveryMs, githubSeconds) => {
      vi.setSystemTime(0);
      const { runs, syncs } = recorded(sync, syncEveryMs, githubSeconds);
      const slowest = Math.max(...githubSeconds);
      await vi.advanceTimersByTimeAsync(2 * 3_600_000);
      const timing = syncs.state().byCollector;
      const own = { ...sync } as Record<string, number>;
      const github = own['github-prs'] ?? syncEveryMs;
      // The header's late threshold follows each source's timing; Orca's counts GitHub's follow-up.
      expect(timing).toEqual({
        'github-prs': github,
        'orca-workspaces': Math.min(
          ...[own['orca-workspaces'] ?? Math.min(syncEveryMs, 120_000), github].filter(
            (ms) => ms > 0,
          ),
        ),
        'todoist-tasks': own['todoist-tasks'] ?? syncEveryMs,
      });
      for (const name of ['github-prs', 'orca-workspaces', 'notion-tasks', 'todoist-tasks']) {
        const every =
          (name === 'notion-tasks' ? (own[name] ?? syncEveryMs) : (timing[name] ?? 0)) / 1000;
        const starts = runs.filter((r) => r.name === name).map((r) => r.start);
        if (every === 0) {
          expect(starts, name).toEqual([]);
          continue;
        }
        expect(starts[0], name).toBeLessThan(10);
        const gaps = starts.slice(1).map((t, i) => t - (starts[i] ?? 0));
        // Never sooner than its floor, nor than its timing but for GitHub's wait (Orca: than its
        // floor, after GitHub's); never later than a look after it, but for that wait (Orca's
        // own never waits for GitHub).
        const floor = name === 'orca-workspaces' ? 30 : 60;
        const least = name === 'orca-workspaces' ? floor : Math.max(floor, every - 10 - slowest);
        const most = name === 'orca-workspaces' ? every + 10 : every + 10 + slowest;
        for (const gap of gaps) expect(gap, name).toBeGreaterThanOrEqual(least);
        for (const gap of gaps) expect(gap, name).toBeLessThanOrEqual(most);
      }
      // The tasks never read GitHub's older answer while its sync runs.
      for (const g of runs.filter((r) => r.name === 'github-prs'))
        for (const r of runs.filter((r) => r.name === 'notion-tasks'))
          expect(r.start > g.start && r.start < g.end, `tasks at ${r.start}`).toBe(false);
      // Closing waits for the syncs running, a hung one until its timeout.
      const closing = syncs.close();
      await vi.advanceTimersByTimeAsync(slowest * 1000);
      await closing;
    },
  );

  it('joins the timed full sync on Refresh: each source synced once', async () => {
    vi.setSystemTime(0);
    const { runs, syncs } = recorded({});
    // 10 min and 1 s: the timed full sync's GitHub runs.
    await vi.advanceTimersByTimeAsync(601_000);
    const refresh = syncs.sync();
    await vi.advanceTimersByTimeAsync(20_000);
    await refresh;
    const names = runs.filter((r) => r.start >= 600).map((r) => r.name);
    expect(names.sort()).toEqual([
      'github-prs',
      'notion-tasks',
      'orca-workspaces',
      'todoist-tasks',
    ]);
    await syncs.close();
  });

  it('reads a write made during a sync with one more sync after it, never by joining it', async () => {
    vi.setSystemTime(0);
    const { runs, syncs } = recorded({}, 0);
    const running = syncs.collectorAnswer('todoist-tasks');
    // A close is written at 0.5 s, while the sync that began at 0 runs; two reads asked after it.
    await vi.advanceTimersByTimeAsync(500);
    const after = syncs.collectorAnswer('todoist-tasks', { after: true });
    const again = syncs.collectorAnswer('todoist-tasks', { after: true });
    await vi.advanceTimersByTimeAsync(3_000);
    await Promise.all([running, after, again]);
    expect(runs.map((r) => [r.name, r.start])).toEqual([
      ['todoist-tasks', 0],
      ['todoist-tasks', 1],
    ]);
    await syncs.close();
  });
});
