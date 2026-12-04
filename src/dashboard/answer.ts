import { JSON_VERSION } from '../output.js';

/** A refusal or failure, as every request answers it. */
export interface Refusal {
  version: number;
  ok: false;
  error: { code: string; message: string };
  /** With a review refused because one exists or is being made. */
  workspace?: unknown;
  retryAfterMs?: number;
}

export const refusal = (code: string, message: string, extra: Partial<Refusal> = {}): Refusal => ({
  version: JSON_VERSION,
  ok: false,
  error: { code, message },
  ...extra,
});

export const done = (body: object) => ({ version: JSON_VERSION, ok: true, ...body });
