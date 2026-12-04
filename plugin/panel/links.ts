import { githubUrl, httpUrl } from '../../src/link-rule.js';
import { inBrowser, openLink } from './bridge';

/**
 * What a click on a link in the panel does. A frame cannot open a page itself.
 *
 * - A GitHub link (a pull request) goes to the worker, which opens it in Orca's own browser, or
 *   in the default browser when Orca will not (`link.open`). If the worker does not answer, Orca
 *   opens it in the default browser (`shell.openExternal`).
 * - Any other http(s) link (an event's Join) goes to Orca's `shell.openExternal`, which asks the
 *   owner once per site before opening it in the default browser.
 * - On the browser page, every link opens in a new tab of that browser (`browser-shim.ts`), a
 *   GitHub one too: Orca's browser is on the other screen. `github` is then null.
 * - Anything else is not opened.
 */
interface LinkOpeners {
  github: ((url: string) => Promise<{ ok: boolean }>) | null;
  external: (url: string) => Promise<unknown>;
}

const openers: LinkOpeners = {
  github: inBrowser ? null : openLink,
  external: (url) => orca.host.call('shell.openExternal', { url }),
};

export function linkClicked(e: Event, open: LinkOpeners = openers): void {
  const a = (e.target as Element | null)?.closest?.('a[href]');
  if (!(a instanceof HTMLAnchorElement)) return;
  e.preventDefault();
  const github = githubUrl(a.href);
  const viaWorker = open.github;
  if (github && viaWorker) {
    void viaWorker(github)
      .then((r) => (r.ok ? undefined : open.external(github)))
      .catch(() => undefined);
    return;
  }
  const other = github ?? httpUrl(a.href);
  if (other) void Promise.resolve(open.external(other)).catch(() => undefined);
}
