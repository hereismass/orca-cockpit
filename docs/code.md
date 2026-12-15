# Code

The rules every change is held to. Each one can be checked in a review.

## Simple

- **The smallest change that does the job, and one job per pull request.** The maintainer reads every line.
- **No option, setting, parameter or abstraction until there is a second real use.** A test is not a second use: tests get the clock and the runner injected, not one option per timer.
- **Delete rather than hide.** Dead code, unused exports, fallbacks for versions nobody runs and code kept "just in case" go. Git keeps the history.
- **A file past about 400 lines is split by what it is responsible for** (making a review workspace, preparing its branch), never into a `utils` file.
- **Comments say why**: a source's quirk, the reason for a limit, what was tried and failed. Not what the next line does. A comment that names a file or a number is kept true, or removed.
- **No new dependency without a reason written in the pull request.** Node's own modules come first; today there are two runtime dependencies (`better-sqlite3`, `commander`).
- **One way out.** A collector reaches the world only through its `ctx` (`run`, `items`, `settings`, `notion`), never `child_process`, `fetch` or `process.env` directly. The panel reaches it only through `bridge.ts`.

## Correct

- **Check everything from outside at the edge, then trust it.** A source's output is read with the helpers in `src/lib/json.ts` (every field optional, any type); `settings.json` is checked in `src/settings.ts`; a request from the panel in `dashboard.handle`; an id that becomes a link or an argument against its pattern (`THREAD_ID`, `NOTION_ID`, `githubUrl`). Inside, the types are trusted: no second check of the same value deeper down.
- **One place owns each rule.** A rule the worker and the panel both apply lives in a `src/*-rule.ts` file that both import. A limit or an interval is a named constant in the file that owns it, never a number repeated elsewhere.
- **A collector answers for everything or fails.** It returns every item at its source, or throws; a partial answer says so with `covers` and `warnings` (`src/collectors/types.ts`). Never a short list passed off as complete.
- **Errors are written for the person who reads them**: the owner in the panel, a bot reading `--json`. They name the source or command, what went wrong, and what to do about it, as `notion-tasks` does when Notion will not say who connected it. No bare "failed", no stack.
- **No silent fallbacks.** An unknown shape, a missing field that matters, or a failed call becomes an error or a warning the panel shows, not a default. Where a fallback is the design (the default browser when no Chrome profile has the account), the row says so.
- **Time comes from `now`, passed in.** Stored times are UTC ISO strings; "today" is the Mac's local day (`localDay`). No `new Date()` deep inside logic.

## Fast enough

