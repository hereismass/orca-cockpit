import { CommandNotFoundError, type Runner } from '../lib/exec.js';
import { arr, obj, str } from '../lib/json.js';
import { callOrca } from '../lib/orca.js';

/**
 * The requirements step of `cockpit setup status`: what cockpit needs on this Mac, each with how
 * to fix it; and Orca's Google accounts, for the Google step. Read only: a version, `gh auth
 * status`'s exit code (never its text, which names the account), Orca's list of plugins and its
 * Google accounts as Orca last checked them (no `--check`: Google is not asked).
 */

export const PLUGIN_KEY = 'local.cockpit';
const MIN_NODE = 26;
/** Each command answers at once, or is not working. */
const CHECK_TIMEOUT_MS = 20_000;

export interface Check {
  id: 'macos' | 'node' | 'git' | 'gh' | 'orca' | 'plugin';
  ok: boolean;
  detail: string;
  /** What to do when it is not ok; null when it is. */
  fix: string | null;
}

export interface CheckIo {
  run: Runner;
  env: NodeJS.ProcessEnv;
  platform: string;
  /** The running Node's version, `26.1.0`. */
  node: string;
}

/** A Google account as Orca has it, with which of the services cockpit reads are ready. */
export interface OrcaAccount {
  account: string;
  status: string;
  calendar: string | null;
  gmail: string | null;
}

export interface CheckResult {
  checks: Check[];
  /** Orca's Google accounts; null when Orca did not answer. */
  accounts: OrcaAccount[] | null;
}

/** Run from cockpit's clone; it can be run again. */
const INSTALL = "`scripts/install.sh` in cockpit's clone";

export async function checkRequirements(io: CheckIo): Promise<CheckResult> {
  const checks: Check[] = [];
  const add = (id: Check['id'], ok: boolean, detail: string, fix: string) =>
    checks.push({ id, ok, detail, fix: ok ? null : fix });

  add('macos', io.platform === 'darwin', `this is ${io.platform}`, 'cockpit runs only on macOS');
  const major = Number(io.node.split('.')[0]);
  add(
    'node',
    major >= MIN_NODE,
    major >= MIN_NODE
      ? `Node ${io.node} runs cockpit`
      : `Node ${io.node} runs cockpit, which needs ${MIN_NODE} or later`,
    `install Node ${MIN_NODE} or later, then run ${INSTALL} again, which makes cockpit run on it`,
  );

  const git = await exitCode(io.run, 'git', ['--version']);
  add(
    'git',
    git === 0,
    git === 'missing'
      ? 'git is not installed'
      : git === 0
        ? 'git is installed'
        : 'git does not run',
    'install git (`xcode-select --install`)',
  );

  const gh = await exitCode(io.run, 'gh', ['auth', 'status', '--hostname', 'github.com']);
  add(
    'gh',
    gh === 0,
    gh === 'missing'
      ? 'gh is not installed'
      : gh === 0
        ? 'gh is signed in'
        : gh === 'stuck'
          ? 'gh did not answer'
          : 'gh is not signed in',
    gh === 'missing'
      ? 'install the GitHub CLI (https://cli.github.com), then run `gh auth login`'
      : 'the person runs `gh auth login` in their own terminal',
  );

  const plugins = await callOrca(io.run, io.env, ['plugin', 'list', '--json'], CHECK_TIMEOUT_MS);
  if (!plugins.ok) {
    const missing = plugins.noEffect === 'command_not_found';
    add(
      'orca',
      false,
      missing ? 'the `orca` command is not on the PATH' : `Orca did not answer: ${plugins.message}`,
      missing
        ? "install Orca (https://github.com/stablyai/orca) and its command line tool, from Orca's settings"
        : 'start Orca, then run this again',
    );
    add('plugin', false, 'not known: Orca did not answer', 'fix Orca first');
    return { checks, accounts: null };
  }
  add('orca', true, 'Orca answers', '');
  const plugin = arr(obj(plugins.body.result)?.plugins)
    .map(obj)
    .find((p) => str(p?.pluginKey) === PLUGIN_KEY);
  const state = str(plugin?.status) ?? 'unknown';
  add(
    'plugin',
    plugin !== undefined && (state === 'running' || state === 'idle'),
    plugin ? `${PLUGIN_KEY} is installed, ${state}` : `${PLUGIN_KEY} is not installed in Orca`,
    plugin
      ? `\`orca plugin logs ${PLUGIN_KEY}\` says why; ${INSTALL} installs it again`
      : `run ${INSTALL}; the person runs the --approve command Orca prints`,
  );

  const google = await callOrca(io.run, io.env, ['google', 'status', '--json'], CHECK_TIMEOUT_MS);
  return { checks, accounts: google.ok ? orcaAccounts(google.body.result) : null };
}

function orcaAccounts(result: unknown): OrcaAccount[] {
  const out: OrcaAccount[] = [];
  for (const a of arr(obj(result)?.accounts).map(obj)) {
    const account = str(a?.email);
    if (!account) continue;
    const service = (name: string) =>
      str(
        arr(a?.services)
          .map(obj)
          .find((s) => str(s?.service) === name)?.state,
      );
    out.push({
      account,
      status: str(a?.status) ?? 'unknown',
      calendar: service('calendar'),
      gmail: service('gmail'),
    });
  }
  return out;
}

/** The command's exit code, or why there is none. */
async function exitCode(
  run: Runner,
  command: string,
  args: string[],
): Promise<number | 'missing' | 'stuck'> {
  try {
    return (await run(command, args, { timeoutMs: CHECK_TIMEOUT_MS })).code ?? 'stuck';
  } catch (err) {
    return err instanceof CommandNotFoundError ? 'missing' : 'stuck';
  }
}
