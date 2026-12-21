import { Fragment, type ReactNode, useMemo, useState } from 'react';
import type { BoardRepository } from '../../../src/ticket-tie-rule';
import { NOT_ANSWERING } from '../model/actions';
import { type MentionView, mentionLine } from '../model/back';
import { agentWords, prName, refParts, workspacePrStates } from '../model/places';
import { type Heading, sameRepo, workGroups, workspaceInGroup } from '../model/repos';
import { type AddTarget, addTarget } from '../model/ticket-add';
import type { WorkspaceView } from '../model/view';
import {
  type MyWorkView,
  type PrPart,
  rowWorkspaces,
  type WorkPart,
  type WorkRow,
} from '../model/work';
import { AddBlockNote, AddTicketNote, type TicketAdds } from './AddTicket';
import { Section } from './bits';
import {
  Block,
  GroupRow,
  PartLine,
  Place,
  PrPlace,
  RepoGroupItem,
  RepoTag,
  TicketLine,
} from './Row';
import type { TicketAction } from './StartWork';
import { MoveControl, MoveNote, type TicketMoves } from './TicketMove';
import { type WorkspaceControl, WorkspaceControls, WorkspaceNotes } from './WorkspaceControls';

/** Add ticket is offered again only once nothing is under way and no ticket was tied. */
const offersAdd = (s: ReturnType<TicketAdds['of']>) =>
  s?.kind !== 'sending' && !(s?.kind === 'added' && s.tied);

/** Add ticket on a block with no ticket: its button, its notes, and the boards it knows. */
interface AddTickets {
  repositories: readonly BoardRepository[];
  adds: TicketAdds;
  button: (target: AddTarget) => ReactNode;
}

const NO_CLEAN_UP_WORDS = {
  main_checkout: 'main checkout',
  bot_home: 'bot home',
  not_git: 'not git',
};

/**
 * A workspace in the workspace place: its name when the row has several, output not read yet (a
 * highlighted word), its agent and its state, then what kind of workspace with no Clean up it is
 * (a main checkout): the agent comes first, so a narrow place cuts the label, not the agent. Its
 * project and branch are in its tooltip.
 */
export function WorkspacePlace({ w, named, now }: { w: WorkspaceView; named: boolean; now: Date }) {
  const agent = agentWords(w, now) || 'agent not known';
  const kind = w.noCleanUp ? NO_CLEAN_UP_WORDS[w.noCleanUp] : null;
  const words = [agent, kind].filter(Boolean).join(' · ');
  const where = [w.project && ` in ${w.project}`, w.branch && `, on ${w.branch}`]
    .filter(Boolean)
    .join('');
  const full = `${w.title}${where}: ${[w.unread && 'unread output', words].filter(Boolean).join(', ')}`;
  return (
    <Place kind="ws" full={full}>
      {/* Its name first: what Show and Clean up at the end of its line act on. */}
      {named && (
        <>
          <bdi dir="auto">{w.title}</bdi>
          {' · '}
        </>
      )}
      {w.unread && (
        <>
          <span className="unread-word">
            unread<span className="visually-hidden"> output</span>
          </span>
          {' · '}
        </>
      )}
      {words}
    </Place>
  );
}

/**
 * A pull request of a row in its place: its name as the link (its number alone under its own
 * repository's heading), then its state.
 */
function PartPrPlace({
  pr,
  shared,
  group,
  now,
}: {
  pr: PrPart;
  shared: Set<string>;
  group: Heading | null;
  now: Date;
}) {
  return (
    <PrPlace
      url={pr.url}
      name={prName(sameRepo(pr.repo, group?.repo ?? null) ? null : pr.repo, pr.number, shared)}
      fullName={pr.ref}
      states={pr.states}
      waiting={pr.open ? { since: pr.open.waitingSince, now } : undefined}
    />
  );
}

/**
 * Where a workspace on no pull request says so: the one Orca links it to, when that link is not
 * one cockpit can check (`model/work.ts`); else, under a ticket, its repository, where every
 * other part names it, unless the heading it is under does.
 */
function NoPrPlace({
  w,
  shared,
  group,
  ticketed,
}: {
  w: WorkspaceView;
  shared: Set<string>;
  group: Heading | null;
  ticketed: boolean;
}) {
  if (w.pr) {
    const { repo, number } = refParts(w.pr.ref);
    const own = w.pr.repo ?? repo;
    return (
      <PrPlace
        url={w.pr.url}
        name={prName(sameRepo(own, group?.repo ?? null) ? null : own, number, shared)}
        fullName={w.pr.ref}
        states={workspacePrStates(w.pr.markers)}
      />
    );
  }
  const project = ticketed && !workspaceInGroup(w, group) ? w.project : null;
  return (
    <Place kind="pr" full={`${project ? `${project}: ` : ''}no pull request`}>
      {project && (
        <span className="ref">
          <bdi className="pr-repo" dir="auto">
            {project}
          </bdi>
        </span>
      )}
      <span className="pr-none">{project ? ' · ' : ''}no pull request</span>
    </Place>
  );
}

