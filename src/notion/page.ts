import { arr, bool, type Json, num, obj, str } from '../lib/json.js';
import { visible } from '../lib/words.js';
import { type NotionDeps, NotionError, readCall } from './api.js';
import { pageUrl, REQUEST_GAP_MS } from './query.js';
import { withAccessToken } from './token.js';

/**
 * `cockpit notion page`: one page, read for the bot that asked and never stored or logged. Its
 * title, properties and content are other people's words.
 *
 * Docs, as read on 2026-12-03: https://developers.notion.com/reference/retrieve-a-page,
 * …/get-block-children, …/block, …/page-property-values.
 */

/** The content is cut here: a brief needs the start of a page, not all of a long one. */
const CONTENT_MAX = 20_000;
/** One property's text is cut here. */
const VALUE_MAX = 2_000;
/** Reads of children, 100 blocks each: past this the content is cut. */
const MAX_BLOCK_READS = 10;
/** Nested blocks are read this deep; deeper ones are left out. */
const MAX_DEPTH = 3;

const ID32 = /^[0-9a-f]{32}$/;
/**
 * Retrieve a page gives at most 25 items of a title, rich text, people or relation property, and
 * says nothing when it cut (a relation alone has `has_more`): at 25 there may be more.
 */
const NOTION_LIST_MAX = 25;
const LISTS = new Set(['title', 'rich_text', 'people', 'relation']);

/**
 * The page id in `input`: an id (32 hex digits, dashes allowed), or a link to a page on
 * `notion.so` or a `notion.site`. A link is never fetched or opened, only read for the id: the
 * `p` of a page opened over a database (`?p=`), else the id at the end of the path. Null when it
 * is neither.
 */
export function pageIdFrom(input: string): string | null {
  const text = input.trim();
  const bare = text.replace(/-/g, '').toLowerCase();
  if (ID32.test(bare)) return bare;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const host = url.hostname;
  const onNotion =
    host === 'notion.so' || host === 'www.notion.so' || host.endsWith('.notion.site');
  if (url.protocol !== 'https:' || !onNotion || url.username || url.password) return null;
  const peek = (url.searchParams.get('p') ?? '').replace(/-/g, '').toLowerCase();
  if (ID32.test(peek)) return peek;
  const last = url.pathname.replace(/\/+$/, '').split('/').pop() ?? '';
  const m = /([0-9a-f]{32})$/i.exec(last.replace(/-/g, ''));
  return m ? (m[1] as string).toLowerCase() : null;
}

export interface PageProperty {
  name: string;
  type: string;
  value: string | number | boolean | string[] | null;
  /** The value may be incomplete: Notion's 25 items, or text cut at `VALUE_MAX`. */
  valueCut: boolean;
}

export interface NotionPage {
  id: string;
  url: string;
  title: string;
  createdAt: string | null;
  lastEditedAt: string | null;
  inTrash: boolean;
  properties: PageProperty[];
  content: string;
  contentCut: boolean;
}

function plain(rich: unknown): string {
  return arr(rich)
    .map((t) => str(obj(t)?.plain_text) ?? '')
    .join('');
}

