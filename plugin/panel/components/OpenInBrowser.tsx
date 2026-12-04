import { useState } from 'react';
import { openInBrowser } from '../bridge';

/**
 * At the foot of the panel in Orca, when the settings have the browser page: opens it in the
 * default browser, paired with a code that works once within 2 minutes. A refusal says why.
 */
export function OpenInBrowser({ ready }: { ready: boolean }) {
  const [state, setState] = useState<{ busy: boolean; said: string | null; bad: boolean }>({
    busy: false,
    said: null,
    bad: false,
  });
  const usable = ready && !state.busy;
  return (
    <footer className="foot">
      <button
        type="button"
        className="btn"
        aria-disabled={!usable}
        onClick={() => {
          if (!usable) return;
          setState({ busy: true, said: null, bad: false });
          void openInBrowser().then((r) =>
            setState(
              r.ok
                ? { busy: false, said: `Opened ${r.body.opened} in your browser.`, bad: false }
                : { busy: false, said: `Not opened: ${r.error}`, bad: true },
            ),
          );
        }}
      >
        Open in browser
      </button>
      {state.said && (
        <span className={state.bad ? 'foot-note is-bad' : 'foot-note'} role="status">
          {state.said}
        </span>
      )}
    </footer>
  );
}
