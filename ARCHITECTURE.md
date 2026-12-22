# Architecture

Personal UFC live dashboard, publicly reachable with no login. One Node process on one Fly.io
Machine serves a React SPA, runs a collector that ingests live fight data
and market odds, and persists everything to a single SQLite file backed up
continuously to R2. This document explains how the pieces fit together and
why they're shaped the way they are — see `README.md` for how to run things
day to day, and `CLAUDE.md` for the operating rules.

## The one-sentence version

ESPN/Sherdog/Kalshi/Polymarket/Odds-API.io/The Odds API get polled and
scraped server-side, normalized into one shared schema, pushed to the
browser over SSE, and rendered as a round-by-round dashboard — with a
separate twice-daily job that pre-fetches odds for upcoming cards so
pre-fight prices are ready before a poll loop would otherwise reach them.

## Runtime topology

```
┌─────────────────────────────────────────────────────────────┐
│ Fly.io Machine (ewr, shared-cpu-2x/4096mb, always-on)        │
│                                                                │
│  litestream replicate -exec "node server/main.ts"             │
│  │                                                             │
│  ├─ continuously ships /data/ufc.db WAL frames → R2           │
│  │  (litestream.yml; 1s sync, 72h retention — hot standby,    │
│  │  not a long-term archive)                                  │
│  │                                                             │
│  └─ node server/main.ts                                       │
│       ├─ runs Drizzle migrations against /data/ufc.db         │
│       ├─ EventRotationSupervisor (live mode only) — every 15m,│
│       │  checks whether ESPN's "next event" has changed and   │
│       │  rebuilds the collector in place if so                │
│       └─ createCollector() — the actual server:               │
│            ├─ HTTP API (bootstrap, health, upcoming-odds, …)  │
│            ├─ SSE stream (/api/events)                        │
│            ├─ LifecycleDriver — polls ESPN for round/fight    │
│            │  boundaries, feeds server/lifecycle.ts            │
│            ├─ roundJobs — durable job queue triggered by       │
│            │  lifecycle events (ESPN stats, Sherdog commentary,│
│            │  The Odds API / Odds-API.io round snapshots)      │
│            ├─ PreEventPoller — Kalshi/Polymarket/Odds-API.io/  │
│            │  The Odds API polling for the active event only   │
│            └─ market tick store, health/metrics registry       │
│                                                                │
│  /data (Fly Volume "ufc_data")                                 │
│    ufc.db              — Drizzle/SQLite: fighters, events,     │
│                           bouts, provider markets, round stats,│
│                           sync runs, lifecycle events, …        │
│    *.jsonl (JsonlStorage) — append-only logs: SSE replay,       │
│                           round jobs, health/metrics, event      │
│                           rotation state, upcoming-odds mapping  │
│    market-ticks.jsonl  — recent market ticks, replayed into     │
│                           memory on boot; compacted to a cap by  │
│                           server/retention.ts                    │
│    upcoming-odds.json  — the twice-daily sync's output document │
└─────────────────────────────────────────────────────────────┘
                         ▲
                         │ HTTPS + SSE
                         ▼
                 Browser (React 19 SPA, Vite build)
```

Two separate scheduled/background paths feed the same dashboard:

1. **The live path** (while a card is in progress): ESPN lifecycle polling
   → round jobs → SSE → the React store. Round-granular, not continuous —
   the product's stated design is "between rounds," not a live clock.
2. **The upcoming-odds path** (before a card starts): a twice-daily sync
   (`server/scheduler.ts`, 6a/6p America/New_York) pulls Kalshi, Polymarket,
   Odds-API.io, and The Odds API's *listings*, matches them onto ESPN's
   announced card, and writes one reviewable document. The frontend reads
   it via `/api/upcoming-odds`, independent of whether the collector's live
   path has even started yet.

## Data model (`src/schema.ts`)

One normalized shape every source client converts into at its own
boundary — nothing downstream ever sees a source-native payload. Three
decisions this whole codebase leans on:

- **Canonical ids + `externalRefs`.** No two sources share an id scheme.
  Every entity (event/bout/fighter) gets one internal id and carries the
  per-source identifiers needed to fetch or reconcile it.
- **Odds keep their native form.** Kalshi prices in cents, Polymarket in
  0–1 token prices, sportsbooks in vigged American moneylines — normalized
  additively (an implied-probability field alongside), never collapsed
  into one number. De-vigging and cross-market reconciliation live in
  `src/lib/oddsMath.ts`, a separate layer.
- **Honest freshness.** Every fetched datum carries when it was fetched
  and from where; the UI renders staleness rather than faking liveness.

