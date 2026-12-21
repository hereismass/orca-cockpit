import { Fragment, useMemo, useState } from 'react';
import { type ActionResult, doneNoteOver, NOT_ANSWERING } from '../model/actions';
import { backLine, type ToReviewView } from '../model/back';
import type { ReviewPromptText, ReviewShow, ReviewStart } from '../model/contract';
import { age } from '../model/format';
import { prName, prStates, reviewWord } from '../model/places';
import { byRepo, type RepoProjects, sameRepo } from '../model/repos';
import { copiedNote, type ReviewView, reviewMarker, startedNote } from '../model/review';
import type { TaskView } from '../model/tasks';
import type { PrView, WorkspaceView } from '../model/view';
import type { WaitingRow } from '../model/waiting';
import type { WorkRow } from '../model/work';
import { DoneNote, Section, Split } from './bits';
import { MentionRow } from './Mentions';
import { WorkRowItem, WorkspacePlace } from './MyWork';
import { Block, GroupRow, PartLine, Place, PrPlace, RepoGroupItem, TicketLine } from './Row';
import type { TicketAction } from './StartWork';
import { type WorkspaceControl, WorkspaceControls, WorkspaceNotes } from './WorkspaceControls';

export interface ReviewActions {
  /** The worker answers: the actions can work. */
  ready: boolean;
  start: (id: string) => Promise<ActionResult<ReviewStart>>;
  show: (id: string) => Promise<ActionResult<ReviewShow>>;
  /** The prompt's text, exactly as Orca is given it, for the owner to paste. */
  prompt: (id: string) => Promise<ActionResult<ReviewPromptText>>;
  /** Puts text on the clipboard; false when the browser would not. */
  copy: (text: string) => Promise<boolean>;
  /** Dismiss on a mention, kept in cockpit's store only. */
  dismiss: (id: string) => Promise<ActionResult<object>>;
}

/**
 * What a row says after one of its actions: under way, done, or why not. `at`: when an action
 * that worked was over; its note goes when dismissed or after `DONE_NOTE_MS`. A failure stays
 * until the next click.
 */
type RowNote = {
  text: string;
  tone: 'good' | 'warn' | 'bad' | null;
  busy: boolean;
  at?: Date;
};

