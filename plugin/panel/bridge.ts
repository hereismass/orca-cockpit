import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { WorkLink, WorkOptions } from '../../src/start-work-rule';
import type { MoveTo } from '../../src/ticket-move-rule';
import type { BoardRepository, TieRequest } from '../../src/ticket-tie-rule';
import type { ReviewActions } from './components/Lists';
import type { WorkspaceActions } from './components/WorkspaceControls';
import type { ActionResult, SendResult } from './model/actions';
import type {
  ActionRun,
  ActionView,
  AddMessageResponse,
  CollectorStatus,
  EnvScan,
  EnvsScan,
  JsonMessage,
  MailOpen,
  MailTodoist,
  PanelEvents,
  Removal,
  RemovalStarted,
  ReviewPromptText,
  ReviewShow,
  ReviewStart,
  Snapshot,
  TaskChat,
  WakeResult,
} from './model/contract';

/**
 * The panel's data layer: it asks the plugin's own worker (`orca.plugin.request`), the only
 * program it can talk to, and listens to what the worker posts. Orca says who is asking: a
 * request can only come from this plugin's own panel.
 *
 * Every action is answered in two steps: the worker takes it on at once (`{ pending }`), and
 * posts the answer when it is done (`answer`), so a review that takes Orca minutes to make is
 * never cut short by the request's time limit.
 */

export type Connection = 'connecting' | 'live' | 'lost';

/** The panel is the browser page (`browser.html`), not a frame in Orca. */
export const inBrowser = document.documentElement.dataset.place === 'browser';

/** How long the panel waits for an action's answer before saying the worker did not answer. */
const ANSWER_WAIT_MS = 10 * 60_000;
/** Before the first load: no source is on a timer (one object, so it never changes). */
const NO_TIMERS: Record<string, number> = {};
const NO_BOARDS: string[] = [];
const NO_LABELS: string[] = [];
const NO_WARNINGS: string[] = [];
const NO_REPOSITORIES: BoardRepository[] = [];
const NO_ACTIONS: ActionView[] = [];
/** While the worker does not answer, the panel tries again this often. */
const RETRY_MS = 15_000;
/** While the panel is shown, its workspaces' local servers are asked for this often. */
const ENV_SCAN_MS = 30_000;
const NO_ENVS: EnvScan = { envs: {}, error: null };

