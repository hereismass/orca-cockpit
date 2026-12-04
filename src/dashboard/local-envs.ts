import { isIP } from 'node:net';
import { messageOf, type Runner } from '../lib/exec.js';
import { arr, type Json, num, obj, str } from '../lib/json.js';
import { callOrca } from '../lib/orca.js';
import { httpUrl } from '../link-rule.js';
import type { JsonItem } from '../output.js';
import { done, type Refusal, refusal } from './answer.js';
import { panelId } from './panel-view.js';

/**
 * The local web servers each workspace runs (Storybook, the app), for the chips on its row, and
 * opening one in an Orca browser tab in that workspace. Orca lists what listens on this Mac and
 * ties each listener to the workspace it runs in (`orca ports --all`); each one is then asked for
 * its page, and one that does not answer HTTP is left out. Kept in the worker's memory only: it
 * is scanned again while the panel is open, never stored.
 *
 * Agents listen too (each opencode agent serves its own page), and Orca ties them to their
 * workspace like any server: a listener whose process is named as an agent Orca lists on any
 * workspace is left out.
 */

/** One local web server, as the panel shows it. */
export interface LocalEnv {
  port: number;
  /** What opens: the address the server printed in an Orca terminal, else its local one. */
  url: string;
  /** Its page's `<title>`; null: none, or not HTML. */
  title: string | null;
  /** The listening process's name, shown when there is no title. */
  process: string | null;
}

/** The scan's answer: each workspace's servers, by the panel's workspace id; or why not. */
export interface EnvScan {
  envs: Record<string, LocalEnv[]>;
  error: string | null;
}

/** A server's page asked for: its title, or null when it did not answer HTTP. */
export type Probe = (url: string) => Promise<{ title: string | null } | null>;

/** Orca's scan is local and quick; a hung one must not hold the answer. */
const SCAN_TIMEOUT_MS = 10_000;
const OPEN_TIMEOUT_MS = 15_000;
/** A dev server answers its page at once; one that does not is not shown. */
const PROBE_TIMEOUT_MS = 1_000;
/** A `<title>` sits near the top of a page: the rest is not read. */
const PROBE_MAX_BYTES = 64 * 1024;
const TITLE_MAX = 80;
/** Panels asking within this of the last scan get its answer: Orca is not asked twice. */
const SCAN_REUSE_MS = 10_000;

/** A listener Orca tied to a workspace this panel lists. */
interface Listener {
  worktreeId: string;
  workspace: string;
  port: number;
  host: string;
  process: string | null;
  advertised: string | null;
}

/**
 * The listeners in `orca ports --all --json`'s answer that belong to a listed workspace, one per
 * workspace and port (a server listens on IPv4 and IPv6 alike), agents left out. Nothing when
 * Orca says it cannot see this host's ports (`unavailableReason`).
 */
