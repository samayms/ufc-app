import { describe, expect, it } from "vitest";
import type {
  MarketSnapshot,
  MarketSource,
} from "../src/sources/contract.ts";
import { CollectorEventBus } from "./eventBus.ts";
import type {
  RoundJobClock,
  RoundJobTimer,
} from "./roundJobs.ts";
import {
  RoundStatsPipeline,
  UNIFIED_ROUNDS_STORAGE_STREAM,
} from "./roundStats.ts";
import { MemoryStorage } from "./storage.ts";

class ManualTime implements RoundJobClock, RoundJobTimer {
  value: number;

  private nextId = 1;

  private readonly timers = new Map<
    number,
    { callback: () => void; dueAt: number }
  >();

  constructor(value: number) {
    this.value = value;
  }

  now(): number {
    return this.value;
  }

  setTimeout(callback: () => void, delayMs: number): unknown {
    const id = this.nextId;
    this.nextId += 1;
    this.timers.set(id, {
      callback,
      dueAt: this.value + delayMs,
    });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  advance(milliseconds: number): void {
    this.value += milliseconds;
    while (true) {
      const next = [...this.timers.entries()]
        .filter(([, timer]) => timer.dueAt <= this.value)
        .sort(
          ([leftId, left], [rightId, right]) =>
            left.dueAt - right.dueAt || leftId - rightId,
        )[0];
      if (next === undefined) return;
      this.timers.delete(next[0]);
      next[1].callback();
    }
  }
}

const BASE_TIME = Date.parse("2026-07-28T00:00:00Z");
const BOUT_ID = "bout-main";

const espnFighter = {
  significantStrikesLanded: 13,
  significantStrikesAttempted: 14,
  totalStrikesLanded: 13,
  totalStrikesAttempted: 14,
  takedownsLanded: 0,
  takedownsAttempted: 0,
  submissionsAttempted: 0,
  reversals: 0,
  controlTimeSeconds: 4,
  knockdowns: 1,
  headStrikesLanded: 11,
  headStrikesAttempted: 11,
  bodyStrikesLanded: 1,
  bodyStrikesAttempted: 2,
  legStrikesLanded: 1,
  legStrikesAttempted: 1,
};

async function setup(
  options: {
    storage?: MemoryStorage;
    time?: ManualTime;
  } = {},
): Promise<{
  bus: CollectorEventBus;
  storage: MemoryStorage;
  time: ManualTime;
  pipeline: RoundStatsPipeline;
}> {
  const bus = new CollectorEventBus();
  const storage = options.storage ?? new MemoryStorage();
  const time = options.time ?? new ManualTime(BASE_TIME);
  const pipeline = await RoundStatsPipeline.create({
    eventBus: bus,
    storage,
    clock: time,
    timer: time,
  });
  return { bus, storage, time, pipeline };
}

function emitProvisional(bus: CollectorEventBus, round = 1): void {
  bus.emit({
    type: "PROVISIONAL_ROUND_ENDED",
    boutId: BOUT_ID,
    round,
    detectedAt: new Date(BASE_TIME).toISOString(),
  });
}

function emitConfirmed(bus: CollectorEventBus, round = 1): void {
  bus.emit({
    type: "ROUND_ENDED",
    boutId: BOUT_ID,
    round,
    detectedAt: new Date(BASE_TIME + 10_000).toISOString(),
    confirmation: "period_transition",
  });
}

function marketSnapshot(source: MarketSource): MarketSnapshot {
  return {
    source,
    boutId: BOUT_ID,
    round: 1,
    boundaryType: "provisional",
    takenAt: new Date(BASE_TIME).toISOString(),
    fresh: true,
    outcomes: [
      {
        marketType: "fight-winner",
        outcome: "red",
        impliedProbability: 0.6,
        receivedAt: new Date(BASE_TIME).toISOString(),
        stale: false,
      },
      {
        marketType: "fight-winner",
        outcome: "blue",
        impliedProbability: 0.4,
        receivedAt: new Date(BASE_TIME).toISOString(),
        stale: false,
      },
    ],
  };
}

describe("RoundStatsPipeline", () => {
  it("marks a confirmed round non-provisional before delayed stats settle", async () => {
    const { bus, pipeline } = await setup();
    emitConfirmed(bus);
    await pipeline.idle();

    expect(pipeline.getUnifiedRound(BOUT_ID, 1)).toMatchObject({
      provisional: false,
      endingSignal: "period_transition",
    });
    await pipeline.close();
  });

  it("does not let delayed live ESPN stats downgrade a confirmed boundary", async () => {
    const { bus, pipeline } = await setup();
    const stats = pipeline.observeEspnCumulative({
      boutId: BOUT_ID,
      round: 1,
      fighterA: espnFighter,
      fighterB: { ...espnFighter, knockdowns: 0 },
      observedAt: "2026-07-28T00:05:00Z",
    }, false);
    emitConfirmed(bus);
    await pipeline.idle();
    await pipeline.persistEspnRoundStats(stats);

    expect(pipeline.getUnifiedRound(BOUT_ID, 1)).toMatchObject({
      provisional: false,
      endingSignal: "period_transition",
      espnStats: { finalized: false },
    });
    await pipeline.close();
  });

  it("repairs a persisted confirmed boundary that has a legacy provisional flag", async () => {
    const storage = new MemoryStorage();
    const first = await setup({ storage });
    emitConfirmed(first.bus);
    await first.pipeline.idle();
    const confirmed = first.pipeline.getUnifiedRound(BOUT_ID, 1)!;
    await first.pipeline.close();
    await storage.append(UNIFIED_ROUNDS_STORAGE_STREAM, {
      version: 1,
      record: { ...confirmed, provisional: true },
    });

    const restored = await setup({ storage });
    expect(restored.pipeline.getUnifiedRound(BOUT_ID, 1)).toMatchObject({
      provisional: false,
      endingSignal: "period_transition",
    });
    await restored.pipeline.close();
  });

  it("persists finalized ESPN round stats in the unified round", async () => {
    const storage = new MemoryStorage();
    const first = await setup({ storage });
    const stats = first.pipeline.observeEspnCumulative({
      boutId: BOUT_ID,
      round: 1,
      fighterA: espnFighter,
      fighterB: { ...espnFighter, knockdowns: 0 },
      observedAt: "2026-07-28T00:05:00Z",
    }, true);
    await first.pipeline.persistEspnRoundStats(stats);
    emitConfirmed(first.bus);
    await first.pipeline.idle();

    expect(first.pipeline.getUnifiedRound(BOUT_ID, 1)).toMatchObject({
      provisional: false,
      espnStats: {
        finalized: true,
        fighterA: { significantStrikesLanded: 13, knockdowns: 1 },
      },
    });
    await first.pipeline.close();

    const restored = await setup({ storage });
    expect(restored.pipeline.getUnifiedRound(BOUT_ID, 1)?.espnStats).toMatchObject({
      finalized: true,
      fighterB: { knockdowns: 0 },
    });
    await restored.pipeline.close();
  });

  it("persists the final round's ESPN stats when a fight ends by mid-round stoppage (no boundary event for that round)", async () => {
    // A KO/TKO/submission ends the fight inside a round that never got its
    // own PROVISIONAL_ROUND_ENDED or ROUND_ENDED boundary — the round just
    // never "ends" normally, the fight ends inside it. Only FIGHT_ENDED
    // fires for that round. Reproduces the production bug: UFC Fight Night
    // Gamrot vs. Salkilld, Miller vs. Oliveira (boutId 401902680) ended up
    // with no unified round record at all for its final round despite ESPN
    // stats having been computed and pushed live right up to the finish.
    const storage = new MemoryStorage();
    const { bus, pipeline } = await setup({ storage });

    const stats = pipeline.observeEspnCumulative({
      boutId: BOUT_ID,
      round: 2,
      fighterA: espnFighter,
      fighterB: { ...espnFighter, knockdowns: 0 },
      observedAt: "2026-07-28T00:05:00Z",
    }, true);
    await pipeline.persistEspnRoundStats(stats);

    // No PROVISIONAL_ROUND_ENDED / ROUND_ENDED for round 2 — the stoppage
    // happened mid-round, so the normal boundary path never ran.
    bus.emit({
      type: "FIGHT_ENDED",
      boutId: BOUT_ID,
      round: 2,
      detectedAt: new Date(BASE_TIME + 30_000).toISOString(),
    });
    await pipeline.idle();

    expect(pipeline.getUnifiedRound(BOUT_ID, 2)).toMatchObject({
      provisional: false,
      endingSignal: "fight_completed",
      espnStats: {
        finalized: true,
        fighterA: { significantStrikesLanded: 13, knockdowns: 1 },
      },
    });
    await pipeline.close();
  });

  it("still derives a correct round-2 delta after a restart wipes the ESPN accumulator's in-memory baseline", async () => {
    // Reproduces the real production bug: a process restart mid-fight
    // constructs a brand new EspnRoundStatsAccumulator with no memory of
    // round 1. Restoring from persisted storage must recover round 1's
    // baseline so round 2's stats aren't computed as raw fight-to-date
    // cumulative totals instead of round 2's own delta.
    const storage = new MemoryStorage();
    const first = await setup({ storage });
    const round1 = first.pipeline.observeEspnCumulative({
      boutId: BOUT_ID,
      round: 1,
      fighterA: espnFighter,
      fighterB: { ...espnFighter, knockdowns: 0 },
      observedAt: "2026-07-28T00:05:00Z",
    }, false);
    await first.pipeline.persistEspnRoundStats(round1);
    emitConfirmed(first.bus, 1);
    await first.pipeline.idle();
    await first.pipeline.close();

    // A fresh pipeline/process — its EspnRoundStatsAccumulator starts empty.
    const restored = await setup({ storage });
    const round2RawCumulative = {
      ...espnFighter,
      // Fight-to-date cumulative: round 1's 13 landed plus round 2's own 7.
      significantStrikesLanded: espnFighter.significantStrikesLanded + 7,
      significantStrikesAttempted: espnFighter.significantStrikesAttempted + 7,
    };
    const round2 = restored.pipeline.observeEspnCumulative({
      boutId: BOUT_ID,
      round: 2,
      fighterA: round2RawCumulative,
      fighterB: { ...espnFighter, knockdowns: 0 },
      observedAt: "2026-07-28T00:10:00Z",
    }, false);

    expect(round2.fighterA.significantStrikesLanded).toBe(7);
    expect(round2.fighterA.significantStrikesAttempted).toBe(7);
    await restored.pipeline.close();
  });

  it("produces provisional then confirmed records in a normal round flow", async () => {
    const { bus, storage, pipeline } = await setup();

    emitProvisional(bus);
    await pipeline.idle();
    expect(pipeline.getUnifiedRound(BOUT_ID, 1)).toMatchObject({
      endingSignal: "clock_zero_provisional",
      provisional: true,
      marketAtEnd: {},
    });

    emitConfirmed(bus);
    await pipeline.idle();
    expect(pipeline.getUnifiedRound(BOUT_ID, 1)).toMatchObject({
      endingSignal: "period_transition",
      provisional: false,
      finalizedAt: expect.any(String),
    });
    expect(
      await storage.read(UNIFIED_ROUNDS_STORAGE_STREAM),
    ).toHaveLength(2);
    await pipeline.close();
  });

  it("retains every source snapshot through later round-stat updates", async () => {
    const { bus, pipeline } = await setup();
    emitProvisional(bus);
    await pipeline.idle();
    for (const source of [
      "kalshi",
      "polymarket",
      "odds-api-io",
      "the-odds-api",
    ] as const) {
      await pipeline.setMarketSnapshot(marketSnapshot(source));
    }

    const stats = pipeline.observeEspnCumulative({
      boutId: BOUT_ID,
      round: 1,
      fighterA: espnFighter,
      fighterB: { ...espnFighter, knockdowns: 0 },
      observedAt: "2026-07-28T00:05:00Z",
    }, false);
    await pipeline.persistEspnRoundStats(stats);
    expect(pipeline.getUnifiedRound(BOUT_ID, 1)?.marketAtEnd).toEqual({
      kalshi: expect.objectContaining({ source: "kalshi" }),
      polymarket: expect.objectContaining({ source: "polymarket" }),
      oddsApiIo: expect.objectContaining({ source: "odds-api-io" }),
      theOddsApi: expect.objectContaining({ source: "the-odds-api" }),
    });
    await pipeline.close();
  });

  it("deduplicates lifecycle events and current records", async () => {
    const { bus, storage, pipeline } = await setup();

    emitProvisional(bus);
    emitProvisional(bus);
    await pipeline.idle();
    emitConfirmed(bus);
    emitConfirmed(bus);
    await pipeline.idle();

    expect(pipeline.getUnifiedRounds()).toHaveLength(1);
    expect(
      await storage.read(UNIFIED_ROUNDS_STORAGE_STREAM),
    ).toHaveLength(2);
    await pipeline.close();
  });
});
