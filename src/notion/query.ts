import { arr, type Json, obj, str } from '../lib/json.js';

/** One read of Notion's API, one after another at the collector's pace. */
export type Call = (method: 'GET' | 'POST', path: string, body?: Json) => Promise<Json>;

/** 100 pages per request (Notion's largest), so 1000 pages per query. */
export const MAX_PAGES = 10;

/** A Notion id (a page, a person, a data source): 32 hex digits, with or without a UUID's dashes. */
export const NOTION_ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
/** An id as a key: Notion writes ids with and without dashes. */
export const notionKey = (id: string) => id.replace(/-/g, '').toLowerCase();
/** A value from Notion as an id's key, when it is an id; else null. */
export const idKey = (v: unknown) =>
  typeof v === 'string' && NOTION_ID.test(v) ? notionKey(v) : null;

/** Lower case, with the dashes of a UUID: as Notion's API writes ids. */
export function notionId(id: string): string {
  const hex = notionKey(id);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Every page a query gives, at most `MAX_PAGES` pages of 100, and whether that was all. */
export async function queryAll(
  call: Call,
  path: string,
  filter: Json | null,
): Promise<{ pages: Json[]; complete: boolean }> {
  const pages: Json[] = [];
  let cursor: string | null = null;
  for (let n = 0; ; n++) {
    if (n === MAX_PAGES) return { pages, complete: false };
    const body = await call('POST', path, {
      ...(filter ? { filter } : {}),
      page_size: 100,
      ...(cursor ? { start_cursor: cursor } : {}),
    });
    for (const r of arr(body.results)) {
      const page = obj(r);
      if (page?.object === 'page' && page.in_trash !== true) pages.push(page);
    }
    cursor = body.has_more === true ? str(body.next_cursor) : null;
    if (!cursor) return { pages, complete: true };
  }
}

/** Notion's limit for queries is about 3 requests a second per connection. */
export const REQUEST_GAP_MS = 350;

/** The page's address in Notion, from its id alone: no title in it, nothing from the page. */
export function pageUrl(pageId: string): string {
  return `https://www.notion.so/${pageId.replace(/-/g, '').toLowerCase()}`;
}