function ReviewRow({
  p,
  review,
  workspace,
  tasks,
  ticketAction,
  ctl,
  now,
  actions,
  note,
  setNote,
  shared,
  group,
  back,
  waiting,
  more,
}: {
  p: PrView;
  review: ReviewView | undefined;
  /** The review workspace, for its Clean up: it is listed here only, not under My work. */
  workspace: WorkspaceView | undefined;
  /** The Notion tasks linked to it, a line each, as on a row of My work. */
  tasks: TaskView[];
  ticketAction: TicketAction;
  ctl: WorkspaceControl;
  now: Date;
  actions: ReviewActions;
  note: RowNote | undefined;
  setNote: (note: RowNote | undefined) => void;
  shared: Set<string>;
  /** The repository of the heading it is under: its pull request is then named by number. */
  group: string | null;
  /** In Back to you: what happened since the owner's last review or comment. */
  back?: string;
  /** In Waiting on author: the owner's verdict. */
  waiting?: WaitingRow;
  /** Further workspaces on the pull request: a line each, as on a block of My work. */
  more: WorkspaceView[];
}) {
  const canAct = actions.ready && !note?.busy;
  const start = async () => {
    setNote({ text: 'Starting a review…', tone: null, busy: true });
    const r = await actions.start(p.id);
    setNote(
      r.ok
        ? { ...startedNote(r.body), busy: false, at: new Date() }
        : { text: r.error, tone: 'bad', busy: false },
    );
  };
  const show = async () => {
    setNote({ text: 'Showing it in Orca…', tone: null, busy: true });
    const r = await actions.show(p.id);
    setNote(r.ok ? undefined : { text: r.error, tone: 'bad', busy: false });
  };
  const copy = async () => {
    setNote({ text: 'Getting the prompt…', tone: null, busy: true });
    const r = await actions.prompt(p.id);
    if (!r.ok) {
      setNote({ text: r.error, tone: 'bad', busy: false });
      return;
    }
    const copied = await actions.copy(r.body.prompt);
    const title = review?.title ?? 'its workspace';
    setNote({
      text: copiedNote(title, copied, r.body.prompt),
      tone: copied ? 'good' : 'warn',
      busy: false,
      at: new Date(),
    });
  };
  // Orca lists no agent, or did not say: Copy prompt, next to Show, to look before acting.
  const noAgent = review?.state === 'no_agent' || review?.state === 'unknown';
  const describedBy = actions.ready ? undefined : 'review-no-key';
  // The same as Show on My work (Orca switches to the workspace), asked by the pull request.
  const showInOrca = review && (
    <button
      type="button"
      className="link row-action"
      aria-disabled={!canAct}
      aria-describedby={describedBy}
      title="Show it in Orca: switch Orca to this review workspace"
      onClick={() => {
        if (canAct) void show();
      }}
    >
      Show<span className="visually-hidden"> {review.title} in Orca</span>
    </button>
  );
  const word = review ? reviewWord(review.state) : null;
  const full =
    review &&
    `Review workspace ${review.title}${review.agent ? `, ${review.agent}` : ''}: ${reviewMarker(review).label}`;
  const asked = age(p.askedAt, now);
  const from = [p.author, asked, p.requestedFrom === 'team' ? 'via team' : null, waiting?.verdict]
    .filter(Boolean)
    .join(' · ');
  const fromFull = `${p.author ? `From ${p.author}` : 'Author not known'}${
    asked ? `, ${asked} ${p.askedKnown ? 'since the request was first seen' : 'since opened'}` : ''
  }${p.requestedFrom === 'team' ? ', asked through a team' : ''}${waiting?.verdict ? `, ${waiting.verdict}` : ''}`;
  return (
    <GroupRow
      tickets={
        tasks.length > 0 &&
        tasks.map((t) => <TicketLine key={t.id} t={t} actions={ticketAction(t)} />)
      }
    >
      <Block
        draft={p.isDraft}
        title={p.title}
        actions={
          <>
            {noAgent && review && (
              // Not in the warning colour: it is an offer, for after a look in Orca.
              <button
                type="button"
                className="link row-action"
                aria-disabled={!canAct}
                aria-describedby={describedBy}
                title={`${full}. Put the review prompt, with its link, on the clipboard: for an agent you start yourself, once Show has let you check that none runs there`}
                onClick={() => {
                  if (canAct) void copy();
                }}
              >
                Copy prompt
                <span className="visually-hidden">
                  {' '}
                  for {review.title} ({full})
                </span>
              </button>
            )}
            {review && !workspace && showInOrca}
            {review && workspace && (
              // Its Clean up is here: the workspace is not listed under My work while this row is.
              <WorkspaceControls
                w={workspace}
                now={now}
                ctl={ctl}
                offerShow={false}
                ownShow={showInOrca}
                describedBy="review-no-key"
              />
            )}
            {!review && (
              <button
                type="button"
                className="link row-action"
                aria-disabled={!canAct}
                aria-describedby={describedBy}
                title="Open a workspace on this branch in Orca and start the agent there to review it"
                onClick={() => {
                  if (canAct) void start();
                }}
              >
                Start review<span className="visually-hidden"> of {p.ref}</span>
              </button>
            )}
          </>
        }
      >
        {back && <p className="back-line">{back}</p>}
        <PartLine
          left={
            // The review workspace's state where a workspace's goes, then who it is from.
            <Place kind="ws" name="From" full={full ? `${full}. ${fromFull}` : fromFull}>
              {review && word && (
                <>
                  <span className={`review-state${word.tone ? ` ${word.tone}` : ''}`}>
                    <span aria-hidden="true">{word.word}</span>
                    {/* With Copy prompt, the button says it in full to a screen reader: not twice. */}
                    {!noAgent && <span className="visually-hidden">{full}</span>}
                  </span>
                  {' · '}
                </>
              )}
              <span className="from">from {from || 'someone'}</span>
            </Place>
          }
          right={
            <PrPlace
              url={p.url}
              name={prName(sameRepo(p.repo, group) ? null : p.repo, p.number, shared)}
              fullName={p.ref}
              states={prStates(p)}
            />
          }
        />
        {workspace && <WorkspaceNotes w={workspace} now={now} ctl={ctl} offerShow={false} />}
        {more.map((w) => (
          <Fragment key={w.id}>
            <PartLine
              left={<WorkspacePlace w={w} named now={now} />}
              actions={
                <WorkspaceControls
                  w={w}
                  now={now}
                  ctl={ctl}
                  offerShow
                  describedBy="review-no-key"
                />
              }
            />
            <WorkspaceNotes w={w} now={now} ctl={ctl} offerShow name />
          </Fragment>
        ))}
        {note?.at
          ? !doneNoteOver(note.at, now) &&
            note.tone !== 'bad' && (
              <DoneNote text={note.text} tone={note.tone} dismiss={() => setNote(undefined)} />
            )
          : note && (
              <p className={`compose-note${note.tone ? ` ${note.tone}` : ''}`} role="status">
                {note.text}
              </p>
            )}
      </Block>
    </GroupRow>
  );
}

/** Past this many rows, To review lists the rest only on demand, so My work stays in sight. */
const TO_REVIEW_SHOWN = 5;

/**
 * The pull requests waiting for the owner's review: first those back to them, then the mentions
 * of them on nothing listed, both in full, then the others by repository, and last, folded, those
 * waiting on their author. Not shown at all when there are none.
 */
