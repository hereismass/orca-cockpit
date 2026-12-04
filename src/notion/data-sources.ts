import { arr, type Json, obj, str } from '../lib/json.js';
import { type NotionDeps, readCall } from './api.js';
import { NOTION_ID } from './query.js';
import { withAccessToken } from './token.js';

/**
 * The structure of what the connection can see, for `cockpit notion describe`, `connect` and
 * `setup`: its data sources and their properties, never a row.
 */

const MAX_SEARCH_PAGES = 20;
export interface Property {
  id: string | null;
  name: string;
  type: string;
  /** For `select`, `multi_select` and `status`: the option names. */
  options?: string[];
  /** For `status`: its groups (To-do, In progress, Complete) and the options in each. */
  groups?: { name: string; options: string[] }[];
}

/** A data source: in Notion's current API, the table of a database, which holds its schema. */
export interface DataSource {
  databaseId: string | null;
  dataSourceId: string;
  title: string;
  properties: Property[];
}

const NAME_MAX = 200;
const OPTIONS_MAX = 200;

/**
 * Every data source the connection can see, with each property's name and type (and the option
 * names of select, multi-select and status properties). No rows, no page content, no people.
 *
 * Search "can't provide a complete inventory" (post-search), but it is the only listing the API
 * has; the pages and databases picked at sign-in are what it returns.
 */
export async function describeDataSources(deps: NotionDeps): Promise<DataSource[]> {
  return withAccessToken(deps, async (token) => {
    const out: DataSource[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < MAX_SEARCH_PAGES; page++) {
      const body = await readCall(deps, token, 'POST', '/v1/search', {
        filter: { property: 'object', value: 'data_source' },
        page_size: 100,
        ...(cursor ? { start_cursor: cursor } : {}),
      });
      for (const r of arr(body.results)) {
        let ds = obj(r);
        const id = str(ds?.id);
        if (ds?.object !== 'data_source' || !id || !NOTION_ID.test(id)) continue;
        if (ds.in_trash === true || ds.archived === true) continue;
        // A partial result has only `id` and `properties`: fetch the whole data source.
        if (!Array.isArray(ds.title)) {
          ds = await readCall(deps, token, 'GET', `/v1/data_sources/${id}`);
        }
        out.push(dataSource(id, ds));
      }
      cursor = body.has_more === true ? str(body.next_cursor) : null;
      if (!cursor) break;
    }
    return out;
  });
}

function plain(richText: unknown): string {
  return arr(richText)
    .map((t) => str(obj(t)?.plain_text) ?? '')
    .join('');
}

function cut(s: string): string {
  return s.length > NAME_MAX ? `${s.slice(0, NAME_MAX)}…` : s;
}

function dataSource(id: string, ds: Json): DataSource {
  const parent = obj(ds.parent);
  const databaseId = parent?.type === 'database_id' ? str(parent.database_id) : null;
  const properties: Property[] = [];
  for (const [key, v] of Object.entries(obj(ds.properties) ?? {})) {
    const p = obj(v);
    const type = str(p?.type);
    if (!p || !type) continue;
    const prop: Property = { id: str(p.id), name: cut(str(p.name) ?? key), type: cut(type) };
    if (type === 'select' || type === 'multi_select' || type === 'status') {
      const conf = obj(p[type]);
      const options = arr(conf?.options)
        .map((o) => ({ id: str(obj(o)?.id), name: str(obj(o)?.name) }))
        .filter((o): o is { id: string | null; name: string } => o.name !== null)
        .slice(0, OPTIONS_MAX);
      prop.options = options.map((o) => cut(o.name));
      if (type === 'status') {
        const byId = new Map(options.map((o) => [o.id, o.name]));
        prop.groups = arr(conf?.groups).flatMap((g) => {
          const group = obj(g);
          const name = str(group?.name);
          if (!group || !name) return [];
          const names = arr(group.option_ids)
            .map((oid) => byId.get(str(oid)))
            .filter((n): n is string => n !== undefined)
            .map(cut);
          return [{ name: cut(name), options: names }];
        });
      }
    }
    properties.push(prop);
  }
  return {
    databaseId: databaseId && NOTION_ID.test(databaseId) ? databaseId : null,
    dataSourceId: id,
    title: cut(plain(ds.title)) || '(untitled)',
    properties,
  };
}

/** How many databases the data sources belong to (a database may hold several). */
export function countDatabases(list: DataSource[]): number {
  return new Set(list.map((d) => d.databaseId ?? d.dataSourceId)).size;
}
