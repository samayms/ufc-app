# UFC Live Dashboard: agent rules

Shared by Claude Code and Codex. `CLAUDE.md` imports this file, so edit here.

Personal dashboard for watching UFC events live. The code and the app are public
by the owner's choice, and no login is wanted. Never use it commercially:
several data sources are licensed for personal non-commercial use only. Ask the
owner before adding anything that redistributes source data in bulk.

## Commands

- Check everything: `npm run check` (type check, then all tests)
- One test file: `npx vitest run path/to/file.test.ts`
- Run the UI: `npm run dev`; add `?demo=live` for a fake in-progress fight
- Run the collector: `npm run collector` (fixture mode)
- Event-start load test, no network: `npm run loadtest -- --throttle`. Run it
  after changing the tick store, market transports, storage or SSE push.
- Needs Node 24

## Definition of done

- `npm run check` passes, and you show its output.
- A bug fix includes a test that failed before the fix.
- A visible UI change has been looked at in the browser at phone width.
- Report what you did not verify. Passing tests do not prove a live source
  still sends the shape in our fixtures.

## Git

- Never add AI attribution to commits, PRs or git metadata. No
  "Co-Authored-By" or "Generated with". This applies to Claude and Codex.
- Commit after every finished unit of work, not only at milestones.
- Classify every new file before moving on. Track source, tests, migrations,
  required assets, lasting docs and the shared agent setup. Ignore personal
  settings, plans, handoffs, notes, logs, caches, generated output and
  credentials.
- To ignore a file, add the narrowest rule to `.gitignore` and verify it with
  `git check-ignore -v <path>`. Check `git status --short --ignored` before
  each commit.

## Delegating work

Default to one agent. Delegate only when the work is independent and the result
can be checked. Use the cheapest agent that fits:

| Work | Agent |
|---|---|
| Broad read-only search | `scout` |
| Repetitive edit that needs no judgment | `mechanic` |
| Scoped change with its own files and its own test | `implementer` |
| Review of a feature or risky fix | `reviewer` |

- Keep architecture, lifecycle state, migrations, backup and restore, and
  hard-to-explain bugs in the main session.
- Give each agent the goal, the files, the check to run and what done looks
  like. It cannot see this conversation. Give `reviewer` the diff too.
- Run at most three writers at once, and never two on the same file.
- If an agent fails its check, retry once with a clearer brief and a stronger
  agent or higher effort. If that fails, do it in the main session.
- If writing the brief takes longer than making the edit, make the edit.
- One tool, Claude Code or Codex, owns a task from start to finish. Use the
  other for an independent review of risky changes.
- After combining agents' work, run `npm run check` on the result.

Models and effort are set in `.claude/agents/*.md` and `.codex/agents/*.toml`.
Keep the two sets matching.

## Stop and escalate

- Usage or spend limit reached: stop that item and log it. Do not retry or send
  more subagents at it.
- Missing credentials or an owner decision during an unattended run: write it
  in `PROGRESS.md` under "Blocked" and move to independent work. If the owner is
  present, ask.
- Never deploy, change production secrets or data, or push without the owner's
  approval in the current task.

## Live data

- Default to fixture mode. Live mode spends real quota, so use the `:live`
  scripts only when the task needs them.
- Keep every source behind the interface in `src/sources/contract.ts`. Fixture
  versus live is configuration, never a rewrite.
- ESPN is the only live source for lifecycle and fight stats. Do not wire Cito
  back into the live collector.
- Missing `GEMINI_API_KEY` or a denied Gemini call falls back to raw commentary.
  That is intended.
- Sherdog is scraped and needs granted permission as well as
  `SHERDOG_PERMISSION_SCOPE`.
- Do not print, copy or commit values from `.env`.

## Gotchas

- Open SQLite only through `server/db/client.ts`.
- Migrations run at startup, never as a Fly `release_command`: that machine has
  no data volume.
- Every new JSONL stream needs a policy in `server/retention.ts`. Unbounded
  streams filled the production disk and took the app down in fall 2026.
- `/api/events` is the live SSE stream. Archives use `/api/archived-events`.
- When choosing the next event, filter out completed events first. That bug has
  been fixed in three separate places.
- `src/App.tsx`, `server/collector.ts`, `src/store/collectorClient.ts` and
  `src/ui/dashboard.css` are large and change often. Put new logic in a focused
  module, and never have two agents edit one of them at the same time.

Read `ARCHITECTURE.md` when a change crosses modules, and `DESIGN.md` before
visual work.
