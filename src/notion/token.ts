import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { type Json, obj, str } from '../lib/json.js';
import {
  type Client,
  NotConnectedError,
  type NotionDeps,
  NotionError,
  refreshTokens,
  type Tokens,
} from './api.js';
import type { Keychain } from './keychain.js';
import { NOTION_ID } from './query.js';

/**
 * cockpit's Notion connection as the Keychain keeps it, and a valid access token from it: an
 * OAuth pair refreshed when it expires, one refresh at a time across every cockpit (`withLock`).
 */

// ---- the stored connection ---------------------------------------------------------------

interface Stored {
  accessToken: string;
  workspaceId: string | null;
  workspaceName: string | null;
  botId: string | null;
  connectedAt: string;
}

/** Through the owner's own public OAuth connection: its client, and a token pair it refreshes. */
export interface OAuthConnection extends Client, Stored {
  kind: 'oauth';
  refreshToken: string | null;
  refreshedAt: string | null;
}

/**
 * With an internal integration's token, pasted: it does not expire and has no refresh. Notion
 * names no person for such a connection (`users/me` gives a workspace as the bot's owner), so the
 * person whose tasks cockpit lists is found once, at connect, and kept here: their user id.
 */
export interface InternalConnection extends Stored {
  kind: 'internal';
  owner: string;
}

export type Connection = OAuthConnection | InternalConnection;

/** One line of JSON in printable ASCII (what `Keychain.write` takes). */
export function serializeConnection(c: Connection): string {
  return JSON.stringify({ v: 1, ...c }).replace(
    /[^\x20-\x7e]/g,
    (ch) => `\\u${(ch.codePointAt(0) as number).toString(16).padStart(4, '0')}`,
  );
}

export function parseConnection(text: string): Connection {
  let j: Json | undefined;
  try {
    j = obj(JSON.parse(text));
  } catch {
    j = undefined;
  }
  const s = (k: string) => str(j?.[k]);
  const accessToken = s('accessToken');
  const connectedAt = s('connectedAt');
  const shape = new Error(
    "cockpit's Notion item in the Keychain is not in a shape it knows; run `cockpit notion disconnect`, then connect again",
  );
  if (j?.v !== 1 || !accessToken || !connectedAt) throw shape;
  const stored: Stored = {
    accessToken,
    workspaceId: s('workspaceId'),
    workspaceName: s('workspaceName'),
    botId: s('botId'),
    connectedAt,
  };
  if (j.kind === 'internal') {
    const owner = s('owner');
    if (!owner || !NOTION_ID.test(owner)) throw shape;
    return { kind: 'internal', ...stored, owner };
  }
  // An item from before internal tokens has no `kind`: it is an OAuth connection.
  const clientId = s('clientId');
  const clientSecret = s('clientSecret');
  if ((j.kind !== undefined && j.kind !== 'oauth') || !clientId || !clientSecret) throw shape;
  return {
    kind: 'oauth',
    clientId,
    clientSecret,
    ...stored,
    refreshToken: s('refreshToken'),
    refreshedAt: s('refreshedAt'),
  };
}

export async function readConnection(keychain: Keychain): Promise<Connection | null> {
  const text = await keychain.read();
  return text === null ? null : parseConnection(text);
}

// ---- a valid access token ----------------------------------------------------------------

const LOCK_WAIT_MS = 45_000;
/** An internal integration's token has no refresh: Notion refusing it ends here. */
const INTERNAL_REFUSED =
  "Notion no longer accepts the internal integration's token; run `cockpit notion disconnect`, then `cockpit notion connect --internal` with its current token";
/**
 * Longer than a refresh can take: one request (30s at most) and three `security` calls (20s
 * each at most), so a lock this old was left by a process that died.
 */
const LOCK_STALE_MS = 180_000;

/**
 * The access token to call Notion with. The one function a collector needs.
 *
 * Notion's docs give these tokens no lifetime and no `expires_in`: they say only that refreshing
 * "will generate a new access token and a new refresh token". So cockpit refreshes only when
 * Notion refuses a token: pass the refused token as `rejected`, and this returns a new one,
 * refreshed and stored, or the newer one another process stored meanwhile.
 *
 * Two processes (the plugin's worker and a command in a terminal) may find the token refused at
 * the same moment. Refreshing takes a lock (a directory beside the store); whoever gets it second
 * reads the Keychain again and finds the new pair there instead of refreshing a second time with
 * a refresh token that may already be spent.
 */
