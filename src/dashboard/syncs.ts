import { SOURCE as MAIL_SOURCE } from '../collectors/gmail.js';
import { SOURCE as CALENDAR_SOURCE, localDay } from '../collectors/google-calendar.js';
import { SOURCE as TASKS_SOURCE } from '../collectors/notion-tasks.js';
import { SOURCE as TODOIST_SOURCE } from '../collectors/todoist-tasks.js';
import { GITHUB_SOURCE, ORCA_SOURCE } from '../collectors/workspace-pr.js';
import { messageOf } from '../lib/exec.js';
import type { CollectorStatus, JsonItem } from '../output.js';
import type { ShowBody } from '../read.js';
import { type Settings, SYNC_FLOOR_MS } from '../settings.js';
import { failed } from '../sync/engine.js';
import type { StoreAccess, SyncAnswer } from './store.js';

/*
 * Every 5 seconds the worker looks which sources are due: those whose timing has passed since
 * their last sync began (the settings' `sync` for it, else `syncEvery`, 10 minutes, and Orca's
 * workspaces every 2 minutes), and syncs them together. So sources come due together by design,
 * whatever their timings: those due at one look are one sync, and nothing waits on a timer's
 * phase. With no `sync` in the settings, that is a full sync every 10 minutes and Orca's
 * workspaces every 2.
 *
 * A sync of GitHub's pull requests is always followed by one of Orca's workspaces, so that each
 * workspace takes GitHub's new answer about its pull request at once. That follow-up counts as
 * Orca's sync: it starts Orca's timing again, and it is put off until Orca's floor has passed
 * since its last sync (then it is due at once). Orca's own turn never waits for GitHub: a slow
 * GitHub (up to its 10-minute timeout) must not leave the agents' states stale. The tasks wait
 * for GitHub's answer (the tasks linked to pull requests to review follow GitHub's new list); no
 * timer starts a source's sync sooner than its floor after its last one really started. A
 * collector's sync runs one at a time: a look that finds its own still running joins it (it is
 * not started twice); a read after a write (a ticket moved, a task closed) never does, as that
 * sync may have read before the write: it runs one more after it. A slow GitHub never holds up
 * the calendars or the mail. These are read only when the settings name some. Without task
 * databases, the tasks' collector still runs while the store holds tasks from before: it asks
 * Notion nothing, and marks them gone and forgets their titles. Todoist has no setting: not
 * connected, it asks Todoist nothing (one look in the Keychain), and forgets any task stored
 * from before. With calendars, once a minute the worker looks whether the local day changed: at
 * midnight it reads the new day's events at once.
 *
 * The first look, 5 seconds after the start, finds every timed source due. Refresh is a full
 * sync of every source, and joins one running. While syncing is paused (`pause.ts`), the looks
 * sync nothing; Refresh still runs a full sync.
 */

/**
 * How often the worker looks which sources are due; a timing is kept to within it. The first look
 * comes this long after the start, to let Orca finish starting first.
 */
const LOOK_EVERY_MS = 5_000;
/** Orca's workspaces are synced this often unless the settings say: local and cheap. */
const ORCA_EVERY_MS = 2 * 60_000;
/** How often the worker looks whether the local day changed, to read the new day's events. */
const DAY_CHECK_EVERY_MS = 60_000;
/**
 * A sync the store says began this recently and has not ended is shown as running though this
 * worker did not start it (one run in a terminal, say). An older one that never ended was killed
 * (a timeout, Orca quitting, the Mac sleeping): a full sync takes well under 30 seconds.
 */
const OTHERS_SYNC_SHOWN_MS = 60_000;
/** Every source the worker syncs. */
const ALL: ReadonlySet<string> = new Set(Object.keys(SYNC_FLOOR_MS));
/** Orca's workspaces are never synced by a timer closer together than this (the settings' floor). */
const ORCA_FLOOR_MS = SYNC_FLOOR_MS[ORCA_SOURCE] ?? 0;

export interface SyncsOptions {
  store: StoreAccess;
  now: () => Date;
  log: (line: string) => void;
  settings: Settings;
  /** Tells every open panel that a full sync started or ended. */
  post: (event: 'sync', payload: { running: boolean }) => void;
  /** The store changed: open panels load it again. */
  changed: () => void;
  /** The store as last read (for tasks left from before task databases were removed). */
  current: () => Promise<{ show: ShowBody }>;
  /** Whether the timers may sync now: false while syncing is paused. */
  timed: () => Promise<boolean>;
}