export interface Store {
  show: Snapshot['show'] | null;
  status: { collectors: CollectorStatus[] } | null;
  /** When the panel last loaded data from the worker. */
  loadedAt: Date | null;
  connection: Connection;
  /** Why the last load failed. */
  loadError: string | null;
  /** The worker answered the last load with a refusal (`loadError` its reason), not silence. */
  loadRefused: boolean;
  /** A full sync is running in the worker (timed or asked for). */
  syncing: boolean;
  /** How often the worker's timers sync each collector, by its name; 0 or missing: never. */
  syncEveryMs: Record<string, number>;
  /** The worker's timers sync nothing since then; null while they run. */
  pausedSince: string | null;
  /** Pauses or resumes the worker's timers. */
  setPaused: (paused: boolean) => void;
  /** The last Refresh, pause or resume failed before the worker could answer with a result. */
  refreshError: string | null;
  refresh: () => void;
  /** The recent messages to the bot; null until loaded. */
  messages: JsonMessage[] | null;
  /** Calendars are set in the settings file: the panel shows the Agenda. */
  agenda: boolean;
  /** Mail accounts are set in the settings file: the panel shows Mail. */
  mail: boolean;
  /** The calendars and mail accounts are of both kinds: events and mail show work or personal. */
  marks: boolean;
  /** Task databases are set in the settings file: the header shows Notion. */
  tasks: boolean;
  /** Their labels: the boards Add ticket can make a ticket on. */
  boards: string[];
  /** The boards with a repository: Add ticket's board for work there. */
  repositories: BoardRepository[];
  /** Todoist lists open tasks, or its last sync failed: the header shows it, and Personal tasks. */
  todoist: boolean;
  /** Todoist's last sync succeeded connected, with tasks or none: a mail row has → Todoist. */
  todoistConnected: boolean;
  /** Personal tasks' labels sorted first, from the settings; empty: Todoist's priority. */
  sortLabels: string[];
  /** The bot a personal task's Chat button starts a chat with; null, no button. */
  taskChat: string | null;
  /** The line of work actions from the settings. */
  actions: ActionView[];
  /** Runs one, by its label; the store is loaded again after. */
  runAction: (label: string) => Promise<ActionResult<ActionRun>>;
  /** A click on a mail row. */
  openMail: (id: string) => Promise<ActionResult<MailOpen>>;
  /** "→ Todoist" on a mail row; the store is loaded again after. */
  mailToTodoist: (id: string) => Promise<ActionResult<MailTodoist>>;
  /** The bot's name and the message limits; null until loaded, or with no wake command. */
  bot: { name: string; maxLength: number } | null;
  /** The last wake's outcome, from the worker's `wake` event. */
  wakeEvent: WakeResult | null;
  /** The browser page's port and why it is off; null when the settings do not have it. */
  browser: Snapshot['session']['browser'];
  settingsError: string | null;
  settingsWarnings: string[];
  send: (text: string) => Promise<SendResult>;
  cleanup: WorkspaceActions;
  review: ReviewActions;
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Answers posted by the worker, by ticket, for the requests waiting on them, with the worker
 * that took each; null: that worker restarted, and will never answer it. */
const waiting = new Map<
  string,
  { worker: unknown; settle: (body: Record<string, unknown> | null) => void }
>();
/** Answers that came before their request's `{ pending }` did (the order is not promised). */
const early = new Map<string, Record<string, unknown>>();

/** `worker` answered the load: the actions an earlier one took will never be answered. */
function workerRestarted(worker: string): void {
  for (const [ticket, w] of waiting) {
    if (w.worker === worker) continue;
    waiting.delete(ticket);
    w.settle(null);
  }
}

/** The worker posted an action's answer. */
export function answered(p: PanelEvents['answer']): void {
  const wait = waiting.get(p.ticket);
  if (wait) {
    waiting.delete(p.ticket);
    wait.settle(p.body);
    return;
  }
  early.set(p.ticket, p.body);
  // Answers nobody waits for any more (a reload in between) do not pile up.
  for (const k of early.keys()) {
    if (early.size <= 50) break;
    early.delete(k);
  }
}

/**
 * Asks the worker for an action and waits for its answer. Never throws: a refusal is
 * `refused` with the worker's reason; no answer is `unreachable`.
 */
export async function ask<T>(name: string, input: unknown): Promise<ActionResult<T>> {
  const unreachable = (why: string): Extract<ActionResult<T>, { ok: false }> => ({
    ok: false,
    reason: 'unreachable',
    error: `cockpit’s worker did not answer (${why})`,
    code: null,
    body: null,
  });
  let first: Record<string, unknown>;
  try {
    first = (await orca.plugin.request(name, input, { timeoutMs: 60_000 })) as Record<
      string,
      unknown
    >;
  } catch (e) {
    return unreachable(messageOf(e));
  }
  let body = first;
  if (typeof first?.pending === 'string') {
    const ticket = first.pending;
    const got =
      early.get(ticket) ??
      (await new Promise<Record<string, unknown> | 'late' | null>((resolve) => {
        const t = setTimeout(() => {
          waiting.delete(ticket);
          resolve('late');
        }, ANSWER_WAIT_MS);
        waiting.set(ticket, {
          worker: first.worker,
          settle: (b) => {
            clearTimeout(t);
            resolve(b);
          },
        });
      }));
    early.delete(ticket);
    if (got === 'late') return { ...unreachable('no answer after 10 minutes'), taken: true };
    if (!got)
      return {
        ...unreachable(
          'it restarted before answering; look at what the action did before trying again',
        ),
        taken: true,
      };
    body = got;
  }
  if (body?.ok === true) return { ok: true, body: body as T };
  const e = (body?.error ?? {}) as { code?: unknown; message?: unknown };
  return {
    ok: false,
    reason: 'refused',
    error: typeof e.message === 'string' ? e.message : 'the worker refused',
    code: typeof e.code === 'string' ? e.code : null,
    body: body ?? null,
  };
}

/** The Show action on a workspace row: Orca switches to it. */
export function showWorkspace(id: string): Promise<ActionResult<ReviewShow>> {
  return ask<ReviewShow>('workspace.show', { id });
}

/** A local server's chip: the worker opens what its last scan found there, by workspace and port. */
export function openEnv(id: string, port: number): Promise<ActionResult<{ opened: string }>> {
  return ask<{ opened: string }>('envs.open', { id, port });
}

/** Start work on a ticket (`id`), or New work (`launch`: the key its dialog made, a UUID). */
export type WorkTarget = { id: string } | { launch: string };

export const ticketWork = {
  options: (target: WorkTarget) => ask<WorkOptions>('work.options', target),
  /** `name` empty: a generated one; `model` and `effort` empty: the agent's default. */
  start: (
    target: WorkTarget,
    launch: { repo: string; prompt: string; name: string; model: string; effort: string },
  ) => ask<{ existing: WorkLink; warning?: string }>('work.start', { ...target, ...launch }),
  resume: (target: WorkTarget) =>
    ask<{ existing: WorkLink; warning?: string }>('work.resume', target),
};

/** What the worker answers an accepted move (`ticket.move`). */
export type MoveAnswer =
  | { outcome: 'moved' | 'already'; warning: string | null }
  | { outcome: 'dropped'; reason: string };

/** A suggested move accepted, after its 5 seconds to undo: the ticket, where to, and the
 * status the row showed. */
export function moveTicket(id: string, to: MoveTo, from: string) {
  return ask<{ move: MoveAnswer }>('ticket.move', { id, to, from });
}

type Title = { outcome: 'added' | 'already'; id: string };
/** Add ticket's answer: the ticket, whether it is tied (else why not), and the PR's title. */
export type AddAnswer = { ticket: string; tied: boolean; note: string | null } & {
  title: Title | null;
  titleError: string | null;
};

/** Add ticket confirmed (the block, the ticket or a new one's board and title, and whether to
 * put its ID in the pull request's title); the title again alone. */
export const ticketAdd = {
  add: (request: TieRequest & { rename: boolean }) => ask<AddAnswer>('ticket.add', request),
  rename: (id: string) => ask<{ title: Title }>('ticket.rename', { id }),
};

/** What the worker answers Tick done (`todoist.close`). */
type CloseAnswer = { outcome: 'closed' } | { outcome: 'dropped'; reason: string };

/** Tick done, after its 5 seconds to undo: the task, and the due date its row showed. */
export function closeTodoistTask(id: string, due: string | null) {
  return ask<{ close: CloseAnswer }>('todoist.close', { id, due: due ?? 'none' });
}

/** Chat on a personal task: the worker runs the bot's task-chat automation, by the row's id alone. */
export function chatAboutTask(id: string): Promise<ActionResult<TaskChat>> {
  return ask<TaskChat>('todoist.chat', { id });
}

/** A click on a mail row: the worker opens the thread (in Chrome with `reuseChromeTabs`, else
 * the default browser), by the row's id alone. */
export function openMail(id: string): Promise<ActionResult<MailOpen>> {
  return ask<MailOpen>('mail.open', { id });
}

/** "→ Todoist" on a mail row: the worker leaves the bot a message about it, by the row's id alone. */
export function mailToTodoist(id: string): Promise<ActionResult<MailTodoist>> {
  return ask<MailTodoist>('mail.todoist', { id });
}

/** A click on a GitHub link: the worker opens it in Orca's browser (else the default one). */
export function openLink(url: string): Promise<ActionResult<{ opened: string }>> {
  return ask<{ opened: string }>('link.open', { url });
}

/** Dismiss on a mention: the worker keeps it dismissed in the store, by the row's id alone. */
export function dismissMention(id: string): Promise<ActionResult<object>> {
  return ask<object>('mention.dismiss', { id });
}

/** "Open in browser": the worker opens the browser page with a one-time pairing code. Orca's
 * frames only: the worker answers it only from Orca, never from the browser page. */
export function openInBrowser(): Promise<ActionResult<{ opened: string }>> {
  return ask<{ opened: string }>('browser.open', {});
}

/** Puts text on the clipboard; false when the frame would not. */
async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // An isolated frame may not be allowed the clipboard API: the older way, on the click.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const done = document.execCommand('copy');
    area.remove();
    return done;
  } catch {
    return false;
  }
}

