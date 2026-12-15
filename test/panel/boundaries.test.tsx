// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  answered,
  dismissMention,
  mailToTodoist,
  openEnv,
  openLink,
  openMail,
  showWorkspace,
} from '../../plugin/panel/bridge';
import { Agenda } from '../../plugin/panel/components/Agenda';
import { PrLink } from '../../plugin/panel/components/bits';
import { Mail } from '../../plugin/panel/components/Mail';
import { MessageList } from '../../plugin/panel/components/MessageBox';
import { linkClicked } from '../../plugin/panel/links';
import { agenda } from '../../plugin/panel/model/agenda';
import type { JsonItem, JsonMessage } from '../../plugin/panel/model/contract';
import { mailView } from '../../plugin/panel/model/mail';
import { recentMessages } from '../../plugin/panel/model/messages';

/**
 * The panel's safety boundaries, not its looks (the owner is the test for those): other people's
 * text shown as text only, which links are links and where they open, and what a click sends to
 * the worker. Every sender, title and id is invented.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = new Date('2026-11-27T15:00:00.000Z');
const item = (kind: string, title: string, data: Record<string, unknown>): JsonItem => ({
  id: `x:${kind}:${title}`,
  source: kind === 'mail' ? 'gmail' : 'google-calendar',
  kind,
  title,
  url: null,
  state: kind === 'mail' ? 'unread' : 'confirmed',
  createdAt: null,
  updatedAt: NOW.toISOString(),
  firstSeenAt: NOW.toISOString(),
  fetchedAt: NOW.toISOString(),
  changedAt: NOW.toISOString(),
  goneAt: null,
  data,
});
const mail = (subject: string, data: Record<string, unknown> = {}) =>
  item('mail', subject, {
    account: 'work@example.com',
    kind: 'work',
    from: 'Sam Lee',
    snippet: 'A line',
    threadId: '19a0000000000001',
    ...data,
  });
const message = (over: Partial<JsonMessage>): JsonMessage => ({
  id: 1,
  text: 'Book a table',
  via: 'page',
  createdAt: NOW.toISOString(),
  state: 'waiting',
  takenBy: null,
  takenAt: null,
  attempts: 0,
  finishedAt: null,
  result: null,
  error: null,
  ...over,
});
const never = async () => ({ ok: true, body: {} }) as never;
const NO_MARKUP = /<(img|script|iframe|a|b)[\s>]/;

describe('other people’s text', () => {
  it('is shown as text, never as markup: mail, events and messages', () => {
    const evil = '<img src=x onerror=alert(1)>';
    const pages = [
      renderToStaticMarkup(
        <Mail
          view={mailView([
            mail(evil, { from: '<script>alert(2)</script>', snippet: '<iframe src=x></iframe>' }),
          ])}
          stale={null}
          ready
          open={never}
          toTodoist={never}
          bot="Helper"
          marks
          now={new Date()}
        />,
      ),
      renderToStaticMarkup(
        <Agenda
          rows={agenda(
            [
              item('event', evil, {
                kind: 'work',
                day: '2026-11-27',
                allDay: false,
                start: '2026-11-27T11:00:00-05:00',
                end: '2026-11-27T12:00:00-05:00',
                joinUrl: 'javascript:alert(1)',
              }),
            ],
            NOW,
          )}
          stale={null}
          marks
        />,
      ),
      renderToStaticMarkup(
        <MessageList
          botName="<b>Bot</b>"
          views={recentMessages(
            [
              message({ text: evil }),
              message({ id: 2, state: 'done', result: '<a href="javascript:alert(3)">x</a>' }),
            ],
            '<b>Bot</b>',
            NOW,
          )}
        />,
      ),
    ];
    for (const html of pages) {
      expect(html).not.toMatch(NO_MARKUP);
      expect(html).not.toMatch(/href="javascript/);
      expect(html).toContain('&lt;');
    }
  });
});

describe('links', () => {
  it('link only to https://github.com/, in a new tab without a referrer; anything else is text', () => {
    expect(
      renderToStaticMarkup(<PrLink url="https://github.com/acme/widgets/pull/5">#5</PrLink>),
    ).toBe(
      '<a class="ref" href="https://github.com/acme/widgets/pull/5" target="_blank" rel="noopener noreferrer">#5</a>',
    );
    for (const url of [
      'https://evil.example/acme/widgets/pull/5',
      'http://github.com/acme/widgets/pull/5',
      'https://github.com.evil.example/x',
      'https://user@github.com/x',
      'javascript:alert(1)',
      '/relative/path',
      null,
    ]) {
      expect(renderToStaticMarkup(<PrLink url={url}>#5</PrLink>), String(url)).toBe(
        '<span class="ref">#5</span>',
      );
    }
  });

  it('send a pull request to the worker for Orca’s browser, else the default browser (on the browser page, that browser); a Join to the default browser; nothing else', async () => {
    const pr = 'https://github.com/acme/widgets/pull/412';
    const join = 'https://acme.zoom.us/j/1';
    // null: the browser page, where a pull request opens in that browser, not on Orca's screen.
    const cases: [string, boolean | null, { github: string[]; external: string[] }][] = [
      [pr, true, { github: [pr], external: [] }],
      [pr, false, { github: [pr], external: [pr] }],
      [join, true, { github: [], external: [join] }],
      ['javascript:alert(1)', true, { github: [], external: [] }],
      [pr, null, { github: [], external: [pr] }],
      ['javascript:alert(1)', null, { github: [], external: [] }],
    ];
    for (const [href, workerOpens, want] of cases) {
      const a = document.createElement('a');
      a.href = href;
      document.body.append(a);
      const opened = { github: [] as string[], external: [] as string[] };
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'target', { value: a });
      linkClicked(event, {
        github:
          workerOpens === null
            ? null
            : async (url) => {
                opened.github.push(url);
                return { ok: workerOpens };
              },
        external: async (url) => {
          opened.external.push(url);
        },
      });
      a.remove();
      await new Promise((r) => setTimeout(r, 0));
      expect(event.defaultPrevented, href).toBe(true);
      expect(opened, `${href} ${workerOpens}`).toEqual(want);
    }
  });
});

describe('what a click sends the worker', () => {
  afterEach(() => {
    delete (globalThis as { orca?: unknown }).orca;
  });

  it('is a row’s id alone (a mail, a workspace to show, with a local server’s port) or the link, through the panel’s own worker', async () => {
    const calls: { name: string; input: unknown }[] = [];
    (globalThis as { orca?: unknown }).orca = {
      plugin: {
        request: async (name: string, input: unknown) => {
          calls.push({ name, input });
          const ticket = `t${calls.length}`;
          setTimeout(() => answered({ ticket, body: { ok: true } }), 5);
          return { pending: ticket };
        },
      },
    };
    const id = 'gmail:mail:work@example.com:19a0000000000001';
    const ws = 'orca-workspaces:workspace:w:0123456789abcdef';
    const url = 'https://github.com/acme/widgets/pull/412';
    await openMail(id);
    await mailToTodoist(id);
    await openLink(url);
    await showWorkspace(ws);
    await openEnv(ws, 6006);
    await dismissMention('github-prs:mention:9001');
    expect(calls).toEqual([
      { name: 'mail.open', input: { id } },
      { name: 'mail.todoist', input: { id } },
      { name: 'link.open', input: { url } },
      { name: 'workspace.show', input: { id: ws } },
      { name: 'envs.open', input: { id: ws, port: 6006 } },
      { name: 'mention.dismiss', input: { id: 'github-prs:mention:9001' } },
    ]);
  });

  it('opens a mail row, and sends it to Todoist, by its id alone', async () => {
    const box = document.createElement('div');
    const root = createRoot(box);
    const asked: string[][] = [];
    const view = mailView([mail('Budget review')]);
    act(() =>
      root.render(
        <Mail
          view={view}
          stale={null}
          ready
          open={async (...x) => {
            asked.push(['open', ...x]);
            return { ok: true, body: { version: 3, ok: true, opened: 'tab', note: null } };
          }}
          toTodoist={async (...x) => {
            asked.push(['todoist', ...x]);
            return {
              ok: true,
              body: { version: 3, ok: true, sent: false, message: null, wake: null },
            };
          }}
          bot="Helper"
          marks={false}
          now={new Date()}
        />,
      ),
    );
    await act(async () => (box.querySelector('button.mail-open') as HTMLButtonElement).click());
    await act(async () => (box.querySelector('button.row-action') as HTMLButtonElement).click());
    const id = view.rows[0]?.id;
    expect(asked).toEqual([
      ['open', id],
      ['todoist', id],
    ]);
    act(() => root.unmount());
  });
});
