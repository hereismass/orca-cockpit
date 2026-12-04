import { delimiter, dirname } from 'node:path';
import type { Runner, RunResult } from './lib/exec.js';
import { orcaCommand, orcaEnv } from './lib/orca.js';
import { PLUGIN_KEY } from './setup/check.js';

/**
 * `cockpit update`: brings the clone cockpit runs from up to date, as `scripts/install.sh` set it
 * up. It pulls only a fast-forward of origin's default branch and never stashes, resets or forces:
 * a clone with changes of its own, on another branch, or a pull git refuses, stops it before
 * anything is changed. Install and build run under the Node running cockpit (the wrapper's).
 */

const STEP_TIMEOUT_MS = 10 * 60_000;
/** Lines of a failed step's output shown, its end, where the reason is. */
const TAIL_LINES = 15;
/** `orca plugin update`'s exit code when the new version needs the person's approval. */
const NEEDS_APPROVAL = 3;

export interface UpdateIo {
  run: Runner;
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  /** The clone: the folder holding the `dist/cli.js` that runs. */
  clone: string;
  /** The Node binary running cockpit, the one the wrapper names. */
  node: string;
}

/** A step that stopped the update, with what to do; nothing after it ran. */
export class UpdateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UpdateError';
  }
}

/** Runs the update; answers the exit code: 0 done, 3 waiting on the person's approval. */
export async function update(io: UpdateIo): Promise<number> {
  const { run, clone, out } = io;
  const nothing = 'then run cockpit update again. Nothing was changed.';
  // Without a terminal, a credential prompt would wait unseen until the timeout: git fails instead.
  const gitEnv = { ...io.env, GIT_TERMINAL_PROMPT: '0' };
  const git = (args: string[], allowed: number[] = []) =>
    step(run, 'git', ['-C', clone, ...args], { env: gitEnv }, `git ${args[0]}`, allowed);

  const status = await git(['status', '--porcelain']);
  if (status.stdout.trim())
    throw new UpdateError(
      `the clone at ${clone} has changes of its own:\n${tail(status.stdout)}\nCommit, move or remove them yourself, ${nothing}`,
    );
  const branch = (await git(['branch', '--show-current'])).stdout.trim();
  const head = await git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], [1]);
  const main = head.code === 0 ? head.stdout.trim().replace(/^origin\//, '') : '';
  if (!main)
    throw new UpdateError(
      `git does not know origin's default branch in ${clone}: run \`git -C '${clone}' remote set-head origin --auto\`, ${nothing}`,
    );
  if (branch !== main)
    throw new UpdateError(
      `the clone at ${clone} is on ${branch || 'no branch'}, not ${main}, origin's default branch: switch it yourself, ${nothing}`,
    );
  out((await git(['pull', '--ff-only'])).stdout.trim());

  // The wrapper's Node first on the PATH, for pnpm and its scripts. corepack's download of a newly
  // pinned pnpm would otherwise wait on a question nobody sees. pnpm runs in the clone: corepack
  // takes pnpm's version from the package.json of the folder it runs in.
  const env = {
    ...io.env,
    PATH: [dirname(io.node), io.env.PATH ?? ''].join(delimiter),
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
  };
  const pnpm = (args: string[]) => step(run, 'pnpm', args, { env, cwd: clone }, `pnpm ${args[0]}`);
  // --frozen-lockfile: the lockfile stays as pulled, so the clone has no changes of its own next time.
  await pnpm(['install', '--frozen-lockfile']);
  await pnpm(['build']);
  await pnpm(['plugin:copy']);

  const updated = await step(
    run,
    orcaCommand(io.env),
    ['plugin', 'update', PLUGIN_KEY],
    { env: orcaEnv(io.env) },
    'orca plugin update',
    [NEEDS_APPROVAL],
  );
  out(both(updated));
  const at = (await git(['rev-parse', '--short', 'HEAD'])).stdout.trim();
  if (updated.code === NEEDS_APPROVAL) {
    out(`\ncockpit ${at} is built; the person runs Orca's --approve command above themself.`);
    return NEEDS_APPROVAL;
  }
  out(`\ncockpit ${at} is built and its plugin updated in Orca.`);
  return 0;
}

/** One command; a non-zero exit (not in `allowed`) stops the update with the end of its output. */
async function step(
  run: Runner,
  command: string,
  args: string[],
  opts: { env: NodeJS.ProcessEnv; cwd?: string },
  what: string,
  allowed: number[] = [],
): Promise<RunResult> {
  const r = await run(command, args, { ...opts, timeoutMs: STEP_TIMEOUT_MS });
  if (r.code === 0 || (r.code !== null && allowed.includes(r.code))) return r;
  throw new UpdateError(
    `${what} failed (exit ${r.code}), and the update stopped there:\n${tail(both(r))}`,
  );
}

function both(r: RunResult): string {
  return [r.stdout.trim(), r.stderr.trim()].filter(Boolean).join('\n');
}

function tail(text: string): string {
  return text.trim().split('\n').slice(-TAIL_LINES).join('\n');
}
