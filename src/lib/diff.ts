export type FieldValue = string | number | boolean | null;
export interface FieldChange {
  field: string;
  from: FieldValue;
  to: FieldValue;
}

/**
 * Flattens a value into paths with scalar leaves:
 * `{ checks: { state: 'success' }, agents: [{ id: 'p1', state: 'done' }] }` gives
 * `checks.state = 'success'` and `agents[p1].state = 'done'`.
 *
 * A list element that is an object with a string or number `id` is keyed by that id, so that
 * removing, adding or reordering one element does not show up as a change to the others.
 * Other list elements are keyed by their position among the elements without an id
 * (`tags.0`), so keyed elements coming and going do not shift them. Inside `[...]`, `\` and
 * `]` are escaped with a backslash. A repeated id gets `#2`, `#3`, ... in order of appearance,
 * so removing the first of two elements with the same id shows as a change to `[id]` and the
 * removal of `[id#2]`.
 * Empty objects and lists are kept as the leaves `{}` and `[]` so that emptying a list shows up.
 */
export function flatten(value: unknown, prefix: string, out: Map<string, FieldValue>): void {
  if (value === undefined) return;
  if (value === null || typeof value !== 'object') {
    out.set(prefix, toScalar(value));
    return;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      out.set(prefix, '[]');
      return;
    }
    const used = new Map<string, number>();
    let position = 0;
    for (const v of value) {
      const id = elementId(v);
      if (id === null) {
        flatten(v, `${prefix}.${position++}`, out);
        continue;
      }
      const n = (used.get(id) ?? 0) + 1;
      used.set(id, n);
      flatten(v, `${prefix}[${escapeKey(n === 1 ? id : `${id}#${n}`)}]`, out);
    }
    return;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) {
    out.set(prefix, '{}');
    return;
  }
  for (const [k, v] of entries) flatten(v, prefix ? `${prefix}.${k}` : k, out);
}

function elementId(v: unknown): string | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return null;
  const id = (v as { id?: unknown }).id;
  if (typeof id === 'string' && id !== '') return id;
  if (typeof id === 'number' && Number.isFinite(id)) return String(id);
  return null;
}

function escapeKey(key: string): string {
  return key.replace(/[\\\]]/g, (c) => `\\${c}`);
}

function toScalar(value: unknown): FieldValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  return String(value);
}

/** Field-level differences between two flattened records, in a stable order. */
export function diffFields(
  before: Map<string, FieldValue>,
  after: Map<string, FieldValue>,
): FieldChange[] {
  const keys = new Set([...before.keys(), ...after.keys()]);
  const out: FieldChange[] = [];
  for (const field of [...keys].sort()) {
    const from = before.has(field) ? (before.get(field) ?? null) : null;
    const to = after.has(field) ? (after.get(field) ?? null) : null;
    if (from !== to) out.push({ field, from, to });
  }
  return out;
}
