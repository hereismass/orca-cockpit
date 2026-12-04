import type { ReactNode } from 'react';
import { type PrState, stateWord } from '../model/places';
import type { TaskView } from '../model/tasks';
import { PrLink, Split } from './bits';

/**
 * A row of "To review" and "My work": each of its tickets on a line of its own (`TicketLine`),
 * then, behind a bar, a block per pull request or workspace (`Block`); with no ticket, the block
 * alone, with no bar. What acts on a part sits at the right end of its line, and a note about it
 * (an action's error, Orca's answer) directly under that line. What does not fit is cut with an
 * ellipsis; each part's tooltip has all of it.
 */
export function GroupRow({
  className = '',
  tickets,
  children,
}: {
  className?: string;
  /** Its tickets' lines, each with its notes. */
  tickets?: ReactNode;
  /** Its blocks. */
  children?: ReactNode;
}) {
  return (
    <li className={`row card${className}`}>
      {tickets}
      {tickets ? children && <div className="parts">{children}</div> : children}
    </li>
  );
}

/**
 * A pull request's or a workspace's block: a title line (a tag, the title, the actions at its
 * right end) when it has a title, then its lines. A draft's title is muted.
 */
export function Block({
  draft = false,
  tag,
  title,
  actions,
  children,
}: {
  draft?: boolean;
  tag?: ReactNode;
  title?: string | null;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className={`block${draft ? ' draft' : ''}`}>
      {title && (
        <div className="head">
          {tag}
          <bdi className="title row-title" dir="auto" title={title}>
            {title}
          </bdi>
          {actions && <span className="row-actions">{actions}</span>}
        </div>
      )}
      {children}
    </div>
  );
}

/**
 * A line of a block: a workspace's state (or who a review is from) at the left; at the right the
 * pull request, or the line's own actions, or both.
 */
export function PartLine({
  left,
  right,
  actions,
}: {
  left: ReactNode;
  right?: ReactNode;
  actions?: ReactNode;
}) {
  const cols = right && actions ? ' three' : '';
  return (
    <div className={`part-line${cols}`}>
      {left}
      {right && <span className="part-right">{right}</span>}
      {actions && <span className="line-actions">{actions}</span>}
    </div>
  );
}

type PlaceKind = 'ws' | 'pr';
const PLACE_NAME: Record<PlaceKind, string> = {
  ws: 'Workspace',
  pr: 'Pull request',
};

/**
 * One place, on one line. There is no visible heading over the places, so a screen reader hears
 * which place it is first; `full` is all it says, as its tooltip, when the line is cut.
 */
export function Place({
  kind,
  name = PLACE_NAME[kind],
  full,
  none = false,
  children,
}: {
  kind: PlaceKind;
  /** What a screen reader calls it ("From", on "To review"). */
  name?: string;
  full?: string;
  /** Nothing there: dimmed. */
  none?: boolean;
  children?: ReactNode;
}) {
  return (
    <span className={`place place-${kind}${none ? ' none' : ''}`} title={full}>
      <span className="visually-hidden">{name}: </span>
      {children}
    </span>
  );
}

/**
 * The ticket's board, at the start of the title line: its database's label ("Atlas"), in the
 * colour of its kind, work or personal (`--mark-work`, `--mark-personal`); the kind is in its
 * tooltip and said to a screen reader.
 */
export function Board({ t }: { t: TaskView }) {
  return (
    <span className="board" title={t.kind ? `${t.label}, ${t.kind}` : t.label} dir="auto">
      <span className={`board-label ${t.kind ? `mark-${t.kind}` : 'board-plain'}`}>
        {t.label}
        {t.kind && <span className="visually-hidden"> ({t.kind})</span>}
      </span>
    </span>
  );
}

/**
 * A ticket's line: its board, its ID as the link that opens it in Notion (with no ID, its title
 * is the link), its title, then its status, muted; what acts on the ticket at the right end. Text
 * only: the link is the page's address checked by `notionUrl`, else plain text.
 */
