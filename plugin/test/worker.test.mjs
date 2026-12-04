// The built worker (dist/plugin/worker.js) over Orca's stand-in host, with a stand-in `cockpit`
// first on the PATH (invented data, no store, no network, no `orca` run). `orca plugin test`
// runs it.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, assert, mountWorker, test } from 'orca/testing';
import * as main from '../worker.js';

const fakeBin = fileURLToPath(new URL('./fake-bin', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'cockpit-plugin-test-'));
const log = join(scratch, 'calls.log');
process.env.PATH = `${fakeBin}:${process.env.PATH ?? ''}`;
process.env.FAKE_COCKPIT_LOG = log;
// No settings file here: the defaults, and never the owner's.
process.env.COCKPIT_SETTINGS = join(scratch, 'settings.json');

let worker;
afterEach(async () => {
  await worker?.deactivate();
  worker = undefined;
});

const calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean);
const settle = () => new Promise((r) => setTimeout(r, 400));

/** An action: answered `{ pending }` at once, then by an `answer` post. */
async function act(name, input) {
  const first = await worker.request(name, input);
  assert.equal(typeof first.pending, 'string');
  for (let i = 0; i < 50; i++) {
    const post = worker.posts.find(
      (p) => p.event === 'answer' && p.payload.ticket === first.pending,
    );
    if (post) return post.payload.body;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`no answer to ${name}`);
}

test('loads the dashboard without paths, prompts or the store path', async () => {
  worker = await mountWorker(main);
  const d = await worker.request('dashboard.load');
  assert.equal(d.ok, true);
  assert.equal(d.status.store, undefined);
  const ws = d.show.items.find((i) => i.kind === 'workspace');
  assert.match(ws.id, /^orca-workspaces:workspace:w:[0-9a-f]{16}$/);
  assert.equal(ws.data.path, undefined);
  assert.equal(ws.data.worktreeId, undefined);
  assert.equal(ws.data.agents[0].prompt, undefined);
  assert.ok(!JSON.stringify(d).includes('/Users/example'));
  assert.equal(d.session.bot.name, 'Bot');
  assert.equal(d.sync.everyMs, 600_000);
  assert.deepEqual(d.sync.byCollector, {
    'github-prs': 600_000,
    'orca-workspaces': 120_000,
    'todoist-tasks': 600_000,
  });
  assert.deepEqual(worker.refusals, []);
});

test('keeps a status bar count, and runs only cockpit for the store', async () => {
  worker = await mountWorker(main);
  await worker.request('dashboard.load');
  await settle();
  const bar = worker.host.calls.filter((c) => c.method === 'statusBar.update').at(-1)?.params;
  assert.equal(bar?.text, '1 to review');
  assert.equal(bar?.tone, 'accent');
  for (const c of calls()) {
    assert.match(c, /^(status|show (all|workspace)|messages list|notes list|watch|sync)\b/);
  }
  // A worker that starts wakes nobody and writes nothing.
  assert.ok(!calls().some((c) => c.startsWith('worker ')));
  assert.deepEqual(worker.refusals, []);
});

test('takes an action on at once and answers it with a post', async () => {
  worker = await mountWorker(main);
  const refused = await act('cleanup.remove', { id: 'orca-workspaces:workspace:w:0000' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'not_found');
  const bad = await act('messages.send', { text: '   ' });
  assert.equal(bad.error.code, 'empty');
  assert.deepEqual(worker.refusals, []);
});
