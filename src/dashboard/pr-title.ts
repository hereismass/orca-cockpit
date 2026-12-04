import { firstLine, type Runner } from '../lib/exec.js';
import { obj, str } from '../lib/json.js';
import type { JsonItem } from '../output.js';
import { TICKET_REF } from '../start-work-rule.js';
import { prKey } from '../ticket-move-rule.js';
import { type TicketTie, titleHasId, titleWithId } from '../ticket-tie-rule.js';
import { CockpitError } from './store.js';

const READ = `query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { title state author { login } } }
}`;
const TIMEOUT_MS = 30_000;

export interface Renamed {
  outcome: 'added' | 'already';
  /** The ticket's ID, as it now is in the title. */
  id: string;
  /** The pull request's page, to read it again. */
  url: string;
}

const fail = (message: string) => new CockpitError('title', message);

/**
 * Appends " (ABC-123)" to the title of the pull request Add ticket tied a ticket to, so that
 * Notion's GitHub connection can link them: cockpit's one write to GitHub. The ticket, its ID
 * and the pull request come from the store, never from the panel: the owner's ticket with an
 * ID of the strict shape (`TICKET_REF`; for a ticket just created, Notion's own answer when the
 * store does not show it yet), and the pull request of its tie, still one of the
 * owner's open ones (`pr_waiting`). GitHub is then asked again, just before the write: the pull
 * request must be open and its author the signed-in account, and the ID is appended to the
 * title GitHub gives now, never to a stored copy; a title that holds the ID already is left as
 * it is. The new title goes in the request body, on `gh`'s standard input, and only the title
 * is sent.
 */
export async function addIdToTitle(
  run: Runner,
  items: JsonItem[],
  ticketId: string,
  created: string | null,
): Promise<Renamed> {
  // The owner's, or one just taken from Ready for dev (the store says so after its next read).
  const ticket = items.find(
    (i) =>
      i.id === ticketId &&
      i.kind === 'task' &&
      i.goneAt === null &&
      (i.data.mine === true || i.data.ready === true),
  );
  if (!ticket)
    throw fail('My work does not list this ticket now. Retry the title once it shows again.');
  // Add ticket's Create: Notion's answer may hold the ID before a sync shows it.
  const id = str(ticket.data.taskId) ?? created;
  if (!id)
    throw fail(
      'Notion has not given this ticket an ID yet. Retry the title once My work shows the ticket’s ID.',
    );
  if (!TICKET_REF.test(id)) throw fail('This ticket has no ID like ABC-123 to put in a title.');
  // Checked when the tie was made: one of the owner's open pull requests (`PR_KEY`).
  const pr = (ticket.data.tie as TicketTie | undefined)?.pr;
  if (!pr) throw fail('This ticket is tied to no pull request.');
  const { repo, number } = pr;
  const [owner, name] = repo.split('/');
  const open = items.some(
    (i) => i.kind === 'pr_waiting' && i.goneAt === null && prKey(i.data) === prKey(pr),
  );
  if (!open) throw fail('The pull request is no longer one of your open ones. Refresh My work.');
  const url = `https://github.com/${owner}/${name}/pull/${number}`;

  const read = await run(
    'gh',
    [
      ...['api', 'graphql', '--hostname', 'github.com', '-f', `query=${READ}`],
      ...['-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`],
    ],
    { timeoutMs: TIMEOUT_MS },
  );
  const data = obj(parsed(read.stdout)?.data);
  const node = obj(obj(data?.repository)?.pullRequest);
  const viewer = str(obj(data?.viewer)?.login);
  const title = str(node?.title);
  if (read.code !== 0 || !node || !viewer || title === null)
    throw fail(
      `GitHub did not show the pull request (${firstLine(read.stderr) || 'no answer'}). Check gh's sign-in, then retry.`,
    );
  if (node.state !== 'OPEN') throw fail('The pull request is no longer open.');
  if (str(obj(node.author)?.login)?.toLowerCase() !== viewer.toLowerCase())
    throw fail('The pull request is not yours: cockpit changes only your own.');
  if (titleHasId(title, id)) return { outcome: 'already', id, url };
  const next = titleWithId(title, id);
  if (!next) throw fail('The title would be longer than GitHub allows.');

  const write = await run(
    'gh',
    [
      ...['api', '--hostname', 'github.com', '--method', 'PATCH'],
      ...[`repos/${owner}/${name}/pulls/${number}`, '--input', '-'],
    ],
    { timeoutMs: TIMEOUT_MS, input: JSON.stringify({ title: next }) },
  );
  if (write.code !== 0 || str(parsed(write.stdout)?.title) !== next)
    throw fail(
      `GitHub did not confirm the new title (${firstLine(write.stderr) || 'no answer'}). Check the pull request, then retry.`,
    );
  return { outcome: 'added', id, url };
}

/** `gh`'s answer as a JSON object, else undefined. */
function parsed(stdout: string) {
  try {
    return obj(JSON.parse(stdout));
  } catch {
    return undefined;
  }
}
