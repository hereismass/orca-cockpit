import { spawn } from 'node:child_process';

/**
 * cockpit's Keychain items: generic passwords in the login keychain (named `login.keychain` on
 * every call, which `security` finds in ~/Library/Keychains, so a changed default keychain does
 * not matter). Notion's is service `cockpit-notion`, account `oauth-connection`: the connection
 * as one line of JSON (see `token.ts`), so the client ID, client secret and the token pair are
 * always written together. Slack's is service `cockpit-slack` (`src/slack/api.ts`).
 *
 * Written and read with macOS's own `/usr/bin/security` (an absolute path: a `security` earlier on
 * the PATH never sees a secret). A secret is never a command-line argument, which other processes
 * can read: `add-generic-password` runs in `security`'s interactive mode, the command on its
 * standard input with the value hex-encoded (`-X`), so no quoting can break the line.
 *
 * Who can read the item: `security` created it, so macOS lists `security` as allowed to read it
 * without asking. Any program running as the owner can run `security find-generic-password -w`
 * and read it while the login keychain is unlocked. The README says so.
 */

export const KEYCHAIN_SERVICE = 'cockpit-notion';
export const KEYCHAIN_ACCOUNT = 'oauth-connection';

export interface Keychain {
  /** The stored text, or null when there is no item. */
  read(): Promise<string | null>;
  /** Whether the item is there, without reading its value (`cockpit setup status`). */
  exists(): Promise<boolean>;
  /** Creates or replaces the item. `text` is printable ASCII. */
  write(text: string): Promise<void>;
  /** Removes the item; false when there was none. */
  remove(): Promise<boolean>;
}

/** Runs `security` with `args`, `input` on its standard input. Its stderr is dropped. */
export type SecurityRunner = (
  args: string[],
  input?: string,
) => Promise<{ code: number | null; stdout: string }>;

const SECURITY = '/usr/bin/security';
const KEYCHAIN = 'login.keychain';
/** `security` exits 44 when no item matches. */
const NOT_FOUND = 44;
/**
 * `security -i` reads a line into a 4096-byte buffer: a longer line is cut, its start saved as a
 * shorter password and its rest read as another command. Lines are kept well below.
 */
const MAX_LINE = 4000;

export class KeychainError extends Error {}

/**
 * `name`, under `$COCKPIT_KEYCHAIN_PREFIX` when it is set (`test` makes `test.cockpit-notion`), so
 * a contributor can connect test accounts without touching their own items.
 */
function keychainService(name: string, env: NodeJS.ProcessEnv): string {
  const prefix = env.COCKPIT_KEYCHAIN_PREFIX;
  if (prefix === undefined) return name;
  // Set but blank (`COCKPIT_KEYCHAIN_PREFIX=$UNSET_VAR`) is refused, never read as unset: that
  // would reach the person's own items. It goes on `security`'s command line and into its
  // interactive line: no space, nothing a flag could start with.
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(prefix))
    throw new KeychainError(
      'COCKPIT_KEYCHAIN_PREFIX takes letters, digits, dots and dashes, starting with a letter or digit',
    );
  return `${prefix}.${name}`;
}

export function securityKeychain(
  opts: {
    run?: SecurityRunner;
    service?: string;
    account?: string;
    disconnect?: string;
    /** `cockpit`'s environment, for `$COCKPIT_KEYCHAIN_PREFIX`; none in tests. */
    env?: NodeJS.ProcessEnv;
  } = {},
): Keychain {
  const run = opts.run ?? runSecurity;
  const base = opts.service ?? KEYCHAIN_SERVICE;
  const account = opts.account ?? KEYCHAIN_ACCOUNT;
  const disconnect = opts.disconnect ?? 'cockpit notion disconnect';
  if (!/^[a-z0-9-]+$/.test(base) || !/^[a-z0-9-]+$/.test(account))
    throw new KeychainError('the Keychain service and account are plain words');
  const service = keychainService(base, opts.env ?? {});
  const where = `the Keychain item "${service}"`;

  const read = async (): Promise<string | null> => {
    const r = await run(['find-generic-password', '-s', service, '-a', account, '-w', KEYCHAIN]);
    if (r.code === NOT_FOUND) return null;
    if (r.code !== 0)
      throw new KeychainError(
        `could not read ${where} (security exited ${r.code}; is the login keychain locked?)`,
      );
    return r.stdout.replace(/\n$/, '');
  };

  return {
    read,
    async exists() {
      // No `-w`: `security` prints the item's attributes, not its value, and they are dropped.
      const r = await run(['find-generic-password', '-s', service, '-a', account, KEYCHAIN]);
      if (r.code === NOT_FOUND) return false;
      if (r.code !== 0)
        throw new KeychainError(
          `could not look for ${where} (security exited ${r.code}; is the login keychain locked?)`,
        );
      return true;
    },
    async write(text) {
      if (!/^[\x20-\x7e]*$/.test(text))
        throw new KeychainError(`refusing to write ${where}: the value is not printable ASCII`);
      const hex = Buffer.from(text, 'utf8').toString('hex');
      const line = `add-generic-password -U -s ${service} -a ${account} -X ${hex} ${KEYCHAIN}\n`;
      if (line.length > MAX_LINE)
        throw new KeychainError(`refusing to write ${where}: the value is too long`);
      const r = await run(['-q', '-i'], line);
      if (r.code !== 0)
        throw new KeychainError(`could not write ${where} (security exited ${r.code})`);
      // A cut or mangled line would leave a different value: read it back to be sure.
      if ((await read()) !== text)
        throw new KeychainError(
          `${where} does not hold what was written; run \`${disconnect}\`, then connect again`,
        );
    },
    async remove() {
      const r = await run(['delete-generic-password', '-s', service, '-a', account, KEYCHAIN]);
      if (r.code === NOT_FOUND) return false;
      if (r.code !== 0)
        throw new KeychainError(`could not remove ${where} (security exited ${r.code})`);
      return true;
    },
  };
}

/**
 * Runs `security` (or, in tests, `program`) in a process group of its own (`detached`): Ctrl-C in
 * the terminal goes to the terminal's foreground group, so it reaches cockpit, never `security`
 * in the middle of a write or of its read-back. Otherwise the item could be stored whole while
 * cockpit, finding `security` killed, said it could not write it. cockpit itself sees the Ctrl-C
 * once the call ends, and removes the item (`connect`).
 */
export function runSecurity(
  args: string[],
  input?: string,
  program = SECURITY,
): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: 20_000,
      env: { PATH: '/usr/bin:/bin' },
      detached: true,
    });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      stdout += d;
    });
    child.on('error', (e: NodeJS.ErrnoException) =>
      reject(
        new KeychainError(
          e.code === 'ENOENT'
            ? `${SECURITY} not found: cockpit keeps its connections in macOS's Keychain`
            : `could not run ${SECURITY}`,
        ),
      ),
    );
    child.on('close', (code) => resolve({ code, stdout }));
    child.stdin.end(input ?? '');
  });
}
