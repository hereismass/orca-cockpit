import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotPaired, tokenGate } from '../plugin/panel/browser-auth.js';
import { BrowserKeys, forgetBrowsers, MAX_PAIRED } from '../src/browser-keys.js';
import { API } from '../src/browser-rule.js';
import { type BrowserPage, PAIR_MS, startBrowserPage } from '../src/dashboard/browser-page.js';
import { fakeRunner, tempStore } from './helpers.js';

/**
 * The browser page's server, on a real loopback port: every check a request goes through
 * (address, origin, token, size, the panel's own requests only), pairing, unpairing, and a port
 * that is taken. The panel's requests are stood in for: what they do is tested elsewhere.
 */

let tmp: ReturnType<typeof tempStore>;
let root: string;
let keysPath: string;
let page: BrowserPage;
let port: number;
let clock: number;
let asked: { name: string; input: unknown }[];
let opened: string[];
let changes: number;

function start(listen = 0): BrowserPage {
  return startBrowserPage({
    port: listen,
    root,
    keys: new BrowserKeys(keysPath),
    handle: (name, input) => {
      asked.push({ name, input });
      return Promise.resolve({ version: 3, ok: true, name });
    },
    run: fakeRunner((command, args) => {
      if (command === 'open') opened.push(args[0] as string);
      return { stdout: '', stderr: '', code: 0 };
    }),
    log: () => undefined,
    changed: () => {
      changes++;
    },
    now: () => clock,
  });
}

beforeEach(async () => {
  tmp = tempStore();
  root = join(tmp.path, '..', 'panel');
  mkdirSync(join(root, 'assets'), { recursive: true });
  writeFileSync(join(root, 'browser.html'), '<!doctype html><title>cockpit</title>');
  writeFileSync(join(root, 'assets', 'app.js'), 'export {};');
  writeFileSync(join(root, 'secret.txt'), 'not served');
  keysPath = join(tmp.path, '..', 'browser-keys');
  clock = 1_000_000;
  asked = [];
  opened = [];
  changes = 0;
  page = start();
  await page.ready;
  port = page.state().port;
});
afterEach(async () => {
  await page.close();
  tmp.cleanup();
});

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: { ok?: boolean; token?: string; error?: { code: string } } & Record<string, unknown>;
}

/** One request as any program could send it: every header is the caller's. */
function call(
  path: string,
  o: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: o.method ?? 'GET',
        headers: { Host: `127.0.0.1:${port}`, ...o.headers },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => {
          text += c;
        });
        res.on('end', () => {
          let body = {};
          try {
            body = JSON.parse(text);
          } catch {
            body = { text };
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
        });
      },
    );
    req.on('error', reject);
    req.end(o.body);
  });
}

const json = { 'Content-Type': 'application/json' };

/** Loopback I/O, not a timer: what was written arrives within a moment. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setImmediate(r));
  expect(done()).toBe(true);
}

/** Open in browser, as the panel in Orca asks it: the code from the link it opened. */
/** Open in browser, as the panel in Orca asks it: `open` gets a private file's path, never the
 * code (every account can read a command's arguments); the file sends the browser on with it. */
async function code(): Promise<string> {
  expect(await page.open()).toMatchObject({ ok: true });
  const file = opened.at(-1) ?? '';
  expect(file).toBe(pairFile());
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const m = new RegExp(`url=http://127\\.0\\.0\\.1:${port}/#pair=([\\w-]{43})"`).exec(
    readFileSync(file, 'utf8'),
  );
  expect(m).not.toBeNull();
  return m?.[1] as string;
}

const pairFile = () => join(tmp.path, '..', 'browser-pair.html');

async function paired(): Promise<string> {
  const r = await call(API.pair, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ code: await code() }),
  });
  expect(r.status).toBe(200);
  return r.body.token as string;
}

