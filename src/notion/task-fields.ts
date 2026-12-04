import { type Json, obj, str } from '../lib/json.js';

/** Property IDs come percent-encoded in the schema and plain in a page's properties. */
export function decoded(id: string): string {
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

export function propertyOf(page: Json, id: string): Json | undefined {
  for (const v of Object.values(obj(page.properties) ?? {})) {
    const p = obj(v);
    if (p && (p.id === id || p.id === decoded(id))) return p;
  }
  return undefined;
}

/** A ticket's ID as Notion shows it (`ABC-123`, or the number alone), from its unique ID
 * property; null until Notion has numbered it. */
export function taskIdOf(page: Json, uniqueId: string): string | null {
  const unique = obj(propertyOf(page, uniqueId)?.unique_id);
  const number = typeof unique?.number === 'number' ? unique.number : null;
  const prefix = str(unique?.prefix);
  return number === null ? null : prefix ? `${prefix}-${number}` : String(number);
}

export interface PrProperty {
  id: string;
  type: 'relation' | 'url';
  /** The related data source ID, when visible. */
  target: string | null;
}

/** Notion can omit a relation from a board's schema when its target is no longer shared. */
export function knownPrFields(rows: { data: Record<string, unknown> }[]) {
  const boards = new Map<string, Set<string>>();
  for (const { data } of rows) {
    if (typeof data.dataSource !== 'string' || !Array.isArray(data.prFields)) continue;
    const ids = boards.get(data.dataSource) ?? new Set<string>();
    for (const f of data.prFields) if (typeof f?.id === 'string') ids.add(f.id);
    boards.set(data.dataSource, ids);
  }
  return boards;
}

/** Look at the raw field, not the list of links that resolved to GitHub PRs. */
export function prFieldEvidence(page: Json, links: PrProperty[], known: Iterable<string>) {
  return [...new Set([...known, ...links.map((l) => l.id)])].sort().map((id) => {
    const link = links.find((l) => l.id === id);
    const field = propertyOf(page, id);
    const empty =
      !!link &&
      field?.type === link.type &&
      (link.type === 'url'
        ? field.url === null
        : link.target !== null &&
          Array.isArray(field.relation) &&
          field.relation.length === 0 &&
          field.has_more === false);
    return { id, empty };
  });
}
