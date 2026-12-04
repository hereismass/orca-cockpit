import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { storePath } from './store/path.js';

/**
 * The browsers paired with the browser page: one SHA-256 hash per paired browser's token, one per
 * line, in `browser-keys` next to the store. The token itself is never written anywhere but in
 * that browser. The file is the owner's alone (0600), opened without following a link: a file
 * that is a link, someone else's, or readable by others pairs nobody, saying why (without its
 * path: the reason reaches whoever asks the port). Read on every check, so `cockpit setup browser
 * --forget` (which deletes it) unpairs every browser at once, without a restart.
 */

/** Each pairing adds a browser; past this many, the oldest is unpaired. */
export const MAX_PAIRED = 10;

const HASH = /^[0-9a-f]{64}$/;

export function browserKeysPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(storePath(env)), 'browser-keys');
}

const hashOf = (token: string): Buffer => createHash('sha256').update(token).digest();

/** Unpairs every browser: deletes the file. False when there was none. */
export function forgetBrowsers(path: string): boolean {
  try {
    lstatSync(path);
  } catch {
    return false;
  }
  rmSync(path, { force: true });
  return true;
}

/** The hashes in the file; none when there is no file. Throws, saying why, on anything else. */
function readKeys(path: string): Buffer[] {
  const fix = 'delete it with `cockpit setup browser --forget`, then pair the browser again';
  const file = 'the keys file (browser-keys, next to the store)';
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return [];
    if (code === 'ELOOP' || code === 'EMLINK') throw new Error(`${file} is a link; ${fix}`);
    throw new Error(`${file} could not be read (${code ?? 'error'}); ${fix}`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${file} is not a file; ${fix}`);
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== uid)
      throw new Error(`${file} belongs to another account; ${fix}`);
    if ((st.mode & 0o077) !== 0)
      throw new Error(`${file} can be read or written by others (it must be 0600); ${fix}`);
    const lines = readFileSync(fd, 'utf8').split('\n').filter(Boolean);
    if (!lines.every((l) => HASH.test(l))) throw new Error(`${file} does not hold keys; ${fix}`);
    return lines.map((l) => Buffer.from(l, 'hex'));
  } finally {
    closeSync(fd);
  }
}

export class BrowserKeys {
  private hashes: Buffer[] = [];
  private why: string | null = null;

  constructor(readonly path: string) {}

  /** Reads the file: under 1 KB, and asked a few times a minute. */
  private look(): void {
    try {
      this.hashes = readKeys(this.path);
      this.why = null;
    } catch (err) {
      this.hashes = [];
      this.why = (err as Error).message;
    }
  }

  /** Why no browser is paired although the file is there, or null. */
  problem(): string | null {
    this.look();
    return this.why;
  }

  /** How many browsers are paired. */
  count(): number {
    this.look();
    return this.hashes.length;
  }

  /** Whether `token` is a paired browser's: compared by hash, in constant time. */
  accepts(token: string): boolean {
    this.look();
    const h = hashOf(token);
    let found = false;
    for (const k of this.hashes) if (timingSafeEqual(h, k)) found = true;
    return found;
  }

  /**
   * That this server holds a paired browser's hash, without giving it out: an HMAC of the page's
   * nonce keyed by each hash. The page checks one against its own SHA-256 of its token before it
   * sends that token anywhere (`plugin/panel/browser-auth.ts`), so a program that took the port
   * while cockpit was not listening learns nothing.
   */
  proofs(nonce: string): string[] {
    this.look();
    const proofs = this.hashes.map((h) => createHmac('sha256', h).update(nonce).digest('hex'));
    // Always as many, in no order: whoever asks learns neither how many are paired nor when.
    while (proofs.length < MAX_PAIRED) proofs.push(randomBytes(32).toString('hex'));
    return proofs.sort();
  }

  /** Pairs one more browser: a new token, of which only the hash is written. */
  add(): string {
    this.look();
    if (this.why) throw new Error(this.why);
    const token = randomBytes(32).toString('base64url');
    const hashes = [...this.hashes, hashOf(token)].slice(-MAX_PAIRED);
    mkdirSync(dirname(this.path), { recursive: true });
    // Written beside it, then renamed over it: never half a file, and never through a link.
    const tmp = `${this.path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, hashes.map((h) => `${h.toString('hex')}\n`).join(''), {
      mode: 0o600,
      flag: 'wx',
    });
    renameSync(tmp, this.path);
    this.look();
    return token;
  }
}