export function ToReview({
  prs,
  view,
  waiting,
  theirs,
  further,
  reviews,
  workspaces,
  projects,
  tasks = new Map(),
  ticketAction,
  ctl,
  now,
  stale,
  actions,
  shared = new Set(),
}: {
  prs: PrView[];
  /** `prs` in Back to you and the rest, and the Mentions group (`toReviewView`). */
  view: ToReviewView;
  /** Waiting on author (`workLists`): not counted, folded until opened. */
  waiting: WaitingRow[];
  /** Then rows of workspaces on other people's pull requests alone, as My work draws them. */
  theirs: WorkRow[];
  /** Further workspaces on a row's pull request, by its id (`workLists`'s `more`). */
  further: Map<string, WorkspaceView[]>;
  reviews: Map<string, ReviewView>;
  /** Each review workspace, by its pull request's id (`MyWorkView.inReview`). */
  workspaces: Map<string, WorkspaceView>;
  /** Each repository's Orca project, which names its heading (`MyWorkView.projects`). */
  projects: RepoProjects;
  /** The Notion tasks on each row, by its pull request's id (`reviewTasks`). */
  tasks?: Map<string, TaskView[]>;
  ticketAction: TicketAction;
  ctl: WorkspaceControl;
  now: Date;
  stale: string | null;
  actions: ReviewActions;
  /** The short names two listed repositories share (`sharedNames`). */
  shared?: Set<string>;
}) {
  const [notes, setNotes] = useState<Record<string, RowNote | undefined>>({});
  const [showAll, setShowAll] = useState(false);
  const [showWaiting, setShowWaiting] = useState(false);
  const groups = useMemo(() => byRepo(view.rest, (p) => p.repo, projects), [view.rest, projects]);
  const folded = waiting.length + theirs.length;
  if (prs.length === 0 && view.mentions.length === 0 && folded === 0) return null;
  const more = view.rest.length - TO_REVIEW_SHOWN;
  const row = (p: PrView, group: string | null, back?: string, waiting?: WaitingRow) => (
    <ReviewRow
      key={p.id}
      p={p}
      review={reviews.get(p.id)}
      workspace={workspaces.get(p.id)}
      tasks={tasks.get(p.id) ?? []}
      ticketAction={ticketAction}
      ctl={ctl}
      now={now}
      actions={actions}
      note={notes[p.id]}
      setNote={(note) => setNotes((all) => ({ ...all, [p.id]: note }))}
      shared={shared}
      group={group}
      {...(back ? { back } : {})}
      {...(waiting ? { waiting } : {})}
      more={further.get(p.id) ?? []}
    />
  );
  // The limit counts rows in the groups' order, not headings: a group past it is not shown.
  const shown = new Set(
    groups.flatMap((g) => g.rows).slice(0, showAll ? undefined : TO_REVIEW_SHOWN),
  );
  return (
    <Section id="to-review" title="To review" count={prs.length || undefined} stale={stale}>
      <ul className="list">
        {view.back.length > 0 && (
          <RepoGroupItem
            name="Back to you"
            full={null}
            count={view.back.length}
            rows={view.back.map((b) => row(b.pr, null, backLine(b, now)))}
          />
        )}
        {view.mentions.length > 0 && (
          <RepoGroupItem
            name="Mentions"
            full={null}
            count={view.mentions.length}
            rows={view.mentions.map((m) => (
              <MentionRow
                key={m.id}
                m={m}
                now={now}
                shared={shared}
                canAct={actions.ready}
                dismiss={actions.dismiss}
              />
            ))}
          />
        )}
        {groups.map((g) => {
          const rows = g.rows.filter((p) => shown.has(p));
          return (
            rows.length > 0 && (
              <RepoGroupItem
                key={g.repo ?? ''}
                name={g.name}
                full={g.repo}
                count={g.rows.length}
                rows={rows.map((p) => row(p, g.repo))}
              />
            )
          );
        })}
        {more > 0 && (
          <li className="more">
            <button
              type="button"
              className="link"
              aria-expanded={showAll}
              onClick={() => setShowAll((v) => !v)}
            >
              {showAll ? 'Show fewer' : `Show ${more} more`}
            </button>
          </li>
        )}
        {folded > 0 && (
          <li className="repo-group">
            <h3 className="repo-head">
              <button
                type="button"
                className="link fold"
                aria-expanded={showWaiting}
                title="Other people's pull requests you reviewed or have a workspace on, now up to their author: one you approved, or one merged or closed, stays only while your workspace is on it"
                onClick={() => setShowWaiting((v) => !v)}
              >
                <span aria-hidden="true">{showWaiting ? '▾ ' : '▸ '}</span>
                Waiting on author
                <span className="count">
                  {' · '}
                  {folded}
                  <span className="visually-hidden"> {folded === 1 ? 'row' : 'rows'}</span>
                </span>
              </button>
            </h3>
            {showWaiting && (
              <Split
                rows={[
                  ...waiting.map((w) => row(w.pr, null, undefined, w)),
                  ...theirs.map((r) => (
                    <WorkRowItem key={r.id} row={r} now={now} ctl={ctl} shared={shared} />
                  )),
                ]}
              />
            )}
          </li>
        )}
      </ul>
      {!actions.ready && (
        <p className="hint cleanup-no-key" id="review-no-key">
          {NOT_ANSWERING}
        </p>
      )}
    </Section>
  );
}
