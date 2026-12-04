/** Small readers for untrusted JSON: every field is optional and may have the wrong type. */

export type Json = Record<string, unknown>;

export function obj(v: unknown): Json | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : undefined;
}

export function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

export function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

export function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function bool(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null;
}

export function lower(v: unknown): string | null {
  return typeof v === 'string' ? v.toLowerCase() : null;
}

export function truncate(v: string | null, max: number): string | null {
  if (v === null) return null;
  return v.length > max ? `${v.slice(0, max)}…` : v;
}
