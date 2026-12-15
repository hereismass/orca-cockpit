import { type ReactNode, useEffect, useMemo, useState } from 'react';
import type { BoardRepository } from '../../src/ticket-tie-rule';
import { inBrowser, useStore } from './bridge';
import { ActionLine } from './components/ActionLine';
import { AddTicket, useTicketAdds } from './components/AddTicket';
import { Agenda } from './components/Agenda';
import { Bots } from './components/Bots';
import { Alerts, Header, Paused } from './components/Header';
import { type ReviewActions, ToReview } from './components/Lists';
import { Mail } from './components/Mail';
import { MessageBox } from './components/MessageBox';
import { MyWork } from './components/MyWork';
import { OpenInBrowser } from './components/OpenInBrowser';
import { PersonalTasks } from './components/PersonalTasks';
import { ReadyForDev } from './components/ReadyForDev';
import { StartWork, type TicketAction } from './components/StartWork';
import { useTicketMoves } from './components/TicketMove';
import { useWorkspaceControl, type WorkspaceActions } from './components/WorkspaceControls';
import { agenda } from './model/agenda';
import { mentionsOf, toReviewView } from './model/back';
import { bots } from './model/bots';
import type { JsonItem } from './model/contract';
import { ago } from './model/format';
import { mailView } from './model/mail';
import { personalTasks } from './model/personal';
import { sharedNames } from './model/places';
import { readyForDev } from './model/ready';
import type { TaskView } from './model/tasks';
import type { AddTarget } from './model/ticket-add';
import { neverSynced, type PrView, reviewRequests, type SourceView, sources } from './model/view';
import { workLists } from './model/work';
import { releaseNotes } from './model/work-actions';

/** Ticks so that ages ("5 min ago") stay right without new data. */
function useNow(everyMs: number): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

/** What a section says when its source's last sync failed: how old what it shows is. */
function staleNote(sources: SourceView[], name: string, now: Date): string | null {
  const source = sources.find((s) => s.name === name);
  if (source?.health !== 'failed') return null;
  return source.lastSucceededAt ? `stale · ${ago(source.lastSucceededAt, now)}` : 'stale';
}

/** My work is read from GitHub, Orca and Notion: each one's last sync failing is said. */
function staleOf(parts: [string, string | null][]): string | null {
  const failed = parts.filter(([, s]) => s !== null).map(([name, s]) => `${name} ${s}`);
  return failed.length ? failed.join(', ') : null;
}

/**
 * "To review" and "My work": one set of workspace actions, so a review workspace's Clean up
 * (listed under To review) counts down like any other.
 */
