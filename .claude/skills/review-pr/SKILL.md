---

name: review-pr
description: Review a pull request on cockpit, the owner's dashboard. Use when asked to review a cockpit branch or pull request, including from the panel's Start review button.
---

# Review a cockpit pull request

Review only: do not push, comment, approve or change anything on GitHub. The owner reads your findings and decides.

## Read first

- The request: the pull request's description and the task it came from. Is what it does what was asked, no more?
- `AGENTS.md` (the fixed rules), `docs/code.md`, `docs/tests.md`.
- The diff: `git diff origin/main...HEAD`. Then run `pnpm check`, and `pnpm build && pnpm preview` when the panel changed (AGENTS.md says how to open it).

## How deep, by risk

- **Rendering, wording, layout, docs**: one pass. Read the diff, run the checks, look at the panel in the preview at 320 px and in the light theme. Report what is wrong; do not go hunting.
- **Anything touching secrets, mail, the browser, removing things, starting an agent, or writing to an outside service** (`src/dashboard/cleanup.ts`, `src/cleanup-rule.ts`, `review.ts`, `open.ts`, `mail-actions.ts`, `wake.ts`, `src/lib/orca.ts`, `src/lib/words.ts`, `src/notion/`, `src/slack/`, `src/collectors/gmail.ts`, `plugin/orca-plugin.json`): thorough. Try to break it. Feed the worker a request with a made-up id, a path, a link to another site, a value with `$` or `;`. Look for a path where other people's words reach a command, a link or a prompt; where a refusal becomes a `--force`; where a failure shows as an empty list; where something is logged or stored that should not be.
- **The manifest**: any change to `capabilities`, `execution`, panels or commands in `plugin/orca-plugin.json` asks Orca for new access. Say so first in your findings, whatever else you found.

## What to check

1. The fixed rules in `AGENTS.md`, one by one.
2. `docs/code.md`: the change is the smallest that does the job; no new option or setting without a second use; files over about 400 lines not made longer; outside data checked at the edge; no silent fallback; the sync budget and the list of timers kept true.
3. `docs/tests.md`: the risky behaviour is tested, and tests that break those rules are not added.
4. Behaviour against the request, and the README, `docs/panel.md`, `docs/setup.md` and `docs/json.md` updated where what the owner sees, or `--json`, changed.

## What not to ask for

- A test for each line you could break on purpose. Ask only where the line guards a safety boundary.
- Tests of display (how the panel looks), wording or styles, a coverage number, or the same rule tested at a second level.
- More configuration, options or abstraction "for later".
- Clean-up of code the pull request did not touch. Mention it in one line at the end if it matters.

## Output

Findings ranked from most to least serious. Each one:

- `file:line`;
- what is wrong, in one sentence;
- how it goes wrong: the concrete input or state, and what the owner would then see (or lose).

A finding without a way it goes wrong is a question; list questions apart, after the findings. End with what you ran, and what you could not check (Orca's real behaviour, a real Gmail tab, the real store).
