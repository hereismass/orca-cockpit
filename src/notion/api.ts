import { type Json, obj, str } from '../lib/json.js';
import { printable } from '../lib/words.js';
import type { Keychain } from './keychain.js';

/**
 * cockpit's calls to Notion's API, and nothing else: the OAuth token endpoints (exchange a code,
 * refresh, revoke) and read endpoints: search for data sources, retrieve one data source, query
 * one (a POST that only reads), and retrieve a page (`readCall`, used by the `notion-tasks`
 * collector). Only the owner's explicit actions write: Start work, a suggested move and Add
 * ticket patch a page's properties (`updatePageProperties`), and Add ticket's Create makes one
 * page (`createPage`).
 *
 * Docs, as read on 2026-11-27:
 * - OAuth: https://developers.notion.com/docs/authorization,
 *   https://developers.notion.com/reference/create-a-token, …/refresh-a-token, …/revoke-token
 * - Version: https://developers.notion.com/reference/versioning (2026-03-11 is the latest; the
 *   OAuth endpoints accept no other)
 * - Structure: https://developers.notion.com/reference/post-search,
 *   …/retrieve-a-data-source, https://developers.notion.com/docs/upgrade-guide-2025-09-03
 * - Tasks: https://developers.notion.com/reference/query-a-data-source,
 *   …/filter-data-source-entries, …/retrieve-a-page, …/page-property-values
 * - Limits: https://developers.notion.com/reference/request-limits
 */

export const NOTION_API = 'https://api.notion.com';
export const NOTION_VERSION = '2026-03-11';
export const CALLBACK_PORT = 8787;
export const CALLBACK_PATH = '/notion/callback';
/** Exactly as registered in the connection's settings in Notion. */
export const REDIRECT_URI = `http://localhost:${CALLBACK_PORT}${CALLBACK_PATH}`;

const TIMEOUT_MS = 30_000;
const MAX_TRIES = 3;
const MAX_RETRY_AFTER_S = 60;

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface NotionDeps {
  fetch: Fetch;
  keychain: Keychain;
  /** A directory created while one process refreshes the token pair. */
  lockPath: string;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  /** Aborts every request in flight (Ctrl-C during `connect`). */
  signal?: AbortSignal;
}

/**
 * An error from Notion or on the way to it. Its message never holds a token, a code or the
 * secret: Notion's own text is shown only after `safeText`.
 */
export class NotionError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = 'NotionError';
  }
}

/** The owner pressed Ctrl-C: nothing was stored. The command exits 130. */
export class StoppedError extends Error {
  constructor() {
    super('stopped; nothing was stored');
    this.name = 'StoppedError';
  }
}

export class NotConnectedError extends Error {
  constructor() {
    super('not connected to Notion; run `cockpit notion connect` in your terminal');
  }
}

/**
 * Text from Notion made safe to show: each known secret and any long run of token-like
 * characters becomes `…`, control characters go, and it is cut to 200 characters.
 */
export function safeText(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const s of secrets) if (s.length >= 4) out = out.split(s).join('…');
  out = out.replace(/[A-Za-z0-9_\-+/=.]{24,}/g, '…');
  out = printable(out, { oneLine: true }).trim();
  return out.length > 200 ? `${out.slice(0, 200)}…` : out;
}

// ---- requests ----------------------------------------------------------------------------

type Auth = { basic: { clientId: string; clientSecret: string } } | { bearer: string };

type RequestDeps = Pick<NotionDeps, 'fetch' | 'sleep' | 'signal'>;

async function request(
  deps: RequestDeps,
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  auth: Auth,
  body: Json | undefined,
  secrets: readonly string[],
  tries = MAX_TRIES,
): Promise<Json> {
  const headers: Record<string, string> = {
    'Notion-Version': NOTION_VERSION,
    Accept: 'application/json',
    Authorization:
      'basic' in auth
        ? `Basic ${Buffer.from(`${auth.basic.clientId}:${auth.basic.clientSecret}`).toString('base64')}`
        : `Bearer ${auth.bearer}`,
  };
  if (body) headers['Content-Type'] = 'application/json';
  for (let attempt = 1; ; attempt++) {
    if (deps.signal?.aborted) throw new StoppedError();
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    let res: Response;
    try {
      res = await deps.fetch(`${NOTION_API}${path}`, {
        method,
        headers,
        ...(body ? { body: JSON.stringify(body) } : {}),
        // Never follow a redirect: the Authorization header goes to api.notion.com alone.
        redirect: 'error',
        signal: deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout,
      });
    } catch (e) {
      if (deps.signal?.aborted) throw new StoppedError();
      const why = (e as Error)?.name === 'TimeoutError' ? 'no answer in 30s' : 'network error';
      throw new NotionError(`could not reach Notion (${why})`);
    }
    const text = await res.text().catch(() => '');
    let parsed: Json | undefined;
    try {
      parsed = obj(JSON.parse(text));
    } catch {
      parsed = undefined;
    }
    // 429 rate_limited and 529 service_overload: wait as told, then try again (request-limits).
    if ((res.status === 429 || res.status === 529) && attempt < tries) {
      const after = Number(res.headers.get('retry-after'));
      const seconds = Number.isFinite(after) && after >= 0 ? after : 2;
      if (seconds <= MAX_RETRY_AFTER_S) {
        await deps.sleep(seconds * 1000);
        continue;
      }
    }
    if (!res.ok) throw notionError(res.status, parsed, secrets);
    if (!parsed) throw new NotionError(`Notion answered with something that is not JSON`);
    return parsed;
  }
}

