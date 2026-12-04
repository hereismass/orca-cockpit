import { API } from '../../src/browser-rule.js';

/**
 * The browser page sends its token only to a server that has proved it is this cockpit. When
 * cockpit is not listening (Orca quit, the plugin restarting), any program of any account may take
 * its port, and an open page that kept sending its token would hand it over. So before the token
 * goes to a server the page is not already talking to (the first call, and every call after one
 * failed or the stream ended), the page sends a fresh random nonce, and the server must answer with
 * an HMAC of it keyed by the hash of a paired token (`BrowserKeys.proofs`). The page checks it
 * against its own SHA-256 of its token. Without that proof, nothing secret is sent.
 */

const NOT_COCKPIT =
  'cockpit is not reachable at this address: what answers did not prove it is cockpit, so nothing was sent to it';

/**
 * What answers speaks cockpit's proof but holds no hash of this browser's token: unpaired since
 * (`--forget`, newer pairings, a bad keys file), or a program that only pretends. Said without
 * trusting it either way; the page then stops sending (`browser-shim.ts`).
 */
export class NotPaired extends Error {
  constructor() {
    super(
      'this browser is not paired with what answers at this address, so nothing was sent to it: if cockpit is running in Orca, press Open in browser at the bottom of cockpit’s panel there. Reloading this page tries its pairing again',
    );
  }
}

const hex = (b: ArrayBuffer) =>
  [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');

async function expected(token: string, nonce: string): Promise<string> {
  const text = new TextEncoder();
  const hash = await crypto.subtle.digest('SHA-256', text.encode(token));
  const key = await crypto.subtle.importKey('raw', hash, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  return hex(await crypto.subtle.sign('HMAC', key, text.encode(nonce)));
}

/** Whether the server at `base` holds this token's hash, or answers proofs none of which is
 * this token's. Sends only a nonce. */
async function proves(base: string, token: string): Promise<'proved' | 'unproved' | 'not paired'> {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
  let body: { ok?: unknown; proofs?: unknown };
  try {
    const r = await fetch(`${base}${API.prove}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce }),
      cache: 'no-store',
      credentials: 'omit',
    });
    body = (await r.json()) as typeof body;
  } catch {
    return 'unproved';
  }
  if (body.ok !== true || !Array.isArray(body.proofs)) return 'unproved';
  const want = await expected(token, nonce);
  return body.proofs.some((p) => p === want) ? 'proved' : 'not paired';
}

/**
 * `fetch` with the token in its `Authorization` header, sent only once the server has proved it;
 * a failed call, or `lost()`, asks for the proof again before the next one.
 */
export function tokenGate(base: string, token: () => string | null) {
  let trusted = false;
  let proving: ReturnType<typeof proves> | null = null;
  return {
    lost(): void {
      trusted = false;
    },
    async fetch(path: string, init: RequestInit = {}): Promise<Response> {
      const t = token();
      if (!t) throw new Error('no token');
      if (!trusted) {
        proving ??= proves(base, t).finally(() => {
          proving = null;
        });
        const proof = await proving;
        if (proof === 'not paired') throw new NotPaired();
        if (proof !== 'proved') throw new Error(NOT_COCKPIT);
        trusted = true;
      }
      try {
        return await fetch(`${base}${path}`, {
          ...init,
          headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${t}` },
          cache: 'no-store',
          credentials: 'omit',
        });
      } catch (e) {
        trusted = false;
        throw e;
      }
    },
  };
}
