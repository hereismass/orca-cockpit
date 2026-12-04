# Tests

Few tests, each one worth keeping. A test earns its place by catching something the owner would mind and would not see for themselves; everything else is weight to read, run and update.

## What earns a test

- **Safety boundaries**: what the worker accepts from the panel (the request shapes, the ids, the rate limits), the settings file's checks, no shell (`createRunner`, the wake runner), the launcher's line and its prompt file (`launch.ts`), what the review prompt holds (the settings' text and a link built from the store, never a pull request's words), which links open and where (`githubUrl`, `httpUrl`, `THREAD_ID`, a Notion page address), other people's text shown and stored as data only, secrets kept out of the store, command lines, logs and output.
- **Destructive or outward actions**: Clean up (never `--force` on a first click, never the main checkout or a bot's home, Remove anyway only after git's refusal), Start review (one workspace and one agent per pull request, its refusals, and the row's fallback when no agent is seen), opening a browser or Chrome tab, waking the bot, and anything that will ever write to Notion or GitHub.
- **Rules the owner relies on without looking**: the grouping of My work, never marking rows gone on an incomplete answer, a failed source never shown as an empty list, what is forgotten when it leaves its source.
- **One test for each real bug fixed**, named after what went wrong, so it does not come back.

## What does not

- **Display.** How the panel looks and reads: rows, layout, wording, ordering, keyboard focus. The maintainer looks at the panel every day and is the test for it. In the panel, test only its boundaries (`test/panel/boundaries.test.tsx`), the grouping rule and Clean up's countdown and undo.
- A test that restates the implementation: the same branches, in the same order, with the answer copied from the code.
- Wording: the exact text of a label, a message or a tooltip. Test that an error names its source, not its sentence.
- The same rule tested at a second level.
- Rare cases of a source (a daylight-saving day, odd characters, unusual answers) unless they touch a boundary above.
- The one-time Notion sign-in flow (timeouts, a busy port, Ctrl-C): it is tested by hand, a connect and a disconnect by the maintainer, whenever it changes. Its secret handling is tested.
- A test written only because someone broke a line on purpose and no test noticed. That is a good way to check a safety boundary is covered; it is not a reason for a test anywhere else.

## Shape

- **Each rule at one level.** A rule is a small direct test of its pure function (`src/*-rule.ts`, `plugin/panel/model/`, a collector's parsing, `src/lib/`). Through the worker harness (`test/dashboard-harness.ts`), one end-to-end check per action: a sync, a Clean up, a Start review, a message, an open. The guards of the destructive actions, and what the worker accepts from the panel, are tested there too, as tables.
- **One table per collector**, on realistic invented data, plus what must never go wrong: no row marked gone on an incomplete answer, one account or calendar failing not hiding the others, what is stored and what is forgotten.
- **One table or property test rather than many examples.** `it.each` over the cases, or one loop over invented inputs with the property that must hold; the setup written once.
- **Invented data only**, in the source's real shape: `test/fixtures/`, `test/notion-fake.ts`, `test/panel/items.ts`. Never real output from a source, never the network, never the real store (`tempStore()` in `test/helpers.ts`).
- **No test waits for real time to pass.** Use Vitest's fake timers or an injected `now`; a test that sleeps to see a timer fire is rewritten.
- **A test's name says the behaviour** ("keeps a workspace with uncommitted changes"), so a failure reads as what broke.

## Budgets

- **The whole suite runs in under 15 seconds** on the maintainer's Mac (`pnpm test`; about 4 s today for 700 tests, the slowest those that start real processes: the `cockpit` binary and the wake runner). No single test over a second, unless it starts real processes on purpose.
- **No size target.** A change's tests are as small as what they guard needs.

## What a reviewer may ask for

- **May**: a missing test for a safety boundary or a destructive action; a test for the bug a pull request fixes; a test that shows a behaviour they think is wrong; the removal of a test that breaks the rules above.
- **May not**: a test of display, wording or styles, a test per deliberate breakage outside the boundaries above, a coverage number, or a second test of a rule already tested at another level. The `review-pr` skill holds reviewers to this.
