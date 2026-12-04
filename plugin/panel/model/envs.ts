import type { LocalEnv } from './contract.js';

/** A local server's chip: its page's title, else its process's name; its port always. */
export function envLabel(e: LocalEnv): { name: string; port: string } {
  return { name: e.title ?? e.process ?? 'server', port: `:${e.port}` };
}
