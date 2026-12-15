import { randomUUID } from 'node:crypto';
import { SOURCE as MAIL_SOURCE } from '../collectors/gmail.js';
import { SOURCE as TASKS_SOURCE } from '../collectors/notion-tasks.js';
import { KIND as TODOIST_KIND, SOURCE as TODOIST_SOURCE } from '../collectors/todoist-tasks.js';
import { messageOf, type Runner } from '../lib/exec.js';
import { RateLimit } from '../lib/rate-limit.js';
import { githubUrl } from '../link-rule.js';
import {
  checkMessageText,
  type JsonMessage,
  MAX_MESSAGE_LENGTH,
  MessageError,
} from '../messages.js';
import { JSON_VERSION, type JsonItem } from '../output.js';
import type { ShowBody, StatusBody } from '../read.js';
import type { Settings } from '../settings.js';
import type { WatchLine } from '../watch.js';
import { done, type Refusal, refusal } from './answer.js';
import { type Removal, Remover } from './cleanup.js';
import { localEnvs, type Probe } from './local-envs.js';
import { mailActions } from './mail-actions.js';
import { openInOrca } from './open.js';
import { panelShow, panelStatus } from './panel-view.js';
import { type PauseState, pauseStateOf, startPause } from './pause.js';
import { Reviewer } from './review.js';
import { TaskStarter } from './start-work.js';
import { CockpitError, type StoreAccess, type SyncAnswer } from './store.js';
import { type StoreView, storeView } from './store-view.js';
import { startSyncs } from './syncs.js';
import { chatAboutTask } from './task-chat.js';
import { addTicket, renameTitle } from './ticket-add.js';
import { moveTicket } from './ticket-move.js';
import { closeTodoistTask } from './todoist-close.js';
import { createWakeRunner, type WakeResult, Waker } from './wake.js';
import { type ActionView, WorkActions } from './work-actions.js';
import { keepMemory } from './worker-memory.js';

/**
 * The Orca plugin's worker: the timed sync, the state that lives in memory (removals, reviews
 * being made, the bot's wakes, the rate limits), the calls to `orca`, and the answers to the
 * panel. The panel can only talk to its own worker, through Orca (`plugin.request`), so who is
 * asking is answered by Orca; the worker still checks what it is asked and keeps limits. The
 * store is reached only through the `cockpit` command (`store.ts`).
 */

/**
 * At most this many requests of each kind per minute: messages from the panel, removals, review
 * requests (each asks GitHub and Orca), Show requests (each asks Orca), mail threads, links
 * and local servers opened.
 */
export const PER_MINUTE = {
  messages: 10,
  removals: 10,
  'review requests': 30,
  'Start work requests': 30,
  'ticket moves': 10,
  'ticket adds': 10,
  'task closes': 20,
  'task chats': 10,
  'work actions': 10,
  'Show requests': 30,
  opens: 30,
} as const;
/** A message request may not be larger than this, as JSON (the text itself is smaller). */
const MAX_MESSAGE_REQUEST_BYTES = 64 * 1024;
/** A clean-up or review request holds an id: small. */
const MAX_ACTION_REQUEST_BYTES = 4 * 1024;
/** Orca refuses a panel's answer over 1 MiB (`too_large`), which the panel would read as a worker
 * not answering: past this, with room for Orca's own measure, the load is refused saying why. */
const MAX_LOAD_BYTES = 1_000_000;

/**
 * The requests the panel makes (`plugin.request`; `handle` answers them). Each takes an object
 * holding an item's id, a message's text, or a GitHub link: never a path, an argument or a
 * command. Answers carry `version` and `ok`, as `--json` does; a refusal is `--json`'s error
 * object with its own `code` (`usage`, `not_found`, `rate_limited`, ...). Not for bots: they use
 * the command line (docs/json.md).
 */
