import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { describe, expect, it } from "vitest";
import { loadFixtureEvent } from "../src/store/fixtureEvent.ts";
import { loadArchivedEvent } from "./archivedEvents.ts";
import * as schema from "./db/schema.ts";
import { CollectorEventBus } from "./eventBus.ts";
import { FightLifecycleMachine } from "./lifecycle.ts";
import {
  BOUT_MAPPING_STREAM,
  createBoutMappingRegistry,
} from "./mapping.ts";
import {
  ROUND_STATS_STORAGE_STREAM,
  RoundStatsPipeline,
  UNIFIED_ROUNDS_STORAGE_STREAM,
} from "./roundStats.ts";
import { MemoryStorage } from "./storage.ts";

const BOUT_ID = "bout-main";
const AT = "2026-07-28T00:00:00.000Z";

// Records written while Cito was still a live source remain on the production
// volume. Startup must keep the valid part of each and must not try to run
// the Cito jobs that were queued.
describe("restoring records written while Cito was a source", () => {
  it("keeps the valid data and ignores everything Cito-specific", async () => {
    const storage = new MemoryStorage();
    const citoStats = {
      boutId: BOUT_ID,
      round: 1,
      fighterA: {},
      fighterB: {},
      provisional: false,
      revision: 1,
      payloadHash: "hash",
      firstObservedAt: AT,
      lastObservedAt: AT,
    };
    await storage.append("fight-lifecycle", {
      version: 1,
      state: {
        boutId: BOUT_ID,
        state: "in",
        period: 2,
        completed: false,
        clockSeconds: 200,
        receivedAt: AT,
      },
      activeSource: "cito",
      fightStartedEmitted: true,
      fightEndedEmitted: false,
      confirmedRounds: [1],
      sourceCursors: {
        espn: { receivedAt: AT },
        cito: { receivedAt: AT },
      },
      supersessions: [],
    });
    await storage.append(UNIFIED_ROUNDS_STORAGE_STREAM, {
      version: 1,
      record: {
        boutId: BOUT_ID,
        round: 1,
        detectedEndedAt: AT,
        endingSignal: "period_transition",
        citoStats,
        marketAtEnd: {},
        provisional: false,
      },
    });
    await storage.append(ROUND_STATS_STORAGE_STREAM, {
      version: 1,
      record: citoStats,
    });
    await storage.append("round-jobs", {
      version: 1,
      key: `${BOUT_ID}:1:cito_round_stats`,
      boutId: BOUT_ID,
      round: 1,
      jobType: "cito_round_stats",
      status: "pending",
      dueAt: Date.parse(AT),
      attemptCount: 0,
      retryPolicy: { delayMs: 20_000, maxAttempts: 2 },
      createdAt: Date.parse(AT),
      updatedAt: Date.parse(AT),
    });
    await storage.append(BOUT_MAPPING_STREAM, {
      version: 1,
      mapping: {
        internalBoutId: BOUT_ID,
        externalRefs: [
          { source: "espn", id: "401770001" },
          { source: "cito", id: "cito-bout-9001" },
        ],
        redFighter: "Danilo Reyes",
        blueFighter: "Artem Volkov",
        weightClass: "lightweight",
        scheduledRounds: 5,
        mappingConfidence: 0.8,
        manuallyVerified: true,
      },
    });

    const lifecycle = await FightLifecycleMachine.create({
      eventBus: new CollectorEventBus(),
      storage,
    });
    expect(lifecycle.getState(BOUT_ID)).toMatchObject({
      period: 2,
      clockSeconds: 200,
    });

    const roundStats = await RoundStatsPipeline.create({
      eventBus: new CollectorEventBus(),
      storage,
    });
    const round = roundStats.getUnifiedRound(BOUT_ID, 1);
    expect(round).toMatchObject({ endingSignal: "period_transition" });
    expect(round).not.toHaveProperty("citoStats");
    await roundStats.idle();
    expect(roundStats.scheduler.getJobs()).toEqual([
      expect.objectContaining({
        jobType: "cito_round_stats",
        status: "pending",
        attemptCount: 0,
      }),
    ]);
    await roundStats.close();

    const mappings = await createBoutMappingRegistry({
      event: loadFixtureEvent(),
      storage,
    });
    expect(mappings.getMapping(BOUT_ID)).toMatchObject({
      manuallyVerified: true,
      mappingConfidence: 0.8,
    });
    expect(mappings.getExternalRefs(BOUT_ID)).toContainEqual({
      source: "espn",
      id: "401770001",
    });
    expect(mappings.getExternalRefs(BOUT_ID)).not.toContainEqual(
      expect.objectContaining({ source: "cito" }),
    );
  });

  it("reads archived events that still carry Cito rows", async () => {
    const connection = new Database(":memory:");
    const db = drizzle(connection, { schema });
    migrate(db, {
      migrationsFolder: new URL("./db/migrations", import.meta.url).pathname,
    });
    db.insert(schema.events)
      .values({ id: "e1", name: "UFC 300", startTime: AT, archivedAt: AT })
      .run();
    db.insert(schema.externalRefs)
      .values([
        { entityType: "event", entityId: "e1", source: "espn", externalId: "e1" },
        { entityType: "event", entityId: "e1", source: "cito", externalId: "c1" },
      ])
      .run();

    const state = await loadArchivedEvent(db, "e1");
    expect(state?.event.externalRefs).toEqual([{ source: "espn", id: "e1" }]);
  });
});