export async function accessToken(
  deps: NotionDeps,
  opts: { rejected?: string } = {},
): Promise<{ token: string; connection: Connection }> {
  const first = await readConnection(deps.keychain);
  if (!first) throw new NotConnectedError();
  if (opts.rejected === undefined || first.accessToken !== opts.rejected)
    return { token: first.accessToken, connection: first };
  if (first.kind === 'internal') throw new NotionError(INTERNAL_REFUSED);
  return withLock(deps, async () => {
    const c = await readConnection(deps.keychain);
    if (!c) throw new NotConnectedError();
    if (c.accessToken !== opts.rejected) return { token: c.accessToken, connection: c };
    if (c.kind === 'internal') throw new NotionError(INTERNAL_REFUSED);
    if (!c.refreshToken)
      throw new NotionError(
        'Notion no longer accepts the access token and gave no refresh token; run `cockpit notion disconnect`, then connect again',
      );
    let t: Tokens;
    try {
      t = await refreshTokens(deps, c, c.refreshToken);
    } catch (e) {
      // invalid_grant or invalid_client: the pair or the client is no longer good. Anything
      // else (a bad request, an outage) is shown as it is: reconnecting would not help.
      if (e instanceof NotionError && (e.code === 'invalid_grant' || e.code === 'invalid_client'))
        throw new NotionError(
          `Notion refused to refresh cockpit's token (${e.message}); run \`cockpit notion disconnect\`, then connect again`,
          e.status,
          e.code,
        );
      throw e;
    }
    const refreshed: Connection = {
      ...c,
      accessToken: t.accessToken,
      // Notion says a refresh gives a new pair; if it ever gives no refresh token, keep ours.
      refreshToken: t.refreshToken ?? c.refreshToken,
      refreshedAt: deps.now().toISOString(),
    };
    await deps.keychain.write(serializeConnection(refreshed));
    return { token: t.accessToken, connection: refreshed };
  });
}

/**
 * Calls `fn` with the access token, and the connection it is from; if Notion refuses it (401),
 * once more with a fresh one.
 */
export async function withAccessToken<T>(
  deps: NotionDeps,
  fn: (token: string, connection: Connection) => Promise<T>,
): Promise<T> {
  const { token, connection } = await accessToken(deps);
  try {
    return await fn(token, connection);
  } catch (e) {
    if (!(e instanceof NotionError) || e.status !== 401) throw e;
  }
  try {
    const fresh = await accessToken(deps, { rejected: token });
    return await fn(fresh.token, fresh.connection);
  } catch (e) {
    if (!(e instanceof NotionError) || e.status !== 401) throw e;
    throw new NotionError(
      "Notion still refuses cockpit's token after refreshing it; run `cockpit notion disconnect`, then connect again",
      401,
      e.code,
    );
  }
}

/**
 * Runs `fn` holding the lock: a directory with an `owner` file naming this holder. Released only
 * by its owner, so a holder that outlived LOCK_STALE_MS never removes a newer holder's lock.
 */
async function withLock<T>(deps: NotionDeps, fn: () => Promise<T>): Promise<T> {
  mkdirSync(dirname(deps.lockPath), { recursive: true, mode: 0o700 });
  const me = randomBytes(16).toString('hex');
  const owner = `${deps.lockPath}/owner`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(deps.lockPath);
      writeFileSync(owner, me);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    // A lock left by a process that died mid-refresh: moved aside in one step (rename), so of
    // two processes finding it stale only one takes it.
    try {
      if (Date.now() - statSync(deps.lockPath).mtimeMs > LOCK_STALE_MS) {
        const aside = `${deps.lockPath}.stale-${me}`;
        renameSync(deps.lockPath, aside);
        rmSync(aside, { recursive: true, force: true });
        continue;
      }
    } catch {
      continue;
    }
    if (Date.now() > deadline)
      throw new NotionError('another cockpit has been refreshing the Notion token for too long');
    await deps.sleep(100);
  }
  try {
    return await fn();
  } finally {
    try {
      if (readFileSync(owner, 'utf8') === me)
        rmSync(deps.lockPath, { recursive: true, force: true });
    } catch {
      // Already taken over as stale, or removed.
    }
  }
}