/**
 * The workspaces' local web servers (`envs.scan`): asked for when the panel opens or is shown
 * again, and every `ENV_SCAN_MS` while it is shown. A scan the worker never answered changes
 * nothing: the panel already says the worker does not answer.
 */
function useEnvScan(): EnvScan {
  const [scan, setScan] = useState<EnvScan>(NO_ENVS);
  useEffect(() => {
    let stopped = false;
    let asking = false;
    const look = () => {
      if (document.hidden || asking) return;
      asking = true;
      void ask<EnvsScan>('envs.scan', {}).then((r) => {
        asking = false;
        if (stopped || (!r.ok && r.reason === 'unreachable')) return;
        setScan(
          r.ok
            ? { envs: r.body.envs, error: r.body.error }
            : (s) => ({ envs: s.envs, error: r.error }),
        );
      });
    };
    look();
    const t = setInterval(look, ENV_SCAN_MS);
    document.addEventListener('visibilitychange', look);
    return () => {
      stopped = true;
      clearInterval(t);
      document.removeEventListener('visibilitychange', look);
    };
  }, []);
  return scan;
}

/**
 * Loads what the panel shows from the worker and keeps it current: the worker says when the
 * store changed, and the panel loads it again. When the worker does not answer, the last data
 * stays on screen and the panel tries again.
 */
