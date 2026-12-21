# cockpit

cockpit is a dashboard panel inside [Orca](https://github.com/stablyai/orca), in its right sidebar. It puts your workday and your personal day in one place: today's calendar, your unread mail, the pull requests waiting for your review, your own work across GitHub, Orca's workspaces and Notion, the tickets ready for dev, and your Todoist tasks.

You can act from it too. Start work on a ticket, or a review, with your agent in a new workspace. Clean up a workspace you are done with. File a mail as a task, or chat about a task, with your bot. Run your own work actions. cockpit runs on your Mac, only reads your accounts as it syncs, and changes something only when you click.

<p>
<img src="docs/screenshots/panel-500-dark.png" width="49%" alt="The panel at 500 px in Orca's dark theme, invented data">
<img src="docs/screenshots/panel-500-light.png" width="49%" alt="The panel at 500 px in Orca's light theme, the same invented data">
</p>

## Features

Your day:

- **Agenda**: today's events from your Google calendars, with Join for a call.
- **Mail**: unread mail of the last 7 days from your Google accounts; a click opens the thread as the right account.
- **Personal tasks**: your open Todoist tasks, the soonest due first; tick one done from the panel.

Your work:

- **To review**: the pull requests waiting for your review, with their Notion tickets. Those answered since your last review or comment, or where someone mentioned you, come first under **Back to you**, saying who did what, with the ones you reviewed that no longer ask you; other unread GitHub mentions of you are under **Mentions**, each with **Dismiss**; the ones you reviewed that wait on their author, with your verdict and any review workspace left, are folded at the bottom under **Waiting on author**.
- **My work**: one row per piece of work, with its Notion ticket, its pull requests and its Orca workspaces together.
- Your open pull requests say whom they wait on, since when, and how many review comments wait for your answer.
- **Ready for dev**: the tickets nobody has taken yet, a count per board.
- A workspace's local web servers (Storybook, your app), one click away.

Act from the panel:

- **Start work** on a ticket: a new workspace with your agent and a planning prompt; once the agent runs, the ticket is in progress in Notion and assigned to you.
- **New work**: the same for work with no ticket yet.
- **Start review** on a pull request: a workspace on its branch, with your agent and your review prompt.
- **Suggested moves**: → Code Review or → Done on a ticket, when its pull requests say it is time.
- **Add ticket**: tie work with no ticket to one, or create it in Notion.
- **Clean up** a workspace you are done with, and its branch once merged.
- **Work actions**: buttons of your own, to start an agent in a project, run a GitHub workflow or open a link.

With an Orca bot, optional:

- Write to your bot from the panel's message box.
- **→ Todoist** on a mail asks your bot to file it as a task.
- **Chat** on a task talks it over with your bot.
- A morning brief from your bot, if you want one.
- A chip per bot, its dot green while it works.
- Your bots read what the panel shows through the `cockpit` command, with `--json`.

And:

- Each source's state at a glance, and a clear line when a sync fails.
- Pause syncing by hand, or outside your working hours.
- The panel full screen in a browser, on a second screen.

## Requirements

- macOS, git and Node 26 or later.
- The [`gh`](https://cli.github.com) CLI, signed in to github.com (GitHub Enterprise hosts are not supported).
- [Orca](https://github.com/stablyai/orca) 1.4.263 or later, with its command line tool.
- Optional: Google accounts connected in Orca (Agenda, Mail), a Notion integration of your own (My work's tickets, Ready for dev), a Todoist API token (Personal tasks), and an Orca bot (the message box, a morning brief).

## Install

Paste this one line to your coding agent:

> Install and set up cockpit by following INSTALL.md in `https://github.com/hereismass/orca-cockpit`

It clones cockpit, runs the install and goes through `cockpit setup` with you ([INSTALL.md](INSTALL.md)), asking you to do what only you can (the plugin's approval, sign-ins, tokens); it never handles a token.

**By hand**, from a clone:

```sh
git clone https://github.com/hereismass/orca-cockpit ~/code/cockpit
~/code/cockpit/scripts/install.sh
```

The script, which can be run again, builds the clone under Node 26 or later, writes `~/.local/bin/cockpit` naming that Node's binary and the clone's `dist/cli.js` (keeping a different one as `cockpit.backup-<time>`), and asks Orca to install the plugin. Run it in the main clone, not a linked worktree, and again if that Node is removed. The plugin runs `cockpit` on the `PATH` Orca gives its plugins (your login shell's). Then `cockpit setup status` ([Set up](#set-up)).

**The plugin's approval is yours**: read what Orca prints the plugin would be granted, then run its `--approve` command yourself. The plugin asks for no capability: it gets a panel, a status bar item, and its own code in a separate Node process with your account's access.

When something is wrong: `orca plugin list --json` (is `local.cockpit` enabled, its worker running?), `orca plugin logs local.cockpit`, `orca plugin restart local.cockpit`. "cockpit's worker is not answering" in the panel, or `cockpit ?` in the status bar, usually means `cockpit` is not on Orca's `PATH`, or is older than the plugin. "cockpit's worker would not load the panel: the store's answer is … KB, past the 1 MiB Orca lets the panel load" means the store holds more than Orca passes to a panel; it names the kind of row that fills most of it, and `cockpit show <kind> --json` lists them.

## Set up

After Install, `cockpit setup` fills `settings.json` one step at a time, so a person or their coding agent can follow it. Every step takes flags and never asks a question, and can be run again. Setup never asks for or prints a token: the steps marked **yourself** ask for a secret, a sign-in or an install, so you do them. Every step and flag is in [docs/setup.md](docs/setup.md#set-up).

1. `cockpit setup status`: each step, `done`, `missing` or `optional`, with what moves it on, and `next`. Run it first and after each step. Its first step checks the requirements above, each with how to fix it.
2. Google, for the Agenda and Mail: Orca needs a Google client first, which you create or import yourself (`orca google status` says whether it has one; [INSTALL.md](INSTALL.md#5-set-up-step-by-step) says how). Then connect your accounts in Orca yourself (`orca google connect`), then `cockpit setup google` lists them with their calendars, and `--calendar` and `--mail` write the ones to show.
3. Notion, for My work and Ready for dev: create the integration as [Notion](#notion) says and run `cockpit notion connect` yourself. Then `cockpit setup notion` lists the databases it sees, and `--add` adds a board.
4. Todoist, for Personal tasks: `cockpit todoist connect` yourself.
5. Launch, optional: `cockpit setup launch` shows Orca's default agent, which Start work, Start review and agent actions start, and sets the models Start work offers, or a launcher of your own.
6. Work actions, optional, the buttons under the header: `cockpit setup action` lists, adds and removes them.
7. Bot, optional, for the message box, a mail's **→ Todoist** and a morning brief: create a bot in Orca yourself, then tell it "Set yourself up for cockpit by following bot/SETUP.md in `<clone>`" ([bot/SETUP.md](bot/SETUP.md)).
8. Browser page, optional, for the panel full screen in a browser (on a second screen): `cockpit setup browser on` ([Browser page](docs/setup.md#browser-page)).
9. After a step that wrote the file: `orca plugin restart local.cockpit`, so the panel reads it.

Own window, optional: run **Open cockpit in a tab** from Orca's command palette, then pop its `cockpit` workspace out to its own window once ([cockpit in its own window](docs/panel.md#cockpit-in-its-own-window)).

## The panel

From the top: work actions, Bots, Agenda, Mail, To review, My work, Ready for dev, Personal tasks and the message box. A section shows once its source is set up ([Set up](#set-up)) and has something in it; My work is always there, for its **New work** button. [Features](#features) says what each is for; here is how they behave.

- Every write follows your own click; syncs only read. Clean up, a workflow action, a suggested move and ticking a task done first count down 5 seconds with an Undo.
- Clean up never forces on the first click: when git refuses, the row says why in Orca's words and offers **Remove anyway**.
- My work groups by what GitHub, Orca and Notion say links things, never by name or branch. A ticket offers **Start work**, a block with no ticket **Add ticket**, a workspace **Show** and **Clean up**.
- Start work, New work and Start review start Orca's default agent, or a launcher of your own, then look for it in Orca and say whether it started.
- A local server's chip opens it in a tab of its workspace in Orca, and switches Orca to that workspace.
- The message box and a mail's **→ Todoist** save a message in the store, then wake your bot; a task's **Chat** sends the task to your bot's Home Chat.

The header is one line: an icon per source with a dot for its state (green up to date, amber late, red failed, hollow never synced), then the pause toggle and Refresh. A source whose last sync failed is red, with a line under the header saying which sync failed and when, never an empty list. The worker syncs every 10 minutes (Orca's workspaces every 2), and pauses outside `workingHours` when the settings have them. The panel follows Orca's theme, dark or light. From 900 px wide, the Agenda and Mail sit side by side, and each group's rows are in two columns.

![The panel at 1080 px, in two columns, with invented data](docs/screenshots/panel-1080.png)

The same panel opens at full width as an Orca tab, from the command palette's **Open cockpit in a tab**. Pop that `cockpit` workspace out to a window of its own once, and it stays there, Orca restarts included: [cockpit in its own window](docs/panel.md#cockpit-in-its-own-window).

What each part does, what it reads and writes, and when: [docs/panel.md](docs/panel.md).

## Settings

Optional: `settings.json` next to the store (`~/Library/Application Support/cockpit/settings.json`; `$COCKPIT_SETTINGS` names another file), written by `cockpit setup`, read when the worker starts (`orca plugin restart local.cockpit` after a change). A bad part turns off only itself, with a warning at the top of the panel naming the key and why. `syncEvery`, `sync`, `workingHours` and `review.prompt` have no setup step: you edit them by hand.

`reuseChromeTabs` (`cockpit setup google --reuse-chrome-tabs on`) opens a mail in its account's Gmail tab in Chrome rather than your default browser. It is off unless you turn it on, because it needs macOS to let Orca control Chrome, which grants every program Orca starts much more than cockpit needs: read [What Allow grants](docs/panel.md#mail) first.

`browser` (`cockpit setup browser on`) has the plugin serve the panel on `127.0.0.1` for a browser you pair from the panel, to keep cockpit full screen on another screen. It is off unless you turn it on; how it is guarded, and what it cannot guard against: [Browser page](docs/setup.md#browser-page).

Every key, its default and its limits: [docs/setup.md](docs/setup.md#settings).

## Notion

cockpit reads Notion with an integration of your own, connected one of two ways: an internal integration's token (`cockpit notion connect --internal`), where your workspace lets you create one, or otherwise your own public OAuth connection (`cockpit notion connect`). Give it **Read content**; also **Update content** for Start work, the suggested moves and Add ticket's Link existing, and **Insert content** for Add ticket's Create. Then share each board with it. How to create either, which capabilities to give it, and where the secrets are kept: [docs/setup.md](docs/setup.md#notion).

## Todoist

Personal tasks reads your open Todoist tasks with your personal API token: copy it from Todoist's Settings, Integrations, Developer, and paste it into `cockpit todoist connect` in your own terminal. What is kept and where the token is: [docs/setup.md](docs/setup.md#todoist).

## Slack

An extra for bots, outside setup: the panel never uses Slack. A bot of yours can search your Slack through cockpit with the user token of an app you create yourself, with these six **User Token Scopes** and no Bot Token Scopes: `search:read`, `users:read`, `im:read`, `im:history`, `mpim:read`, `mpim:history`. Then `cockpit slack connect` in your own terminal. The steps, and what the token can read: [docs/setup.md](docs/setup.md#slack).

## Commands

```sh
cockpit sync [collector]              # run every collector, or one
cockpit sync --item <id|url|path>     # refresh one item
cockpit show all                      # everything still at its source (--json for bots)
cockpit show <kind> --include-gone    # one kind, items that went away too
cockpit status                        # how fresh each source is, and its last error
cockpit changes --since 12h           # what appeared, changed or went away
cockpit messages list|add|take|done|fail
cockpit notes list                    # the worker's notes (its own state)
cockpit watch --json                  # a line now and at each change (the plugin runs it)
cockpit notion connect|status|describe|page|disconnect
cockpit slack connect|status|search|users|disconnect
cockpit todoist connect|status|disconnect
cockpit setup status|google|notion|launch|action|browser|bot   # set up, by flags (see Set up)
cockpit update                        # pull, install, build and update the plugin (see Updating)
```

Kinds: `pr_to_review`, `pr_waiting`, `pr_reviewed` (one you reviewed that no longer asks you), `workspace_pr` (a workspace's pull request as GitHub says), `mention` (an unread GitHub mention of you), `workspace`, `event`, `mail`, `task` (`data.mine` says whether it is yours), `personal_task` (Todoist). Every read command takes `--json`, version 3; its contract is [docs/json.md](docs/json.md). `sync` exits `1` when a collector fails (it leaves its rows as they were and does not stop the others); bad usage exits `2`. Tables print one line per value, without control characters, so an escape sequence in a title never reaches the terminal. All collectors only read: they never change anything on GitHub, in Orca, in Google, in Notion or in Todoist.

## Updating

**`cockpit update`.** On origin's default branch only, it pulls a fast-forward, then installs and builds under the wrapper's Node, copies the plugin and runs `orca plugin update local.cockpit`. A clone with changes of its own, on another branch, or a pull git refuses stops it with nothing changed: it never stashes, resets or forces. An update that asks Orca for more access stops with Orca's `--approve` command for you (exit `3`), and the version before keeps running until you run it.

## How it works

Collectors read GitHub, Orca's workspaces, Google Calendar and Gmail (both through Orca), Notion and Todoist, and write what they find into one SQLite file, the store. An Orca plugin (`local.cockpit`) shows the store in Orca's right sidebar, and in an editor tab from its palette command: its worker runs the syncs and the panel's actions. Bots read the same store through the `cockpit` command ([Commands](#commands)). Neither opens the file: both go through `cockpit`. One owner, one Mac, no server elsewhere: the only port is the browser page's, on `127.0.0.1`, when you turn it on.

## Where the data lives

`~/Library/Application Support/cockpit/cockpit.db` (`$COCKPIT_DB` names another), SQLite, created and migrated by `cockpit` itself; never in this repository. The secrets are in your login keychain, never in the store, a log or any output. A mail's sender, subject and snippet, and a task's title, are kept only while listed. The tables and what each keeps: [docs/setup.md](docs/setup.md#where-the-data-lives).

## Development

The rules every change is held to start in [AGENTS.md](AGENTS.md); then [docs/code.md](docs/code.md) and [docs/tests.md](docs/tests.md).

```sh
pnpm check       # lint, typecheck, tests
pnpm db:check    # just the store and migration tests, including upgrades of old stores
pnpm build       # dist/ and dist/plugin/
pnpm preview     # after a build: the panel with invented data in dist/preview/ (#light for the light theme)
```

To see the preview, serve it with `python3 -m http.server -d dist/preview` and open `http://localhost:8000`.

CI runs lint, typecheck, all tests (including migration compatibility) and the build on Node 26.

A collector implements `Collector` ([src/collectors/types.ts](src/collectors/types.ts)) and is listed in [src/collectors/index.ts](src/collectors/index.ts); the `add-a-source` skill walks through it. It reaches the world only through its `ctx`, returns every item at its source or throws (a partial answer says so with `covers` and `warnings`), treats every field of the source's output as optional ([src/lib/json.ts](src/lib/json.ts)), and is tested with invented fixtures in the source's real shape.

In the invented preview, choose **Start work** on a Ledger ticket for a board's repository chosen at first, or **New work** on My work's heading for none. Open `?work-failure=1` (optionally followed by `#light`) for a simulated launch followed by a refused Notion update. Close or reload, then **Retry Notion**; only invented state is kept for that browser tab. **Add ticket** is on the `ledger` blocks with no ticket; `?title-failure=1` has the pull request's title fail once, for **Retry title**. `pnpm preview --sources github,orca` shows the panel of someone with only GitHub and Orca, which cockpit always needs; add any of `google`, `notion`, `todoist` and `bot` to the list for those. `--problems` adds a failed source and a warning, with or without `--sources`. `pnpm preview --browser` serves the invented panel as the browser page instead, with the worker's real server on `http://127.0.0.1:4290`, and prints a link that pairs a browser (Enter prints another; Ctrl-C stops it).

To try a change without touching your own data, set these in the terminal where you run `cockpit`. Never export them in the shell that starts Orca: the plugin's worker passes Orca's environment on to `cockpit`, so the panel would use them too.

- `COCKPIT_DB`: another store, such as `/tmp/cockpit-test/cockpit.db`.
- `COCKPIT_SETTINGS`: another `settings.json` (by default the one next to `COCKPIT_DB`).
- `COCKPIT_KEYCHAIN_PREFIX`: puts cockpit's Keychain items under another name (`test` makes `test.cockpit-notion`, `test.cockpit-todoist`, `test.cockpit-slack`), so `connect`, `disconnect`, `cockpit setup status` and the syncs use test accounts and never your own items. Letters, digits, dots and dashes; set but empty is refused. Unset, the names are the usual ones.

## License

MIT, in [LICENSE](LICENSE).
