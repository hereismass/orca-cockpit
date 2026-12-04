import { execFile } from 'node:child_process';

export interface RunResult {
  stdout: string;
  stderr: string;
  /** Exit code; null when the process was killed. */
  code: number | null;
}

export interface RunOptions {
  /** Kill the command after this long (it then rejects). Defaults to the runner's own limit. */
  timeoutMs?: number;
  /** The command's whole environment, instead of the runner's. */
  env?: NodeJS.ProcessEnv;
  /** Written to its standard input: a request body, kept off the command line. */
  input?: string;
  /** The folder it runs in, instead of the caller's. */
  cwd?: string;
}

/** Runs an external command. Injected into collectors so tests can replace it. */
export type Runner = (command: string, args: string[], opts?: RunOptions) => Promise<RunResult>;

export class CommandNotFoundError extends Error {
  constructor(command: string) {
    super(`command not found: ${command}`);
    this.name = 'CommandNotFoundError';
  }
}

export interface RunnerOptions {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

/**
 * The real runner: no shell, a timeout, and stdout returned even on a non-zero exit
 * (`gh api graphql` prints the response body before exiting 1 on GraphQL errors).
 */
export function createRunner(opts: RunnerOptions = {}): Runner {
  return (command, args, runOpts) =>
    new Promise((resolve, reject) => {
      const child = execFile(
        command,
        args,
        {
          timeout: runOpts?.timeoutMs ?? opts.timeoutMs ?? 120_000,
          maxBuffer: 256 * 1024 * 1024,
          env: runOpts?.env ?? opts.env ?? process.env,
          ...(runOpts?.cwd ? { cwd: runOpts.cwd } : {}),
          encoding: 'utf8',
        },
        (error, stdout, stderr) => {
          if (error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
            reject(new CommandNotFoundError(command));
            return;
          }
          if (error?.killed) {
            reject(new Error(`${command} timed out or was killed`));
            return;
          }
          const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
          resolve({ stdout, stderr, code });
        },
      );
      if (runOpts?.input !== undefined) child.stdin?.end(runOpts.input);
    });
}

/** Parses a command's stdout as JSON, with an error that names the command. */
export function parseJsonOutput(label: string, result: RunResult): unknown {
  const text = result.stdout.trim();
  if (!text) {
    const why = result.stderr.trim() || `exit code ${result.code}`;
    throw new Error(`${label} printed nothing: ${firstLine(why)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    const why = result.code === 0 ? 'output is not JSON' : firstLine(result.stderr || text);
    throw new Error(`${label} failed: ${why}`);
  }
}

/** What went wrong, from anything a `catch` gets. */
export function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function firstLine(text: string, max = 300): string {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > max ? `${line.slice(0, max)}…` : line;
}