`src/sources/contract.ts` is the interface layer built on top of that
schema: every source client implements `FightDataSource` /
`MarketDataSource` / etc. behind a `SourceConfig` that's either `mode:
"fixture"` (no network, static JSON under `src/fixtures/`, marked
`synthetic: true`) or `mode: "live"`. Swapping a source from fixture to
live is a config change, never a rewrite — that boundary is deliberately
kept thin (see `CLAUDE.md`).

`server/db/schema.ts` is a second, persistence-focused schema (Drizzle
tables — fighters, events, bouts, provider markets, round stats, sync runs,
lifecycle events). It exists for durable/queryable state; the JSONL streams
in `server/storage.ts` handle append-only logs (SSE replay, job queues,
health history) that don't need relational queries. See the "Persistence"
section below for how these two stores divide the work.

## The collector (`server/collector.ts`)

The actual live-event server. Constructed fresh per active event (see
rotation, below) via `createCollector()`, which wires together:

- **`CollectorEventBus`** (`server/eventBus.ts`) — a tiny typed pub/sub for
  four lifecycle events: `FIGHT_STARTED`, `PROVISIONAL_ROUND_ENDED`,
  `ROUND_ENDED` (with `confirmation: "period_transition" |
  "fight_completed"`), `FIGHT_ENDED`. Everything downstream of "something
  happened in the fight" reacts to this bus, not to polling directly.
- **`LifecycleDriver`** (`server/lifecycleDriver.ts`) — the poll loop that
  watches ESPN (the only live lifecycle and stats source) and feeds
  observations into `server/lifecycle.ts`'s state machine, which emits the
  bus events above. Off by default against the bundled fixture (it would
  immediately misfire against the fixture's static "mid-round" state);
  on by default whenever `DATA_MODE=live`.
- **`roundJobs`** (`server/roundJobs.ts`) — a durable job queue
  (persisted via `Storage`, retried with backoff, dead-letter after max
  attempts) triggered by lifecycle events: fetch ESPN round stats, poll
  Sherdog for that round's commentary/scorecards, request The Odds API /
  Odds-API.io round-boundary snapshots. Each job type fails independently;
  one dead source never blocks another's job.
- **`PreEventPoller`** (`server/preEventPoller.ts`) — polls Kalshi,
  Polymarket, Odds-API.io, and The Odds API for the *currently active*
  event on a schedule (hourly on the event's calendar day, otherwise every
  12h), independent of the twice-daily upcoming-odds sync described below.
- **Market tick store** (`server/tickStore.ts`) — accepted market
  ticks, replayed into memory from `market-ticks.jsonl` on boot. Restore is
  capped at `MAX_RESTORED_TICKS` (100,000) and the file is compacted to twice
  that by `server/retention.ts`. Retention was unbounded until October 2026,
  when the logs filled the production volume and took the app down. The 4096mb
  machine size dates from before the cap (see `fly.toml`).
- **Health/metrics registry** (`server/health.ts`) — per-source
  `healthy`/`stale`/`degraded`/`unavailable` status plus counters
  (requests, errors, payload age, rate-limit headroom), persisted
  periodically and served at `/api/health`.
- **HTTP + SSE server** — `/api/bootstrap` (last normalized snapshot +
  health), `/api/health`, `/api/events` (the SSE stream itself), plus the
  upcoming-odds endpoint described below. The frontend's
  `src/store/collectorClient.ts` is the SSE consumer: it maintains a
  `CollectorConnectionState`, replays the bootstrap snapshot, and applies
  each SSE event incrementally rather than re-fetching.

### Event rotation (`server/eventRotationSupervisor.ts`)

In live mode, `server/main.ts` runs an `EventRotationSupervisor` on a
15-minute interval. It resolves "what's the right event right now" (the
active bout's event if still within its post-fight review window,
otherwise the next upcoming ESPN event) and, if that differs from what the
running collector was built around, tears down the old collector and boots
a fresh one against the new event — in place, no process restart. This is
the piece that had three separate incarnations of the same bug (see git
history: an unfiltered `listUpcomingEvents()` call resolving to the
*oldest* event in a 300-day lookback instead of the nearest upcoming one,
fixed independently in `loadLiveEventState`, `syncUpcoming.ts`, and finally
here) — the fix in all three places is the same: filter out `status ===
"completed"` before taking the first candidate.

### Past events (`server/pastEventWorker.ts`, `server/pastRounds.ts`)

In live mode a background worker runs two minutes after startup and then
every six hours. It archives finished ESPN cards the app never watched, then fills in
round-by-round stats from [Fight Canon DB](https://github.com/Jadevit/fight-canon-db)
(MIT), because ESPN publishes only whole-fight totals once a fight is over. From
the same database it replaces ESPN's win-loss records, which are always today's,
with each fighter's record going into the bout, without no-contests, as ESPN
shows them. This outside import is one-time: it covers events before 2026-12-22,
and later events use only ESPN. The
database (about 190 MB) is downloaded to the volume only when a fight is missing
rounds, and deleted afterwards. The worker stays idle from six hours before a
card until 24 hours after it starts. `past-event-attempts.json` records what was
tried, so a permanent gap is retried only a few times over 30 days.

Those rows are saved in `round_stats` with source `fight-canon`, beside
anything recorded live. The client prefers them (`src/lib/pastRounds.ts`).

## The upcoming-odds sync (`server/upcomingOdds.ts`, `server/scheduler.ts`)

A one-shot script (`server/syncUpcoming.ts`, invoked by
`server/scheduler.ts` at 6a/6p America/New_York, or manually via `npm run
sync:upcoming[:live]`) that:

1. Loads the next few ESPN UFC cards.
2. Asks Kalshi, Polymarket, Odds-API.io, and The Odds API what they
   currently *list* (discovery, not the live per-bout price fetch the
   collector uses).
3. Matches every provider market onto an ESPN bout through the shared
   matcher (`src/lib/boutMatch.ts`) — never on a guess: ambiguous matches
   are recorded as `unmatched` with candidates, not silently attached.
4. Resolves one **decision market** ("Fight to Go the Distance") per bout
   through a branching priority, not a flat order: Kalshi wins outright if
   its volume is strictly over $500; otherwise Odds-API.io (Bet365) wins if
   it has a price; otherwise whichever of Polymarket/Kalshi has the higher
   volume wins (Polymarket must also pass a vig sanity check — implied
   probabilities summing under 115% — to be eligible at all; an exact
   volume tie favors Kalshi). See `resolveDecision` /
   `KALSHI_DECISION_VOLUME_THRESHOLD` / `POLYMARKET_MAX_IMPLIED_SUM` in
   `server/upcomingOdds.ts`. The Odds API is deliberately excluded from
   this market — it doesn't carry distance pricing.
5. Merges with the previously persisted document so one failed provider
   run never destroys a previously-good price (`preserved: true` marks a
   retained-but-stale entry).
6. Writes one whole-document snapshot (`upcoming-odds.json`) — not an
   event stream. Small, regenerated twice daily, and legible by opening
   the file directly.

Each bout's per-provider entry is one of five states —
`loaded` / `not_listed` / `unmatched` / `provider_error` / (derived, never
stored) `stale` — because those mean genuinely different things to someone
deciding whether to trust a number (see the doc comment atop
`src/lib/upcomingOdds.ts`). `/api/upcoming-odds` serves the document
as-is; the frontend's `src/store/useUpcomingOdds.ts` and
`src/ui/UpcomingOddsPanel.tsx` render it, including the unmatched-markets
list for manual review.

## Frontend (`src/`)

React 19 + TypeScript + Vite, no server-side rendering. Two independent
data sources feed the store:

- **`src/store/useDashboard.ts`** assembles `DashboardState` from the
  source clients directly (fixture mode by default) for local dev without
  a running collector, and layers `collectorClient`'s SSE snapshot on top
  when one is available.
- **`src/store/collectorClient.ts`** is the live wire format: connects to
  `/api/events`, tracks `CollectorConnectionState`, and turns each SSE
  event into an incremental update against the last bootstrap snapshot.
- **`src/store/useUpcomingOdds.ts`** independently polls/fetches
  `/api/upcoming-odds`.

UI is organized by fight-viewing concern rather than by data source:
`BoutHeader` (status/round/clock), `MarketStrip` + `RoundOdds` +
`UpcomingOddsPanel` (odds, each showing which market/source it's from —
never blurred into one number, per the schema's stated principle),
`RoundStatsPanel` / `RoundGrid` (per-round fight stats), `ScorecardFeed`
(Sherdog commentary + X embeds), `FighterProfile` / `RecentForm` (cached
history), `EventList` / `CardRail` / `ScheduledCardRail` (navigation
across events/cards). `src/lib/marketPriority.ts` holds the analogous
priority logic to the sync's decision-market gate, but for the live
round-winner market: Kalshi/Polymarket only outrank sportsbook odds once
volume clears a threshold (`MARKET_PRIORITY_VOLUME_THRESHOLD`), and
sportsbook odds are hidden entirely on the event's calendar day once they
stop updating (`withoutSportsbookOnEventDay`).

## Persistence: SQLite (Drizzle) vs. JSONL (`Storage`)

Two storage mechanisms, deliberately not merged:

- **`server/db/*` (Drizzle + `better-sqlite3`, `/data/ufc.db`)** — the
  relational store: canonical people/fighters/events/bouts, external-ref
  mappings, provider markets, round stats, sync-run history, lifecycle
  events. `server/db/client.ts` is the *only* place a connection is
  opened (WAL mode, foreign keys on, busy-timeout, `synchronous=NORMAL`);
  nothing else may construct its own `better-sqlite3` instance. Migrations
  are checked into `server/db/migrations/`, generated via `drizzle-kit`
  (`npm run db:generate`) from `server/db/schema.ts`, and applied at
  process startup (`runMigrations()` in `server/main.ts`) — never as a Fly
  `release_command`, because the release Machine has no volume attached
  and would migrate an empty, throwaway database.
- **`server/storage.ts` (`JsonlStorage`)** — append-only, stream-named
  JSONL logs for things that are naturally event logs rather than mutable
  rows: the SSE replay log, the round-jobs queue, health/metrics history,
  event-rotation state, upcoming-odds provider mappings, and
  `market-ticks.jsonl`. Restored into memory on boot by replaying the
  stream.

`litestream` wraps the whole process (`Dockerfile`'s `ENTRYPOINT`) and
continuously ships `/data/ufc.db`'s WAL to a Cloudflare R2 bucket
(`litestream.yml`: 1s sync interval, 72h retention — a hot-standby safety
net, not a long-term archive). Before starting it, `docker-entrypoint.sh` runs
`litestream restore` when `/data/ufc.db` is absent (fresh volume, disaster
recovery); an existing database is left alone, a first run with no backup
continues, and any other restore failure stops startup. The JSONL streams are **not**
covered by Litestream — they live only on the Fly Volume itself.

## Deployment (Fly.io)

One app (`ufc-live-dashboard`), one always-on Machine, one attached Volume
(`ufc_data` → `/data`), no Managed Postgres, no second Machine or process.
`Dockerfile` is a multi-stage build: `builder` (full deps, typecheck,
`vite build`) → `runtime-deps` (prod-only `npm ci --omit=dev`, so
`better-sqlite3`'s native binding is built for the actual runtime image)
→ a `litestream` binary stage → the `final` image, which copies in
`node_modules`, `server/`, `src/`, `dist/` (the built SPA), and
`litestream.yml`, then starts `docker-entrypoint.sh`: restore if needed, then
Litestream's `-exec` wrapper around `node server/main.ts`. `fly deploy` does a rolling update against
the single Machine; `/api/health` is the deploy health check
(`[[http_service.checks]]` in `fly.toml`, `GET /api/health`, 30s grace).

The Machine's size (`shared-cpu-2x` / `4096mb`) was chosen while market-tick
history was unbounded. Retention is now capped (see the tick-store note above),
so measure real memory use before sizing it up again; it may be able to shrink.

## Configuration (`server/config.ts`)

Everything is env-var driven, loaded via `node --env-file-if-exists=.env`
locally and Fly secrets/`[env]` in production — never hardcoded, never
committed. Key switches:

| Concern | Variable(s) |
| --- | --- |
| Fixture vs. live sources | `DATA_MODE` |
| Lifecycle polling | `LIFECYCLE_DRIVER_ENABLED`, `POLL_ESPN_MS` |
| Market polling | `POLL_KALSHI_MS`, `POLL_POLYMARKET_MS`, `POLL_ODDS_API_IO_MS`, `POLL_THE_ODDS_API_MS`, plus the pre-event cadence (`PRE_EVENT_POLL_*`) |
| Staleness thresholds | `STALE_LIFECYCLE_MS`, `STALE_MARKETS_MS`, `STALE_COMMENTARY_MS` |
| Credentials | `KALSHI_API_KEY_ID` / `KALSHI_PRIVATE_KEY_PATH`, `ODDS_API_IO_KEY`, `THE_ODDS_API_KEY`, `SHERDOG_PERMISSION_SCOPE`, `GEMINI_API_KEY` (optional) |
| Round-summary condensation | `ROUND_SUMMARY_ENABLED`, `GEMINI_MODEL` |
| R2 backup (Litestream, prod only) | `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` |

Live startup fails closed if a *required* credential is missing (Kalshi,
Odds-API.io, The Odds API); Gemini and Sherdog degrade gracefully instead
(raw commentary, no summary; Sherdog simply contributes nothing without
permission scope). See `CLAUDE.md` for the current state of which
credentials are actually configured.

## Testing

Vitest across both `src/` and `server/`, colocated `*.test.ts(x)` next to
the code they cover (`npm test` / `npm run test:collector` / `npm run
typecheck`). The project is built test-first (see any recent commit's
paired `.ts`/`.test.ts` change) — fixtures model both the happy path and
the specific real-payload shapes each live source has actually returned,
because several of this codebase's real bugs were "the fixture was
invented, the live shape was different" (documented per-source in git
history: Kalshi's dollar-denominated fields replacing integer cents,
Odds-API.io's object-keyed bookmakers, Cito's string-typed counting
stats). `npm run replay` runs a full fixture-mode walkthrough of the
collector end to end (lifecycle → round jobs → SSE) against a real
localhost server, independent of the unit suite.
