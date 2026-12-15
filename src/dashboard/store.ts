import { CommandNotFoundError, firstLine, messageOf, type Runner } from '../lib/exec.js';
import type { JsonMessage } from '../messages.js';
import type { JsonNote } from '../notes.js';
import type { ShowBody, StatusBody } from '../read.js';
import type { MoveAnswer } from '../store/task-move.js';
import type { TieAnswer } from '../store/task-tie.js';
import type { WorkRecord } from '../store/task-work.js';
import type { CollectorOutcome } from '../sync/engine.js';
import type { JsonTaskChat } from '../task-chats.js';
import type { TieRequest } from '../ticket-tie-rule.js';
import type { CloseAnswer } from '../todoist/close.js';
import { WORKER_SWITCH } from '../worker-switch.js';

/**
 * How the plugin's worker reaches the store: through the `cockpit` command, never by opening
 * the file. The worker runs on Orca's own Node (Electron's), which cannot load the store's
 * native SQLite module; the command runs on the owner's Node, as it does for bots. Every call is
 * one `cockpit … --json`, without a shell, each value one argument.
 */

export interface SyncAnswer {
  ok: boolean;
  results: (CollectorOutcome & { itemIds?: string[] })[];
}

/** One item read again from its source (`cockpit sync <collector> --item <ref>`). */
export interface RefreshAnswer {
  ok: boolean;
  /** The source no longer has it (or never had it). */
  notFound: boolean;
  error: string | null;
  /** An item appeared, changed or went: the store has something new. */
  changed: boolean;
}

/** A note only the worker writes, as `cockpit` (`cockpit worker note`), about no item. */
export interface NewNote {
  kind: 'worker_state';
  body: string;
  data: unknown;
}

export interface StoreAccess {
  work(
    op: 'get' | 'claim' | 'release' | 'created' | 'confirm' | 'finish',
    id: string,
    ...values: string[]
  ): Promise<WorkRecord | null>;
  /** A suggested move accepted: checked again from the store and in Notion, then written. */
  /** `from`: the digest of the status the owner saw (`statusDigest`). */
  move(id: string, to: string, from: string): Promise<MoveAnswer>;
  /** Add ticket: the ticket step in Notion, then the tie. The request goes on standard input:
   * a new ticket's title may be a pull request's words. */
  tie(request: TieRequest): Promise<TieAnswer>;
  /** Tick done: checked again in the store and in Todoist, then that task closed. */
  closeTodoist(id: string, due: string): Promise<CloseAnswer>;
  status(): Promise<StatusBody>;
  show(kind: string, opts?: { includeGone?: boolean }): Promise<ShowBody>;
  /** A full sync of one collector. A failing collector is a result, not an error. */
  sync(collector: string): Promise<SyncAnswer>;
  refresh(collector: string, ref: string): Promise<RefreshAnswer>;
  messages(limit: number): Promise<JsonMessage[]>;
  /** A message from the message box (`via: page`), through the worker's own way in. */
  addMessage(text: string): Promise<JsonMessage>;
  /** Chat on a personal task: its request, by the task's item id. */
  addTaskChat(itemId: string): Promise<JsonTaskChat>;
  /** A request whose run did not start, dropped. */
  dropTaskChat(id: number): Promise<void>;
  /** Dismiss on a listed mention, kept in the store only. */
  dismissMention(id: string): Promise<void>;
  /** Notes by `cockpit` of one kind, newest first. */
  notes(q: { kind: string; limit?: number }): Promise<JsonNote[]>;
  /** A note as `cockpit`, through the worker's own way in. */
  addNote(note: NewNote): Promise<JsonNote>;
}

/**
 * A refusal or failure the worker answers with its own error code (`usage`, `failed`, a Clean up's
 * or a review's), its message, and what else the refusal says (`Refusal`).
 */
export class CockpitError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly extra: { workspace?: unknown; retryAfterMs?: number } = {},
  ) {
    super(message);
    this.name = 'CockpitError';
  }
}

export const fail = (code: string, message: string) => new CockpitError(code, message);

export const READ_TIMEOUT_MS = 60_000;
/** A slow GitHub can take minutes. */
export const SYNC_TIMEOUT_MS = 10 * 60_000;
/** One item: `orca worktree ps`, and GitHub for a workspace's pull request. */
export const REFRESH_TIMEOUT_MS = 3 * 60_000;

