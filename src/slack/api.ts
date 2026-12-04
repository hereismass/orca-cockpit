import { type Json, obj, str } from '../lib/json.js';
import { type Fetch, StoppedError } from '../notion/api.js';
import type { Keychain } from '../notion/keychain.js';

/**
 * cockpit's calls to Slack's Web API with the owner's own user token, and nothing else. Every call
 * goes through `call`, which refuses any method not in `READ_METHODS` (plus `auth.revoke`, for
 * `cockpit slack disconnect`): nothing here posts, reacts, marks as read, joins or opens.
 *
 * Docs, as read on 2026-11-28 (https://docs.slack.dev, each page's `.md`):
 * - Tokens: /authentication/tokens (user tokens start `xoxp-`, bot `xoxb-`, app-level `xapp-`,
 *   rotating ones `xoxe.`); the granted scopes come back in the `x-oauth-scopes` header of every
 *   Web API answer: /authentication/installing-with-oauth.
 * - Identity: /reference/methods/auth.test (a bot token's answer carries `bot_id`).
 * - Revoke: /reference/methods/auth.revoke (no scope; any token; answers `revoked: true`).
 * - Reads: /reference/methods/search.messages (user token, `search:read`, legacy, Tier 2;
 *   `count` at most 100), /reference/methods/users.list (`users:read`, Tier 2, `limit` at most
 *   200 per page; `profile.email` only with `users:read.email`).
 * - Limits: /apis/web-api/rate-limits (HTTP 429 with `Retry-After` in seconds; design for about
 *   1 request a second per method).
 */

export const SLACK_API = 'https://slack.com/api';
export const KEYCHAIN_SERVICE = 'cockpit-slack';
export const KEYCHAIN_ACCOUNT = 'user-token';
/** The User Token Scopes cockpit asks for (README). Not `users:read.email`. */
export const SCOPES = [
  'search:read',
  'users:read',
  'im:read',
  'im:history',
  'mpim:read',
  'mpim:history',
] as const;

export const READ_METHODS = ['auth.test', 'search.messages', 'users.list'] as const;
export type ReadMethod = (typeof READ_METHODS)[number];
type Method = ReadMethod | 'auth.revoke';
const ALLOWED: ReadonlySet<string> = new Set<string>([...READ_METHODS, 'auth.revoke']);

const TIMEOUT_MS = 30_000;
/** Slack's error codes are snake_case words; anything else from Slack is never shown. */
const ERROR_CODE = /^[a-z_]{1,64}$/;
export const USER_ID = /^[UW][A-Z0-9]{2,30}$/;

export interface SlackDeps {
  fetch: Fetch;
  keychain: Keychain;
  /** Paces the pages of `cockpit slack users` (`read.ts`). */
  sleep: (ms: number) => Promise<void>;
}

/** An error from Slack or on the way to it. Its message never holds the token or Slack's text. */
export class SlackError extends Error {
  constructor(
    message: string,
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = 'SlackError';
  }
}

export class NotConnectedError extends Error {
  constructor() {
    super('not connected to Slack; run `cockpit slack connect` in your terminal');
  }
}

/**
 * What kind of token `text` is, by its prefix (tokens page). Only `user` is accepted; a rotating
 * user token (`xoxe.xoxp-`) expires in 12 hours and cockpit does not refresh it.
 */
export function tokenKind(text: string): 'user' | 'bot' | 'app' | 'rotating' | 'unknown' {
  if (/^xoxp-[A-Za-z0-9-]{8,250}$/.test(text)) return 'user';
  if (text.startsWith('xoxb-')) return 'bot';
  if (/^(xoxe\.)?xapp-/.test(text)) return 'app';
  if (text.startsWith('xoxe')) return 'rotating';
  return 'unknown';
}

export interface Answer {
  body: Json;
  /** The `x-oauth-scopes` header, split; empty when absent. */
  scopes: string[];
}

/** Slack answered 429: `retryAfter` is its `Retry-After`, in seconds (null when it gave none). */
export class RateLimitedError extends SlackError {
  constructor(
    readonly method: string,
    readonly retryAfter: number | null,
  ) {
    super(
      `Slack rate-limited ${method}${retryAfter !== null ? ` and asked to wait ${retryAfter}s` : ''}; try again later`,
      'ratelimited',
    );
  }
}

/**
 * One Web API call: a form POST with the token in the Authorization header (each method page:
 * "Tokens should be passed as an HTTP Authorization header"). Slack answers most errors with
 * HTTP 200 and `ok: false`; those throw with Slack's error code alone. A 429 throws
 * `RateLimitedError` and is never retried here: the rate-limits page says to wait before
 * "retrying the same request or continuing to use that method", so the caller stops.
 */