- **A full sync stays in its budget.** Today, every 10 minutes: GitHub 7 `gh api graphql` calls and 1 `gh api notifications` (each of the 3 searches on its own, side by side, one more per 100 results past the first; the found pull requests' fields, one per 20, and beside them the review threads and last 10 review requests of the owner's own, one per 20, and what tells whether each to review or reviewed is back to the owner, one per 20; the unread notifications, 1 `gh api notifications` per 50 the owner takes part in (at most 10), and who made each unread mention, one per 5; the workspaces' and tickets' pull requests, one more per 20 lookups past the first; the calls of one lookup 3 at once; 2 more per repository whose action shows its release status; no call may run near GitHub's 10-second limit, past which it answers HTTP 502); Orca 1 `orca worktree ps` (also every 2 minutes on its own); Calendar 1 call per calendar (at most 10); Mail 1 search per account (at most 5); Notion about 18 requests for four databases (13, plus 1 per board for its tickets ready for dev and 1 for their projects' names, plus 1 per pull request page an owner's task newly links: the pull request each page names is kept), at most 3 a second; Todoist one look in the Keychain, and when connected 2 requests (1 per 200 active projects, 1 per 200 open tasks). Apart from the sync, while the panel or a browser page is shown (one scan at most every 10 seconds, however many look): 1 `orca ports --all` every 30 seconds, and one `GET /` of 1 second at most per web server it finds in a workspace. A change that adds requests states the new count in the pull request and in `docs/panel.md` (Syncing and pausing). A full sync finishes in under 30 seconds on the maintainer's Mac; every command has a timeout.
- **The panel does no work while rendering that belongs in the model.** Sorting, grouping, matching, dates and wording are pure functions in `plugin/panel/model/`, run once per snapshot; components only lay out what they return.
- **Measure before optimising.** A change made for speed shows the before and after (seconds, or requests) in its pull request. Without a measurement, choose the simpler code.
- **Every timer and background process is listed here.** The two in `syncs.ts` sync nothing while syncing is paused (`pause.ts`). A pull request that adds, removes or changes one changes this list.

| Where                          | What                                                | How often                                                            |
| ------------------------------ | --------------------------------------------------- | -------------------------------------------------------------------- |
| worker, `syncs.ts`             | the sources due (full sync, Orca alone), together   | every 5 s; each after its timing (`syncEvery`, Orca 2 min, `sync`)   |
| worker, `syncs.ts`             | has the local day changed (with calendars)          | every minute                                                         |
| worker, `pause.ts`             | has a `workingHours` boundary passed (pause/resume) | every minute, only with `workingHours`                               |
| worker, `mail-actions.ts`      | mail read again after a mail is opened              | once, 30 s after the last click                                      |
| worker, `store-view.ts`        | the store read again after a change                 | once, 300 ms after it (a watch line's only if it has not been read)  |
| worker, `agent-check.ts`       | Orca's workspaces, until a new review's agent shows | every 3 s for up to 30 s, after a Start review                       |
| worker, `dashboard.ts`         | the Notion tasks read again after a suggested move  | once, after the answer (and after the tasks' sync running, if one)   |
| worker, `dashboard.ts`         | the Notion tasks read again after Start work        | once, when its Notion update is confirmed (after one running)        |
| worker, `dashboard.ts`         | the Todoist tasks read again after Tick done        | once, when Todoist has answered the close (after one running)        |
| worker, `ticket-add.ts`        | the Notion tasks read again after Add ticket        | once, after Link existing's tie, and one running (Create's own sync) |
| worker, `start-work.ts`        | confirm the agent in the new workspace              | every 3 s, 10 looks at most after Start/New work; Check launch once  |
| worker, `work-actions.ts`      | confirm a new agent in the project's main checkout  | every 3 s, up to 10 looks after an agent action                      |
| worker, `wake.ts`              | a failed wake tried again                           | once, a minute later                                                 |
| worker, `wake.ts`              | a bot woken that never took, woken again            | 3 min later, twice in a row at most                                  |
| worker, `browser-page.ts`      | the pairing file removed once its code has expired  | once, 2 min after Open in browser                                    |
| worker, `worker.ts`            | `cockpit watch --json`, started again when it stops | always running; restarts after 2 s to 5 min                          |
| `cockpit watch`, `watch.ts`    | has the store changed                               | every 2 s                                                            |
| panel, `App.tsx`               | the clock, so ages and the Agenda stay right        | every 30 s                                                           |
| panel, `bridge.ts`             | load again while the worker does not answer         | every 15 s                                                           |
| panel, `bridge.ts`             | the workspaces' local servers (`envs.scan`)         | every 30 s and when shown, Orca at most every 10 s                   |
| panel, `bridge.ts`             | an action's answer, else the worker did not answer  | once per action taken on, 10 min after it                            |
| panel, `browser-shim.ts`       | the browser page's stream, opened again if it ends  | 15 s after it ends, until the browser is unpaired                    |
| panel, `WorkspaceControls.tsx` | the Clean up countdown                              | every 250 ms, only while one counts down                             |
| panel, `TicketMove.tsx`        | a suggested move's countdown                        | every 250 ms, only while one counts down                             |
| panel, `ActionLine.tsx`        | a workflow action's countdown                       | every 250 ms, only while one counts down                             |
| panel, `PersonalTasks.tsx`     | Tick done's countdown                               | every 250 ms, only while one counts down                             |