export const REQUESTS = [
  'dashboard.load',
  'dashboard.sync',
  'dashboard.pause',
  'messages.send',
  'cleanup.remove',
  'review.start',
  'review.show',
  'review.prompt',
  'work.options',
  'work.start',
  'work.resume',
  'ticket.move',
  'ticket.add',
  'ticket.rename',
  'todoist.close',
  'todoist.chat',
  'action.run',
  'workspace.show',
  'mail.open',
  'mail.todoist',
  'link.open',
  'mention.dismiss',
  'envs.scan',
  'envs.open',
] as const;
export type RequestName = (typeof REQUESTS)[number];

/** What the panel shows, in one answer. No folder path, prompt, comment or store path in it. */
export interface Snapshot {
  version: number;
  ok: true;
  loadedAt: string;
  /** This worker, made at its start: a panel that sees another knows the actions it was waiting
   * on will never be answered. */
  worker: string;
  status: Omit<StatusBody, 'store'>;
  show: ShowBody;
  messages: JsonMessage[];
  removals: Removal[];
  session: {
    bot: { name: string; wake: boolean; stalled: string | null };
    limits: { maxLength: number };
    /** Calendars are set in the settings file: the panel shows the Agenda. */
    agenda: boolean;
    /** Mail accounts are set in the settings file: the panel shows the Mail section. */
    mail: boolean;
    /** The calendars and mail accounts are of both kinds: events and mail show theirs. */
    marks: boolean;
    /** Task databases are set in the settings file: My work lists their tasks. */
    tasks: boolean;
    /** Their labels: the boards Add ticket can create a ticket on. */
    boards: string[];
    /** The boards with a repository in the settings: Add ticket's board for work there. */
    repositories: { label: string; repository: string }[];
    /** Todoist lists open tasks, or its last sync failed: the panel shows Todoist and its tasks. */
    todoist: boolean;
    /** Todoist's last sync here succeeded connected, whatever it listed: a mail row has → Todoist. */
    todoistConnected: boolean;
    /** The bot whose automation the Chat button of a personal task runs; null, no button. */
    taskChat: string | null;
    /** Personal tasks' labels sorted first, from the settings; empty: Todoist's priority. */
    sortLabels: string[];
    /** The line of work actions, from the settings; empty: no line. */
    actions: ActionView[];
    /** The browser page's port, and why it is off (`error`); null: not in the settings. */
    browser: { port: number; error: string | null } | null;
  };
  /**
   * `running`: a full sync is running (the first, or Refresh's), or a timed one with GitHub.
   * `everyMs`: `syncEvery`. `byCollector`: how often the timers sync each collector. 0: never.
   * `pausedSince`: the timers sync nothing since then (by the toggle or the working hours); null
   * while they run.
   */
  sync: {
    running: boolean;
    everyMs: number;
    byCollector: Record<string, number>;
    pausedSince: string | null;
  };
  /** The settings file could not be read: why. Messages and reviews are refused meanwhile. */
  settingsError: string | null;
  /** The parts of the settings file that are ignored, each saying why (`Settings.warnings`). */
  settingsWarnings: string[];
}

export interface DashboardOptions {
  store: StoreAccess;
  /** Runs `orca`, `gh` and `git` (never through a shell). */
  run: Runner;
  env: NodeJS.ProcessEnv;
  now?: () => Date;
  /** The settings file as read when the worker started, or why it could not be. */
  settings: Settings;
  settingsError?: string | null;
  /** Tells every open panel (`orca.panels.post`). */
  post: (event: 'changed' | 'sync' | 'wake', payload: object) => void;
  log: (line: string) => void;
  /** The store was read again (for the status bar), or could not be. */
  onRead?: (view: StoreView | null, error: string | null) => void;
  /** The browser page, when the settings have it (`browser-page.ts`). */
  browser?: () => { port: number; error: string | null };
  /** Tests: the wake command's runner, instead of one that starts processes. */
  wakeRun?: Runner;
  /** Tests: Chrome's `Local State`, instead of reading the file. */
  readLocalState?: () => string | null;
  /** Tests: whether a folder is on disk, instead of looking. */
  pathExists?: (path: string) => boolean;
  /** Tests: a local server's answer, instead of asking it. */
  probe?: Probe;
}