/**
 * A pull request with its workspaces, or a workspace on none, as a block: its title line (the
 * pull request's title; with no ticket and no title, the workspace's name after its repository),
 * with the actions of its first workspace; then that workspace's state and the pull request.
 * With no title to show (under a ticket), one line: the state, the pull request, the actions.
 * Each further workspace on the pull request has a line of its own, with its own actions, and
 * every workspace's notes sit under its own line.
 */
function PartBlock({
  part,
  ticketed,
  now,
  ctl,
  shared,
  group,
  add,
  mention,
}: {
  part: WorkPart;
  ticketed: boolean;
  now: Date;
  ctl: WorkspaceControl;
  shared: Set<string>;
  /** The heading it is under: its own repository's name is left out when it is that one. */
  group: Heading | null;
  /** Add ticket on this block: its button and its note. */
  add?: { button: ReactNode; note: ReactNode };
  /** An unread mention of the owner on its pull request. */
  mention?: MentionView | undefined;
}) {
  const { pr } = part;
  const [first, ...others] = part.workspaces;
  const named = others.length > 0;
  const controls = (w: WorkspaceView | undefined) => (
    <>
      {add?.button}
      {w && <WorkspaceControls w={w} now={now} ctl={ctl} offerShow describedBy="cleanup-no-key" />}
    </>
  );
  const notes = (w: WorkspaceView) => (
    <WorkspaceNotes w={w} now={now} ctl={ctl} offerShow name={named} />
  );
  const own = pr?.title ?? null;
  const title = own ?? (ticketed ? null : (first?.title ?? null));
  const state = first ? (
    <WorkspacePlace w={first} named={named} now={now} />
  ) : (
    <Place kind="ws" none>
      no workspace
    </Place>
  );
  const where = pr ? (
    <PartPrPlace pr={pr} shared={shared} group={group} now={now} />
  ) : (
    first && <NoPrPlace w={first} shared={shared} group={group} ticketed={ticketed} />
  );
  return (
    <Block
      draft={pr?.open?.isDraft === true}
      tag={
        !own &&
        first?.project &&
        !workspaceInGroup(first, group) && <RepoTag name={first.project} />
      }
      title={title}
      actions={title && (first || add) && controls(first)}
    >
      {mention && <p className="back-line">{mentionLine(mention, now)}</p>}
      <PartLine left={state} right={where} actions={!title && (first || add) && controls(first)} />
      {add?.note}
      {first && notes(first)}
      {others.map((w) => (
        <Fragment key={w.id}>
          <PartLine left={<WorkspacePlace w={w} named now={now} />} actions={controls(w)} />
          {notes(w)}
        </Fragment>
      ))}
    </Block>
  );
}

/**
 * A piece of work (`WorkRow`): each ticket on its line, with what acts on it (Start work and its
 * states, its suggested move) and its notes under it; then a block per pull request or
 * workspace. Each action sits next to the part it acts on, and acts on that part alone.
 *
 * @param shared the repositories' short names two listed repositories share (`sharedNames`).
 */
export function WorkRowItem({
  row,
  now,
  ctl,
  shared = new Set(),
  group = null,
  ticketAction,
  moves,
  add,
  mentions,
}: {
  row: WorkRow;
  now: Date;
  ctl: WorkspaceControl;
  shared?: Set<string>;
  /** The heading it is under (`workGroups`). */
  group?: Heading | null;
  ticketAction?: TicketAction;
  /** The suggested moves of its tickets in Notion (`TicketMove.tsx`). */
  moves?: TicketMoves;
  add?: AddTickets;
  /** Unread mentions of the owner, by pull request (`MentionView.key`). */
  mentions?: Map<string, MentionView>;
}) {
  const target = add && addTarget(row, add.repositories);
  const all = rowWorkspaces(row);
  const dim = all.length > 0 && all.every((w) => w.hidden);
  const ticketed = row.tasks.length > 0;
  return (
    <GroupRow
      className={dim ? ' dim' : ''}
      tickets={
        ticketed &&
        row.tasks.map((t) => (
          <Fragment key={t.id}>
            <TicketLine
              t={t}
              actions={
                <>
                  {moves && (t.move || moves.of(t)) && <MoveControl t={t} moves={moves} />}
                  {ticketAction?.(t, row.parts.length === 0)}
                </>
              }
            />
            {moves && <MoveNote t={t} moves={moves} />}
            {add && <AddTicketNote t={t} adds={add.adds} />}
          </Fragment>
        ))
      }
    >
      {row.parts.map((p) => (
        <PartBlock
          key={p.pr?.key ?? p.workspaces[0]?.id}
          part={p}
          ticketed={ticketed}
          now={now}
          ctl={ctl}
          shared={shared}
          group={group}
          mention={p.pr ? mentions?.get(p.pr.key) : undefined}
          add={
            target && add
              ? {
                  button: offersAdd(add.adds.of(target.key)) && add.button(target),
                  note: <AddBlockNote k={target.key} adds={add.adds} />,
                }
              : undefined
          }
        />
      ))}
    </GroupRow>
  );
}

