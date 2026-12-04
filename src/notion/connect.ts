import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createRunner, type Runner } from '../lib/exec.js';
import { clean } from '../lib/table.js';
import {
  CALLBACK_PATH,
  exchangeCode,
  NOTION_API,
  type NotionDeps,
  REDIRECT_URI,
  StoppedError,
} from './api.js';
import { countDatabases, describeDataSources } from './data-sources.js';
import { type Connection, readConnection, serializeConnection } from './token.js';

/**
 * `cockpit notion connect`: the OAuth sign-in of a public Notion connection, run by the owner in
 * their own terminal; or, with `--internal`, an internal integration's token (`connect-internal.ts`).
 *
 * The client ID and secret are typed at a hidden prompt, never taken from arguments, the
 * environment or a file. The browser is sent to Notion's authorization page with a random
 * `state`; a listener on the loopback interface, port 8787, takes the one callback that carries
 * that `state`, the code is exchanged, and everything goes into the Keychain (`keychain.ts`).
 */

export class ConnectError extends Error {}

export interface ConnectDeps extends NotionDeps {
  /** Asks a question at a prompt that does not show what is typed. */
  ask: (question: string) => Promise<string>;
  /** Opens the default browser on `url`; throws if it cannot. */
  openBrowser: (url: string) => Promise<void>;
  /** A line for the terminal. */
  say: (line: string) => void;
  port: number;
  timeoutMs: number;
  /** Aborted by Ctrl-C until the connection is stored: it then stops everything in flight. */
  signal: AbortSignal;
  /**
   * Called once the Keychain holds the connection: Ctrl-C is given back to its default (the
   * process exits), as there is nothing left to undo.
   */
  stored: () => void;
}

export const CONNECT_TIMEOUT_MS = 5 * 60_000;

export const PRINTABLE = /^[\x21-\x7e]+$/;

export function authorizeUrl(clientId: string, state: string): string {
  // Parameters from https://developers.notion.com/docs/authorization (step 1).
  const q = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    owner: 'user',
    redirect_uri: REDIRECT_URI,
    state,
  });
  return `${NOTION_API}/v1/oauth/authorize?${q.toString()}`;
}

/**
 * Signs in and stores the connection, then says which workspace and how many databases it sees.
 * Ctrl-C before the connection is stored stops it with nothing stored (`StoppedError`), even
 * during the code exchange or the Keychain write.
 */
export async function connect(deps: ConnectDeps): Promise<void> {
  await notConnected(deps);
  // Listening first: a busy port is reported before the owner types anything.
  const state = randomBytes(32).toString('base64url');
  const listener = await listenForCallback({
    port: deps.port,
    state,
    timeoutMs: deps.timeoutMs,
    signal: deps.signal,
  });
  let connection: Connection;
  try {
    const clientId = (await deps.ask('OAuth client ID (hidden): ')).trim();
    if (!PRINTABLE.test(clientId) || clientId.length > 200)
      throw new ConnectError('that is not a client ID (copy it from the connection in Notion)');
    const clientSecret = (await deps.ask('OAuth client secret (hidden): ')).trim();
    if (!PRINTABLE.test(clientSecret) || clientSecret.length > 500)
      throw new ConnectError('that is not a client secret (copy it from the connection in Notion)');
    deps.say('Opening Notion in your browser. Pick the pages and databases cockpit may read.');
    await deps.openBrowser(authorizeUrl(clientId, state));
    deps.say(
      `Waiting for Notion (at most ${Math.round(deps.timeoutMs / 60_000)} minutes; Ctrl-C stops)…`,
    );
    const code = await listener.wait();
    const client = { clientId, clientSecret };
    const t = await exchangeCode(deps, client, code);
    connection = {
      kind: 'oauth',
      ...client,
      ...t,
      workspaceName: t.workspaceName?.slice(0, 200) ?? null,
      connectedAt: deps.now().toISOString(),
      refreshedAt: null,
    };
    await store(deps, connection);
    await listener.finish(true);
  } finally {
    await listener.close();
  }
  await connected(deps, connection);
}

export async function notConnected(deps: ConnectDeps): Promise<void> {
  const existing = await readConnection(deps.keychain);
  if (existing)
    throw new ConnectError(
      `already connected to Notion${existing.workspaceName ? ` (${clean(existing.workspaceName)})` : ''}; run \`cockpit notion disconnect\` first`,
    );
}

