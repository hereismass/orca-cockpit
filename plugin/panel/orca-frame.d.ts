/**
 * The few parts of Orca's frame API (the global `orca` in an HTML panel) the panel uses. Orca
 * writes the full typings with `orca plugin types`; these are kept by hand so that the build
 * and CI need no Orca. Host API 1.10.
 */
interface OrcaDisposable {
  dispose(): void;
}

interface OrcaFrameApi {
  plugin: {
    /** Asks the plugin's own worker (`orca.panels.handle`); rejects with a `code`. */
    request(name: string, input?: unknown, opts?: { timeoutMs?: number }): Promise<unknown>;
    /** Hears what the worker posts (`orca.panels.post`). */
    on(event: string, handler: (payload: unknown) => void): OrcaDisposable;
  };
  host: {
    call(method: 'shell.openExternal', params: { url: string }): Promise<{ opened: boolean }>;
  };
  on(event: 'theme', handler: (theme: unknown) => void): OrcaDisposable;
}

declare const orca: OrcaFrameApi;
