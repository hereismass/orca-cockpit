import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserKeys } from '../src/browser-keys.js';
import { type BrowserPage, startBrowserPage } from '../src/dashboard/browser-page.js';
import type { Dashboard } from '../src/dashboard/dashboard.js';

/**
 * `pnpm preview --browser`: the preview's worker core behind the worker's real browser page
 * server, on the preview's throwaway store. `open` is not run: the pairing file is printed, for
 * any browser to open. Enter prints another; Ctrl-C stops it and removes the store.
 */
export async function previewBrowserPage(o: {
  dashboard: Dashboard;
  dir: string;
  port: number;
}): Promise<BrowserPage> {
  const opened: string[] = [];
  const page = startBrowserPage({
    port: o.port,
    root: fileURLToPath(new URL('../dist/plugin/panel/', import.meta.url)),
    keys: new BrowserKeys(join(o.dir, 'browser-keys')),
    handle: (name, input) => o.dashboard.handle(name, input),
    run: async (_command, args) => {
      opened.push(args[0] ?? '');
      return { stdout: '', stderr: '', code: 0 };
    },
    log: (line) => console.log(line),
    changed: () => undefined,
  });
  const pairLink = async () => {
    const r = (await page.open()) as { ok: boolean };
    if (r.ok) console.log(`pair a browser (once, within 2 minutes): file://${opened.at(-1)}`);
    else console.log(JSON.stringify(r));
  };
  await pairLink();
  console.log('Enter: another pairing link. Ctrl-C: stop.');
  process.stdin.on('data', () => void pairLink());
  process.on('SIGINT', () => {
    void (async () => {
      await page.close();
      await o.dashboard.close();
      rmSync(o.dir, { recursive: true, force: true });
      process.exit(0);
    })();
  });
  return page;
}
