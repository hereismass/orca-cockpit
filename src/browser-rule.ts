/**
 * The browser page's few shared rules: the worker's server (`src/dashboard/browser-page.ts`) and
 * the page's stand-in for Orca (`plugin/panel/browser-shim.ts`) both use them. No imports, so the
 * panel can bundle it.
 */

/**
 * What the page asks the worker: an action or a load, the worker's posts, a pairing, and the
 * proof that what answers is this cockpit before a token is sent to it.
 */
export const API = {
  request: '/api/request',
  events: '/api/events',
  pair: '/api/pair',
  prove: '/api/prove',
} as const;

/** A pairing code, a browser's token and a proof's nonce alike: 32 random bytes, base64url
 * without padding. */
export const SECRET = /^[A-Za-z0-9_-]{43}$/;

/** The port `cockpit setup browser on` writes when it is given none. */
export const DEFAULT_BROWSER_PORT = 4280;

/** A port the settings may name: none of the system's own (below 1024). */
export function browserPort(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1024 && v <= 65535 ? v : null;
}
