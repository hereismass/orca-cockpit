import { dirname, join } from 'node:path';
import type { Json } from '../src/lib/json.js';
import { DS_A, DS_PR, keychain, NOW, OWNER, P, schema } from './notion-fake.js';

export const page = '10000000000040008000000000000001';
export const other = '10000000-0000-4000-8000-000000000002';
export const another = '10000000-0000-4000-8000-000000000003';

const CREATED = '10000000-0000-4000-8000-0000000000c4';

export function notion(db: string) {
  const state = {
    assigned: [other, OWNER],
    status: 'Ready',
    parent: DS_A,
    id: page,
    schema: schema(),
    prField: { id: P.ghRel, type: 'relation', relation: [], has_more: false } as Json,
    denied: '',
    incomplete: false,
    /** The pages of Notion's GitHub pull requests database, as a query by number finds them. */
    prPages: [] as { id: string; url: string }[],
    /** The new ticket's number in Add ticket's create answer, then in each read of it after:
     * none until Notion numbers it. */
    numbers: [] as (number | null)[],
  };
  const patches: Json[] = [];
  /** Add ticket's creates: each POST's body. */
  const creates: Json[] = [];
  const filters: string[][] = [];
  /** Each read of the created page: its query. */
  const reads: string[] = [];
  const made = () => ({
    object: 'page',
    id: CREATED,
    properties: {
      ID: {
        id: P.uid,
        type: 'unique_id',
        unique_id: { prefix: 'AT', number: state.numbers.shift() ?? null },
      },
    },
  });
  const fetch = async (address: string, init: RequestInit) => {
    const u = new URL(address);
    const send = (b: unknown, code = 200) => new Response(JSON.stringify(b), { status: code });
    if (u.pathname === '/v1/users/me')
      return send({ bot: { owner: { type: 'user', user: { id: OWNER } } } });
    if (u.pathname === `/v1/data_sources/${DS_A}`) return send(state.schema);
    if (u.pathname === `/v1/pages/${page}` && init.method === 'GET')
      return send({
        object: 'page',
        id: state.id,
        parent: { type: 'data_source_id', data_source_id: state.parent },
        last_edited_time: NOW.toISOString(),
        properties: {
          ...(u.searchParams.getAll('filter_properties').includes(String(state.prField.id)) && {
            'Github PR': state.prField,
          }),
          Status: { id: P.status, status: { name: state.status } },
          Assigned: {
            id: P.assigned,
            type: 'people',
            people: state.assigned.slice(0, 1).map((id) => ({ id })),
          },
        },
      });
    if (u.pathname === `/v1/pages/${page}/properties/${P.assigned}`) {
      const after = u.searchParams.has('start_cursor');
      const more = !after && state.assigned.length > 1;
      return send({
        object: 'list',
        has_more: more,
        next_cursor: more && !state.incomplete ? 'next' : null,
        results: (after ? state.assigned.slice(1) : state.assigned.slice(0, 1)).map((id) => ({
          type: 'people',
          people: { object: 'user', id },
        })),
      });
    }
    if (u.pathname === `/v1/data_sources/${DS_PR}/query`)
      return send({
        object: 'list',
        has_more: false,
        results: state.prPages.map((p) => ({
          object: 'page',
          id: p.id,
          properties: { _external_object_url: { url: p.url } },
        })),
      });
    if (u.pathname === '/v1/pages' && init.method === 'POST') {
      creates.push(JSON.parse(String(init.body)));
      if (state.denied) return send({ code: state.denied, message: 'private page words' }, 403);
      return send(made());
    }
    if (u.pathname === `/v1/pages/${CREATED.replaceAll('-', '')}` && init.method === 'GET') {
      reads.push(u.search);
      return send(made());
    }
    if (u.pathname === `/v1/pages/${page}` && init.method === 'PATCH') {
      const props = JSON.parse(String(init.body)).properties;
      patches.push(props);
      filters.push(u.searchParams.getAll('filter_properties'));
      if (state.denied) return send({ code: state.denied, message: 'private page words' }, 403);
      if (props[P.status]) state.status = props[P.status].status.name;
      if (props[P.ghRel]) state.prField = { ...state.prField, ...props[P.ghRel] };
      if (props[P.assigned])
        state.assigned = props[P.assigned].people.map((p: { id: string }) => p.id);
      return send({ object: 'page', id: page });
    }
    throw new Error('Unexpected Notion request');
  };
  return {
    state,
    patches,
    creates,
    reads,
    filters,
    deps: {
      fetch,
      keychain: keychain(),
      lockPath: join(dirname(db), 'lock'),
      now: () => NOW,
      sleep: async () => {},
    },
  };
}
