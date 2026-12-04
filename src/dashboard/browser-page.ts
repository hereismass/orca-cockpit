import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, extname, join } from 'node:path';
import type { BrowserKeys } from '../browser-keys.js';
import { API, SECRET } from '../browser-rule.js';
import { messageOf, type Runner } from '../lib/exec.js';
import { RateLimit } from '../lib/rate-limit.js';
import { done, refusal } from './answer.js';
import { REQUESTS, type RequestName } from './dashboard.js';
import { openInBrowser } from './open.js';

/**
 * The browser page: the panel served by the worker on 127.0.0.1, for a browser on another
 * screen. Only when the settings have `browser`, on its port alone. It serves the built panel
 * (`browser.html`, which loads a stand-in for Orca's frame API) and answers what the panel asks
 * Orca's frames for: the panel's requests, and the worker's posts as a stream.
 *
 * Who may ask: a browser paired from inside Orca. "Open in browser" in the panel makes a code
 * that works once within 2 minutes, and opens the page with it in its address's fragment, through
 * a private file that redirects there (`open` is given only that file's path: a command's
 * arguments are visible to every account on the Mac). The page trades the code for a token
 * (`/api/pair`) and clears the address. Before it sends that token to a server, the server proves
 * it holds the token's hash (`/api/prove`). Every other `/api` call needs the token in its
 * `Authorization` header (`browser-keys.ts`); no cookie, as every port on
 * 127.0.0.1 would share it. Any `Host` but this address is refused (DNS rebinding), and on `/api`
 * any `Origin` or `Sec-Fetch-Site` that says another site. No `Access-Control-*` header is ever
 * sent: a page from another origin cannot get past the preflight its header and JSON need. What
 * runs as the owner can act through cockpit anyway (docs/setup.md, Browser page).
 */

/** The only address it listens on: never another machine's reach. */
const HOST = '127.0.0.1';
/** How long a pairing code works, once. */
export const PAIR_MS = 2 * 60_000;
/** "Open in browser" opens a browser tab each time: a few a minute. */
const OPENS_PER_MINUTE = 10;
/** A pairing or a proof's request holds a code or a nonce; a panel request at most a message
 * (64 KiB) and its name. */
const MAX_PAIR_BYTES = 1024;
const MAX_REQUEST_BYTES = 80 * 1024;
/** Open event streams at most: one per tab, and a few more. */
const MAX_STREAMS = 20;

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

/** On every answer: no inline script, no frame, no referrer, nothing kept by a cache. */
const HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

export interface BrowserPageOptions {
  /** From the settings; 0 lets the system choose (tests). */
  port: number;
  /** The built panel's folder: `browser.html` and `assets/`. */
  root: string;
  keys: BrowserKeys;
  /** Answers one of the panel's own requests (`dashboard.handle`). */
  handle: (name: RequestName, input: unknown) => Promise<object>;
  run: Runner;
  log: (line: string) => void;
  /** The listener started or failed: the panel loads again, to show it. */
  changed: () => void;
  now?: () => number;
}

export interface BrowserPage {
  /** The port, and why the page is off (the port taken, say), or null. */
  state(): { port: number; error: string | null };
  /** Sends a worker post to every open page. */
  post(event: string, payload: unknown): void;
  /** "Open in browser": a new pairing code, and the page opened with it in the default browser. */
  open(): Promise<object>;
  /** Resolves once listening, or once that failed (`state().error`). */
  ready: Promise<void>;
  close(): Promise<void>;
}

class Refused extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const hashOf = (s: string) => createHash('sha256').update(s).digest();