function notionError(status: number, body: Json | undefined, secrets: readonly string[]) {
  // Errors are {"object":"error","status":…,"code":"…","message":"…"} (status-codes page; the
  // OAuth endpoints use the same shape). A code is shown only if it looks like one.
  const raw = str(body?.code) ?? str(body?.error);
  const code = raw && /^[a-z_]{1,64}$/.test(raw) ? raw : null;
  const message = safeText(str(body?.message) ?? str(body?.error_description) ?? '', secrets);
  return new NotionError(
    `Notion answered HTTP ${status}${code ? ` (${code})` : ''}${message ? `: ${message}` : ''}`,
    status,
    code,
  );
}

/**
 * One read with the access token: `GET` (a data source, a page) or the `POST` of a query, which
 * only reads. Waits and tries again on 429 and 529 as Notion says (Retry-After).
 */
export function readCall(
  deps: RequestDeps,
  token: string,
  method: 'GET' | 'POST',
  path: string,
  body?: Json,
): Promise<Json> {
  return request(deps, method, path, { bearer: token }, body, [token]);
}

/** One attempt: after a lost answer Start work reads the current people again, never
 * replays a stale replacement array. No general write endpoint is exposed to collectors. */
export function updatePageProperties(
  deps: RequestDeps,
  token: string,
  id: string,
  properties: Json,
) {
  if (!/^[0-9a-f]{32}$/.test(id)) throw new Error('Invalid Notion page id');
  return request(
    deps,
    'PATCH',
    `/v1/pages/${id}?${propertyFilters(Object.keys(properties))}`,
    { bearer: token },
    { properties },
    [token],
    1,
  );
}

/** One attempt, never repeated: a create whose answer was lost may have made the page, and a
 * second would make another. Add ticket's create is the only caller. */
export function createPage(deps: RequestDeps, token: string, dataSource: string, properties: Json) {
  if (!/^[0-9a-f-]{32,36}$/.test(dataSource)) throw new Error('Invalid Notion data source id');
  return request(
    deps,
    'POST',
    '/v1/pages',
    { bearer: token },
    { parent: { type: 'data_source_id', data_source_id: dataSource }, properties },
    [token],
    1,
  );
}

/** Schema IDs are already percent encoded. Ask for each property once, not a whole page. */
export const propertyFilters = (ids: string[]) =>
  ids.map((id) => `filter_properties=${encodeURIComponent(decodeURIComponent(id))}`).join('&');

// ---- OAuth -------------------------------------------------------------------------------

export interface Client {
  clientId: string;
  clientSecret: string;
}

/** What the token endpoint returns that cockpit keeps. `owner` (a person) is not kept. */
export interface Tokens {
  accessToken: string;
  refreshToken: string | null;
  workspaceId: string | null;
  workspaceName: string | null;
  botId: string | null;
}

const TOKEN = /^[\x21-\x7e]{1,1000}$/;

function readTokens(body: Json): Tokens {
  const accessToken = str(body.access_token);
  const refreshToken = str(body.refresh_token);
  if (!accessToken || !TOKEN.test(accessToken))
    throw new NotionError('Notion answered without an access token');
  if (refreshToken !== null && !TOKEN.test(refreshToken))
    throw new NotionError('Notion answered with a refresh token cockpit cannot store');
  return {
    accessToken,
    refreshToken,
    workspaceId: str(body.workspace_id),
    workspaceName: str(body.workspace_name),
    botId: str(body.bot_id),
  };
}

export async function exchangeCode(
  deps: RequestDeps,
  client: Client,
  code: string,
): Promise<Tokens> {
  // redirect_uri is required because the authorization URL carried one (create-a-token).
  const body = await request(
    deps,
    'POST',
    '/v1/oauth/token',
    { basic: client },
    { grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI },
    [code, client.clientId, client.clientSecret],
  );
  return readTokens(body);
}

export async function refreshTokens(
  deps: RequestDeps,
  client: Client,
  refreshToken: string,
): Promise<Tokens> {
  const body = await request(
    deps,
    'POST',
    '/v1/oauth/token',
    { basic: client },
    { grant_type: 'refresh_token', refresh_token: refreshToken },
    [refreshToken, client.clientId, client.clientSecret],
    // One try: a refresh must end well within the lock's stale time (LOCK_STALE_MS).
    1,
  );
  return readTokens(body);
}

export async function revokeToken(deps: RequestDeps, client: Client, token: string): Promise<void> {
  await request(deps, 'POST', '/v1/oauth/revoke', { basic: client }, { token }, [
    token,
    client.clientId,
    client.clientSecret,
  ]);
}
