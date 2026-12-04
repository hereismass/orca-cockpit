import { arr, type Json, obj, str } from '../lib/json.js';
import type { Fetch } from '../notion/api.js';
import type { Keychain } from '../notion/keychain.js';

/**
 * cockpit's calls to Todoist's unified API v1 with the owner's personal API token, and nothing
 * else. Every call goes through `call`, which refuses any request not in `ALLOWED`: it lists the
 * owner's open tasks and active projects, reads one task, and closes one task (Tick done, after
 * the owner's click and its 5 seconds to undo). Nothing here creates, edits, moves or deletes.
 *
 * Docs, as read on 2026-12-02 (https://developer.todoist.com/api/v1/, each section's `.md`):
 * - Authorization: `Authorization: Bearer <token>`; the personal token is in the integrations
 *   settings (https://app.todoist.com/app/settings/integrations). No endpoint revokes a personal
 *   token (`/access_tokens` and `/revoke` take OAuth tokens): the owner issues a new one there.
 * - `GET /api/v1/tasks`: "all active tasks", paginated: `results` and `next_cursor` (null at the
 *   end), `limit` at most 200. `GET /api/v1/projects`: active projects, paginated alike.
 * - `GET /api/v1/tasks/{id}`: "a single active (non-completed) task".
 * - `POST /api/v1/tasks/{id}/close`: 204. "Tasks with recurring due dates will be scheduled to
 *   their next occurrence"; a regular task is completed "along with their subtasks".
 * - Errors: JSON with `error_tag` (`UNAUTHORIZED`, `NOT_FOUND`, ...) and `http_code`; 429 when
 *   rate-limited. The docs state no rate limit for these endpoints.
 */

export const TODOIST_API = 'https://api.todoist.com/api/v1';
export const KEYCHAIN_SERVICE = 'cockpit-todoist';
export const KEYCHAIN_ACCOUNT = 'api-token';

/** Todoist's ids: v1 gives letters and digits (older ones were all digits). */
export const TODOIST_ID = /^[A-Za-z0-9]{1,64}$/;
/**
 * A personal token as the owner pastes it: 40 hex digits, as Todoist's are (the docs do not say).
 * Only this shape is taken, because only this shape is blanked in an error (`redactSecrets`).
 */
const TOKEN = /^[0-9a-f]{40}$/i;

const TIMEOUT_MS = 30_000;
/** Todoist's error tags are upper-case words; anything else from Todoist is never shown. */
const ERROR_TAG = /^[A-Z_]{1,64}$/;

export interface TodoistDeps {
  fetch: Fetch;
  keychain: Keychain;
}

/** An error from Todoist or on the way to it. Its message never holds the token or Todoist's text. */
export class TodoistError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = 'TodoistError';
  }
}

export class NotConnectedError extends Error {
  constructor() {
    super('not connected to Todoist; run `cockpit todoist connect` in your terminal');
  }
}

/** The only requests cockpit makes: the two lists, one task read, one task closed. */
const ALLOWED: Record<'GET' | 'POST', RegExp> = {
  GET: /^\/(tasks|projects|tasks\/[A-Za-z0-9]{1,64})$/,
  POST: /^\/tasks\/[A-Za-z0-9]{1,64}\/close$/,
};

/**
 * One request. A 404 answers null (a task that is no longer open, or never was); any other refusal throws, with
 * Todoist's error tag alone. Never retried: a close that timed out may have been made, and Tick
 * done reads the task again before any second close.
 */
export async function call(
  deps: Pick<TodoistDeps, 'fetch'>,
  token: string,
  method: 'GET' | 'POST',
  path: string,
  query: Record<string, string> = {},
): Promise<Json | null> {
  if (!ALLOWED[method].test(path))
    throw new TodoistError(`cockpit does not call Todoist's ${method} ${path}`);
  const what = `${method} ${path.replace(/^\/tasks\/[^/]+/, '/tasks/{id}')}`;
  const search = new URLSearchParams(query).toString();
  let res: Response;
  try {
    res = await deps.fetch(`${TODOIST_API}${path}${search ? `?${search}` : ''}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      // Never follow a redirect: the Authorization header goes to api.todoist.com alone.
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    const why =
      (e as Error)?.name === 'TimeoutError'
        ? 'no answer in 30s; the request may still have reached Todoist'
        : 'network error';
    throw new TodoistError(`could not reach Todoist for ${what} (${why})`);
  }
  if (res.status === 404) return null;
  // The close answers 204 and no body.
  if (method === 'POST' && res.ok) return {};
  let body: Json | undefined;
  try {
    body = obj(JSON.parse(await res.text()));
  } catch {
    body = undefined;
  }
  if (res.ok && body) return body;
  const raw = str(body?.error_tag);
  const tag = raw && ERROR_TAG.test(raw) ? ` (${raw})` : '';
  if (res.status === 401 || res.status === 403)
    throw new TodoistError(
      `Todoist refused cockpit's token${tag}; run \`cockpit todoist disconnect\`, then connect again with your current API token`,
      res.status,
    );
  if (res.status === 429)
    throw new TodoistError(
      `Todoist is limiting cockpit's requests${tag}; it tries again at the next sync`,
      429,
    );
  throw new TodoistError(`Todoist answered ${what} with HTTP ${res.status}${tag}`, res.status);
}

/** Results per page: Todoist's most. */
const PAGE = 200;
/** Pages read at most per list: 10,000 tasks. Past that, the list is said to be partial. */
export const MAX_PAGES = 50;

/** Every page of a list, or as many as `MAX_PAGES`: `complete` says which. */
export async function listAll(
  deps: Pick<TodoistDeps, 'fetch'>,
  token: string,
  path: '/tasks' | '/projects',
): Promise<{ results: Json[]; complete: boolean }> {
  const results: Json[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const body = await call(deps, token, 'GET', path, {
      limit: String(PAGE),
      ...(cursor ? { cursor } : {}),
    });
    if (!body || !Array.isArray(body.results))
      throw new TodoistError(
        `Todoist's answer to GET ${path} has no "results" list (has the API changed?)`,
      );
    for (const r of arr(body.results)) {
      const o = obj(r);
      if (o) results.push(o);
    }
    cursor = str(body.next_cursor);
    if (!cursor) return { results, complete: true };
  }
  return { results, complete: false };
}

// ---- the stored connection ---------------------------------------------------------------

export interface Connection {
  token: string;
  connectedAt: string;
}

export function tokenShape(text: string): boolean {
  return TOKEN.test(text);
}

/** One line of JSON in printable ASCII (what `Keychain.write` takes). */
export function serializeConnection(c: Connection): string {
  return JSON.stringify({ v: 1, token: c.token, connectedAt: c.connectedAt });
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
  if (j?.v !== 1 || !token || !TOKEN.test(token) || !connectedAt)
    throw new Error(
      "cockpit's Todoist item in the Keychain is not in a shape it knows; run `cockpit todoist disconnect`, then connect again",
    );
  return { token, connectedAt };
}

/** The stored token, or `NotConnectedError`. */
export async function token(keychain: Keychain): Promise<string> {
  const c = await readConnection(keychain);
  if (!c) throw new NotConnectedError();
  return c.token;
}
