---

name: add-a-source
description: Add a new source to the cockpit dashboard (a collector, its settings, its panel section and its --json). Use when asked to show something new in cockpit from another service.
---

# Add a source to cockpit

How the Agenda (`google-calendar`), Mail (`gmail`) and Notion tasks (`notion-tasks`) were added. Read one of them before you start; `gmail` is the smallest. Ask the owner before any step that would write to the service: sources are read only.

## 1. The collector: `src/collectors/<name>.ts`

- A `Collector` (`src/collectors/types.ts`), added to `COLLECTORS` in `src/collectors/index.ts`. Its `name` is also each item's `source`; ids are `<source>:<kind>:<external id>`.
- It reaches the service only through `ctx`: `ctx.run` for a command (no shell, arguments as an array), `ctx.notion()` or a new `ctx` entry for an API. Ask for only the fields a row needs.
- Read the answer with `src/lib/json.ts`: every field optional. Check any id that will become a link against a pattern (`THREAD_ID` in `src/mail-rule.ts`).
- Return every item at the source, or throw. When one account or database of several fails, keep the others and use `covers` and `warnings` (see `gmail`, `google-calendar`).
- `refresh` handles one item, or throws `ItemNotFoundError`, or says it has none (`notion-tasks`).

## 2. What to forget when a row leaves

Other people's words (a subject, a sender, a title, a snippet) are kept only while the item is listed:

- name those fields in `volatileFields`, so the change log never records them;
- blank them in `forget`, which runs as the sync marks the row gone (`gmail`: title, `from`, `snippet`);
- when the source's setting is removed, or the connection is cut, the next sync forgets its rows too (`notion-tasks`, and `cockpit notion disconnect`).

## 3. The setting: `src/settings.ts` (a list's check in `src/settings-lists.ts`)

- One optional key (`calendars`, `mail`, `tasks`): without it, the source is not asked and its section does not show. No key the owner must keep up to date.
- Checked when read: a limit on entries (each is a call per sync), the shape of every value, an error that names the key.
- The collector reads it with `ctx.settings()`, so a bad file fails this source alone.

## 4. The worker: `src/dashboard/dashboard.ts`

- Read it in the full sync, alongside the others when it depends on nothing (`collectorAnswer`), and add it to `byCollector`.
- Tell the panel it is set up (`session.mail`, `session.tasks`), and add its label to `SOURCE_LABELS` in `plugin/panel/model/view.ts`, so a failure shows in the header.
- Any new timer goes in the list in `docs/code.md`; the new requests per sync go in its budget.

## 5. The panel

- What shows, in a pure function in `plugin/panel/model/<name>.ts`; the section in `plugin/panel/components/`, laid out only. Text is rendered as text; a link opens only through `links.ts`.
- An empty section is not shown; a failed source shows in the header, never as an empty list.
- Invented rows for it in `scripts/preview-data.ts`. Look at it at 320 px and in the light theme.

## 6. Output and docs

- Its kind and `data` fields in `docs/json.md` (a new kind is not a breaking change), in `docs/panel.md`: what it shows, what it asks the service and how often (the sync budget, under Syncing and pausing), and in `docs/setup.md`: how to connect it, what it stores and forgets; a line in the README's tour.

## 7. Tests

By `docs/tests.md`: the collector's parsing and its forgetting against invented fixtures with a fake runner (`test/helpers.ts`), the setting's checks as one table, the panel's model directly, and one thin test of the worker through `test/dashboard-harness.ts`.
