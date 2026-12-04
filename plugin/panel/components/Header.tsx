import type { Connection } from '../bridge';
import { ago, clock, today } from '../model/format';
import { freshness, type SourceView, sourceSummary } from '../model/view';
import { PauseIcon, SourceIcon } from './icons';

/**
 * One line: the name and the date, then an icon per source with a dot for its state, then the
 * pause toggle and Refresh. When the line is tight the date goes first, whole; a failed source
 * is also named in words in the line under the header (`Alerts`), and a pause in its own line
 * (`Paused`), so both show at any width.
 */
export function Header({
  now,
  sources,
  syncEveryMs,
  syncing,
  pausedSince,
  connection,
  onRefresh,
  onPause,
}: {
  now: Date;
  sources: SourceView[];
  /** By collector. */
  syncEveryMs: Record<string, number>;
  syncing: boolean;
  /** The worker's timers sync nothing since then; null while they run. */
  pausedSince: string | null;
  connection: Connection;
  onRefresh: () => void;
  onPause: (paused: boolean) => void;
}) {
  const unavailable = syncing || connection !== 'live';
  const paused = pausedSince !== null;
  const pausedWords = paused ? `Syncing paused since ${clock(pausedSince, now)}` : null;
  return (
    <header className="top">
      <h1 className="brand">cockpit</h1>
      <span className="date-slot">
        <time className="date" dateTime={now.toISOString().slice(0, 10)}>
          {today(now)}
        </time>
      </span>
      <ul className="sources" aria-label="Sources">
        {sources.map((s) => {
          const every = syncEveryMs[s.name] ?? 0;
          const summary = sourceSummary(s, now, every, pausedSince);
          return (
            <li
              key={s.name}
              className={`source is-${freshness(s, now, every, pausedSince)}${s.running ? ' is-running' : ''}`}
              title={summary}
            >
              <SourceIcon name={s.name} />
              <span className="pip" aria-hidden="true" />
              <span className="visually-hidden">{summary}</span>
            </li>
          );
        })}
      </ul>
      <button
        type="button"
        className={`btn pause${paused ? ' is-paused' : ''}`}
        onClick={() => {
          if (connection === 'live') onPause(!paused);
        }}
        aria-disabled={connection !== 'live'}
        title={paused ? `${pausedWords}. Resume` : 'Pause syncing'}
      >
        <PauseIcon paused={paused} />
        <span className="visually-hidden">
          {paused ? `${pausedWords}. Resume syncing` : 'Pause syncing'}
        </span>
      </button>
      {/*
        aria-disabled, not disabled: disabling the focused button would drop keyboard focus to
        the panel. Clicks are ignored while it is unavailable. Both labels take the same cell, so
        the button keeps its width and the date does not come and go with each sync.
      */}
      <button
        type="button"
        className="btn refresh"
        onClick={() => {
          if (!unavailable) onRefresh();
        }}
        aria-disabled={unavailable}
        aria-busy={syncing}
      >
        <span className={syncing ? 'is-off' : undefined}>Refresh</span>
        <span className={syncing ? undefined : 'is-off'}>Syncing…</span>
      </button>
    </header>
  );
}

/** Under the header while the timers are paused: since when, and that Refresh still works. */
export function Paused({ now, pausedSince }: { now: Date; pausedSince: string | null }) {
  if (pausedSince === null) return null;
  return (
    <p className="paused" role="status">
      Syncing paused since {clock(pausedSince, now)}. Refresh still syncs once.
    </p>
  );
}

/** Errors and warnings from `status`, the connection, and a failed Refresh. */
export function Alerts({
  now,
  sources,
  connection,
  loadedAt,
  loadError = null,
  loadRefused = false,
  settingsError = null,
  settingsWarnings = [],
  refreshError,
  browserError = null,
}: {
  now: Date;
  sources: SourceView[];
  connection: Connection;
  loadedAt: Date | null;
  /** Why the last load failed. */
  loadError?: string | null;
  /** The worker answered the load with a refusal: `loadError` says why. */
  loadRefused?: boolean;
  /** The settings file could not be read: the worker runs on the defaults. */
  settingsError?: string | null;
  /** The parts of the settings file the worker ignores, each saying which and why. */
  settingsWarnings?: string[];
  refreshError: string | null;
  /** The browser page is in the settings but off: why, and what to do. */
  browserError?: string | null;
}) {
  const lines: { key: string; tone: 'bad' | 'warn'; text: string }[] = [];
  if (settingsError) {
    lines.push({
      key: 'settings',
      tone: 'bad',
      text: `${settingsError}. Everything set in that file is off (calendars, mail, boards, actions, the bot, the launcher) until it is fixed and the plugin restarted (orca plugin restart local.cockpit).`,
    });
  }
  settingsWarnings.forEach((w, i) => {
    lines.push({
      key: `settings:${i}`,
      tone: 'warn',
      text: `settings.json: ${w}. That part is ignored, the rest holds, until it is fixed and the plugin restarted (orca plugin restart local.cockpit).`,
    });
  });
  if (connection === 'lost') {
    lines.push({
      key: 'connection',
      tone: 'bad',
      text: loadRefused
        ? `cockpit’s worker would not load the panel: ${loadError}.${loadedAt ? ` Showing what was loaded ${ago(loadedAt.toISOString(), now) || 'just now'}.` : ''}`
        : loadedAt
          ? `cockpit’s worker is not answering${loadError ? ` (${loadError})` : ''}. Showing what was loaded ${ago(loadedAt.toISOString(), now) || 'just now'}; the panel loads again once it answers.`
          : `cockpit’s worker is not answering${loadError ? ` (${loadError})` : ''}. \`orca plugin logs local.cockpit\` says why; the panel tries again by itself.`,
    });
  }
  if (refreshError) lines.push({ key: 'refresh', tone: 'bad', text: refreshError });
  if (browserError) lines.push({ key: 'browser', tone: 'bad', text: browserError });
  for (const s of sources) {
    if (s.health === 'failed') {
      const last = s.lastSucceededAt
        ? `showing data from ${ago(s.lastSucceededAt, now)}`
        : 'nothing synced yet';
      lines.push({
        key: `error:${s.name}`,
        tone: 'bad',
        text: `${s.label} sync failed ${ago(s.errorAt, now)}, ${last}: ${s.error ?? 'unknown error'}`,
      });
    }
    s.warnings.forEach((w, i) => {
      lines.push({ key: `warn:${s.name}:${i}`, tone: 'warn', text: `${s.label}: ${w}` });
    });
  }
  if (lines.length === 0) return null;
  return (
    <section className="alerts" aria-label="Problems" role="status">
      <ul>
        {lines.map((l) => (
          <li key={l.key} className={`is-${l.tone}`}>
            {l.text}
          </li>
        ))}
      </ul>
    </section>
  );
}
