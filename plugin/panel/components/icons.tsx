import type { ReactNode } from 'react';

/**
 * The header's icon for each source, by collector name: plain line glyphs on a 16-unit grid,
 * stroked in the text's colour, so they follow the theme. A new source is one entry here.
 */
const GLYPHS: Record<string, ReactNode> = {
  // A pull request.
  'github-prs': (
    <>
      <circle cx="4" cy="3.5" r="1.7" />
      <circle cx="4" cy="12.5" r="1.7" />
      <circle cx="12" cy="12.5" r="1.7" />
      <path d="M4 5.2v5.6M12 10.8V7.5c0-1.5-1-2.5-2.5-2.5H8" />
    </>
  ),
  // A terminal.
  'orca-workspaces': (
    <>
      <rect x="1.8" y="3" width="12.4" height="10" rx="2" />
      <path d="M4.6 6.5l2 1.6-2 1.6M8.4 9.9h3" />
    </>
  ),
  'google-calendar': (
    <>
      <rect x="2.2" y="3.2" width="11.6" height="10.3" rx="2" />
      <path d="M2.2 6.6h11.6M5.3 1.8v2.6M10.7 1.8v2.6" />
    </>
  ),
  gmail: (
    <>
      <rect x="1.8" y="3.4" width="12.4" height="9.2" rx="2" />
      <path d="M2.4 4.6l5.6 4.2 5.6-4.2" />
    </>
  ),
  // A ticked box: Notion's tasks.
  'notion-tasks': (
    <>
      <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
      <path d="M5.3 8.2l1.9 1.9 3.6-4" />
    </>
  ),
  // A ticked circle: Todoist's personal tasks.
  'todoist-tasks': (
    <>
      <circle cx="8" cy="8" r="5.8" />
      <path d="M5.4 8.1l1.8 1.8 3.4-3.6" />
    </>
  ),
};

/** A source with no glyph yet still shows, as four squares, so it never leaves the header. */
const UNKNOWN = <path d="M3 3h3.8v3.8H3zM9.2 3H13v3.8H9.2zM3 9.2h3.8V13H3zM9.2 9.2H13V13H9.2z" />;

/** The pause toggle's glyph: two bars while syncing runs, a play triangle while it is paused. */
export function PauseIcon({ paused }: { paused: boolean }) {
  return (
    <svg className="icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      {paused ? <path d="M5 3.2v9.6L12.6 8z" /> : <path d="M5.5 3.5v9M10.5 3.5v9" />}
    </svg>
  );
}

export function SourceIcon({ name }: { name: string }) {
  return (
    <svg className="icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      {GLYPHS[name] ?? UNKNOWN}
    </svg>
  );
}