export interface Dashboard {
  /** This worker's id, made at its start (`Snapshot.worker`). */
  worker: string;
  /** Answers one panel request; never throws. */
  handle(name: string, input: unknown): Promise<Snapshot | Record<string, unknown>>;
  /** A line from `cockpit watch`: the store changed (or this is the first look). */
  watched(line: WatchLine): Promise<void>;
  /** Runs a full sync now (GitHub, then Orca and the tasks; calendars and mail alongside), or joins the one running. */
  sync(): Promise<SyncAnswer>;
  /** Reads the store again now (for the status bar). */
  read(): Promise<StoreView>;
  /** Resolves when every removal started so far has ended (tests). */
  removalsIdle(): Promise<void>;
  close(): Promise<void>;
}

export function startDashboard(o: DashboardOptions): Dashboard {
  const now = o.now ?? (() => new Date());
  const settings = o.settings;
  const settingsError = o.settingsError ?? null;
  /** Calendars are configured: the full sync reads them, and the panel shows the Agenda. */
  const agenda = settings.calendars.length > 0;
  /** Mail accounts are configured: the full sync reads them, and the panel shows Mail. */
  const mail = settings.mail.length > 0;
  /** Notion task databases are configured: the full sync reads them, and the header shows Notion. */
  const tasks = settings.tasks.length > 0;
  /** The calendars and mail accounts are not all one kind: events and mail show work or personal. */
  const marks = new Set([...settings.calendars, ...settings.mail].map((c) => c.kind)).size > 1;
  const log = o.log;

  let closed = false;
  const workerId = randomUUID();
  /** Aborts on close: the looks for a new agent stop. */
  const stop = new AbortController();
  /** The last `cockpit watch` line, plus messages this worker added since. */
  let watch: { waiting: number; lastTakenAt: string | null } | null = null;
  let addedSinceWatch = 0;

  const rates = new Map(
    Object.entries(PER_MINUTE).map(([what, max]) => [what, new RateLimit(max, 60_000)]),
  );

  // --- what survives a restart ---------------------------------------------------------------

  const memory = keepMemory({
    store: o.store,
    log,
    closed: () => closed,
    restore: (m) => {
      if (m?.wake) waker.restore(m.wake);
      if (m?.reviews && typeof m.reviews === 'object') reviewer.restore(m.reviews);
      actions.restore(m?.dispatches);
      mails.restore(m?.toTodoist);
      return {
        wake: waker.memory(),
        reviews: m?.reviews ?? {},
        pause: pauseStateOf(m?.pause),
        dispatches: actions.held(),
        toTodoist: mails.sent(),
      };
    },
  });
  const { remember, ready } = memory;

  // --- the store, as last read ---------------------------------------------------------------

  const view = storeView({
    store: o.store,
    now,
    post: o.post,
    ...(o.onRead ? { onRead: o.onRead } : {}),
    afterRead: (v) => mails.afterRead(v),
    closed: () => closed,
  });
  const { read, current, changed } = view;

  const remover = new Remover({
    store: o.store,
    run: o.run,
    env: o.env,
    now,
    log,
    // A removal ended (and read the workspace again): the panel loads it again.
    changed: () => changed(),
    ...(o.pathExists ? { exists: o.pathExists } : {}),
  });

  const reviewer = new Reviewer({
    store: o.store,
    run: o.run,
    env: o.env,
    now,
    log,
    prompt: settings.review.prompt,
    command: settings.launch.command,
    onPending: (reviews) => remember({ reviews }),
    stop: stop.signal,
  });
  const starter = new TaskStarter(
    o.store,
    o.run,
    o.env,
    settings.tasks,
    settings.launch,
    settings.start.prompt,
    stop.signal,
  );
  const moving = new Set<string>();
  const closing = new Set<string>();
  const actions = new WorkActions({
    actions: settings.actions,
    command: settings.launch.command,
    run: o.run,
    env: o.env,
    now,
    log,
    onDispatch: (dispatches) => remember({ dispatches }),
    stop: stop.signal,
  });

  const waker = new Waker({
    command: settings.bot.wake,
    run: o.wakeRun ?? createWakeRunner(o.env),
    timeoutMs: settings.bot.wakeTimeoutMs,
    now,
    // Until `cockpit watch` has answered, a message just added is known to wait.
    needed: () => (watch?.waiting ?? 0) + addedSinceWatch > 0,
    lastTakenAt: () => watch?.lastTakenAt ?? null,
    onResult: (r: WakeResult) => {
      if (r.state === 'failed') log(`wake: ${r.error}`);
      o.post('wake', r);
    },
    onMemory: (wake) => remember({ wake }),
  });

  const syncs = startSyncs({
    store: o.store,
    now,
    log,
    settings,
    post: o.post,
    changed: () => changed(),
    current: () => current(),
    timed: () => pause.timed(),
  });

  const adding = {
    store: o.store,
    run: o.run,
    show: async () => (await current()).show,
    syncTasks: () => syncs.collectorAnswer(TASKS_SOURCE, { after: true }),
    busy: new Set<string>(),
  };

  /** Whether the timers sync: restored with the rest, kept to the working hours. */
  const pause = startPause({
    hours: settings.workingHours,
    now,
    restored: ready.then(() => memory.pause()),
    keep: (state) => remember({ pause: state }),
    changed: (state: PauseState) => {
      log(state.paused ? 'syncing paused' : 'syncing resumed');
      o.post('changed', { at: now().toISOString() });
      if (!state.paused) void syncs.sync().catch(() => undefined);
    },
  });

  // --- answers -------------------------------------------------------------------------------

  /**
   * Why no agent starts, or null. The file's whole error refuses them all; an ignored `launch`
   * refuses those that start an agent: the owner's launcher may be their sandbox or profile, and
   * Orca's default agent in its place would start without it.
   */
  const noLaunch = (): Refusal | null =>
    settingsError
      ? refusal('settings', settingsError)
      : settings.ignored.includes('launch')
        ? refusal(
            'settings',
            'Not started: "launch" in settings.json has an error (the warning at the top says which), so no agent starts until it is fixed and the plugin restarted (orca plugin restart local.cockpit).',
          )
        : null;

  function limited(what: keyof typeof PER_MINUTE): Refusal | null {
    const allowed = (rates.get(what) as RateLimit).take();
    if (allowed.ok) return null;
    const s = Math.ceil(allowed.retryAfterMs / 1000);
    return refusal('rate_limited', `too many ${what}; try again in ${s} s`, {
      retryAfterMs: allowed.retryAfterMs,
    });
  }

  async function snapshot(): Promise<Snapshot> {
    let v = await current();
    // The store changed while it was read (a removal ended, say): read it again, once.
    if (!view.fresh()) v = await current();
    const listed = v.show.items.filter(
      (i: JsonItem) => i.kind === 'workspace' && i.goneAt === null,
    );
    // Taken with the store as read, before anything else is awaited: a removal that ends
    // meanwhile must not show its row without its state.
    const removals = remover.list(listed);
    return {
      version: JSON_VERSION,
      ok: true,
      loadedAt: now().toISOString(),
      worker: workerId,
      status: { ...panelStatus(v.status), collectors: v.status.collectors.map(syncs.runningNow) },
      show: panelShow(v.show),
      messages: v.messages,
      removals,
      session: {
        bot: { name: settings.bot.name, wake: waker.configured, stalled: waker.stalled },
        limits: { maxLength: MAX_MESSAGE_LENGTH },
        agenda,
        mail,
        marks,
        tasks,
        boards: settings.tasks.map((t) => t.label),
        repositories: settings.tasks.flatMap(({ label, repository }) =>
          repository ? [{ label, repository }] : [],
        ),
        todoist:
          v.show.items.some((i: JsonItem) => i.kind === TODOIST_KIND && i.goneAt === null) ||
          v.status.collectors.some((c) => c.name === TODOIST_SOURCE && c.status === 'error'),
        todoistConnected: syncs.todoistConnected(),
        taskChat: settings.todoist.chat?.bot ?? null,
        sortLabels: settings.todoist.sortLabels,
        actions: actions.list(),
        browser: o.browser?.() ?? null,
      },
      sync: { ...syncs.state(), pausedSince: pause.pausedSince() },
      settingsError,
      settingsWarnings: settings.warnings,
    };
  }

  /** The snapshot, or a refusal naming what fills it when Orca would refuse to pass it on. */
  function tooLarge(snap: Snapshot): Snapshot | Refusal {
    const bytes = Buffer.byteLength(JSON.stringify(snap));
    if (bytes <= MAX_LOAD_BYTES) return snap;
    const kinds = new Map<string, { n: number; bytes: number }>();
    for (const i of snap.show.items) {
      const k = kinds.get(i.kind) ?? { n: 0, bytes: 0 };
      kinds.set(i.kind, { n: k.n + 1, bytes: k.bytes + Buffer.byteLength(JSON.stringify(i)) });
    }
    const [kind, most] = [...kinds].sort((a, b) => b[1].bytes - a[1].bytes)[0] ?? ['', null];
    const kb = (n: number) => `${Math.round(n / 1024)} KB`;
    return refusal(
      'too_large',
      `the store's answer is ${kb(bytes)}, past the 1 MiB Orca lets the panel load${most ? `; most of it is ${most.n} ${kind} rows (${kb(most.bytes)}): \`cockpit show ${kind} --json\` lists them` : ''}. The panel loads again once the store is smaller`,
    );
  }

  async function send(input: Record<string, unknown>): Promise<object> {
    if (settingsError) return refusal('settings', `not sent: ${settingsError}`);
    let text: string;
    try {
      text = checkMessageText(input.text);
    } catch (err) {
      if (err instanceof MessageError) return refusal(err.code, err.message);
      throw err;
    }
    const limit = limited('messages');
    if (limit) return limit;
    const message = await o.store.addMessage(text);
    addedSinceWatch++;
    changed();
    const wake = waker.request();
    return done({ message, wake });
  }

  async function remove(input: Record<string, unknown>): Promise<object> {
    const branch = input.branch;
    if (
      typeof input.id !== 'string' ||
      (input.force !== undefined && typeof input.force !== 'boolean') ||
      (branch !== undefined && branch !== null && typeof branch !== 'string')
    ) {
      return refusal(
        'usage',
        'send { "id": "<workspace id>", "force": false, "branch": "<the branch shown>" }',
      );
    }
    const limit = limited('removals');
    if (limit) return limit;
    const removal = await remover.start(
      input.id,
      input.force === true,
      branch as string | null | undefined,
    );
    changed();
    return done({ removal });
  }

  async function review(action: 'start' | 'show' | 'prompt', input: Record<string, unknown>) {
    if (settingsError) return refusal('settings', settingsError);
    const blocked = action === 'start' ? noLaunch() : null;
    if (blocked) return blocked;
    if (typeof input.id !== 'string')
      return refusal('usage', 'send { "id": "<pull request item id>" }');
    const limit = limited('review requests');
    if (limit) return limit;
    const id = input.id;
    try {
      const result =
        action === 'start'
          ? await reviewer.start(id)
          : action === 'show'
            ? await reviewer.show(id)
            : await reviewer.promptText(id);
      return done(result);
    } finally {
      // A new workspace was read into the store; the panel loads it again.
      if (action === 'start') changed();
    }
  }

  /** Shows a workspace in Orca: like Clean up, it works while the settings file is bad. */
  async function showWorkspace(input: Record<string, unknown>): Promise<object> {
    if (typeof input.id !== 'string') return refusal('usage', 'send { "id": "<workspace id>" }');
    const limit = limited('Show requests');
    if (limit) return limit;
    return done(await reviewer.showWorkspace(input.id));
  }

  const opener = () => ({
    run: o.run,
    env: o.env,
    log,
    ...(o.readLocalState ? { readLocalState: o.readLocalState } : {}),
  });

  const mails = mailActions({
    store: o.store,
    settings,
    settingsError,
    opener,
    current: () => current(),
    limited,
    remember: (sent) => remember({ toTodoist: sent }),
    added: () => {
      addedSinceWatch++;
      changed();
      return waker.request();
    },
    recheck: () => void syncs.collectorAnswer(MAIL_SOURCE),
    closed: () => closed,
  });

  const envs = localEnvs({ ...o, now, items: async () => (await current()).show.items });
  /** Opens a GitHub link in Orca's browser, else the default browser (`open.ts`). */
  async function openLink(input: Record<string, unknown>): Promise<object> {
    const url = githubUrl(input.url);
    if (url === null) return refusal('usage', 'send { "url": "https://github.com/..." }');
    const limit = limited('opens');
    if (limit) return limit;
    try {
      return done(await openInOrca(opener(), url));
    } catch (err) {
      return refusal('open_failed', `not opened: ${messageOf(err)}`);
    }
  }

  async function handle(name: string, raw: unknown): Promise<Snapshot | Record<string, unknown>> {
    await ready;
    const input =
      raw !== null && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : {};
    try {
      const max =
        name === 'messages.send' || name === 'work.start'
          ? MAX_MESSAGE_REQUEST_BYTES
          : MAX_ACTION_REQUEST_BYTES;
      if (Buffer.byteLength(JSON.stringify(raw ?? null)) > max) {
        return { ...refusal('too_long', 'the request is too large') };
      }
      let answer: object;
      switch (name as RequestName) {
        case 'dashboard.load':
          answer = tooLarge(await snapshot());
          break;
        case 'dashboard.pause':
          if (typeof input.paused !== 'boolean')
            return { ...refusal('usage', 'send { "paused": true } or { "paused": false }') };
          await pause.set(input.paused);
          answer = done({ pausedSince: pause.pausedSince() });
          break;
        case 'dashboard.sync': {
          const r = await syncs.sync();
          answer = { version: JSON_VERSION, ok: r.ok, results: r.results };
          break;
        }
        case 'messages.send':
          answer = await send(input);
          break;
        case 'cleanup.remove':
          answer = await remove(input);
          break;
        case 'review.start':
        case 'review.show':
        case 'review.prompt':
          answer = await review(name.slice('review.'.length) as 'start' | 'show' | 'prompt', input);
          break;
        case 'workspace.show':
          answer = await showWorkspace(input);
          break;
        case 'work.options':
        case 'work.start':
        case 'work.resume': {
          const blocked = noLaunch() ?? limited('Start work requests');
          if (blocked) return { ...blocked };
          try {
            const started = await starter.handle(
              name.slice(5) as 'options' | 'start' | 'resume',
              input,
            );
            // Notion now has the ticket started (and, from Ready for dev, the owner's): read
            // the tasks again, so it shows there, without holding the dialog's answer. New work
            // (no `id`) has no ticket.
            if (
              'existing' in started &&
              started.existing?.phase === 'done' &&
              name !== 'work.options' &&
              input.id !== undefined
            )
              void syncs.collectorAnswer(TASKS_SOURCE, { after: true });
            answer = done(started);
          } finally {
            if (name !== 'work.options') changed();
          }
          break;
        }
        case 'ticket.move': {
          const blocked = settingsError
            ? refusal('settings', settingsError)
            : limited('ticket moves');
          if (blocked) return { ...blocked };
          const moved = await moveTicket(o.store, input, moving);
          // Notion was asked: the row then shows its state, read again without holding the
          // answer (a whole board's read; the panel says "moved" until then).
          if (moved.outcome !== 'dropped' || moved.by === 'notion')
            void syncs.collectorAnswer(TASKS_SOURCE, { after: true });
          answer = done({ move: moved });
          break;
        }
        case 'todoist.close': {
          const blocked = limited('task closes');
          if (blocked) return { ...blocked };
          const close = await closeTodoistTask(o.store, input, closing);
          // The list is read again before answering, so the row goes (or, for a repeating task,
          // shows its next date) as the answer comes.
          await syncs.collectorAnswer(TODOIST_SOURCE, { after: true });
          changed();
          answer = done({ close });
          break;
        }
        case 'todoist.chat':
          answer = settingsError
            ? refusal('settings', settingsError)
            : await chatAboutTask(
                {
                  store: o.store,
                  run: o.run,
                  env: o.env,
                  chat: settings.todoist.chat,
                  limited: () => limited('task chats'),
                  items: async () => (await current()).show.items,
                },
                input,
              );
          break;
        case 'ticket.add':
        case 'ticket.rename': {
          const blocked = settingsError
            ? refusal('settings', settingsError)
            : limited('ticket adds');
          if (blocked) return { ...blocked };
          try {
            answer = done(
              name === 'ticket.add'
                ? await addTicket(adding, input)
                : await renameTitle(adding, input),
            );
          } finally {
            changed();
          }
          break;
        }
        case 'action.run': {
          const agent = settings.actions.some((a) => a.label === input.label && a.kind === 'agent');
          const blocked = settingsError
            ? refusal('settings', settingsError)
            : typeof input.label !== 'string'
              ? refusal('usage', 'send { "label": "<the action\'s label>" }')
              : ((agent ? noLaunch() : null) ?? limited('work actions'));
          if (blocked) return { ...blocked };
          answer = done(await actions.run(input.label));
          break;
        }
        case 'mail.open':
          answer = await mails.open(input);
          break;
        case 'mail.todoist':
          answer = await mails.toTodoist(input);
          break;
        case 'link.open':
          answer = await openLink(input);
          break;
        case 'mention.dismiss':
          if (typeof input.id !== 'string')
            return { ...refusal('usage', 'send { "id": "<the mention\'s item id>" }') };
          await o.store.dismissMention(input.id);
          changed();
          answer = done({});
          break;
        case 'envs.scan':
          answer = done(await envs.scan());
          break;
        case 'envs.open':
          answer = limited('opens') ?? (await envs.open(input));
          break;
        default:
          answer = refusal('unknown_request', `no such request: ${name}`);
      }
      return answer as Record<string, unknown>;
    } catch (err) {
      const code = err instanceof CockpitError ? err.code : 'failed';
      if (code === 'failed') log(`${name}: ${messageOf(err)}`);
      return { ...refusal(code, messageOf(err), err instanceof CockpitError ? err.extra : {}) };
    }
  }

  let firstLine = true;
  async function watched(line: WatchLine): Promise<void> {
    await ready;
    watch = { waiting: line.waiting, lastTakenAt: line.lastTakenAt };
    addedSinceWatch = 0;
    if (firstLine) {
      // The worker has just started: read what is there, and wake nobody. A message that waited
      // before is the earlier worker's (its wakes are remembered), and the next change looks again.
      firstLine = false;
      read().catch(() => undefined);
      return;
    }
    view.told(line.storeVersion);
    // Perhaps the bot took messages, or one waits that needs a wake.
    waker.poke();
  }

  return {
    worker: workerId,
    handle,
    watched,
    sync: () => syncs.sync(),
    read,
    removalsIdle: () => remover.idle(),
    async close() {
      await ready;
      closed = true;
      stop.abort();
      const syncsClosed = syncs.close();
      pause.close();
      mails.close();
      view.close();
      await waker.close();
      await syncsClosed;
      await remover.idle();
      await memory.saved();
    },
  };
}