export interface Syncs {
  /** Runs a full sync now (every source), or joins the one running. */
  sync(): Promise<SyncAnswer>;
  /**
   * One collector's sync; one that throws answers as a failure. `after`: it reads what a write
   * just made, so it never joins a sync that began before: one running, one more after it.
   */
  collectorAnswer(name: string, opts?: { after: true }): Promise<SyncAnswer>;
  /** A source's status, with `inProgress` as this worker knows it. */
  runningNow(c: CollectorStatus): CollectorStatus;
  /**
   * Todoist's last sync run here succeeded connected: not when it said it is not connected, nor
   * before one has succeeded. A failed sync leaves it as it was.
   */
  todoistConnected(): boolean;
  /**
   * For the panel: whether a sync of GitHub (a full one, or GitHub's timed one) runs, and how
   * often each collector is synced (0: never).
   */
  state(): { running: boolean; everyMs: number; byCollector: Record<string, number> };
  /** Stops the timers at once; resolves when the syncs running have ended. */
  close(): Promise<void>;
}

export function startSyncs(o: SyncsOptions): Syncs {
  const { settings } = o;
  const agenda = settings.calendars.length > 0;
  const mail = settings.mail.length > 0;
  const tasks = settings.tasks.length > 0;
  let closed = false;

  /** Each collector's sync now running. */
  const syncing = new Map<string, Promise<SyncAnswer>>();
  /**
   * When each collector's sync last really started, whatever started it: a timer never starts
   * one sooner than its floor after (a sync picked by a look may wait for GitHub's answer).
   */
  const started = new Map<string, number>();
  let todoistConnected = false;
  /** The local day the last calendar sync started on: the day it read. */
  let calendarDay: string | null = null;
  function syncCollector(name: string): Promise<SyncAnswer> {
    const already = syncing.get(name);
    if (already) return already;
    if (name === CALENDAR_SOURCE) calendarDay = localDay(o.now()).day;
    started.set(name, o.now().getTime());
    const promise = o.store
      .sync(name)
      .then((r) => {
        for (const x of r.results) {
          if (!x.ok) o.log(`sync: ${x.collector} failed: ${x.error}`);
          else if (x.collector === TODOIST_SOURCE) todoistConnected = x.off !== true;
        }
        return r;
      })
      .finally(() => {
        syncing.delete(name);
        o.changed();
      });
    syncing.set(name, promise);
    return promise;
  }

  /**
   * A source's status with `inProgress` as this worker knows it: its sync runs here, or one began
   * elsewhere moments ago. The store alone would say "syncing" until the next sync ends after one
   * that was killed before it could write its end.
   */
  function runningNow(c: CollectorStatus): CollectorStatus {
    const started = c.inProgress && c.lastStartedAt ? Date.parse(c.lastStartedAt) : Number.NaN;
    const elsewhere = o.now().getTime() - started < OTHERS_SYNC_SHOWN_MS;
    return { ...c, inProgress: syncing.has(c.name) || elsewhere };
  }

  /**
   * How many syncs the panel shows as running: the full ones and the timed ones with GitHub, the
   * slow one. A timed sync without GitHub (Orca's alone, every 2 minutes) is not shown.
   */
  let shown = 0;
  function showing(p: Promise<SyncAnswer>): Promise<SyncAnswer> {
    if (shown++ === 0) o.post('sync', { running: true });
    return p.finally(() => {
      if (--shown === 0) o.post('sync', { running: false });
    });
  }

  /** When a look, Refresh or GitHub's follow-up last picked each source: its timing counts from it. */
  const began = new Map<string, number>();
  /** Orca's follow-up after GitHub was put off for its floor: Orca is due once the floor passes. */
  let orcaOwed = false;
  function begin(name: string, at: number): void {
    began.set(name, at);
    if (name === ORCA_SOURCE) orcaOwed = false;
  }

  /** The full sync now running (a look's or Refresh's), which Refresh joins. */
  let running: Promise<SyncAnswer> | null = null;
  function sync(): Promise<SyncAnswer> {
    return syncDue(ALL, false);
  }

  /**
   * A sync of these sources, as due now; with GitHub, the panel shows it running. `timed`: a
   * look's, which holds Orca's follow-up to its floor (Refresh does not: the owner asked).
   */
  function syncDue(names: ReadonlySet<string>, timed: boolean): Promise<SyncAnswer> {
    const github = names.has(GITHUB_SOURCE);
    // A sync with GitHub and its Orca follow-up that leaves no source out is a full one.
    const full = github && [...ALL].every((n) => names.has(n) || n === ORCA_SOURCE);
    if (full && running) return running;
    const at = o.now().getTime();
    for (const n of names) if (!(github && n === ORCA_SOURCE)) begin(n, at);
    if (!github) return syncSome(names, timed);
    const p = showing(syncSome(names, timed));
    if (!full) return p;
    running = p.finally(() => {
      running = null;
    });
    return running;
  }

  /** A sync of these sources, alongside; Orca's after GitHub's, and the tasks after GitHub's. */
  async function syncSome(names: ReadonlySet<string>, timed: boolean): Promise<SyncAnswer> {
    // The calendars and the mail depend on nothing else: read alongside, so a slow GitHub
    // never holds them up. Orca's workspaces and the tasks read GitHub's answer (the pull
    // requests to review, for the tasks linked to them): they wait for GitHub's step.
    const github = names.has(GITHUB_SOURCE) ? collectorAnswer(GITHUB_SOURCE) : null;
    const answers = await Promise.all([
      github ? githubThenOrca(github, timed) : null,
      github ? null : names.has(ORCA_SOURCE) ? collectorAnswer(ORCA_SOURCE) : null,
      agenda && names.has(CALENDAR_SOURCE) ? collectorAnswer(CALENDAR_SOURCE) : null,
      mail && names.has(MAIL_SOURCE) ? collectorAnswer(MAIL_SOURCE) : null,
      names.has(TASKS_SOURCE) ? tasksAfter(github ?? syncing.get(GITHUB_SOURCE)) : null,
      names.has(TODOIST_SOURCE) ? collectorAnswer(TODOIST_SOURCE) : null,
    ]);
    const all = answers.filter((a): a is SyncAnswer => a !== null);
    return { ok: all.every((a) => a.ok), results: all.flatMap((a) => a.results) };
  }

  /** The store holds tasks not gone (left from when task databases were configured). */
  async function hasTasks(): Promise<boolean> {
    try {
      return (await o.current()).show.items.some(
        (i: JsonItem) => i.kind === 'task' && i.goneAt === null,
      );
    } catch {
      return false;
    }
  }

  /** The sync each collector runs after the one running, for writes made meanwhile: one each. */
  const next = new Map<string, Promise<SyncAnswer>>();
  function syncAfter(name: string): Promise<SyncAnswer> {
    const running = syncing.get(name);
    if (!running) return syncCollector(name);
    let after = next.get(name);
    if (!after) {
      after = running
        .catch(() => undefined)
        .then(() => {
          next.delete(name);
          return closed ? running : syncCollector(name);
        });
      next.set(name, after);
    }
    return after;
  }

  /** A collector's sync; one that throws (a timeout, a crash) answers as a failure. */
  function collectorAnswer(name: string, opts?: { after: true }): Promise<SyncAnswer> {
    return (opts?.after ? syncAfter(name) : syncCollector(name)).catch((err: unknown) => {
      o.log(`sync: ${name} failed: ${messageOf(err)}`);
      return { ok: false, results: [failed(name, messageOf(err))] };
    });
  }

  /** The tasks' sync once GitHub's step (if any) has answered, whatever it said; null: not run. */
  async function tasksAfter(githubStep?: Promise<SyncAnswer>): Promise<SyncAnswer | null> {
    if (!(tasks || (await hasTasks()))) return null;
    await githubStep?.catch(() => undefined);
    if (closed) return null;
    return collectorAnswer(TASKS_SOURCE);
  }

  async function githubThenOrca(
    githubStep: Promise<SyncAnswer>,
    timed: boolean,
  ): Promise<SyncAnswer> {
    // GitHub's step may throw (a timeout, a crash): Orca's still runs, and the answer says so.
    const github = await githubStep;
    if (closed) return github;
    // An Orca sync that began before GitHub answered copied its older answer: one more after it.
    await syncing.get(ORCA_SOURCE)?.catch(() => undefined);
    if (closed) return github;
    const at = o.now().getTime();
    if (timed && at - (started.get(ORCA_SOURCE) ?? -Infinity) < ORCA_FLOOR_MS) {
      orcaOwed = true;
      return github;
    }
    begin(ORCA_SOURCE, at);
    const orca = await syncCollector(ORCA_SOURCE);
    return { ok: github.ok && orca.ok, results: [...github.results, ...orca.results] };
  }

  const everyMs = settings.syncEveryMs;
  /** How often a collector's timer syncs it: the settings' `sync`, else the default. 0: never. */
  function every(name: string): number {
    const own = settings.sync[name];
    if (own !== undefined) return own;
    // `syncEvery` "0" turns every timer off but those `sync` names. The full sync runs Orca's
    // too: its own timer only matters when it is the shorter one.
    return name === ORCA_SOURCE && everyMs > 0 ? Math.min(everyMs, ORCA_EVERY_MS) : everyMs;
  }
  /**
   * Whether a source's timing has passed since a look last picked it, within half a look's slack,
   * and its floor, with none, since its sync last really started.
   */
  function due(name: string, at: number): boolean {
    const since = at - (began.get(name) ?? -Infinity);
    const ms = name === ORCA_SOURCE && orcaOwed ? ORCA_FLOOR_MS : every(name);
    const floor = SYNC_FLOOR_MS[name] ?? 0;
    return (
      ms > 0 && since >= ms - LOOK_EVERY_MS / 2 && at - (started.get(name) ?? -Infinity) >= floor
    );
  }

  const timers: NodeJS.Timeout[] = [];
  /** A timer's tick: it runs unless syncing is paused. */
  const tick = (fn: () => Promise<unknown>) => () =>
    void o
      .timed()
      .then((ok) => (ok && !closed ? fn() : undefined))
      .catch(() => undefined);
  const look = tick(async () => {
    const names = new Set([...ALL].filter((n) => due(n, o.now().getTime())));
    if (names.size > 0) await syncDue(names, true);
  });
  if ([...ALL].some((n) => every(n) > 0)) timers.push(setInterval(look, LOOK_EVERY_MS));
  /** How often Orca is synced: on its own timing, or after GitHub's when that is the shorter. */
  const orcaTimings = [ORCA_SOURCE, GITHUB_SOURCE].map(every).filter((ms) => ms > 0);
  const orcaEveryMs = orcaTimings.length > 0 ? Math.min(...orcaTimings) : 0;
  if (agenda && every(CALENDAR_SOURCE) > 0) {
    // "Today" is the Mac's local day. Looked at every minute rather than with one timer set for
    // midnight: a timer does not count the hours the Mac sleeps. A calendar sync that started
    // before midnight read yesterday: the check waits for it to end, then reads the new day.
    timers.push(
      setInterval(
        tick(async () => {
          if (calendarDay === null || syncing.has(CALENDAR_SOURCE)) return;
          if (localDay(o.now()).day === calendarDay) return;
          await syncCollector(CALENDAR_SOURCE);
        }),
        DAY_CHECK_EVERY_MS,
      ),
    );
  }

  return {
    sync,
    collectorAnswer,
    runningNow,
    todoistConnected: () => todoistConnected,
    state: () => ({
      running: shown > 0,
      everyMs,
      byCollector: {
        [GITHUB_SOURCE]: every(GITHUB_SOURCE),
        [ORCA_SOURCE]: orcaEveryMs,
        ...(agenda ? { [CALENDAR_SOURCE]: every(CALENDAR_SOURCE) } : {}),
        ...(mail ? { [MAIL_SOURCE]: every(MAIL_SOURCE) } : {}),
        ...(tasks ? { [TASKS_SOURCE]: every(TASKS_SOURCE) } : {}),
        [TODOIST_SOURCE]: every(TODOIST_SOURCE),
      },
    }),
    async close() {
      closed = true;
      for (const t of timers) clearTimeout(t);
      await running?.catch(() => undefined);
      await Promise.all([...syncing.values()].map((p) => p.catch(() => undefined)));
    },
  };
}
