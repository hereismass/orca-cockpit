import { type ReactNode, type Ref, useLayoutEffect, useRef } from 'react';
import { githubUrl } from '../../../src/link-rule.js';

/**
 * Whether an event, a mail or a task is work or personal: the word, in that kind's own colour
 * (`--mark-work`, `--mark-personal`). The word is always there: the colour is never the only sign.
 */
export function KindMark({ kind, id }: { kind: 'work' | 'personal'; id?: string }) {
  return (
    <span id={id} className={`chip mark mark-${kind}`}>
      {kind}
    </span>
  );
}

/**
 * A link to GitHub, always in a new tab, never telling GitHub where it came from. Anything but
 * an `https://github.com/` URL is shown as plain text.
 */
export function PrLink({
  url,
  label,
  children,
}: {
  url: string | null;
  /** Its full name (`owner/name#12`) when the text is shorter: its tooltip and accessible name. */
  label?: string;
  children: ReactNode;
}) {
  const href = githubUrl(url);
  if (!href) {
    return (
      <span className="ref" title={label}>
        {children}
      </span>
    );
  }
  return (
    <a
      className="ref"
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={label}
      aria-label={label}
    >
      {children}
    </a>
  );
}

/**
 * A group's rows, in two columns when the panel is wide (`.split`, from 900 px): the first half
 * down the left, the rest down the right. Split by count, not by CSS columns, so a row that grows
 * never sends another to the other column. Narrower, the two lists stack: one column, in order.
 */
export function Split({ rows, as: List = 'ul' }: { rows: ReactNode[]; as?: 'ul' | 'div' }) {
  const half = Math.ceil(rows.length / 2);
  return (
    <div className="split">
      <List className="list">{rows.slice(0, half)}</List>
      <List className="list">{rows.slice(half)}</List>
    </div>
  );
}

/**
 * A section is not rendered when it has nothing to list, so it can go while focus is in it (its
 * last row went at a sync): focus then goes to the heading of the section after it, else the one
 * before it, rather than falling to the page. Only when nothing else took it meanwhile (a
 * workspace's controls moving to the other section take their focus along).
 */
function useFocusKeptOnLeaving() {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    return () => {
      if (!el?.contains(document.activeElement)) return;
      const scope = el.closest('main') ?? el.parentElement;
      const headings = [
        ...(scope?.querySelectorAll<HTMLElement>('.panel > h2:not(.visually-hidden)') ?? []),
      ];
      const after = headings.filter(
        (h) => el.compareDocumentPosition(h) & Node.DOCUMENT_POSITION_FOLLOWING,
      );
      const before = headings
        .filter((h) => el.compareDocumentPosition(h) & Node.DOCUMENT_POSITION_PRECEDING)
        .reverse();
      queueMicrotask(() => {
        const active = document.activeElement;
        if (active !== null && active !== document.body) return;
        [...after, ...before].find((h) => h.isConnected)?.focus();
      });
    };
  }, []);
  return ref;
}

export function Section({
  title,
  count,
  stale,
  children,
  id,
  headingRef,
  action,
}: {
  title: string;
  count?: number;
  stale?: string | null;
  children: ReactNode;
  id: string;
  /** Lets a section take focus back (after a dialog whose row is gone). */
  headingRef?: Ref<HTMLHeadingElement>;
  /** A button at the end of the heading's line, outside the heading itself. */
  action?: ReactNode;
}) {
  const ref = useFocusKeptOnLeaving();
  return (
    <section className="panel" aria-labelledby={id} ref={ref}>
      <div className="section-head">
        {/* Focusable from code only: where focus goes when the section it was in goes. */}
        <h2 id={id} ref={headingRef} tabIndex={-1}>
          {title}
          {count !== undefined && <span className="count">{count}</span>}
          {stale && (
            <span
              className="chip warn"
              title="The last sync failed: what is shown may be out of date"
            >
              {stale}
            </span>
          )}
        </h2>
        {action}
      </div>
      {children}
    </section>
  );
}

/**
 * A note under a row about an action that is over (`DONE_NOTE_MS`): with a small control that
 * dismisses it. Dismissing only hides it in the panel; nothing is sent.
 */
export function DoneNote({
  text,
  tone,
  dismiss,
}: {
  text: string;
  tone: 'good' | 'warn' | null;
  dismiss: () => void;
}) {
  return (
    <p className={`compose-note done-note${tone ? ` ${tone}` : ''}`} role="status">
      {text}
      <button
        type="button"
        className="link note-dismiss"
        title="Dismiss: it also goes by itself 10 minutes after the action"
        onClick={(e) => {
          // The button goes with the note: focus goes to its section's heading, not the page.
          const heading = e.currentTarget.closest('section')?.querySelector('h2');
          dismiss();
          heading?.focus();
        }}
      >
        <span aria-hidden="true">×</span>
        <span className="visually-hidden">Dismiss this note</span>
      </button>
    </p>
  );
}
