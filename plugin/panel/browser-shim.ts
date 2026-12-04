import { API, SECRET } from '../../src/browser-rule';
import { NotPaired, tokenGate } from './browser-auth';

/**
 * The browser page's stand-in for Orca's frame API (`orca`), so that the panel runs unchanged in
 * an ordinary browser, served by the worker (`src/dashboard/browser-page.ts`):
 *
 * - `plugin.request` is a POST to the worker, answered when the action is done (no 2-minute
 *   limit here, so no ticket);
 * - `plugin.on` hears the worker's posts on one stream, read with `fetch` so that the token goes
 *   in a header, never in an address;
 * - `shell.openExternal` opens a new tab in this browser;
 * - the theme is the system's, light or dark.
 *
 * The token comes from pairing: the panel in Orca opens this page with a one-time code in the
 * address's fragment, which never reaches a server; the page clears the address at once and
 * trades the code for the token. The token is kept in this origin's `localStorage`, and sent only
 * to a server that proved it is this cockpit (`browser-auth.ts`).
 */

const TOKEN_KEY = 'cockpit.token';
/** An action may take minutes (a review workspace): as long as the panel waits for one. */
const ANSWER_WAIT_MS = 10 * 60_000;
/** The worker's stream ended (Orca quit, say): tried again this often, as the panel's load is. */
const STREAM_RETRY_MS = 15_000;
const NOT_PAIRED =
  'this browser is not paired with cockpit: in Orca, press Open in browser at the bottom of cockpit’s panel';

const stored = (): string | null => {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
};

let token = stored();
let pairError: string | null = null;

const refused = (message: string) => ({ ok: false, error: { code: 'not_paired', message } });

/** The code in `#pair=`, taken out of the address before anything else happens. */
function pairCode(): string | null {
  const m = /^#pair=(.*)$/.exec(location.hash);
  if (!m) return null;
  history.replaceState(null, '', location.pathname);
  return m[1] ?? '';
}

async function pair(code: string): Promise<void> {
  try {
    const r = await fetch(API.pair, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
      cache: 'no-store',
      credentials: 'omit',
    });
    const body = (await r.json()) as {
      ok?: boolean;
      token?: unknown;
      error?: { message?: string };
    };
    if (body.ok === true && typeof body.token === 'string' && SECRET.test(body.token)) {
      token = body.token;
      try {
        localStorage.setItem(TOKEN_KEY, token);
      } catch {
        // Kept for this visit only: the next one pairs again.
      }
      return;
    }
    pairError = body.error?.message ?? `pairing was refused (HTTP ${r.status})`;
  } catch (e) {
    pairError = `pairing failed: ${e instanceof Error ? e.message : String(e)}`;
  }
}

const code = pairCode();
const paired = code === null ? Promise.resolve() : pair(code);
/** The token goes only to a server that proved it is this cockpit (`browser-auth.ts`). */
const gate = tokenGate('', () => token);

/** What answers proved this browser is not paired with it: say so, and stop sending the token
 * until the page is reloaded (it stays in `localStorage`, as what answers may only pretend). */
function unpaired(e: unknown): never | ReturnType<typeof refused> {
  if (!(e instanceof NotPaired)) throw e;
  token = null;
  pairError = e.message;
  return refused(e.message);
}

async function request(name: string, input?: unknown, opts?: { timeoutMs?: number }) {
  await paired;
  if (!token) return refused(pairError ?? NOT_PAIRED);
  let r: Response;
  try {
    r = await gate.fetch(API.request, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, input }),
      signal: AbortSignal.timeout(
        name === 'dashboard.load' ? (opts?.timeoutMs ?? 60_000) : ANSWER_WAIT_MS,
      ),
    });
  } catch (e) {
    return unpaired(e);
  }
  let body: { error?: { message?: unknown } };
  try {
    body = (await r.json()) as typeof body;
  } catch {
    throw new Error(`HTTP ${r.status}`);
  }
  // cockpit itself, proved, refused the token (unpaired since): it is not sent again.
  if (r.status === 401) {
    token = null;
    pairError = typeof body.error?.message === 'string' ? body.error.message : NOT_PAIRED;
  }
  return body;
}

// --- the worker's posts --------------------------------------------------------------------

const listeners = new Map<string, Set<(payload: unknown) => void>>();
const hear = (event: string, payload: unknown) => {
  for (const fn of listeners.get(event) ?? []) fn(payload);
};

let streaming = false;
/** One stream for the page, opened again when it ends, until the token is refused. */
async function stream(): Promise<void> {
  await paired;
  let opened = false;
  let live = false;
  while (token) {
    try {
      const r = await gate.fetch(API.events);
      if (r.status === 401) {
        token = null;
        hear('changed', {});
        return;
      }
      if (r.ok && r.body) {
        // Posts may have been missed while it was closed: load again.
        if (opened) hear('changed', {});
        opened = true;
        live = true;
        const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += value;
          for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
            const line = buffer.slice(0, i).trim();
            buffer = buffer.slice(i + 1);
            if (!line) continue;
            try {
              const { event, payload } = JSON.parse(line) as { event?: unknown; payload?: unknown };
              if (typeof event === 'string') hear(event, payload);
            } catch {
              // Not a post: skipped.
            }
          }
        }
      }
    } catch (e) {
      // Not paired with what answers: the panel's next load says so; nothing more is sent.
      if (e instanceof NotPaired) {
        unpaired(e);
        hear('changed', {});
        return;
      }
      // The worker is not there, or what answers is not cockpit: tried again below.
    }
    // Whatever answers next proves it is cockpit before it hears the token.
    gate.lost();
    // The worker went: the panel loads again, which fails and says so, and tries again.
    if (live) hear('changed', {});
    live = false;
    await new Promise((resolve) => setTimeout(resolve, STREAM_RETRY_MS));
  }
}

// --- the theme -----------------------------------------------------------------------------

/** Light surfaces in place of Orca's; dark is cockpit's own look (`styles.css`). */
const LIGHT: Record<string, string> = {
  background: '#ffffff',
  foreground: '#1f2328',
  card: '#f6f8fa',
  border: '#d0d7de',
  'muted-foreground': '#59636e',
  ring: '#0969da',
};
const scheme = matchMedia('(prefers-color-scheme: light)');
function paint(): void {
  const root = document.documentElement;
  root.classList.toggle('light', scheme.matches);
  root.classList.toggle('dark', !scheme.matches);
  for (const [k, v] of Object.entries(LIGHT)) {
    if (scheme.matches) root.style.setProperty(`--orca-${k}`, v);
    else root.style.removeProperty(`--orca-${k}`);
  }
}
paint();
scheme.addEventListener('change', paint);

(globalThis as { orca?: OrcaFrameApi }).orca = {
  plugin: {
    request,
    on(event, handler) {
      const set = listeners.get(event) ?? new Set();
      set.add(handler);
      listeners.set(event, set);
      if (!streaming) {
        streaming = true;
        void stream();
      }
      return { dispose: () => set.delete(handler) };
    },
  },
  host: {
    async call(_method, { url }) {
      window.open(url, '_blank', 'noopener,noreferrer');
      return { opened: true };
    },
  },
  on: () => ({ dispose: () => undefined }),
};