function cut(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** A user as Notion gives it: a name only with the connection's user information. */
const person = (u: unknown) => str(obj(u)?.name) ?? str(obj(u)?.id) ?? '';

/** A property's value in plain form: text, a number, a yes or no, a list of texts, or null. */
function value(type: string, p: Json): PageProperty['value'] {
  const v = p[type];
  switch (type) {
    case 'title':
    case 'rich_text':
      return cut(plain(v), VALUE_MAX);
    case 'number':
      return num(v);
    case 'checkbox':
      return bool(v);
    case 'select':
    case 'status':
      return str(obj(v)?.name);
    case 'multi_select':
      return arr(v).map((o) => str(obj(o)?.name) ?? '');
    case 'date': {
      const start = str(obj(v)?.start);
      const end = str(obj(v)?.end);
      return start ? (end ? `${start} → ${end}` : start) : null;
    }
    case 'string':
      return str(v);
    case 'boolean':
      return bool(v);
    case 'url':
    case 'email':
    case 'phone_number':
    case 'created_time':
    case 'last_edited_time':
      return str(v);
    case 'people':
      return arr(v).map(person);
    case 'created_by':
    case 'last_edited_by':
      return person(v) || null;
    case 'relation':
      return arr(v).map((r) => (str(obj(r)?.id) ?? '').replace(/-/g, ''));
    case 'files':
      return arr(v).map((f) => str(obj(f)?.name) ?? '');
    case 'unique_id': {
      const n = num(obj(v)?.number);
      const prefix = str(obj(v)?.prefix);
      return n === null ? null : prefix ? `${prefix}-${n}` : String(n);
    }
    case 'formula': {
      const f = obj(v);
      const t = str(f?.type);
      return f && t && t !== 'formula' ? value(t, f) : null;
    }
    case 'rollup': {
      const r = obj(v);
      const t = str(r?.type);
      if (!r || !t) return null;
      if (t === 'array')
        return arr(r.array).flatMap((x) => {
          const item = obj(x);
          const it = str(item?.type);
          const one = item && it ? value(it, item) : null;
          return one === null ? [] : Array.isArray(one) ? one : [String(one)];
        });
      return value(t, r);
    }
    default:
      return null;
  }
}

/** One block as a line of text, or null for a block that holds no words (an image, a divider). */
function line(b: Json): string | null {
  const type = str(b.type);
  const body = type ? obj(b[type]) : undefined;
  if (!type || !body) return null;
  const text = plain(body.rich_text);
  switch (type) {
    case 'paragraph':
    case 'quote':
    case 'callout':
    case 'toggle':
      return type === 'quote' ? `> ${text}` : text;
    case 'heading_1':
      return `# ${text}`;
    case 'heading_2':
      return `## ${text}`;
    case 'heading_3':
      return `### ${text}`;
    case 'bulleted_list_item':
      return `- ${text}`;
    case 'numbered_list_item':
      return `1. ${text}`;
    case 'to_do':
      return `[${body.checked === true ? 'x' : ' '}] ${text}`;
    case 'code':
      return text;
    case 'child_page':
    case 'child_database':
      return `(${type === 'child_page' ? 'page' : 'database'}: ${str(body.title) ?? ''})`;
    case 'table_row':
      return arr(body.cells).map(plain).join(' | ');
    case 'bookmark':
    case 'embed':
    case 'link_preview':
      return str(body.url);
    case 'equation':
      return str(body.expression);
    default:
      return null;
  }
}

/**
 * The page's title, properties and content as plain text. Notion's 404 (or 403) means the
 * connection was not given the page: it says so and what to do.
 */
export async function readPage(deps: NotionDeps, id: string): Promise<NotionPage> {
  return withAccessToken(deps, async (token) => {
    let first = true;
    // One request after another, at the collector's pace: Notion's limit is per connection.
    const get = async (path: string) => {
      if (!first) await deps.sleep(REQUEST_GAP_MS);
      first = false;
      return readCall(deps, token, 'GET', path);
    };
    let page: Json;
    try {
      page = await get(`/v1/pages/${id}`);
    } catch (e) {
      if (e instanceof NotionError && (e.status === 404 || e.status === 403))
        throw new NotionError(
          `Notion: cockpit's connection cannot see the page ${id}. It reads only the pages and databases shared with it (your task databases); share this page with the connection in Notion (its ••• menu, Connections) for cockpit to read it`,
          e.status,
          e.code,
        );
      throw e;
    }
    const properties: PageProperty[] = [];
    let title = '';
    for (const [name, v] of Object.entries(obj(page.properties) ?? {})) {
      const p = obj(v);
      const type = str(p?.type);
      if (!p || !type) continue;
      const raw = value(type, p);
      const val =
        typeof raw === 'string'
          ? visible(raw)
          : Array.isArray(raw)
            ? raw.map((x) => visible(x))
            : raw;
      if (type === 'title') title = typeof val === 'string' ? val : '';
      const valueCut =
        (LISTS.has(type) && (p.has_more === true || arr(p[type]).length >= NOTION_LIST_MAX)) ||
        ((type === 'title' || type === 'rich_text') && plain(p[type]).length > VALUE_MAX);
      properties.push({
        name: cut(visible(name, { oneLine: true }), 200),
        type,
        value: val,
        valueCut,
      });
    }

    const lines: string[] = [];
    let length = 0;
    let reads = 0;
    let complete = true;
    const walk = async (parent: string, depth: number): Promise<void> => {
      let cursor: string | null = null;
      do {
        if (reads === MAX_BLOCK_READS || length > CONTENT_MAX) {
          complete = false;
          return;
        }
        reads++;
        const qs = `page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ''}`;
        const body = await get(`/v1/blocks/${parent}/children?${qs}`);
        for (const r of arr(body.results)) {
          const b = obj(r);
          if (!b || b.in_trash === true) continue;
          const text = line(b);
          if (text !== null) {
            const l = `${'  '.repeat(depth)}${visible(text)}`;
            lines.push(l);
            length += l.length + 1;
          }
          const child = str(b.id)?.replace(/-/g, '');
          const nested = b.type !== 'child_page' && b.type !== 'child_database';
          if (b.has_children === true && nested && child && ID32.test(child)) {
            if (depth + 1 < MAX_DEPTH) await walk(child, depth + 1);
            else complete = false;
          }
        }
        cursor = body.has_more === true ? str(body.next_cursor) : null;
      } while (cursor);
    };
    await walk(id, 0);
    const all = lines.join('\n');
    return {
      id,
      url: pageUrl(id),
      title,
      createdAt: str(page.created_time),
      lastEditedAt: str(page.last_edited_time),
      inTrash: page.in_trash === true,
      properties,
      content: cut(all, CONTENT_MAX),
      contentCut: !complete || all.length > CONTENT_MAX,
    };
  });
}