export function Work({
  items,
  reviews,
  now,
  github,
  orca,
  notion = null,
  review,
  cleanup,
  boards = [],
  repositories = [],
  personal = null,
  quiet = false,
}: {
  items: JsonItem[];
  reviews: PrView[];
  now: Date;
  github: string | null;
  orca: string | null;
  /** The Notion tasks' last sync failed: how stale they are. */
  notion?: string | null;
  review: ReviewActions;
  cleanup: WorkspaceActions;
  /** The boards in the settings: Add ticket's. */
  boards?: string[];
  /** The boards with a repository in the settings: which one Add ticket offers on a row. */
  repositories?: BoardRepository[];
  /** Personal tasks, drawn after Ready for dev. */
  personal?: ReactNode;
  /** Every source's last sync succeeded, and the Agenda, Mail and Personal tasks are empty. */
  quiet?: boolean;
}) {
  const ctl = useWorkspaceControl(cleanup, now, items);
  const moves = useTicketMoves(ctl.canAct, now);
  const adds = useTicketAdds(ctl.canAct, now);
  const [adding, setAdding] = useState<{ target: AddTarget; opener: HTMLElement } | null>(null);
  const add = {
    repositories,
    adds,
    button: (target: AddTarget) => (
      <button
        type="button"
        className="link row-action"
        disabled={!ctl.canAct}
        onClick={(e) => setAdding({ target, opener: e.currentTarget })}
      >
        Add ticket
      </button>
    ),
  };
  // No ticket: New work.
  const [modal, setModal] = useState<{ ticket: TaskView | null; opener: HTMLElement } | null>(null);
  const ticketAction: TicketAction = (ticket, allowStart = false) =>
    ticket.workAction &&
    (allowStart || ticket.workAction !== 'Start work') && (
      <button
        id={`start-work-${ticket.id}`}
        type="button"
        className="link"
        disabled={!ctl.canAct}
        onClick={(e) => setModal({ ticket, opener: e.currentTarget })}
      >
        {ticket.workAction}
        <span className="visually-hidden">: {ticket.taskId ?? ticket.title}</span>
      </button>
    );
  const { reviewing, tasks, work } = useMemo(() => workLists(reviews, items), [reviews, items]);
  // The unread mentions: on a listed pull request's row, else To review's Mentions group.
  const { toReview, mentions } = useMemo(() => {
    const all = mentionsOf(items);
    const keys = new Set(
      [...work.rows, ...work.hidden].flatMap((r) =>
        r.parts.flatMap((p) => (p.pr ? [p.pr.key] : [])),
      ),
    );
    return {
      toReview: toReviewView(reviews, all, keys),
      mentions: new Map(all.filter((m) => keys.has(m.key)).map((m) => [m.key, m])),
    };
  }, [items, reviews, work]);
  const ready = useMemo(() => readyForDev(items), [items]);
  // Two listed repositories with one short name: their pull requests are named with the owner.
  const shared = useMemo(
    () =>
      sharedNames([
        ...reviews.map((p) => p.repo),
        ...[...work.rows, ...work.hidden].flatMap((r) =>
          r.parts.flatMap((p) => [
            ...(p.pr ? [p.pr.repo] : []),
            ...p.workspaces.flatMap((w) => (w.pr?.repo ? [w.pr.repo] : [])),
          ]),
        ),
      ]),
    [reviews, work],
  );
  // So that a new install with nothing to show reads as working, not as broken.
  const nothing =
    quiet &&
    reviews.length === 0 &&
    toReview.mentions.length === 0 &&
    work.rows.length === 0 &&
    ready.length === 0;
  return (
    <div className="cols">
      <ToReview
        prs={reviews}
        view={toReview}
        reviews={reviewing}
        workspaces={work.inReview}
        projects={work.projects}
        tasks={tasks}
        ticketAction={ticketAction}
        ctl={ctl}
        now={now}
        stale={github}
        actions={review}
        shared={shared}
      />
      <MyWork
        nothing={nothing}
        newWork={
          <button
            id="new-work"
            type="button"
            className="btn section-action"
            aria-disabled={!ctl.canAct}
            onClick={(e) => {
              if (ctl.canAct) setModal({ ticket: null, opener: e.currentTarget });
            }}
          >
            New work
          </button>
        }
        ticketAction={ticketAction}
        moves={moves}
        add={add}
        view={work}
        now={now}
        stale={staleOf([
          ['GitHub', github],
          ['Orca', orca],
          ['Notion', notion],
        ])}
        ctl={ctl}
        shared={shared}
        mentions={mentions}
      />
      <ReadyForDev boards={ready} stale={notion} ticketAction={ticketAction} />
      {personal}
      {modal && <StartWork {...modal} close={() => setModal(null)} />}
      {adding && (
        <AddTicket
          {...adding}
          items={items}
          boards={boards}
          send={adds.send}
          close={() => setAdding(null)}
        />
      )}
    </div>
  );
}

