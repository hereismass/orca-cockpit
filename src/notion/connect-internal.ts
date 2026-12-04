import { arr, type Json, obj, str } from '../lib/json.js';
import { NotionError, readCall } from './api.js';
import {
  type ConnectDeps,
  ConnectError,
  connected,
  notConnected,
  PRINTABLE,
  store,
} from './connect.js';
import { NOTION_ID } from './query.js';
import type { Connection } from './token.js';

/** People per page of `GET /v1/users` (Notion's largest). */
const USERS_PAGE = 100;
const EMAIL = /^[^\s@]+@[^\s@]+$/;

/**
 * Stores an internal integration's token, typed at a hidden prompt (never an argument, the
 * environment or a file), once Notion accepts it (`users/me`). Notion names no person for such a
 * token, so it also asks for the owner's Notion email, at a hidden prompt too, finds the one person
 * with that address in the workspace (`GET /v1/users`, which shows addresses only with the
 * integration's "Read user information including email addresses" capability), and keeps that
 * person's id with the token. The email itself is never stored, printed or logged.
 */
export async function connectInternal(deps: ConnectDeps): Promise<void> {
  await notConnected(deps);
  const token = (await deps.ask('Internal integration token (hidden): ')).trim();
  if (!PRINTABLE.test(token) || token.length > 1000)
    throw new ConnectError(
      "that is not a token (copy the internal integration's secret from Notion's integration settings)",
    );
  const get = (path: string) => readCall(deps, token, 'GET', path);
  let me: Json;
  try {
    me = await get('/v1/users/me');
  } catch (e) {
    if (e instanceof NotionError && e.status === 401)
      throw new ConnectError('Notion does not accept that token; nothing was stored');
    throw e;
  }
  const bot = obj(me.bot);
  if (me.type !== 'bot' || !bot)
    throw new ConnectError(
      'Notion did not answer for that token as an integration; nothing was stored',
    );
  const email = (
    await deps.ask('Your Notion account’s email, to find your tasks (hidden, not stored): ')
  )
    .trim()
    .toLowerCase();
  if (!EMAIL.test(email) || email.length > 254)
    throw new ConnectError('that is not an email address; nothing was stored');
  const owner = await personWithEmail(get, email);
  const connection: Connection = {
    kind: 'internal',
    accessToken: token,
    owner,
    workspaceId: str(bot.workspace_id),
    workspaceName: str(bot.workspace_name)?.slice(0, 200) ?? null,
    botId: str(me.id),
    connectedAt: deps.now().toISOString(),
  };
  await store(deps, connection);
  await connected(deps, connection);
}

/** The id of the one person in the workspace with `email`; throws saying why there is none. */
async function personWithEmail(get: (path: string) => Promise<Json>, email: string) {
  const found = new Set<string>();
  const cursors = new Set<string>();
  let people = 0;
  let emails = 0;
  let cursor: string | null = null;
  // Every page, to the end: a person on a later page must not read as nobody.
  for (;;) {
    let list: Json;
    try {
      list = await get(
        `/v1/users?page_size=${USERS_PAGE}${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
    } catch (e) {
      if (e instanceof NotionError && e.status === 403)
        throw new ConnectError(
          'Notion does not let this integration list the workspace’s people; allow "Read user information including email addresses" in its capabilities, then connect again. Nothing was stored',
        );
      throw e;
    }
    for (const u of arr(list.results)) {
      const user = obj(u);
      const address = str(obj(user?.person)?.email);
      if (user?.type !== 'person') continue;
      people++;
      if (!address) continue;
      emails++;
      const id = str(user.id);
      if (address.trim().toLowerCase() === email && id && NOTION_ID.test(id)) found.add(id);
    }
    cursor = list.has_more === true ? str(list.next_cursor) : null;
    if (!cursor) break;
    if (cursors.has(cursor))
      throw new ConnectError(
        'Notion listed the workspace’s people in a loop, so cockpit cannot find you; nothing was stored',
      );
    cursors.add(cursor);
  }
  if (found.size === 1) return [...found][0] as string;
  throw new ConnectError(
    found.size > 1
      ? 'more than one person in this Notion workspace has that email, so cockpit cannot tell which tasks are yours; nothing was stored'
      : emails === 0
        ? 'Notion showed no one’s email: allow "Read user information including email addresses" in the integration’s capabilities, then connect again. Nothing was stored'
        : `none of the ${people} people Notion listed in this workspace has that email (check it is the address of your Notion account); nothing was stored`,
  );
}