export function cockpitStore(
  run: Runner,
  opts: { command?: string; env: NodeJS.ProcessEnv },
): StoreAccess {
  const command = opts.command ?? 'cockpit';
  // `cockpit worker …` is refused without this switch: it is the worker's way in, not bots'.
  const env = { ...opts.env, [WORKER_SWITCH]: '1' };

  /** Runs `cockpit <args>` and returns its JSON answer, `ok: false` with results included. */
  async function call(
    args: string[],
    timeoutMs = READ_TIMEOUT_MS,
    input?: string,
  ): Promise<Record<string, unknown>> {
    let out: Awaited<ReturnType<Runner>>;
    try {
      out = await run(command, args, { timeoutMs, env, ...(input !== undefined && { input }) });
    } catch (err) {
      if (err instanceof CommandNotFoundError) {
        throw new CockpitError(
          'no_command',
          `the ${command} command is not on the PATH Orca gives its plugins; see the README`,
        );
      }
      throw new CockpitError('failed', `${command} ${args[0]}: ${messageOf(err)}`);
    }
    let body: unknown;
    try {
      body = JSON.parse(out.stdout);
    } catch {
      throw new CockpitError(
        'failed',
        `${command} ${args[0]} exited with code ${out.code}: ${firstLine(out.stderr || out.stdout) || 'no answer'}`,
      );
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new CockpitError('failed', `${command} ${args[0]}: not a JSON object`);
    }
    return body as Record<string, unknown>;
  }

  /** The answer of a command whose `ok: false` is an error. */
  async function answer(
    args: string[],
    timeoutMs?: number,
    input?: string,
  ): Promise<Record<string, unknown>> {
    const body = await call(args, timeoutMs, input);
    if (body.ok !== true) throw errorOf(body, args);
    return body;
  }

  return {
    work: async (op, id, ...values) =>
      (await answer(['worker', 'work', '--json', '--', op, id, ...values], SYNC_TIMEOUT_MS))
        .record as WorkRecord | null,
    move: async (id, to, from) =>
      (await answer(['worker', 'move', '--json', '--', id, to, from], SYNC_TIMEOUT_MS))
        .move as MoveAnswer,
    tie: async (request) =>
      (await answer(['worker', 'tie', '--json'], SYNC_TIMEOUT_MS, JSON.stringify(request)))
        .tie as TieAnswer,
    closeTodoist: async (id, due) =>
      (await answer(['worker', 'todoist-close', '--json', '--', id, due], SYNC_TIMEOUT_MS))
        .close as CloseAnswer,
    status: async () => (await answer(['status', '--json'])) as unknown as StatusBody,
    show: async (kind, o = {}) =>
      (await answer([
        'show',
        kind,
        '--json',
        ...(o.includeGone ? ['--include-gone'] : []),
      ])) as unknown as ShowBody,
    sync: async (collector) => {
      const body = await call(['sync', collector, '--json'], SYNC_TIMEOUT_MS);
      if (!Array.isArray(body.results)) throw errorOf(body, ['sync']);
      return { ok: body.ok === true, results: body.results as SyncAnswer['results'] };
    },
    refresh: async (collector, ref) => {
      const body = await call(['sync', collector, `--item=${ref}`, '--json'], REFRESH_TIMEOUT_MS);
      const r = Array.isArray(body.results)
        ? (body.results[0] as Partial<CollectorOutcome> | undefined)
        : undefined;
      if (!r) throw errorOf(body, ['sync']);
      return {
        ok: r.ok === true,
        notFound: r.notFound === true,
        error: typeof r.error === 'string' ? r.error : null,
        changed: (r.appeared ?? 0) + (r.changed ?? 0) + (r.gone ?? 0) > 0,
      };
    },
    messages: async (limit) =>
      (await answer(['messages', 'list', `--limit=${limit}`, '--json'])).messages as JsonMessage[],
    // `--` ends the options: a message may start with `-`.
    addMessage: async (text) =>
      (await answer(['worker', 'message', '--json', '--', text])).message as JsonMessage,
    addTaskChat: async (itemId) =>
      (await answer(['worker', 'task-chat', '--json', '--', 'add', itemId]))
        .request as JsonTaskChat,
    dropTaskChat: async (id) => {
      await answer(['worker', 'task-chat', '--json', '--', 'drop', String(id)]);
    },
    dismissMention: async (id) => {
      await answer(['worker', 'dismiss-mention', '--json', '--', id]);
    },
    notes: async (q) =>
      (
        await answer([
          'notes',
          'list',
          '--author=cockpit',
          `--kind=${q.kind}`,
          `--limit=${q.limit ?? 1000}`,
          '--json',
        ])
      ).notes as JsonNote[],
    addNote: async (n) =>
      // `--name=value`: a value starting with `-` stays a value.
      (
        await answer([
          'worker',
          'note',
          `--kind=${n.kind}`,
          `--body=${n.body}`,
          `--data=${JSON.stringify(n.data)}`,
          '--json',
        ])
      ).note as JsonNote,
  };
}

function errorOf(body: Record<string, unknown>, args: string[]): CockpitError {
  const e = body.error as { code?: unknown; message?: unknown } | undefined;
  return new CockpitError(
    typeof e?.code === 'string' ? e.code : 'failed',
    typeof e?.message === 'string' ? e.message : `cockpit ${args[0]} did not say ok`,
  );
}