export function App() {
  const store = useStore();
  const now = useNow(30_000);
  const items = store.show?.items ?? [];
  const collectors = store.status?.collectors ?? [];
  // Without calendars (or mail accounts, or task databases) in the settings, that source is not
  // shown at all.
  const srcs = useMemo(
    () =>
      sources(collectors).filter(
        (s) =>
          (store.agenda || s.name !== 'google-calendar') &&
          (store.mail || s.name !== 'gmail') &&
          (store.tasks || s.name !== 'notion-tasks') &&
          (store.todoist || s.name !== 'todoist-tasks'),
      ),
    [collectors, store.agenda, store.mail, store.tasks, store.todoist],
  );
  const firstSync = collectors.find((c) => c.name === 'github-prs')?.firstSyncedAt ?? null;
  const reviews = useMemo(() => reviewRequests(items, firstSync), [items, firstSync]);
  // `now` ticks every 30 seconds, so an ended event leaves the list, and the list turns to the
  // new day, soon after.
  const events = useMemo(() => agenda(items, now), [items, now]);
  const mail = useMemo(() => mailView(items), [items]);
  const personal = useMemo(
    () => personalTasks(items, now, store.sortLabels),
    [items, now, store.sortLabels],
  );
  const botList = useMemo(() => bots(items, now), [items, now]);
  const releases = useMemo(
    () =>
      releaseNotes(
        store.actions,
        items,
        collectors.find((c) => c.name === 'github-prs'),
      ),
    [store.actions, items, collectors],
  );
  const gmail = staleNote(srcs, 'gmail', now);
  const calendar = staleNote(srcs, 'google-calendar', now);
  const github = staleNote(srcs, 'github-prs', now);
  const orca = staleNote(srcs, 'orca-workspaces', now);
  const notion = staleNote(srcs, 'notion-tasks', now);
  const todoist = staleNote(srcs, 'todoist-tasks', now);

  let body: ReactNode;
  if (!store.status || !store.show) {
    body = (
      <p className="empty center">
        {store.connection === 'lost' ? 'Could not load the store.' : 'Loading…'}
      </p>
    );
  } else if (neverSynced(collectors) && items.length === 0) {
    body = (
      <section className="panel center" aria-labelledby="empty">
        <h2 id="empty">Nothing synced yet</h2>
        <p>
          This store has never been synced.{' '}
          {store.syncing
            ? 'The first sync is running; this panel fills in when it ends.'
            : 'Press Refresh to read GitHub and Orca.'}
        </p>
      </section>
    );
  } else {
    body = (
      <>
        {/* Side by side on a wide panel (`.pair`). */}
        <div className="pair">
          {store.agenda && <Agenda rows={events} stale={calendar} marks={store.marks} />}
          {store.mail && (
            <Mail
              view={mail}
              stale={gmail}
              ready={store.connection === 'live'}
              open={store.openMail}
              toTodoist={store.mailToTodoist}
              bot={store.todoistConnected ? (store.bot?.name ?? null) : null}
              marks={store.marks}
              now={now}
            />
          )}
        </div>
        <Work
          items={items}
          reviews={reviews}
          now={now}
          github={github}
          orca={orca}
          notion={notion}
          review={store.review}
          cleanup={store.cleanup}
          boards={store.boards}
          repositories={store.repositories}
          quiet={
            srcs.every((s) => s.health === 'ok') &&
            events.length === 0 &&
            mail.rows.length === 0 &&
            personal.length === 0
          }
          personal={
            store.todoist && (
              <PersonalTasks
                projects={personal}
                stale={todoist}
                ready={store.connection === 'live'}
                chatBot={store.taskChat}
                now={now}
              />
            )
          }
        />
      </>
    );
  }

  return (
    <div className="frame">
      <Header
        now={now}
        sources={srcs}
        syncEveryMs={store.syncEveryMs}
        syncing={store.syncing}
        pausedSince={store.pausedSince}
        connection={store.connection}
        onRefresh={store.refresh}
        onPause={store.setPaused}
      />
      <ActionLine
        actions={store.actions}
        releases={releases}
        ready={store.connection === 'live' && store.settingsError === null}
        now={now}
        run={store.runAction}
      />
      <Bots bots={botList} />
      <Paused now={now} pausedSince={store.pausedSince} />
      <Alerts
        now={now}
        sources={srcs}
        connection={store.connection}
        loadedAt={store.loadedAt}
        loadError={store.loadError}
        loadRefused={store.loadRefused}
        settingsError={store.settingsError}
        settingsWarnings={store.settingsWarnings}
        refreshError={store.refreshError}
        browserError={store.browser?.error ?? null}
      />
      <main className="body">
        {body}
        {store.bot && (
          <MessageBox
            messages={store.messages}
            botName={store.bot.name}
            maxLength={store.bot.maxLength}
            ready={store.connection === 'live' && store.settingsError === null}
            wakeEvent={store.wakeEvent}
            now={now}
            send={store.send}
          />
        )}
      </main>
      {store.browser && !store.browser.error && !inBrowser && (
        <OpenInBrowser ready={store.connection === 'live'} />
      )}
    </div>
  );
}
