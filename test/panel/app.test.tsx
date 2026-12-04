import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Store } from '../../plugin/panel/bridge';
import type { CollectorStatus, JsonItem } from '../../plugin/panel/model/contract';
import { pr } from './items';

/**
 * The whole panel with the worker's answer replaced (`useStore` is mocked): whether the Agenda,
 * and the Calendar source, are there follows the settings (`session.agenda`). Invented data.
 */

let store: Store;
vi.mock('../../plugin/panel/bridge', () => ({ useStore: () => store }));
const { App } = await import('../../plugin/panel/App');

const today = (() => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
})();

const collector = (name: string): CollectorStatus => ({
  name,
  kinds: [],
  status: 'ok',
  inProgress: false,
  lastSucceededAt: new Date().toISOString(),
  ageSeconds: 0,
  dataAsOf: null,
  lastError: null,
  lastErrorAt: null,
  warnings: [],
  items: {},
});

const event: JsonItem = {
  id: 'google-calendar:event:work@example.com:calendar:x:event:standup',
  source: 'google-calendar',
  kind: 'event',
  title: 'Atlas standup',
  url: null,
  state: 'confirmed',
  createdAt: null,
  updatedAt: null,
  firstSeenAt: new Date().toISOString(),
  fetchedAt: new Date().toISOString(),
  changedAt: new Date().toISOString(),
  goneAt: null,
  data: { kind: 'work', day: today, allDay: true, start: today, end: today, joinUrl: null },
};

const mail: JsonItem = {
  ...event,
  id: 'gmail:mail:me@example.com:19a0000000000001',
  source: 'gmail',
  kind: 'mail',
  title: 'Your parcel is on its way',
  state: 'unread',
  updatedAt: new Date().toISOString(),
  data: {
    account: 'me@example.com',
    kind: 'personal',
    from: 'Parcels',
    threadId: '19a0000000000001',
  },
};

const REVIEW = pr('pr_to_review', 'acme/widgets', 101, { title: 'Zoom the map' });
const MINE = pr('pr_waiting', 'acme/widgets', 10, { title: 'Cache tile lookups' });

function storeWith(
  agenda: boolean,
  withMail = false,
  items: JsonItem[] = [event, mail, REVIEW, MINE],
  over: Partial<Store> = {},
): Store {
  const noop = async () => ({
    ok: false,
    reason: 'unreachable',
    error: '',
    code: null,
    body: null,
  });
  return {
    show: { version: 3, ok: true, generatedAt: '', kind: 'all', items },
    status: {
      version: 3,
      ok: true,
      generatedAt: '',
      collectors: ['github-prs', 'orca-workspaces', 'google-calendar', 'gmail'].map(collector),
    },
    loadedAt: new Date(),
    connection: 'live',
    loadError: null,
    loadRefused: false,
    syncing: false,
    syncEveryMs: {},
    pausedSince: null,
    setPaused: () => undefined,
    refreshError: null,
    refresh: () => undefined,
    messages: [],
    agenda,
    mail: withMail,
    openMail: noop,
    bot: { name: 'Helper', maxLength: 4000 },
    wakeEvent: null,
    settingsError: null,
    send: async () => ({ ok: false, reason: 'unreachable', error: '' }),
    cleanup: {
      ready: true,
      removals: [],
      remove: noop,
      show: noop,
      envs: { envs: {}, error: null },
      openEnv: noop,
    },
    actions: [],
    sortLabels: [],
    runAction: noop,
    review: {
      ready: true,
      start: noop,
      show: noop,
      prompt: noop,
      copy: async () => true,
    },
    ...over,
  } as unknown as Store;
}

describe('the panel', () => {
  beforeEach(() => {
    store = storeWith(false);
  });

  it('still says a source failed when the section it feeds is not shown', () => {
    const failed = (name: string, lastSucceededAt: string | null): CollectorStatus => ({
      ...collector(name),
      status: 'error',
      lastSucceededAt,
      lastError: 'Orca did not answer',
      lastErrorAt: new Date().toISOString(),
    });
    store = storeWith(true, true, []);
    store = {
      ...store,
      status: {
        version: 3,
        ok: true,
        generatedAt: '',
        collectors: [
          collector('github-prs'),
          collector('orca-workspaces'),
          failed('google-calendar', null),
          failed('gmail', new Date(Date.now() - 3_600_000).toISOString()),
        ],
      },
    } as Store;
    const html = renderToStaticMarkup(<App />);
    expect(html).not.toContain('id="agenda"');
    expect(html).not.toContain('id="mail"');
    // Red in the header, and a failed line for each in the problems under it, naming its source.
    expect(html).toMatch(/class="source is-failed[^"]*" title="Calendar/);
    const problems = html.match(/<section[^>]*role="status"[^>]*>([\s\S]*?)<\/section>/)?.[1];
    const failedLines = [...(problems ?? '').matchAll(/<li class="is-bad">([^<]*)<\/li>/g)];
    const named = failedLines.map((m) => /Calendar|Mail/.exec(m[1] ?? '')?.[0]);
    expect(named.sort()).toEqual(['Calendar', 'Mail']);
  });
});