export async function call(
  deps: Pick<SlackDeps, 'fetch'> & { signal?: AbortSignal },
  token: string,
  method: Method,
  params: Record<string, string> = {},
): Promise<Answer> {
  if (!ALLOWED.has(method)) throw new SlackError(`cockpit does not call Slack's ${method}`);
  let res: Response;
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  try {
    res = await deps.fetch(`${SLACK_API}/${method}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams(params).toString(),
      // Never follow a redirect: the Authorization header goes to slack.com alone.
      redirect: 'error',
      signal: deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout,
    });
  } catch (e) {
    if (deps.signal?.aborted) throw new StoppedError();
    const why =
      (e as Error)?.name === 'TimeoutError'
        ? 'no answer in 30s; the request may still have reached Slack'
        : 'network error';
    throw new SlackError(`could not reach Slack for ${method} (${why})`);
  }
  if (res.status === 429) {
    const after = Number(res.headers.get('retry-after') ?? Number.NaN);
    throw new RateLimitedError(method, Number.isFinite(after) && after >= 0 ? after : null);
  }
  let body: Json | undefined;
  try {
    body = obj(JSON.parse(await res.text()));
  } catch {
    body = undefined;
  }
  if (!res.ok || !body)
    throw new SlackError(`Slack answered ${method} with HTTP ${res.status} and no JSON`);
  if (body.ok !== true) {
    const raw = str(body.error);
    const code = raw && ERROR_CODE.test(raw) ? raw : null;
    // Each method page lists `ratelimited` among its errors, besides the HTTP 429.
    if (code === 'ratelimited') throw new RateLimitedError(method, null);
    const hint =
      code === 'missing_scope'
        ? `: the token lacks a scope ${method} needs; add it to the app's User Token Scopes (README, Slack), reinstall the app and connect again`
        : '';
    throw new SlackError(`Slack refused ${method}${code ? ` (${code})` : ''}${hint}`, code);
  }
  const scopes = (res.headers.get('x-oauth-scopes') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^[a-z0-9:._-]{1,64}$/.test(s));
  return { body, scopes };
}

// ---- the stored connection ---------------------------------------------------------------

export interface Connection {
  token: string;
  workspaceName: string | null;
  connectedAt: string;
}

/** One line of JSON in printable ASCII (what `Keychain.write` takes). */
export function serializeConnection(c: Connection): string {
  return JSON.stringify({ v: 1, ...c }).replace(
    /[^\x20-\x7e]/g,
    (ch) => `\\u${(ch.codePointAt(0) as number).toString(16).padStart(4, '0')}`,
  );
}

export async function readConnection(keychain: Keychain): Promise<Connection | null> {
  const text = await keychain.read();
  if (text === null) return null;
  let j: Json | undefined;
  try {
    j = obj(JSON.parse(text));
  } catch {
    j = undefined;
  }
  const token = str(j?.token);
  const connectedAt = str(j?.connectedAt);
  if (j?.v !== 1 || !token || tokenKind(token) !== 'user' || !connectedAt)
    throw new Error(
      "cockpit's Slack item in the Keychain is not in a shape it knows; run `cockpit slack disconnect`, then connect again",
    );
  return { token, workspaceName: str(j.workspaceName), connectedAt };
}

/** The stored connection, or `NotConnectedError`. */
export async function connection(keychain: Keychain): Promise<Connection> {
  const c = await readConnection(keychain);
  if (!c) throw new NotConnectedError();
  return c;
}

/** Who the token is (auth.test), refusing anything that is not a person's token. */
export async function identity(
  deps: Pick<SlackDeps, 'fetch'> & { signal?: AbortSignal },
  token: string,
): Promise<{ userId: string; workspaceName: string | null; scopes: string[] }> {
  const a = await call(deps, token, 'auth.test');
  if (a.body.bot_id !== undefined)
    throw new SlackError(
      "Slack says this is a bot's token; cockpit needs the User OAuth Token (xoxp-)",
    );
  const userId = str(a.body.user_id);
  if (!userId || !USER_ID.test(userId))
    throw new SlackError('Slack did not say which user this token belongs to (auth.test)');
  return { userId, workspaceName: str(a.body.team), scopes: a.scopes };
}

/** `auth.revoke`: true when Slack says the token is revoked. */
export async function revoke(deps: Pick<SlackDeps, 'fetch'>, token: string) {
  const a = await call(deps, token, 'auth.revoke');
  return a.body.revoked === true;
}