describe('the browser page’s server', () => {
  it('answers only its own address, the page itself and a paired browser, with its headers and no CORS', async () => {
    const token = await paired();
    const auth = { ...json, Authorization: `Bearer ${token}` };
    const load = JSON.stringify({ name: 'dashboard.load' });
    const cases: [string, string, Parameters<typeof call>[1], number, string | null][] = [
      ['the page', '/', {}, 200, null],
      ['its files', '/assets/app.js', {}, 200, null],
      ['nothing else in its folder', '/secret.txt', {}, 404, 'not_found'],
      ['no way out of assets', '/assets/../secret.txt', {}, 404, 'not_found'],
      [
        'a name that points here',
        '/',
        { headers: { Host: `evil.example:${port}` } },
        403,
        'bad_host',
      ],
      [
        'localhost',
        API.request,
        { method: 'POST', headers: { ...auth, Host: `localhost:${port}` }, body: load },
        403,
        'bad_host',
      ],
      ['no token', API.request, { method: 'POST', headers: json, body: load }, 401, 'not_paired'],
      [
        'a wrong token',
        API.request,
        {
          method: 'POST',
          headers: { ...json, Authorization: `Bearer ${'A'.repeat(43)}` },
          body: load,
        },
        401,
        'not_paired',
      ],
      [
        'the token in the address',
        `${API.request}?token=${token}`,
        { method: 'POST', headers: json, body: load },
        401,
        'not_paired',
      ],
      ['a read without a token', API.events, {}, 401, 'not_paired'],
      [
        'another origin',
        API.request,
        { method: 'POST', headers: { ...auth, Origin: 'http://127.0.0.1:6006' }, body: load },
        403,
        'bad_origin',
      ],
      [
        'another site',
        API.request,
        { method: 'POST', headers: { ...auth, 'Sec-Fetch-Site': 'same-site' }, body: load },
        403,
        'bad_origin',
      ],
      [
        'a cross site',
        API.request,
        { method: 'POST', headers: { ...auth, 'Sec-Fetch-Site': 'cross-site' }, body: load },
        403,
        'bad_origin',
      ],
      [
        'a form post',
        API.request,
        { method: 'POST', headers: { ...auth, 'Content-Type': 'text/plain' }, body: load },
        415,
        'usage',
      ],
      [
        'a body too large',
        API.request,
        {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ name: 'messages.send', input: { text: 'x'.repeat(90_000) } }),
        },
        413,
        'too_long',
      ],
      [
        'a body too large, sent without its length',
        API.request,
        {
          method: 'POST',
          headers: { ...auth, 'Transfer-Encoding': 'chunked' },
          body: JSON.stringify({ name: 'messages.send', input: { text: 'x'.repeat(90_000) } }),
        },
        413,
        'too_long',
      ],
      [
        'a request the panel in Orca alone makes',
        API.request,
        { method: 'POST', headers: auth, body: JSON.stringify({ name: 'browser.open' }) },
        404,
        'unknown_request',
      ],
      [
        'a preflight',
        API.request,
        {
          method: 'OPTIONS',
          headers: { Origin: 'http://evil.example', 'Access-Control-Request-Method': 'POST' },
        },
        403,
        'bad_origin',
      ],
      [
        'the page itself',
        API.request,
        {
          method: 'POST',
          headers: { ...auth, Origin: `http://127.0.0.1:${port}`, 'Sec-Fetch-Site': 'same-origin' },
          body: load,
        },
        200,
        null,
      ],
    ];
    for (const [what, path, o, status, refused] of cases) {
      const r = await call(path, o);
      expect(r.status, what).toBe(status);
      if (refused) expect(r.body.error?.code, what).toBe(refused);
      expect(r.headers['content-security-policy'], what).toMatch(/frame-ancestors 'none'/);
      expect(r.headers['x-frame-options'], what).toBe('DENY');
      expect(r.headers['referrer-policy'], what).toBe('no-referrer');
      expect(r.headers['cross-origin-resource-policy'], what).toBe('same-origin');
      expect(r.headers['cache-control'], what).toBe('no-store');
      expect(r.headers['set-cookie'], what).toBeUndefined();
      expect(
        Object.keys(r.headers).filter((h) => h.startsWith('access-control-')),
        what,
      ).toEqual([]);
    }
    // Only the page itself's load reached the worker.
    expect(asked).toEqual([{ name: 'dashboard.load', input: undefined }]);
  });

  it('pairs once, within 2 minutes, with the latest code; keeps only the token’s hash, private', async () => {
    const pair = (c: string) =>
      call(API.pair, { method: 'POST', headers: json, body: JSON.stringify({ code: c }) });
    const first = await code();
    const second = await code();
    expect((await pair(first)).body.error?.code).toBe('bad_code');
    const r = await pair(second);
    expect(r.body.ok).toBe(true);
    // The file that held the code is gone once it is used.
    expect(existsSync(pairFile())).toBe(false);
    expect((await pair(second)).body.error?.code).toBe('bad_code');
    const late = await code();
    clock += PAIR_MS;
    expect((await pair(late)).body.error?.code).toBe('bad_code');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await code();
      vi.advanceTimersByTime(PAIR_MS);
      // And once it has expired, unused.
      expect(existsSync(pairFile())).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    expect(await pair('x'.repeat(43)).then((a) => a.body.error?.code)).toBe('bad_code');

    const token = r.body.token as string;
    const file = readFileSync(keysPath, 'utf8');
    expect(file).not.toContain(token);
    expect(file).toMatch(/^[0-9a-f]{64}\n$/);
    expect(statSync(keysPath).mode & 0o777).toBe(0o600);
    const load = await call(API.request, {
      method: 'POST',
      headers: { ...json, Authorization: `Bearer ${token}` },
      body: JSON.stringify({ name: 'dashboard.load' }),
    });
    expect(load.body).toMatchObject({ ok: true, name: 'dashboard.load' });
  });

  it('pairs nobody through a keys file that is a link or that others can read', async () => {
    const token = await paired();
    const keys = new BrowserKeys(keysPath);
    expect(keys.accepts(token)).toBe(true);
    chmodSync(keysPath, 0o644);
    expect(keys.accepts(token)).toBe(false);
    expect(keys.problem()).toMatch(/0600/);
    // Said to whoever asks the port, so without the home folder's path.
    expect(keys.problem()).not.toContain(tmp.path.split('/').slice(0, -1).join('/'));
    chmodSync(keysPath, 0o600);
    const real = `${keysPath}.real`;
    writeFileSync(real, readFileSync(keysPath), { mode: 0o600 });
    rmSync(keysPath);
    symlinkSync(real, keysPath);
    expect(keys.accepts(token)).toBe(false);
    expect(keys.problem()).toMatch(/link/);
    // And never pairs another browser through it.
    expect(() => keys.add()).toThrow(/link/);
  });

  it('unpairs every browser at once on forget, its open streams too; the oldest past the limit', async () => {
    const token = await paired();
    const lines: string[] = [];
    let ended = false;
    await new Promise<void>((resolve) => {
      request(
        {
          host: '127.0.0.1',
          port,
          path: API.events,
          headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${token}` },
        },
        (res) => {
          res.setEncoding('utf8');
          res.on('data', (c: string) => lines.push(...c.split('\n').filter(Boolean)));
          res.on('end', () => {
            ended = true;
          });
          resolve();
        },
      ).end();
    });
    page.post('changed', { at: 'now' });
    await until(() => lines.length > 0);
    expect(lines.map((l) => JSON.parse(l))).toEqual([{ event: 'changed', payload: { at: 'now' } }]);

    expect(forgetBrowsers(keysPath)).toBe(true);
    page.post('changed', { at: 'later' });
    await until(() => ended);
    expect(lines).toHaveLength(1);
    const r = await call(API.request, {
      method: 'POST',
      headers: { ...json, Authorization: `Bearer ${token}` },
      body: JSON.stringify({ name: 'dashboard.load' }),
    });
    expect(r.status).toBe(401);

    const keys = new BrowserKeys(keysPath);
    const tokens = Array.from({ length: MAX_PAIRED + 1 }, () => keys.add());
    expect(keys.accepts(tokens[0] as string)).toBe(false);
    expect(keys.accepts(tokens[MAX_PAIRED] as string)).toBe(true);
    expect(keys.count()).toBe(MAX_PAIRED);
  });

  it('sends a tab’s token only to a server that proves it holds the token’s hash', async () => {
    const token = await paired();
    // What the review did: cockpit gone, a plain listener on its port, and an open tab.
    const heard: string[] = [];
    // A plain program answers anything; one that pretends answers proofs it cannot make.
    let answer = '<html>not cockpit</html>';
    const squatter = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        heard.push(`${JSON.stringify(req.headers)} ${body}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(answer);
      });
    });
    await new Promise<void>((r) => squatter.listen(0, '127.0.0.1', () => r()));
    const other = `http://127.0.0.1:${(squatter.address() as AddressInfo).port}`;
    const tab = tokenGate(other, () => token);
    await expect(tab.fetch(API.events)).rejects.toThrow(/not reachable/);
    answer = JSON.stringify({ ok: true, proofs: ['0'.repeat(64)] });
    await expect(tab.fetch(API.request, { method: 'POST', body: '{}' })).rejects.toThrow(NotPaired);
    expect(heard.length).toBe(2);
    for (const h of heard) expect(h).not.toContain(token);
    await new Promise((r) => squatter.close(r));

    // The real server proves it, and then hears the token.
    const real = tokenGate(`http://127.0.0.1:${port}`, () => token);
    const r = await real.fetch(API.request, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ name: 'dashboard.load' }),
    });
    expect(await r.json()).toMatchObject({ ok: true, name: 'dashboard.load' });

    // Unpaired since: the tab is told so (not that the worker is gone), and sends nothing secret.
    forgetBrowsers(keysPath);
    const after = tokenGate(`http://127.0.0.1:${port}`, () => token);
    await expect(after.fetch(API.events)).rejects.toThrow(NotPaired);

    // The proofs say neither how many browsers are paired nor in what order.
    const ask = async () =>
      (
        await call(API.prove, {
          method: 'POST',
          headers: json,
          body: JSON.stringify({ nonce: 'n'.repeat(43) }),
        })
      ).body.proofs as string[];
    expect(await ask()).toHaveLength(MAX_PAIRED);
    await paired();
    const proofs = await ask();
    expect(proofs).toHaveLength(MAX_PAIRED);
    expect(proofs).toEqual([...proofs].sort());
  });

  it('says the port is taken, in the panel, and moves to no other port', async () => {
    const other = createServer();
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', () => r()));
    const taken = (other.address() as AddressInfo).port;
    const before = changes;
    const second = start(taken);
    await second.ready;
    expect(second.state()).toEqual({ port: taken, error: expect.stringMatching(/port .* taken/) });
    expect(changes).toBe(before + 1);
    expect(await second.open()).toMatchObject({ ok: false, error: { code: 'browser_off' } });
    await second.close();
    await new Promise((r) => other.close(r));
  });
});
