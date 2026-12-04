import { browserPort, DEFAULT_BROWSER_PORT } from '../browser-rule.js';
import type { RawSettings } from './settings-file.js';

/**
 * `cockpit setup browser`: turns the browser page on (`on`, at `--port` or the port it has, else
 * 4280) or off (`off`). Unpairing every browser (`--forget`) is not a settings write: it deletes
 * the keys file, which the worker looks at on every request.
 */

export interface BrowserFlags {
  port?: string;
  forget?: boolean;
}

export function editBrowser(
  raw: RawSettings,
  state: 'on' | 'off',
  f: BrowserFlags,
  usage: (m: string) => Error,
): void {
  if (state === 'off') {
    if (f.port !== undefined) throw usage('--port goes with on, not off');
    delete raw.browser;
    return;
  }
  let port: number | null = null;
  if (f.port !== undefined) {
    port = /^\d+$/.test(f.port) ? browserPort(Number(f.port)) : null;
    if (port === null) throw usage(`--port: expected a port from 1024 to 65535, got "${f.port}"`);
  }
  const now = raw.browser;
  const kept =
    now !== null && typeof now === 'object' && !Array.isArray(now)
      ? browserPort((now as RawSettings).port)
      : null;
  raw.browser = { port: port ?? kept ?? DEFAULT_BROWSER_PORT };
}
