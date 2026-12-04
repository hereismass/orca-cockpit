// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { answered, ask } from '../../plugin/panel/bridge';
import { Bots } from '../../plugin/panel/components/Bots';
import { bots } from '../../plugin/panel/model/bots';
import { type RowCleanup, rowCleanup } from '../../plugin/panel/model/cleanup';
import type { Removal } from '../../plugin/panel/model/contract';
import { UNDO_MS, UndoQueue } from '../../plugin/panel/undo';
import { OneRow } from './control';
import { NOW, pr, task, workspace } from './items';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('the 5-second undo', () => {
  let sent: [string, boolean][];
  let changes: number;
  let q: UndoQueue;
  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    changes = 0;
    q = new UndoQueue(
      (id, force) => sent.push([id, force]),
      () => changes++,
    );
  });
  afterEach(() => vi.useRealTimers());

  it('sends nothing before the 5 seconds pass, then exactly once', () => {
    expect(UNDO_MS).toBe(5_000);
    q.schedule('a', false);
    expect(q.secondsLeft('a')).toBe(5);
    vi.advanceTimersByTime(4_999);
    expect(sent).toEqual([]);
    expect(q.secondsLeft('a')).toBe(1);
    vi.advanceTimersByTime(1);
    expect(sent).toEqual([['a', false]]);
    expect(q.get('a')).toBeUndefined();
    vi.advanceTimersByTime(60_000);
    expect(sent).toEqual([['a', false]]);
  });

  it('sends nothing after Undo', () => {
    q.schedule('a', false);
    vi.advanceTimersByTime(3_000);
    q.undo('a');
    expect(q.get('a')).toBeUndefined();
    vi.advanceTimersByTime(60_000);
    expect(sent).toEqual([]);
  });

  it('sends nothing when the page goes away (closed, reloaded)', () => {
    q.schedule('a', false);
    q.schedule('b', true);
    vi.advanceTimersByTime(4_000);
    q.dispose();
    expect(q.size).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(sent).toEqual([]);
  });

  it('keeps nothing in the browser’s storage: a reload starts with no countdown', () => {
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    q.schedule('a', false);
    expect(storage).not.toHaveBeenCalled();
    // A new page (a reload) has its own queue, with nothing in it.
    const after = new UndoQueue(
      () => undefined,
      () => undefined,
    );
    expect(after.get('a')).toBeUndefined();
  });

  it('counts each row on its own, and passes Remove anyway’s --force through', () => {
    q.schedule('a', false);
    vi.advanceTimersByTime(2_000);
    q.schedule('b', true);
    vi.advanceTimersByTime(3_000);
    expect(sent).toEqual([['a', false]]);
    q.undo('a'); // already sent: nothing to undo
    vi.advanceTimersByTime(2_000);
    expect(sent).toEqual([
      ['a', false],
      ['b', true],
    ]);
    expect(changes).toBeGreaterThan(0);
  });

  it('starts again when a row is clicked again while counting', () => {
    q.schedule('a', false);
    vi.advanceTimersByTime(4_000);
    q.schedule('a', true);
    vi.advanceTimersByTime(4_000);
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(1_000);
    expect(sent).toEqual([['a', true]]);
  });
});

// `Storage` exists in a browser; in Node give the spy something to watch.
if (typeof globalThis.Storage === 'undefined') {
  (globalThis as { Storage?: unknown }).Storage = class {
    setItem() {}
  };
}

const removal = (over: Partial<Removal>): Removal => ({
  workspaceId: 'w',
  title: 'w',
  state: 'removing',
  forced: false,
  canForce: false,
  message: null,
  at: NOW.toISOString(),
  ...over,
});

