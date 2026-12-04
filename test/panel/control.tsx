import { MyWork, WorkRowItem } from '../../plugin/panel/components/MyWork.js';
import {
  useWorkspaceControl,
  type WorkspaceActions,
  type WorkspaceControl,
} from '../../plugin/panel/components/WorkspaceControls.js';
import type { RowCleanup } from '../../plugin/panel/model/cleanup.js';
import { rowCleanup } from '../../plugin/panel/model/cleanup.js';
import type { JsonItem } from '../../plugin/panel/model/contract.js';
import type { MyWorkView } from '../../plugin/panel/model/work.js';
import { myWork } from '../../plugin/panel/model/work.js';
import { NOW } from './items.js';

/** Workspace actions for a row rendered on its own: ready, nothing counting, nothing asked. */
export function stubControl(over: Partial<WorkspaceControl> = {}): WorkspaceControl {
  return {
    canAct: true,
    removals: [],
    cleanupOf: (w) => rowCleanup(w.noCleanUp === null, null, null, NOW),
    errorOf: () => null,
    showOf: () => null,
    focus: null,
    show: () => undefined,
    cleanUp: () => undefined,
    undo: () => undefined,
    focusLeft: () => undefined,
    focusToTake: () => null,
    envs: { of: () => [], error: null, open: () => undefined, errorOf: () => null },
    ...over,
  };
}

/** "My work" with its own workspace actions, as the panel has them. */
export function MyWorkWith({ view, actions }: { view: MyWorkView; actions: WorkspaceActions }) {
  const ctl = useWorkspaceControl(actions, NOW, view);
  return <MyWork view={view} now={NOW} stale={null} ctl={ctl} />;
}

/** The row "My work" makes of these items alone (the first), in a given clean-up state. */
export function OneRow({
  items,
  cleanup,
  ...over
}: { items: JsonItem[]; cleanup?: RowCleanup } & Partial<WorkspaceControl>) {
  const view = myWork(items);
  const row = view.rows[0] ?? view.hidden[0];
  if (!row) throw new Error('no row');
  const ctl = stubControl({ ...(cleanup ? { cleanupOf: () => cleanup } : {}), ...over });
  return <WorkRowItem row={row} now={NOW} ctl={ctl} />;
}
