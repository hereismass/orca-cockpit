/**
 * The few parts of Orca's worker API the plugin's worker uses (`activate(orca)`). Orca writes
 * the full typings with `orca plugin types`; these are kept by hand so that the build and CI
 * need no Orca. Host API 1.10.
 */

export type StatusBarTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';

export interface StatusBarUpdate {
  id: string;
  text?: string;
  icon?: 'bell' | 'warning' | 'gauge' | 'refresh';
  tone?: StatusBarTone;
  tooltip?: string;
  visible?: boolean;
}

export interface OrcaWorkerApi {
  panels: {
    /** Answers the panel's `orca.plugin.request(name)`; the answer is JSON, at most 1 MiB. */
    handle(name: string, handler: (input: unknown) => unknown): { dispose(): void };
    /** Tells every open panel (`orca.plugin.on(event)`); at most 256 KiB. */
    post(event: string, payload?: unknown): void;
  };
  host: {
    call(method: 'statusBar.update', params: StatusBarUpdate): Promise<unknown>;
  };
  /** Lands in `orca plugin logs local.cockpit`. */
  log(message: string): void;
}