/**
 * "My work": the owner's pull requests, workspaces and Notion tasks, a row per piece of work
 * (`model/work.ts`). Each workspace has Show, which switches Orca to it, and Clean up, which acts
 * after 5 seconds in which it can be undone; main checkouts and folders that are not git have no
 * Clean up, and are listed on demand but for a main checkout with an agent; bots' homes are the
 * Bots line (`Bots.tsx`). Always shown, for New work on its heading's line, even with nothing
 * under it.
 */
export function MyWork({
  view,
  now,
  stale,
  ctl,
  shared,
  ticketAction,
  moves,
  add,
  newWork,
  nothing = false,
  mentions,
}: {
  view: MyWorkView;
  now: Date;
  stale: string | null;
  ctl: WorkspaceControl;
  /** The short names two listed repositories share (`sharedNames`). */
  shared?: Set<string>;
  ticketAction?: TicketAction;
  moves?: TicketMoves;
  add?: AddTickets;
  /** New work's button, at the end of the heading's line. */
  newWork?: ReactNode;
  /** The whole panel has nothing to show: said under this heading, which comes first then. */
  nothing?: boolean;
  /** Unread mentions of the owner, by pull request (`MentionView.key`). */
  mentions?: Map<string, MentionView>;
}) {
  const [showHidden, setShowHidden] = useState(false);
  const hiddenParts = [
    view.mainCount > 0 && `${view.mainCount} main checkout${view.mainCount === 1 ? '' : 's'}`,
    view.notGitCount > 0 && `${view.notGitCount} not git`,
  ].filter(Boolean);
  const count = view.rows.length;
  // A removal whose row is gone although its folder is still on disk: said by name, so the
  // missing row is not taken for removed.
  const listed = new Set(
    [...view.rows, ...view.hidden, ...view.waiting].flatMap(rowWorkspaces).map((w) => w.id),
  );
  for (const w of view.inReview.values()) listed.add(w.id);
  const unsure = ctl.removals.filter((r) => r.state === 'unknown' && !listed.has(r.workspaceId));
  // Main checkouts and folders, once listed, under their repository's heading too.
  const groups = useMemo(
    () =>
      workGroups(
        [...view.rows, ...(showHidden ? view.hidden : [])],
        add?.repositories ?? [],
        view.projects,
      ),
    [view, showHidden, add?.repositories],
  );
  const row = (r: WorkRow, group: Heading) => (
    <WorkRowItem
      key={r.id}
      row={r}
      now={now}
      ctl={ctl}
      shared={shared}
      group={group}
      ticketAction={ticketAction}
      moves={moves}
      add={add}
      mentions={mentions}
    />
  );

  return (
    <Section id="my-work" title="My work" count={count} stale={stale} action={newWork}>
      {nothing && <p className="empty">Nothing is waiting on you.</p>}
      <ul className="list">
        {groups.map((g) => (
          <RepoGroupItem
            key={g.repo ?? ''}
            name={g.name}
            full={g.repo}
            count={g.rows.length}
            rows={g.rows.map((r) => row(r, g))}
          />
        ))}
        {unsure.map((r) => (
          <li key={r.workspaceId} className="more warn">
            {r.title}: {r.message ?? 'not known whether it was removed'}
          </li>
        ))}
        {hiddenParts.length > 0 && (
          <li className="more">
            {hiddenParts.join(', ')} hidden{' '}
            <button
              type="button"
              className="link"
              aria-expanded={showHidden}
              onClick={() => setShowHidden((v) => !v)}
            >
              {showHidden ? 'Hide them' : 'List them'}
            </button>
          </li>
        )}
      </ul>
      {ctl.envs.error && <p className="compose-note warn">Local servers: {ctl.envs.error}</p>}
      {!ctl.canAct && count > 0 && (
        <p className="hint cleanup-no-key" id="cleanup-no-key">
          {NOT_ANSWERING}
        </p>
      )}
    </Section>
  );
}
