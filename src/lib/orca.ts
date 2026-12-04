import { CommandNotFoundError, firstLine, messageOf, type Runner, type RunResult } from './exec.js';
import { arr, type Json, obj, str } from './json.js';

/**
 * How cockpit runs `orca`: which command, with which environment, and how its answer is read.
 */

/** One `orca` command's time unless its caller says otherwise (`repo list`, `ps`, `activate`). */
const ORCA_TIMEOUT_MS = 30_000;

export function orcaCommand(env: NodeJS.ProcessEnv): string {
  return env.ORCA_CLI_COMMAND?.trim() || 'orca';
}

/**
 * The environment every `orca` command gets: cockpit's, without Orca's session variables
 * (`ORCA_*`, but `ORCA_CLI_COMMAND` and `ORCA_USER_DATA_PATH`). Run from a terminal of an Orca
 * workspace (a bot's `cockpit sync`), those would make a new workspace a child of that one,
 * report to that terminal's chat, or reach a paired remote Orca (`ORCA_ENVIRONMENT`). Orca starts
 * the plugin's worker with `ORCA_USER_DATA_PATH` alone of them: which Orca profile to reach.
 */
export function orcaEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept = new Set(['ORCA_CLI_COMMAND', 'ORCA_USER_DATA_PATH']);
  return Object.fromEntries(
    Object.entries(env).filter(([k]) => !k.startsWith('ORCA_') || kept.has(k)),
  );
}

/** Orca's answer to a command, read: its JSON body, or what went wrong. */
export type OrcaAnswer =
  | { ok: true; body: Json }
  | {
      ok: false;
      message: string;
      timedOut: boolean;
      noEffect?: 'command_not_found' | 'incompatible_runtime';
    };

/** Runs one `orca` command and reads its answer. */
export type OrcaCall = (args: string[], timeoutMs?: number) => Promise<OrcaAnswer>;

export async function callOrca(
  run: Runner,
  env: NodeJS.ProcessEnv,
  args: string[],
  timeoutMs = ORCA_TIMEOUT_MS,
): Promise<OrcaAnswer> {
  try {
    const out = await run(orcaCommand(env), args, {
      timeoutMs,
      env: orcaEnv(env),
    });
    return readOrca(out, args.slice(0, 2).join(' '));
  } catch (err) {
    const message = messageOf(err);
    if (err instanceof CommandNotFoundError)
      return { ok: false, message, timedOut: false, noEffect: 'command_not_found' };
    return { ok: false, message, timedOut: /timed out or was killed/.test(message) };
  }
}

function readOrca(out: RunResult, what: string): OrcaAnswer {
  let body: Json | undefined;
  try {
    body = obj(JSON.parse(out.stdout.trim()));
  } catch {
    body = undefined;
  }
  if (out.code === 0 && body && body.ok !== false) return { ok: true, body };
  const e = obj(body?.error);
  const message =
    str(e?.message) ??
    str(e?.code) ??
    firstLine(out.stderr || out.stdout || `orca ${what} exited with code ${out.code}`);
  // Orca's local incompatible_runtime envelope is distinct from a runtime RPC failure
  // (possibly after effects) and from error.data recovery instructions for a lost reply.
  const localIncompatible =
    out.code !== null &&
    out.code !== 0 &&
    body?.id === 'local' &&
    body.ok === false &&
    obj(body._meta)?.runtimeId === null &&
    e?.code === 'incompatible_runtime' &&
    e.data === undefined &&
    body.result === undefined;
  return {
    ok: false,
    message,
    timedOut: false,
    ...(localIncompatible && { noEffect: 'incompatible_runtime' }),
  };
}

/** Large enough that `ps` returns everything; `truncated` is still honoured. */
export const PS_LIMIT = '10000';

/**
 * Orca's workspaces now (`orca worktree ps`), as it lists them, and whether it cut the list short;
 * or what went wrong.
 */
export async function orcaWorktrees(
  orca: OrcaCall,
  timeoutMs?: number,
): Promise<
  { ok: true; worktrees: Json[]; truncated: boolean } | Extract<OrcaAnswer, { ok: false }>
> {
  const out = await orca(['worktree', 'ps', '--json', '--limit', PS_LIMIT], timeoutMs);
  if (!out.ok) return out;
  const res = obj(out.body.result) ?? out.body;
  return {
    ok: true,
    worktrees: arr(res.worktrees)
      .map(obj)
      .filter((w): w is Json => w !== undefined),
    truncated: res.truncated === true,
  };
}

/** A git project of this Mac's Orca, as `orca repo list` gives it. */
export interface OrcaProject {
  id: string | null;
  path: string | null;
  /** Its name in Orca. */
  name: string | null;
  /** Its git remote's name (`origin`). */
  remote: string | null;
  /** Its canonical remote: `github.com/acme/widgets` for a GitHub repository. */
  key: string | null;
}

/**
 * The git projects on this Mac in `orca repo list`'s answer, or null when it holds no list. As
 * Orca reads its own projects (`getRepoKind`, and `normalizeHostPart` for the host): one with no
 * `kind` is git, a `folder` or any other kind is not; one with no `connectionId`, or a blank one,
 * is on this Mac, any other is on a host Orca reaches over SSH.
 */
export function orcaProjects(answer: OrcaAnswer): OrcaProject[] | null {
  if (!answer.ok) return null;
  const repos = obj(answer.body.result)?.repos ?? answer.body.repos;
  if (!Array.isArray(repos)) return null;
  return repos
    .map(obj)
    .filter(
      (r): r is Json =>
        r !== undefined &&
        (str(r.kind) ?? 'git') === 'git' &&
        (r.connectionId == null || (typeof r.connectionId === 'string' && !r.connectionId.trim())),
    )
    .map((r) => {
      const remote = obj(r.gitRemoteIdentity);
      return {
        id: str(r.id),
        path: str(r.path),
        name: str(r.displayName),
        remote: str(remote?.remoteName),
        key: str(remote?.canonicalKey),
      };
    });
}