/** Writes the connection to the Keychain, unless Ctrl-C came first or meanwhile. */
export async function store(deps: ConnectDeps, connection: Connection): Promise<void> {
  if (deps.signal.aborted) throw new StoppedError();
  await deps.keychain.write(serializeConnection(connection));
  // Ctrl-C while `security` wrote: it was not stopped (it runs in its own process group, see
  // `runSecurity`), so the item is whole; take it out again.
  if (deps.signal.aborted) {
    await deps.keychain.remove();
    throw new StoppedError();
  }
  deps.stored();
}

export async function connected(deps: ConnectDeps, connection: Connection): Promise<void> {
  deps.say(`Connected to the Notion workspace ${quoted(connection.workspaceName)}.`);
  try {
    const n = countDatabases(await describeDataSources({ ...deps, signal: undefined }));
    deps.say(`It can see ${n} database${n === 1 ? '' : 's'}.`);
  } catch (e) {
    deps.say(`Listing the databases failed: ${(e as Error).message}`);
  }
}

export function quoted(name: string | null): string {
  return name ? `"${clean(name)}"` : '(no name)';
}

// ---- the callback listener ---------------------------------------------------------------

export interface CallbackListener {
  /**
   * Starts the timeout and waits for the code of the one callback that carried the expected
   * `state`. A callback that came before is not lost.
   */
  wait(): Promise<string>;
  /** Answers that callback's browser tab (connected or not). */
  finish(ok: boolean): Promise<void>;
  /** Stops listening; answers a callback still waiting as failed. Safe to call twice. */
  close(): Promise<void>;
}

/**
 * Listens on 127.0.0.1 and ::1 (where `localhost` can point; a browser may try either first),
 * never on another interface. It takes one request: `GET /notion/callback` with `Host:
 * localhost:<port>`. Anything else is answered 404 and changes nothing; once that request has
 * come, every later one is answered 404 too. The pages it sends are fixed plain text: nothing
 * from the request is ever echoed back.
 *
 * The callback ends the wait: with its code if its `state` is the expected one, or with an error
 * if `state` is wrong or missing, or if Notion sent `error` (access denied). It also ends on
 * the timeout or the signal.
 */