export function startBrowserPage(o: BrowserPageOptions): BrowserPage {
  const now = o.now ?? (() => Date.now());
  let port = o.port;
  let error: string | null = null;
  /** The one code that pairs, until used or `until`; a new one replaces it. */
  let code: { hash: Buffer; until: number } | null = null;
  const opens = new RateLimit(OPENS_PER_MINUTE, 60_000);
  const streams = new Map<ServerResponse, string>();

  const send = (res: ServerResponse, status: number, body: object) => {
    res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  };

  /** The page's own origin is the only one allowed; a request that says another is refused. */
  function sameOrigin(req: IncomingMessage): void {
    const origin = req.headers.origin;
    const site = req.headers['sec-fetch-site'];
    if (origin !== undefined && origin !== `http://${HOST}:${port}`)
      throw new Refused(403, 'bad_origin', 'only the page itself may ask');
    if (site !== undefined && site !== 'same-origin')
      throw new Refused(403, 'bad_origin', 'only the page itself may ask');
  }

  /** The paired browser's token, from the `Authorization` header. */
  function token(req: IncomingMessage): string {
    const m = /^Bearer ([A-Za-z0-9_-]+)$/.exec(req.headers.authorization ?? '');
    const t = m?.[1] ?? '';
    if (SECRET.test(t) && o.keys.accepts(t)) return t;
    const why = o.keys.problem();
    throw new Refused(
      401,
      'not_paired',
      why
        ? `this browser cannot be paired: ${why}`
        : 'this browser is not paired with cockpit, or no longer is: in Orca, press Open in browser at the bottom of cockpit’s panel',
    );
  }

  async function json(req: IncomingMessage, max: number): Promise<Record<string, unknown>> {
    if (!/^application\/json(;|$)/i.test(req.headers['content-type'] ?? ''))
      throw new Refused(415, 'usage', 'send JSON (application/json)');
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > max)
      throw new Refused(413, 'too_long', 'the request is too large');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > max) throw new Refused(413, 'too_long', 'the request is too large');
      chunks.push(c as Buffer);
    }
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new Refused(400, 'usage', 'the request is not JSON');
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body))
      throw new Refused(400, 'usage', 'the request must be a JSON object');
    return body as Record<string, unknown>;
  }

  function pair(given: unknown): string {
    const c = code;
    const ok =
      typeof given === 'string' &&
      SECRET.test(given) &&
      c !== null &&
      now() < c.until &&
      timingSafeEqual(hashOf(given), c.hash);
    if (!ok)
      throw new Refused(
        403,
        'bad_code',
        'this pairing link is used or expired: in Orca, press Open in browser in cockpit’s panel again. If you did not just pair this browser, run cockpit setup browser --forget',
      );
    code = null;
    dropPairFile();
    return o.keys.add();
  }

  /** The private file `open` is given: it sends the browser on to the address with the code. */
  const pairFile = join(dirname(o.keys.path), 'browser-pair.html');
  let pairTimer: NodeJS.Timeout | null = null;
  function dropPairFile(): void {
    if (pairTimer) clearTimeout(pairTimer);
    pairTimer = null;
    rmSync(pairFile, { force: true });
  }
  function writePairFile(url: string): void {
    const tmp = `${pairFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(
      tmp,
      `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="refresh" content="0;url=${url}"><title>cockpit</title><a href="${url}">Open cockpit</a>\n`,
      { mode: 0o600, flag: 'wx' },
    );
    renameSync(tmp, pairFile);
    if (pairTimer) clearTimeout(pairTimer);
    // Gone once the code has expired, used or not.
    pairTimer = setTimeout(dropPairFile, PAIR_MS);
    pairTimer.unref();
  }

  async function serveFile(res: ServerResponse, file: string): Promise<void> {
    let body: Buffer;
    try {
      body = await readFile(file);
    } catch {
      throw new Refused(404, 'not_found', 'no such file');
    }
    const type = TYPES[extname(file)] ?? 'application/octet-stream';
    res.writeHead(200, { ...HEADERS, 'Content-Type': type });
    res.end(body);
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // DNS rebinding: a name that points here is not this page.
    if (req.headers.host !== `${HOST}:${port}`)
      throw new Refused(403, 'bad_host', `only http://${HOST}:${port} is served`);
    const path = (req.url ?? '').split('?')[0] ?? '';
    const method = req.method ?? '';
    if (!path.startsWith('/api/')) {
      if (method !== 'GET') throw new Refused(405, 'usage', 'GET only');
      if (path === '/') return serveFile(res, join(o.root, 'browser.html'));
      const asset = /^\/assets\/([A-Za-z0-9_-][A-Za-z0-9_.-]*)$/.exec(path)?.[1];
      if (asset) return serveFile(res, join(o.root, 'assets', asset));
      throw new Refused(404, 'not_found', 'no such page');
    }
    sameOrigin(req);
    if (path === API.pair && method === 'POST') {
      const body = await json(req, MAX_PAIR_BYTES);
      const t = pair(body.code);
      o.log('browser page: a browser paired');
      return send(res, 200, done({ token: t }));
    }
    if (path === API.prove && method === 'POST') {
      const body = await json(req, MAX_PAIR_BYTES);
      if (typeof body.nonce !== 'string' || !SECRET.test(body.nonce))
        throw new Refused(400, 'usage', 'send { "nonce": "<32 random bytes, base64url>" }');
      return send(res, 200, done({ proofs: o.keys.proofs(body.nonce) }));
    }
    if (path === API.request && method === 'POST') {
      token(req);
      const body = await json(req, MAX_REQUEST_BYTES);
      // The panel's own requests only: never `browser.open`, which pairs from Orca alone.
      const name = REQUESTS.find((r) => r === body.name);
      if (!name) throw new Refused(404, 'unknown_request', 'no such request');
      return send(res, 200, await o.handle(name, body.input));
    }
    if (path === API.events && method === 'GET') {
      const t = token(req);
      if (streams.size >= MAX_STREAMS)
        throw new Refused(429, 'rate_limited', 'too many pages open; close some');
      res.writeHead(200, { ...HEADERS, 'Content-Type': 'application/x-ndjson; charset=utf-8' });
      res.write('\n');
      streams.set(res, t);
      res.on('close', () => streams.delete(res));
      return;
    }
    throw new Refused(404, 'not_found', 'no such request');
  }

  const server = createServer((req, res) => {
    route(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof Refused) send(res, err.status, refusal(err.code, err.message));
      else {
        o.log(`browser page: ${messageOf(err)}`);
        send(res, 500, refusal('failed', messageOf(err)));
      }
    });
  });

  const ready = new Promise<void>((resolve) => {
    /** Off, saying why and what to do: the panel shows it until the next start. */
    const fail = (why: string, fix: string) => {
      error = `The browser page is off: ${why}. ${fix}, then restart the plugin (orca plugin restart local.cockpit).`;
      o.log(error);
      o.changed();
      resolve();
    };
    if (!existsSync(join(o.root, 'browser.html'))) {
      fail(`the plugin has no browser.html in ${o.root}`, 'Build and copy the plugin again');
      return;
    }
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE')
        fail(
          `port ${port} on ${HOST} is taken by another program`,
          'Free it, or choose another port (cockpit setup browser on --port <n>)',
        );
      else fail(`it could not listen on ${HOST}:${port} (${err.message})`, 'Look at the port');
    });
    server.listen({ host: HOST, port: o.port, exclusive: true }, () => {
      port = (server.address() as AddressInfo).port;
      o.log(`browser page: listening on http://${HOST}:${port}`);
      o.changed();
      resolve();
    });
  });

  return {
    state: () => ({ port, error }),
    post(event, payload) {
      const line = `${JSON.stringify({ event, payload })}\n`;
      for (const [res, t] of streams) {
        // Unpaired since (`--forget`): it hears nothing more.
        if (o.keys.accepts(t)) res.write(line);
        else res.end();
      }
    },
    async open() {
      await ready;
      if (error) return refusal('browser_off', error);
      const allowed = opens.take();
      if (!allowed.ok)
        return refusal('rate_limited', 'too many Open in browser; try again in a minute');
      const c = randomBytes(32).toString('base64url');
      code = { hash: hashOf(c), until: now() + PAIR_MS };
      try {
        writePairFile(`http://${HOST}:${port}/#pair=${c}`);
        await openInBrowser({ run: o.run }, pairFile);
      } catch (err) {
        code = null;
        dropPairFile();
        return refusal('open_failed', `not opened: ${messageOf(err)}`);
      }
      return done({ opened: `http://${HOST}:${port}/` });
    },
    ready,
    async close() {
      dropPairFile();
      for (const res of streams.keys()) res.end();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