export function TicketLine({ t, actions }: { t: TaskView; actions?: ReactNode }) {
  const link = (children: ReactNode, className?: string) =>
    t.url ? (
      <a
        className={className}
        href={t.url}
        target="_blank"
        rel="noopener noreferrer"
        title="Open in Notion"
      >
        {children}
      </a>
    ) : (
      <span className={className}>{children}</span>
    );
  const title = (
    <bdi dir="auto" className="ticket-name">
      {t.title}
    </bdi>
  );
  return (
    <div className="head ticket-line">
      <Board t={t} />
      {t.taskId && link(<span className="ref">{t.taskId}</span>, 'ticket-id')}
      <span
        className="row-title ticket-title"
        title={`${t.label}${t.taskId ? ` ${t.taskId}` : ''}: ${t.title} · ${t.status}`}
      >
        {t.taskId ? title : link(title)}
        <span className="status">
          {' · '}
          <bdi dir="auto">{t.status}</bdi>
        </span>
      </span>
      {actions && <span className="row-actions">{actions}</span>}
    </div>
  );
}

/**
 * The repository's short name, where the board stands on a ticket's row: on a row that is only a
 * workspace. Outlined and grey, never in a board's colour, so it is not read as a board.
 */
export function RepoTag({ name }: { name: string }) {
  return (
    <span className="board" title={`Repository ${name}`} dir="auto">
      <span className="board-label repo-tag">
        <span className="visually-hidden">Repository </span>
        {name}
      </span>
    </span>
  );
}

/**
 * A pull request in its place: its name as the link (`atlas#415`), then its state in a few
 * words; what blocks it in red.
 */
export function PrPlace({
  url,
  name,
  fullName = name,
  states,
  since,
  waiting,
}: {
  url: string | null;
  name: string;
  /** `owner/name#12`: the link's tooltip and accessible name, and the place's tooltip. */
  fullName?: string;
  states: PrState[];
  /** How long it has been open, or asked: said in its tooltip. */
  since?: string;
  /** One of the owner's: when a review was last requested, and the clock (`stateWord`). */
  waiting?: { since: string | null; now: Date };
}) {
  const words = states.map((s) => stateWord(s, waiting));
  const full = [fullName, words.map((w) => w.text).join(', ')].filter(Boolean).join(' ');
  // When the place is too narrow, further states and the repository's name give way first, then
  // the first state; never the number.
  const at = name.lastIndexOf('#');
  const [first, ...rest] = words;
  return (
    <Place kind="pr" full={since ? `${full}, ${since}` : full}>
      <PrLink url={url} label={fullName === name ? undefined : fullName}>
        {/* Under its repository's heading, the number alone: no empty span to shift its line. */}
        {at !== 0 && <span className="pr-repo">{at < 0 ? name : name.slice(0, at)}</span>}
        {at < 0 ? null : name.slice(at)}
      </PrLink>
      {first && <span className={`pr-state ${first.tone ?? ''}`.trim()}> {first.text}</span>}
      {rest.length > 0 && (
        <span className="pr-more">
          {rest.map((w) => (
            <span key={w.text} className={w.tone}>
              , {w.text}
            </span>
          ))}
        </span>
      )}
    </Place>
  );
}

/**
 * A repository's rows in "To review" and "My work", under a small heading: its name and how many
 * rows it has (`byRepo`). Its full `owner/name` is the heading's tooltip. Its rows in two
 * columns on a wide panel (`Split`).
 */
export function RepoGroupItem({
  name,
  full,
  count,
  rows,
}: {
  name: string;
  full: string | null;
  count: number;
  rows: ReactNode[];
}) {
  return (
    <li className="repo-group">
      <h3 className="repo-head" title={full ?? undefined}>
        <bdi dir="auto">{name}</bdi>
        <span className="count">
          {' · '}
          {count}
          <span className="visually-hidden"> {count === 1 ? 'row' : 'rows'}</span>
        </span>
      </h3>
      <Split rows={rows} />
    </li>
  );
}
