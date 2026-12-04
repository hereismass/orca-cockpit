import { useRef } from 'react';
import type { ActionResult } from '../model/actions';
import type { EnvScan, LocalEnv } from '../model/contract';
import { envLabel } from '../model/envs';
import type { WorkspaceView } from '../model/view';
import { useRowStates } from '../row-states';
import type { WorkspaceControl } from './WorkspaceControls';

/**
 * A workspace's local web servers (Storybook, the app), as chips under its line: a click opens
 * one in an Orca browser tab in that workspace, then switches Orca to that workspace as the row's
 * Show does (`workspace.show`). The worker scans them (`envs.scan`); the panel sends a
 * workspace's id and a port, never an address.
 */

const NONE: LocalEnv[] = [];

export interface EnvControl {
  of: (id: string) => LocalEnv[];
  /** Why the last scan failed; null when it did not. */
  error: string | null;
  /** `git`: Orca can switch to the workspace (a folder that is not git it cannot). */
  open: (id: string, port: number, git: boolean) => void;
  /** What went wrong with the last server of this workspace asked for, or null. */
  errorOf: (id: string) => string | null;
}

export function useEnvControl(
  scan: EnvScan,
  openEnv: (id: string, port: number) => Promise<ActionResult<unknown>>,
  show: (id: string) => Promise<ActionResult<unknown>>,
): EnvControl {
  const [errors, setError] = useRowStates<string>();
  const open = useRef({ openEnv, show });
  open.current = { openEnv, show };
  return {
    of: (id) => scan.envs[id] ?? NONE,
    error: scan.error,
    open: (id, port, git) => {
      setError(id, null);
      void (async () => {
        const opened = await open.current.openEnv(id, port);
        if (!opened.ok) return setError(id, `Not opened: ${opened.error}`);
        if (!git) return;
        // After the tab: Orca shows the workspace with it in front.
        const shown = await open.current.show(id);
        if (!shown.ok) setError(id, `Opened, but not shown: ${shown.error}`);
      })();
    },
    errorOf: (id) => errors.get(id) ?? null,
  };
}

export function LocalEnvChips({
  w,
  ctl,
  name,
}: {
  w: WorkspaceView;
  ctl: WorkspaceControl;
  name: boolean;
}) {
  const envs = ctl.envs.of(w.id);
  const error = ctl.envs.errorOf(w.id);
  return (
    <>
      {envs.length > 0 && (
        <ul className="env-chips" aria-label={`Local servers of ${w.title}`}>
          {envs.map((e) => {
            const label = envLabel(e);
            return (
              <li key={e.port}>
                <button
                  type="button"
                  className="env-chip"
                  aria-disabled={!ctl.canAct}
                  title={`Open ${e.url} in a browser tab of ${w.title}`}
                  onClick={() => {
                    if (ctl.canAct) ctl.envs.open(w.id, e.port, w.git);
                  }}
                >
                  <bdi dir="auto">{label.name}</bdi>
                  <span className="env-port">{label.port}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {error && (
        <p className="compose-note bad">
          {name ? `${w.title}: ` : ''}
          {error}
        </p>
      )}
    </>
  );
}