function row(cleanup: RowCleanup, canAct = true, title = 'zoom-shortcuts') {
  return renderToStaticMarkup(
    <OneRow items={[workspace(title)]} cleanup={cleanup} canAct={canAct} />,
  );
}
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('the row', () => {
  it('offers only what the state allows: Remove anyway only after git refused for changes (M1), Show not while removing', () => {
    const failed = (message: string, canForce: boolean, forced = false): RowCleanup => ({
      kind: 'failed',
      message,
      forced,
      canForce,
      at: NOW.toISOString(),
    });
    const refusal =
      "fatal: 'zoom-shortcuts' contains modified or untracked files, use --force to delete it";
    const cases: [string, RowCleanup, string[], string[]][] = [
      ['ready', { kind: 'ready' }, ['Clean up', 'Show'], ['Remove anyway', 'Undo']],
      ['counting', { kind: 'counting', seconds: 4, force: false }, ['Undo'], ['Clean up', 'Show']],
      ['removing', { kind: 'removing', force: false }, [], ['Clean up', 'Undo', 'Show']],
      [
        'perhaps gone',
        { kind: 'unsure', message: 'Orca may still be removing it' },
        [],
        ['Show', 'Remove anyway'],
      ],
      [
        'refused by git for changes',
        failed(refusal, true),
        ['Remove anyway', 'Show'],
        ['Clean up zoom'],
      ],
      ...[
        'Orca is not running',
        'could not read it again, so nothing was asked of Orca: Orca is not running',
        'it is not the same workspace any more',
        'it is on another branch now than the page showed: nothing was asked of Orca',
      ].map((m): [string, RowCleanup, string[], string[]] => [
        m,
        failed(m, false),
        ['Clean up', 'Show'],
        ['Remove anyway'],
      ]),
      // A forced removal that failed is not refused by git: Clean up again too.
      [
        'a forced removal that failed',
        failed('Orca is not running', false, true),
        ['Clean up'],
        ['Remove anyway'],
      ],
    ];
    for (const [why, cleanup, offered, notOffered] of cases) {
      const t = text(row(cleanup));
      for (const action of offered) expect(t, `${why}: ${action}`).toContain(`${action} `);
      for (const action of notOffered) expect(t, `${why}: ${action}`).not.toContain(action);
    }
    expect(text(row(failed(refusal, true)))).toContain(refusal.replace(/'/g, '&#x27;'));
  });

  it('has no Clean up on the main checkout, listed or not, a bot’s home or a folder that is not git', () => {
    const items = {
      main: workspace('main', { isMain: true }),
      listed: workspace('listed', {
        isMain: true,
        agents: [{ agentType: 'claude', state: 'working', activityStatus: 'working' }],
      }),
      home: workspace('home', {
        bot: 'HelperBot',
        botHome: true,
        workspaceKind: 'folder-workspace',
      }),
      notes: workspace('notes', { workspaceKind: 'folder-workspace' }),
    };
    // The row's state comes from the same rule as in the panel.
    const html = (name: keyof typeof items) =>
      renderToStaticMarkup(<OneRow items={[items[name]]} />);
    // The main checkout can still be shown; a folder that is not git, Orca cannot open.
    expect(text(html('main'))).toContain('Show main');
    expect(text(html('main'))).not.toContain('Clean up');
    expect(text(html('listed'))).toContain('Show listed');
    expect(text(html('listed'))).not.toContain('Clean up');
    // A bot's home is only its chip on the Bots line.
    expect(renderToStaticMarkup(<Bots bots={bots([items.home], NOW)} />)).not.toContain('<button');
    expect(html('notes')).not.toContain('<button');
  });

  it('in a row of several parts, acts on the workspace it sits next to, never on a listed main checkout', () => {
    const repo = 'acme/widgets';
    const agent = [{ agentType: 'claude', state: 'done', activityStatus: 'done' }];
    const gh = (n: number, state = 'open') => ({
      repo,
      number: n,
      url: `https://github.com/${repo}/pull/${n}`,
      state,
    });
    const items = [
      task('One', [`${repo}#1`, `${repo}#2`]),
      task('Two', [`${repo}#1`]),
      pr('pr_waiting', repo, 1, {}, { headRef: 'feature/one' }),
      // A main checkout with an agent, on the pull request's branch: in the group, no Clean up.
      workspace('main', {
        isMain: true,
        branch: 'feature/one',
        agents: agent,
        linkedPr: { number: 1, url: `https://github.com/${repo}/pull/1` },
      }),
      workspace('first', { pr: gh(1) }),
      workspace('second', { pr: gh(1) }),
      workspace('merged', { pr: gh(2, 'merged') }),
    ];
    const asked: string[] = [];
    // Every workspace git refused: Remove anyway wherever the rule allows it.
    const refused = {
      state: 'failed',
      forced: false,
      canForce: true,
      message: 'refused',
      at: NOW.toISOString(),
    } as const;
    const el = document.createElement('div');
    act(() =>
      createRoot(el).render(
        <OneRow
          items={items}
          cleanupOf={(w) => rowCleanup(w.noCleanUp === null, null, refused, NOW)}
          cleanUp={(w, force) => asked.push(`${w.title}${force ? ' --force' : ''}`)}
        />,
      ),
    );
    const buttons = [...el.querySelectorAll('button')].filter((b) =>
      /^(Clean up|Remove anyway)/.test(b.textContent ?? ''),
    );
    for (const b of buttons) act(() => b.click());
    // Each button names the workspace it acts on, and acts on that one alone.
    expect(buttons.map((b) => b.textContent)).toEqual(
      asked.map((a) => `Remove anyway ${a.replace(' --force', '')}`),
    );
    expect([...asked].sort()).toEqual(['first --force', 'merged --force', 'second --force']);
  });
});

describe('the request the panel sends', () => {
  afterEach(() => {
    delete (globalThis as { orca?: unknown }).orca;
  });

  it('sends only the workspace’s id, whether to force and the branch it showed, to its own worker', async () => {
    const calls: { name: string; input: unknown }[] = [];
    (globalThis as { orca?: unknown }).orca = {
      plugin: {
        request: async (name: string, input: unknown) => {
          calls.push({ name, input });
          // The worker takes it on, then posts the answer.
          setTimeout(() => answered({ ticket: 't1', body: { ok: true, removal: removal({}) } }), 5);
          return { pending: 't1' };
        },
      },
    };
    const r = await ask('cleanup.remove', {
      id: 'orca-workspaces:workspace:w:0123456789abcdef',
      force: false,
      branch: 'feature/a',
    });
    expect(r.ok).toBe(true);
    expect(calls).toEqual([
      {
        name: 'cleanup.remove',
        input: {
          id: 'orca-workspaces:workspace:w:0123456789abcdef',
          force: false,
          branch: 'feature/a',
        },
      },
    ]);
  });
});