export async function listenForCallback(opts: {
  port: number;
  state: string;
  timeoutMs: number;
  signal: AbortSignal;
}): Promise<CallbackListener> {
  let taken = false;
  let waiting: ServerResponse | null = null;
  let settle!: { resolve: (code: string) => void; reject: (e: Error) => void };
  const code = new Promise<string>((resolve, reject) => {
    settle = { resolve, reject };
  });
  code.catch(() => {}); // the caller awaits it; this only marks a rejection as handled

  const fail = (message: string | Error) => {
    taken = true;
    settle.reject(typeof message === 'string' ? new ConnectError(message) : message);
  };

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    const target = req.url ?? '';
    const path = target.split('?')[0];
    const host = (req.headers.host ?? '').toLowerCase();
    if (
      taken ||
      req.method !== 'GET' ||
      !target.startsWith('/') ||
      path !== CALLBACK_PATH ||
      host !== `localhost:${opts.port}`
    ) {
      answer(res, 404, 'Not found.');
      return;
    }
    taken = true;
    const q = new URL(target, 'http://localhost').searchParams;
    const one = (k: string) => (q.getAll(k).length === 1 ? (q.get(k) as string) : null);
    const error = one('error');
    const state = one('state');
    const got = one('code');
    if (error !== null || q.has('error')) {
      answer(
        res,
        200,
        'Notion did not grant access, so cockpit is not connected. You can close this tab.',
      );
      fail(
        error === 'access_denied'
          ? 'access was not granted in Notion (you chose Cancel?); nothing was stored'
          : `Notion sent back an error${error && /^[a-z_]{1,64}$/.test(error) ? ` (${error})` : ''}; nothing was stored`,
      );
      return;
    }
    if (state === null || !sameText(state, opts.state)) {
      answer(
        res,
        400,
        'This sign-in was not started by this run of cockpit. You can close this tab.',
      );
      fail(
        'the callback did not carry the state cockpit sent; nothing was stored. Run connect again',
      );
      return;
    }
    if (got === null || !PRINTABLE.test(got) || got.length > 1000) {
      answer(res, 400, 'Notion sent no usable code. You can close this tab.');
      fail('the callback carried no usable code; nothing was stored');
      return;
    }
    waiting = res;
    settle.resolve(got);
  };

  const servers: Server[] = [];
  const closeAll = () =>
    Promise.all(
      servers.map(
        (s) =>
          new Promise<void>((resolve) => {
            s.close(() => resolve());
            s.closeAllConnections();
          }),
      ),
    );
  for (const host of ['127.0.0.1', '::1']) {
    const server = createServer(handler);
    server.requestTimeout = 15_000;
    server.headersTimeout = 10_000;
    server.keepAliveTimeout = 1;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen({ host, port: opts.port, exclusive: true }, () => {
          server.off('error', reject);
          resolve();
        });
      });
      servers.push(server);
    } catch (e) {
      const errno = (e as NodeJS.ErrnoException).code;
      // A Mac with IPv6 off has no ::1: 127.0.0.1 alone will do.
      if (host === '::1' && (errno === 'EADDRNOTAVAIL' || errno === 'EAFNOSUPPORT')) continue;
      await closeAll();
      if (errno === 'EADDRINUSE' || errno === 'EACCES')
        throw new ConnectError(
          `port ${opts.port} is in use by another program, and Notion sends you back to that port. Find it with \`lsof -nP -iTCP:${opts.port} -sTCP:LISTEN\`, stop it, and run connect again`,
        );
      throw new ConnectError(`could not listen on ${host} port ${opts.port} (${errno ?? 'error'})`);
    }
  }

  let timer: NodeJS.Timeout | undefined;
  const wait = () => {
    timer ??= setTimeout(
      () =>
        fail(
          `no answer from Notion after ${Math.round(opts.timeoutMs / 1000)}s; nothing was stored`,
        ),
      opts.timeoutMs,
    );
    return code;
  };
  const onAbort = () => fail(new StoppedError());
  if (opts.signal.aborted) onAbort();
  else opts.signal.addEventListener('abort', onAbort, { once: true });

  const reply = async (ok: boolean) => {
    const res = waiting;
    waiting = null;
    if (!res) return;
    await new Promise<void>((resolve) =>
      answer(
        res,
        ok ? 200 : 500,
        ok
          ? 'cockpit is connected to Notion. You can close this tab.'
          : 'cockpit could not finish connecting to Notion; your terminal says why. You can close this tab.',
        resolve,
      ),
    );
  };

  let closed = false;
  return {
    wait,
    finish: reply,
    async close() {
      if (closed) return;
      closed = true;
      taken = true;
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', onAbort);
      await reply(false);
      await closeAll();
    },
  };
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function answer(res: ServerResponse, status: number, text: string, done?: () => void) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'",
    Connection: 'close',
  });
  res.end(`${text}\n`, done);
}

// ---- the real prompt and browser ---------------------------------------------------------

/**
 * Reads one line from the terminal without showing it. Refuses when standard input is not a
 * terminal: the secret is typed or pasted by the owner, never piped from a file.
 */
export function askHidden(
  question: string,
  write: (text: string) => void,
  stdin: NodeJS.ReadStream = process.stdin,
): Promise<string> {
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function')
    return Promise.reject(
      new ConnectError('run this command in a terminal: it asks for a secret at a hidden prompt'),
    );
  return new Promise((resolve, reject) => {
    let text = '';
    const done = (err: Error | null) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      write('\n');
      if (err) reject(err);
      else resolve(text);
    };
    const onData = (chunk: Buffer | string) => {
      for (const ch of chunk.toString()) {
        if (ch === '\r' || ch === '\n') return done(null);
        if (ch === '\u0003') return done(new StoppedError());
        if (ch === '\u0004' && !text) return done(new StoppedError());
        if (ch === '\u007f' || ch === '\b') text = text.slice(0, -1);
        else if (ch >= ' ') text += ch;
      }
    };
    write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

/**
 * Opens `url` in the default browser with macOS's `/usr/bin/open`: no AppleScript, so no
 * Automation prompt. The URL (client ID and `state`, no secret) is its one argument.
 */
export async function openInBrowser(
  url: string,
  run: Runner = createRunner({ timeoutMs: 20_000 }),
): Promise<void> {
  const r = await run('/usr/bin/open', [url]).catch(() => null);
  if (r?.code !== 0)
    throw new ConnectError(
      `could not open your browser (open ${r ? `exited ${r.code}` : 'did not run'})`,
    );
}