export function useStore(): Store {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [loadedAt, setLoadedAt] = useState<Date | null>(null);
  const [connection, setConnection] = useState<Connection>('connecting');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadRefused, setLoadRefused] = useState(false);
  const [workerSyncing, setWorkerSyncing] = useState(false);
  const [asked, setAsked] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [removals, setRemovals] = useState<Removal[]>([]);
  const [wakeEvent, setWakeEvent] = useState<WakeResult | null>(null);
  const envs = useEnvScan();
  const loading = useRef(false);
  const again = useRef(false);
  const worker = useRef<string | null>(null);

  const load = useCallback(() => {
    if (loading.current) {
      again.current = true;
      return;
    }
    loading.current = true;
    orca.plugin
      .request('dashboard.load', undefined, { timeoutMs: 60_000 })
      .then((answer) => {
        const s = answer as Snapshot | { ok: false; error?: { message?: string } };
        if (s.ok !== true) {
          setLoadError(s.error?.message ?? 'the worker could not load');
          setLoadRefused(true);
          setConnection('lost');
          return;
        }
        if (worker.current !== null && worker.current !== s.worker) workerRestarted(s.worker);
        worker.current = s.worker;
        setSnap(s);
        setRemovals(s.removals);
        setWorkerSyncing(s.sync.running);
        setLoadedAt(new Date());
        setLoadError(null);
        setLoadRefused(false);
        setConnection('live');
        // The worker stopped waking the bot (it never took): say so even to a panel opened later.
        if (s.session.bot.stalled) {
          setWakeEvent((w) =>
            w?.stopped
              ? w
              : {
                  state: 'failed',
                  at: new Date().toISOString(),
                  error: s.session.bot.stalled,
                  stopped: true,
                },
          );
        }
      })
      .catch((e: unknown) => {
        setLoadError(messageOf(e));
        setLoadRefused(false);
        setConnection('lost');
      })
      .finally(() => {
        loading.current = false;
        if (again.current) {
          again.current = false;
          load();
        }
      });
  }, []);

  useEffect(() => {
    load();
    const on = <K extends keyof PanelEvents>(event: K, fn: (p: PanelEvents[K]) => void) =>
      orca.plugin.on(event, (p) => fn(p as PanelEvents[K]));
    const subs = [
      on('changed', () => load()),
      on('sync', (p) => setWorkerSyncing(p.running === true)),
      on('wake', (p) => setWakeEvent(p)),
      on('answer', answered),
    ];
    return () => {
      for (const s of subs) s.dispose();
    };
  }, [load]);

  // While the worker does not answer, try again now and then.
  useEffect(() => {
    if (connection !== 'lost') return;
    const t = setInterval(load, RETRY_MS);
    return () => clearInterval(t);
  }, [connection, load]);

  const refresh = useCallback(() => {
    setAsked(true);
    setRefreshError(null);
    void ask<{ results: unknown[] }>('dashboard.sync', {})
      .then((r) => {
        if (!r.ok) setRefreshError(`Refresh: ${r.error}`);
      })
      .finally(() => {
        setAsked(false);
        load();
      });
  }, [load]);

  const setPaused = useCallback(
    (paused: boolean) => {
      setRefreshError(null);
      void ask<{ pausedSince: string | null }>('dashboard.pause', { paused }).then((r) => {
        if (!r.ok) setRefreshError(`${paused ? 'Pause' : 'Resume'}: ${r.error}`);
        load();
      });
    },
    [load],
  );

  const send = useCallback(
    async (text: string): Promise<SendResult> => {
      const r = await ask<AddMessageResponse>('messages.send', { text });
      if (r.ok) {
        load();
        return { ok: true, wake: r.body.wake };
      }
      if (r.reason === 'unreachable' && r.taken) {
        load();
        return { ok: false, reason: 'maybe', error: r.error };
      }
      return { ok: false, reason: r.reason, error: r.error };
    },
    [load],
  );

  const ready = connection === 'live';
  const cleanup = useMemo<WorkspaceActions>(
    () => ({
      ready,
      removals,
      remove: async (id: string, force: boolean, branch: string | null) => {
        const r = await ask<RemovalStarted>('cleanup.remove', { id, force, branch });
        // Shown at once; the worker's list replaces it at the next load.
        if (r.ok) {
          const started = r.body.removal;
          setRemovals((list) => [
            ...list.filter((x) => x.workspaceId !== started.workspaceId),
            started,
          ]);
        }
        return r;
      },
      show: showWorkspace,
      envs,
      openEnv,
    }),
    [ready, removals, envs],
  );

  const review = useMemo<ReviewActions>(
    () => ({
      ready,
      start: async (id: string) => {
        const r = await ask<ReviewStart>('review.start', { id });
        load();
        return r;
      },
      show: (id: string) => ask<ReviewShow>('review.show', { id }),
      prompt: (id: string) => ask<ReviewPromptText>('review.prompt', { id }),
      copy,
      dismiss: async (id: string) => {
        const r = await dismissMention(id);
        if (r.ok) load();
        return r;
      },
    }),
    [ready, load],
  );

  const runAction = useCallback(
    async (label: string) => {
      const r = await ask<ActionRun>('action.run', { label });
      load();
      return r;
    },
    [load],
  );

  const sendToTodoist = useCallback(
    async (id: string) => {
      const r = await mailToTodoist(id);
      load();
      return r;
    },
    [load],
  );

  return {
    cleanup,
    review,
    actions: snap?.session.actions ?? NO_ACTIONS,
    runAction,
    messages: snap?.messages ?? null,
    agenda: snap?.session.agenda === true,
    mail: snap?.session.mail === true,
    marks: snap?.session.marks !== false,
    tasks: snap?.session.tasks === true,
    boards: snap?.session.boards ?? NO_BOARDS,
    repositories: snap?.session.repositories ?? NO_REPOSITORIES,
    todoist: snap?.session.todoist === true,
    todoistConnected: snap?.session.todoistConnected === true,
    sortLabels: snap?.session.sortLabels ?? NO_LABELS,
    taskChat: snap?.session.taskChat ?? null,
    openMail,
    mailToTodoist: sendToTodoist,
    bot: snap?.session.bot.wake
      ? { name: snap.session.bot.name, maxLength: snap.session.limits.maxLength }
      : null,
    wakeEvent,
    browser: snap?.session.browser ?? null,
    settingsError: snap?.settingsError ?? null,
    settingsWarnings: snap?.settingsWarnings ?? NO_WARNINGS,
    send,
    show: snap?.show ?? null,
    status: snap?.status ?? null,
    loadedAt,
    connection,
    loadError,
    loadRefused,
    syncing: asked || workerSyncing,
    syncEveryMs: snap?.sync.byCollector ?? NO_TIMERS,
    pausedSince: snap?.sync.pausedSince ?? null,
    setPaused,
    refreshError,
    refresh,
  };
}