export function workspaceListeners(body: Json, workspaces: JsonItem[]): Listener[] {
  const res = obj(body.result) ?? body;
  if (str(res.unavailableReason)) return [];
  const byWorktree = new Map<string, JsonItem>();
  const agents = new Set<string>();
  for (const w of workspaces) {
    const id = str(w.data.worktreeId);
    if (id) byWorktree.set(id, w);
    for (const a of arr(w.data.agents)) {
      const type = str(obj(a)?.agentType);
      if (type) agents.add(type.toLowerCase());
    }
  }
  const seen = new Set<string>();
  const out: Listener[] = [];
  for (const p of arr(res.ports).map(obj)) {
    if (p?.kind !== 'workspace') continue;
    const worktreeId = str(obj(p.owner)?.worktreeId);
    const ws = worktreeId ? byWorktree.get(worktreeId) : undefined;
    const port = num(p.port);
    const host = str(p.connectHost);
    const process = str(p.processName);
    if (!worktreeId || !ws || port === null || !Number.isInteger(port) || port < 1 || port > 65535)
      continue;
    // Only an address of this Mac is asked for its page: the scan is of this Mac.
    if (host === null || (host !== 'localhost' && isIP(host) === 0)) continue;
    if (process && agents.has(process.toLowerCase())) continue;
    const key = `${worktreeId}\n${port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      worktreeId,
      workspace: panelId(ws.id),
      port,
      host,
      process,
      advertised: advertised(p.advertisedUrl, port),
    });
  }
  return out;
}

/**
 * The address the server printed in an Orca terminal, when it is one of this Mac's on this
 * port: printed text is not trusted to name another host (a click opens it).
 */
function advertised(value: unknown, port: number): string | null {
  const href = httpUrl(value);
  if (!href) return null;
  const url = new URL(href);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const local = host === 'localhost' || host.endsWith('.localhost') || isIP(host) !== 0;
  const own = Number(url.port || (url.protocol === 'https:' ? 443 : 80)) === port;
  return local && own ? href : null;
}

/** The page's `<title>` as plain text, or null. Shown as text only. */
export function pageTitle(html: string): string | null {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!m?.[1]) return null;
  const text = m[1]
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, h: string) => codePoint(Number.parseInt(h, 16)))
    .replace(/&#(\d{1,7});/g, (_, d: string) => codePoint(Number(d)))
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, e: string) => ENTITIES[e] ?? '')
    // Control and format characters (a right-to-left override, say) are dropped.
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  return text.length > TITLE_MAX ? `${text.slice(0, TITLE_MAX - 1)}…` : text;
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};
const codePoint = (n: number) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '');

/**
 * Asks a server for its page: any HTTP answer counts, a redirect is not followed, and only an
 * HTML page's first `PROBE_MAX_BYTES` are read for its title.
 */
export const httpProbe: Probe = async (url) => {
  let res: Response;
  try {
    res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
  } catch {
    return null;
  }
  if (!res.ok || !/html/i.test(res.headers.get('content-type') ?? '') || !res.body) {
    await res.body?.cancel().catch(() => undefined);
    return { title: null };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    while (bytes < PROBE_MAX_BYTES && !/<\/title>/i.test(text)) {
      const { done: end, value } = await reader.read();
      if (end) break;
      bytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    // It answered HTTP, then its page did not come in time: a server with no title.
  }
  await reader.cancel().catch(() => undefined);
  return { title: pageTitle(text) };
};

/** The local address of a listener, IPv6 in brackets. */
const localUrl = (host: string, port: number) =>
  `http://${isIP(host) === 6 ? `[${host}]` : host}:${port}/`;

export function localEnvs(o: {
  run: Runner;
  env: NodeJS.ProcessEnv;
  now: () => Date;
  /** The store's items as last read. */
  items: () => Promise<JsonItem[]>;
  probe?: Probe;
}) {
  const probe = o.probe ?? httpProbe;
  /** The last scan's servers, by the panel's workspace id, with Orca's id for each. */
  let last: { at: number; scan: EnvScan; worktrees: Map<string, string> } | null = null;
  let scanning: Promise<EnvScan> | null = null;

  async function scanNow(): Promise<EnvScan> {
    const startedAt = o.now().getTime();
    const workspaces = (await o.items()).filter((i) => i.kind === 'workspace' && i.goneAt === null);
    // `orca ports` scans the host of the workspace it is given: any workspace on this Mac.
    const here = workspaces.find(
      (w) =>
        str(w.data.worktreeId) &&
        str(w.data.workspaceKind) === 'git' &&
        (str(w.data.hostId) ?? 'local') === 'local',
    );
    const worktrees = new Map<string, string>();
    let scan: EnvScan = { envs: {}, error: null };
    if (here) {
      const out = await callOrca(
        o.run,
        o.env,
        ['ports', '--all', '--json', '--worktree', `id:${str(here.data.worktreeId)}`],
        SCAN_TIMEOUT_MS,
      );
      if (!out.ok) {
        scan = {
          envs: last?.scan.envs ?? {},
          error: `Orca did not list the ports: ${out.message}`,
        };
      } else {
        const listeners = workspaceListeners(out.body, workspaces);
        const answers = await Promise.all(
          listeners.map((l) => probe(localUrl(l.host, l.port)).catch(() => null)),
        );
        listeners.forEach((l, i) => {
          const page = answers[i];
          if (!page) return;
          worktrees.set(l.workspace, l.worktreeId);
          const list = scan.envs[l.workspace] ?? [];
          list.push({
            port: l.port,
            url: l.advertised ?? localUrl(l.host, l.port),
            title: page.title,
            process: l.process,
          });
          scan.envs[l.workspace] = list.sort((a, b) => a.port - b.port);
        });
      }
    }
    // A failed scan keeps the last one's servers to open, shown with its error.
    last = {
      at: startedAt,
      scan,
      worktrees: scan.error && last ? last.worktrees : worktrees,
    };
    return scan;
  }

  return {
    /** Every workspace's servers now, or the scan of the last few seconds. */
    scan(): Promise<EnvScan> {
      if (scanning) return scanning;
      if (last && o.now().getTime() - last.at < SCAN_REUSE_MS) return Promise.resolve(last.scan);
      scanning = scanNow()
        .catch((err: unknown) => ({ envs: last?.scan.envs ?? {}, error: messageOf(err) }))
        .finally(() => {
          scanning = null;
        });
      return scanning;
    },
    /**
     * Opens one server of the last scan, by its workspace's panel id and its port: never an
     * address from the panel. A new tab in that workspace, brought to the front of it.
     */
    async open(input: Record<string, unknown>): Promise<object | Refusal> {
      const { id, port } = input;
      if (typeof id !== 'string' || typeof port !== 'number' || !Number.isInteger(port))
        return refusal('usage', 'send { "id": "<workspace id>", "port": 6006 }');
      const env = last?.scan.envs[id]?.find((e) => e.port === port);
      const worktreeId = last?.worktrees.get(id);
      if (!env || !worktreeId)
        return refusal('not_found', `nothing listens on port ${port} there any more`);
      const out = await callOrca(
        o.run,
        o.env,
        ['tab', 'create', '--url', env.url, '--worktree', `id:${worktreeId}`, '--focus', '--json'],
        OPEN_TIMEOUT_MS,
      );
      if (!out.ok) return refusal('orca_failed', `Orca did not open it: ${out.message}`);
      return done({ opened: env.url });
    },
  };
}
