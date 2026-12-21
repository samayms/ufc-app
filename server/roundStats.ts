import type {
  MarketBoundaryType,
  MarketSnapshot,
  MarketSource,
} from "../src/sources/contract.ts";
import type {
  ExpertConsensus,
  SherdogRoundObservation,
} from "../src/schema.ts";
import type {
  CollectorEvent,
  CollectorEventBus,
} from "./eventBus.ts";
import {
  RoundJobScheduler,
  type RoundJobClock,
  type RoundJobTimer,
} from "./roundJobs.ts";
import type { Storage } from "./storage.ts";
import { NOOP_METRICS, type Metrics } from "./health.ts";
import {
  EspnRoundStatsAccumulator,
  type EspnCumulativeFighterStats,
  type EspnCumulativeSnapshot,
  type EspnDerivedRoundStats,
} from "./espnRoundStats.ts";

/** No longer written; kept so server/retention.ts can still prune old data. */
export const ROUND_STATS_STORAGE_STREAM = "round-stats";
export const UNIFIED_ROUNDS_STORAGE_STREAM = "unified-rounds";
export type RoundEndingSignal =
  | "clock_zero_provisional"
  | "period_transition"
  | "fight_completed";

export interface UnifiedRoundRecord {
  boutId: string;
  round: number;
  detectedEndedAt: string;
  endingSignal: RoundEndingSignal;
  espnStats?: EspnDerivedRoundStats;
  sherdog?: SherdogRoundObservation;
  marketAtEnd: MarketAtEnd;
  expertConsensus?: ExpertConsensus;
  provisional: boolean;
  finalizedAt?: string;
}

export interface MarketAtEnd {
  kalshi?: MarketSnapshot;
  polymarket?: MarketSnapshot;
  oddsApiIo?: MarketSnapshot;
  theOddsApi?: MarketSnapshot;
}

export interface RoundStatsPipelineOptions {
  eventBus: CollectorEventBus;
  storage: Storage;
  publish?: (record: UnifiedRoundRecord) => Promise<void>;
  clock?: RoundJobClock;
  timer?: RoundJobTimer;
  scheduler?: RoundJobScheduler;
  metrics?: Metrics;
}

interface PersistedUnifiedRound {
  version: 1;
  record: UnifiedRoundRecord;
}

type RoundBoundaryEvent = Extract<
  CollectorEvent,
  { type: "PROVISIONAL_ROUND_ENDED" | "ROUND_ENDED" }
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const ESPN_STAT_KEYS = [
  "significantStrikesLanded",
  "significantStrikesAttempted",
  "totalStrikesLanded",
  "totalStrikesAttempted",
  "takedownsLanded",
  "takedownsAttempted",
  "submissionsAttempted",
  "reversals",
  "controlTimeSeconds",
  "knockdowns",
  "headStrikesLanded",
  "headStrikesAttempted",
  "bodyStrikesLanded",
  "bodyStrikesAttempted",
  "legStrikesLanded",
  "legStrikesAttempted",
] as const satisfies readonly (keyof EspnCumulativeFighterStats)[];

function isEspnFighterStats(
  value: unknown,
): value is EspnCumulativeFighterStats {
  return isRecord(value) && ESPN_STAT_KEYS.every((key) => {
    const stat = value[key];
    return typeof stat === "number" && Number.isFinite(stat) && stat >= 0;
  });
}

function isEspnDerivedRoundStats(
  value: unknown,
): value is EspnDerivedRoundStats {
  return (
    isRecord(value) &&
    typeof value.boutId === "string" &&
    Number.isSafeInteger(value.round) &&
    (value.round as number) >= 1 &&
    isEspnFighterStats(value.fighterA) &&
    isEspnFighterStats(value.fighterB) &&
    isTimestamp(value.observedAt) &&
    typeof value.finalized === "boolean"
  );
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isSherdogObservation(
  value: unknown,
): value is SherdogRoundObservation {
  return (
    isRecord(value) &&
    typeof value.boutId === "string" &&
    Number.isSafeInteger(value.round) &&
    (value.round as number) >= 1 &&
    typeof value.commentary === "string" &&
    !/<[^>]*>/.test(value.commentary) &&
    Array.isArray(value.scorerCards) &&
    value.scorerCards.every(
      (card) =>
        isRecord(card) &&
        typeof card.scorer === "string" &&
        (card.winner === undefined || typeof card.winner === "string") &&
        (card.roundScore === undefined ||
          typeof card.roundScore === "string") &&
        (card.cumulativeScore === undefined ||
          typeof card.cumulativeScore === "string"),
    ) &&
    typeof value.sourceUrl === "string" &&
    (value.publishedAt === undefined || isTimestamp(value.publishedAt)) &&
    isTimestamp(value.fetchedAt) &&
    typeof value.parserVersion === "string" &&
    typeof value.payloadHash === "string"
  );
}

function isExpertConsensus(value: unknown): value is ExpertConsensus {
  if (!isRecord(value)) return false;
  return ["sherdog"].every((source) => {
    const consensus = value[source];
    return (
      consensus === undefined ||
      (isRecord(consensus) &&
        consensus.source === source &&
        Number.isSafeInteger(consensus.redVotes) &&
        Number.isSafeInteger(consensus.blueVotes) &&
        Number.isSafeInteger(consensus.drawVotes) &&
        Number.isSafeInteger(consensus.total))
    );
  });
}

function isUnifiedRoundRecord(
  value: unknown,
): value is UnifiedRoundRecord {
  return (
    isRecord(value) &&
    typeof value.boutId === "string" &&
    typeof value.round === "number" &&
    Number.isSafeInteger(value.round) &&
    value.round >= 1 &&
    typeof value.detectedEndedAt === "string" &&
    (value.endingSignal === "clock_zero_provisional" ||
      value.endingSignal === "period_transition" ||
      value.endingSignal === "fight_completed") &&
    (value.espnStats === undefined ||
      isEspnDerivedRoundStats(value.espnStats)) &&
    (value.sherdog === undefined ||
      isSherdogObservation(value.sherdog)) &&
    isRecord(value.marketAtEnd) &&
    (value.expertConsensus === undefined ||
      isExpertConsensus(value.expertConsensus)) &&
    typeof value.provisional === "boolean"
  );
}

function isPersistedUnifiedRound(
  value: unknown,
): value is PersistedUnifiedRound {
  return (
    isRecord(value) &&
    value.version === 1 &&
    isUnifiedRoundRecord(value.record)
  );
}

function roundKey(boutId: string, round: number): string {
  return `${boutId}:${round}`;
}

function copyEspnStats(record: EspnDerivedRoundStats): EspnDerivedRoundStats {
  return {
    ...record,
    fighterA: { ...record.fighterA },
    fighterB: { ...record.fighterB },
  };
}

/**
 * A round's persisted espnStats is already its own delta (see
 * espnRoundStats.ts's subtract()), so the cumulative total through a round
 * is just the running sum of every round's delta up to and including it.
 */
function addFighterStats(
  left: EspnCumulativeFighterStats,
  right: EspnCumulativeFighterStats,
): EspnCumulativeFighterStats {
  const result = {} as Record<keyof EspnCumulativeFighterStats, number>;
  for (const key of Object.keys(left) as Array<keyof EspnCumulativeFighterStats>) {
    result[key] = left[key] + right[key];
  }
  return result as EspnCumulativeFighterStats;
}

function copySherdog(
  observation: SherdogRoundObservation,
): SherdogRoundObservation {
  return {
    ...observation,
    scorerCards: observation.scorerCards.map((card) => ({ ...card })),
  };
}

function copyExpertConsensus(
  consensus: ExpertConsensus,
): ExpertConsensus {
  return {
    ...(consensus.sherdog === undefined
      ? {}
      : { sherdog: { ...consensus.sherdog } }),
  };
}

function copyUnified(record: UnifiedRoundRecord): UnifiedRoundRecord {
  return {
    ...record,
    ...(record.espnStats === undefined
      ? {}
      : { espnStats: copyEspnStats(record.espnStats) }),
    ...(record.sherdog === undefined
      ? {}
      : { sherdog: copySherdog(record.sherdog) }),
    marketAtEnd: copyMarketAtEnd(record.marketAtEnd),
    ...(record.expertConsensus === undefined
      ? {}
      : {
          expertConsensus: copyExpertConsensus(record.expertConsensus),
        }),
  };
}

function copyMarketSnapshot(snapshot: MarketSnapshot): MarketSnapshot {
  return {
    ...snapshot,
    outcomes: snapshot.outcomes.map((outcome) => ({ ...outcome })),
  };
}

function copyMarketAtEnd(marketAtEnd: MarketAtEnd): MarketAtEnd {
  return {
    ...(marketAtEnd.kalshi === undefined
      ? {}
      : { kalshi: copyMarketSnapshot(marketAtEnd.kalshi) }),
    ...(marketAtEnd.polymarket === undefined
      ? {}
      : { polymarket: copyMarketSnapshot(marketAtEnd.polymarket) }),
    ...(marketAtEnd.oddsApiIo === undefined
      ? {}
      : { oddsApiIo: copyMarketSnapshot(marketAtEnd.oddsApiIo) }),
    ...(marketAtEnd.theOddsApi === undefined
      ? {}
      : { theOddsApi: copyMarketSnapshot(marketAtEnd.theOddsApi) }),
  };
}

function marketField(
  source: MarketSource,
): keyof MarketAtEnd {
  switch (source) {
    case "kalshi":
      return "kalshi";
    case "polymarket":
      return "polymarket";
    case "odds-api-io":
      return "oddsApiIo";
    case "the-odds-api":
      return "theOddsApi";
  }
}

function boundaryTypeForRecord(
  record: UnifiedRoundRecord,
): MarketBoundaryType {
  return record.endingSignal === "clock_zero_provisional"
    ? "provisional"
    : "confirmed";
}

function marketBoundaryKey(
  boutId: string,
  round: number,
  boundaryType: MarketBoundaryType,
  source: MarketSource,
): string {
  return `${boutId}:${round}:${boundaryType}:${source}`;
}

function endingSignal(event: RoundBoundaryEvent): RoundEndingSignal {
  if (event.type === "PROVISIONAL_ROUND_ENDED") {
    return "clock_zero_provisional";
  }
  return event.confirmation;
}

export class RoundStatsPipeline {
  readonly scheduler: RoundJobScheduler;

  private readonly eventBus: CollectorEventBus;

  private readonly storage: Storage;

  private readonly publish:
    | ((record: UnifiedRoundRecord) => Promise<void>)
    | undefined;

  private readonly clock: RoundJobClock;

  private readonly metrics: Metrics;

  private readonly liveEspnStats = new Map<string, EspnDerivedRoundStats>();

  private readonly espnAccumulator = new EspnRoundStatsAccumulator();

  private readonly unified = new Map<string, UnifiedRoundRecord>();

  private readonly marketSnapshots = new Map<string, MarketSnapshot>();

  private readonly unsubscribers: Array<() => void> = [];

  private eventQueue: Promise<void> = Promise.resolve();

  private stateQueue: Promise<void> = Promise.resolve();

  private restorePromise: Promise<void> | undefined;

  constructor(options: RoundStatsPipelineOptions) {
    this.eventBus = options.eventBus;
    this.storage = options.storage;
    this.publish = options.publish;
    this.clock = options.clock ?? { now: () => Date.now() };
    this.metrics = options.metrics ?? NOOP_METRICS;
    this.scheduler =
      options.scheduler ??
      new RoundJobScheduler({
        storage: options.storage,
        clock: this.clock,
        ...(options.timer === undefined ? {} : { timer: options.timer }),
        metrics: this.metrics,
      });

    this.unsubscribers.push(
      this.eventBus.subscribe(
        "PROVISIONAL_ROUND_ENDED",
        (event) => this.enqueueEvent(() => this.onRoundBoundary(event)),
      ),
      this.eventBus.subscribe(
        "ROUND_ENDED",
        (event) => this.enqueueEvent(() => this.onRoundBoundary(event)),
      ),
      this.eventBus.subscribe(
        "FIGHT_ENDED",
        (event) => this.enqueueEvent(() => this.onFightEnded(event)),
      ),
    );
  }

  static async create(
    options: RoundStatsPipelineOptions,
  ): Promise<RoundStatsPipeline> {
    const pipeline = new RoundStatsPipeline(options);
    await pipeline.restore();
    return pipeline;
  }

  async restore(): Promise<void> {
    this.restorePromise ??= this.restoreFromStorage();
    await this.restorePromise;
  }

  /** Latest ESPN-derived live round totals. */
  getLiveEspnRoundStats(
    boutId: string,
    round: number,
  ): EspnDerivedRoundStats | undefined {
    const record = this.liveEspnStats.get(roundKey(boutId, round));
    return record === undefined
      ? undefined
      : { ...record, fighterA: { ...record.fighterA }, fighterB: { ...record.fighterB } };
  }

  observeEspnCumulative(
    snapshot: EspnCumulativeSnapshot,
    fightCompleted = false,
  ): EspnDerivedRoundStats {
    const derived = fightCompleted
      ? this.espnAccumulator.finalizeFight(snapshot)
      : this.espnAccumulator.observe(snapshot);
    this.liveEspnStats.set(roundKey(derived.boutId, derived.round), derived);
    this.metrics.recordPayload("espn", snapshot.observedAt, snapshot.observedAt);
    return this.getLiveEspnRoundStats(derived.boutId, derived.round)!;
  }

  /** Attach a live/final ESPN delta to the persisted unified round. */
  async persistEspnRoundStats(record: EspnDerivedRoundStats): Promise<void> {
    if (!isEspnDerivedRoundStats(record)) {
      throw new TypeError("ESPN round stats are not normalized");
    }
    const stored = copyEspnStats(record);
    this.liveEspnStats.set(roundKey(stored.boutId, stored.round), stored);
    await this.enqueueState(async () => {
      const key = roundKey(stored.boutId, stored.round);
      const previous = this.unified.get(key);
      if (previous === undefined) return;
      // Stats completeness cannot downgrade a lifecycle-confirmed boundary.
      // ESPN's explicit round transition owns the unified record's
      // provisional state; the nested ESPN stats retain their own finalized
      // flag while a delayed correction is still arriving.
      const provisional =
        previous.endingSignal === "clock_zero_provisional";
      await this.persistUnified({
        ...copyUnified(previous),
        espnStats: stored,
        provisional,
        ...(!provisional
          ? {
              finalizedAt:
                previous.finalizedAt ??
                new Date(this.clock.now()).toISOString(),
            }
          : {}),
      });
    });
  }

  getUnifiedRound(
    boutId: string,
    round: number,
  ): UnifiedRoundRecord | undefined {
    const record = this.unified.get(roundKey(boutId, round));
    return record === undefined ? undefined : copyUnified(record);
  }

  getUnifiedRounds(): readonly UnifiedRoundRecord[] {
    return [...this.unified.values()]
      .map(copyUnified)
      .sort(
        (left, right) =>
          left.boutId.localeCompare(right.boutId) ||
          left.round - right.round,
      );
  }

  setSherdogObservation(
    observation: SherdogRoundObservation,
    expertConsensus?: ExpertConsensus,
  ): Promise<boolean> {
    return this.enqueueState(async () => {
      if (!isSherdogObservation(observation)) {
        throw new TypeError("Sherdog observation is not normalized");
      }
      const key = roundKey(observation.boutId, observation.round);
      const previous = this.unified.get(key);
      if (previous === undefined) return false;
      if (
        previous.sherdog?.payloadHash === observation.payloadHash &&
        previous.sherdog.fetchedAt === observation.fetchedAt &&
        JSON.stringify(previous.expertConsensus) ===
          JSON.stringify(expertConsensus)
      ) {
        return false;
      }
      const next: UnifiedRoundRecord = {
        ...copyUnified(previous),
        sherdog: copySherdog(observation),
        ...(expertConsensus === undefined
          ? {}
          : {
              expertConsensus: copyExpertConsensus(expertConsensus),
            }),
      };
      await this.persistUnified(next);
      return true;
    });
  }

  setMarketSnapshot(snapshot: MarketSnapshot): Promise<void> {
    return this.enqueueState(async () => {
      const stored = copyMarketSnapshot(snapshot);
      this.marketSnapshots.set(
        marketBoundaryKey(
          stored.boutId,
          stored.round,
          stored.boundaryType,
          stored.source,
        ),
        stored,
      );
      const key = roundKey(stored.boutId, stored.round);
      const previous = this.unified.get(key);
      if (
        previous === undefined ||
        boundaryTypeForRecord(previous) !== stored.boundaryType
      ) {
        return;
      }
      const field = marketField(stored.source);
      if (
        JSON.stringify(previous.marketAtEnd[field]) ===
        JSON.stringify(stored)
      ) {
        return;
      }
      const next = copyUnified(previous);
      next.marketAtEnd[field] = stored;
      await this.persistUnified(next);
    });
  }

  removeMarketSnapshots(
    boutId: string,
    round: number,
    boundaryType: MarketBoundaryType,
  ): Promise<void> {
    return this.enqueueState(async () => {
      for (const source of [
        "kalshi",
        "polymarket",
        "odds-api-io",
        "the-odds-api",
      ] as const) {
        this.marketSnapshots.delete(
          marketBoundaryKey(boutId, round, boundaryType, source),
        );
      }
      const previous = this.unified.get(roundKey(boutId, round));
      if (
        previous === undefined ||
        boundaryTypeForRecord(previous) !== boundaryType ||
        Object.keys(previous.marketAtEnd).length === 0
      ) {
        return;
      }
      const next = copyUnified(previous);
      next.marketAtEnd = {};
      await this.persistUnified(next);
    });
  }

  async idle(): Promise<void> {
    while (true) {
      const eventQueue = this.eventQueue;
      await eventQueue;
      await this.scheduler.idle();
      await this.stateQueue;
      if (eventQueue === this.eventQueue) return;
    }
  }

  async close(): Promise<void> {
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
    await this.eventQueue;
    await this.scheduler.close();
    await this.stateQueue;
  }

  private enqueueEvent(operation: () => Promise<void>): void {
    this.eventQueue = this.eventQueue
      .then(operation)
      .catch(() => undefined);
  }

  private enqueueState<Result>(
    operation: () => Promise<Result>,
  ): Promise<Result> {
    const result = this.stateQueue.then(operation);
    this.stateQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async restoreFromStorage(): Promise<void> {
    const unifiedRecords = await this.storage.read<unknown>(
      UNIFIED_ROUNDS_STORAGE_STREAM,
    );

    this.unified.clear();
    this.liveEspnStats.clear();
    this.marketSnapshots.clear();
    for (const persisted of unifiedRecords) {
      if (!isPersistedUnifiedRound(persisted)) continue;
      const restored = copyUnified(persisted.record);
      // Records written while Cito was a source may still carry its stats.
      delete (restored as { citoStats?: unknown }).citoStats;
      // Repair legacy contradictory records (confirmed ending signal plus
      // provisional=true) in memory on every process start. This makes the
      // invariant universal and immediately repairs already-persisted live
      // rounds without a bout-specific migration.
      const record: UnifiedRoundRecord = {
        ...restored,
        provisional:
          restored.endingSignal === "clock_zero_provisional",
      };
      const key = roundKey(record.boutId, record.round);
      this.unified.set(key, record);
      if (record.espnStats !== undefined) {
        this.liveEspnStats.set(key, copyEspnStats(record.espnStats));
      }
    }
    this.seedEspnBaselinesFromUnified();

    for (const record of this.unified.values()) {
      const boundaryType = boundaryTypeForRecord(record);
      for (const snapshot of Object.values(record.marketAtEnd)) {
        this.marketSnapshots.set(
          marketBoundaryKey(
            snapshot.boutId,
            snapshot.round,
            boundaryType,
            snapshot.source,
          ),
          copyMarketSnapshot(snapshot),
        );
      }
    }

    await this.scheduler.restore();
  }

  /**
   * espnAccumulator's finalizedTotals map is pure in-memory state and starts
   * empty on every construction — including a restart mid-fight. Rebuild
   * whatever baselines are recoverable from what was already persisted, so a
   * round observed for the first time after a restart still gets a correct
   * per-round delta instead of silently falling back to raw fight-to-date
   * cumulative totals for the rest of the fight (see espnRoundStats.ts's
   * seedBaseline for the full story).
   */
  private seedEspnBaselinesFromUnified(): void {
    const byBout = new Map<string, UnifiedRoundRecord[]>();
    for (const record of this.unified.values()) {
      if (record.espnStats === undefined) continue;
      const records = byBout.get(record.boutId) ?? [];
      records.push(record);
      byBout.set(record.boutId, records);
    }
    for (const [boutId, records] of byBout) {
      records.sort((left, right) => left.round - right.round);
      let runningA: EspnCumulativeFighterStats | undefined;
      let runningB: EspnCumulativeFighterStats | undefined;
      for (const record of records) {
        const espnStats = record.espnStats!;
        runningA =
          runningA === undefined
            ? espnStats.fighterA
            : addFighterStats(runningA, espnStats.fighterA);
        runningB =
          runningB === undefined
            ? espnStats.fighterB
            : addFighterStats(runningB, espnStats.fighterB);
        this.espnAccumulator.seedBaseline(boutId, record.round, {
          fighterA: runningA,
          fighterB: runningB,
        });
      }
    }
  }

  private async onRoundBoundary(
    event: RoundBoundaryEvent,
  ): Promise<void> {
    await this.restore();

    this.espnAccumulator.markRoundEnded(
      event.boutId,
      event.round,
      event.detectedAt,
    );

    await this.updateUnifiedBoundary(event);
  }

  private async onFightEnded(
    event: Extract<CollectorEvent, { type: "FIGHT_ENDED" }>,
  ): Promise<void> {
    await this.restore();

    // A fight that ends by mid-round stoppage never fires a
    // PROVISIONAL_ROUND_ENDED/ROUND_ENDED boundary for its final round — the
    // round just never "ends" normally, the fight ends inside it. Without a
    // unified round record already on file for that round,
    // persistEspnRoundStats has nowhere to attach the final round's ESPN
    // stats and silently drops them. Ensure the record exists via the same
    // boundary-creation path onRoundBoundary uses, but only when nothing
    // already created one (a fight that goes the distance already got this
    // round's boundary from its own ROUND_ENDED event, with a detectedAt
    // that must not be clobbered by FIGHT_ENDED's later timestamp).
    if (this.unified.get(roundKey(event.boutId, event.round)) === undefined) {
      await this.updateUnifiedBoundary({
        type: "ROUND_ENDED",
        boutId: event.boutId,
        round: event.round,
        detectedAt: event.detectedAt,
        confirmation: "fight_completed",
      });
    }
  }

  private async updateUnifiedBoundary(
    event: RoundBoundaryEvent,
  ): Promise<void> {
    await this.enqueueState(async () => {
      const key = roundKey(event.boutId, event.round);
      const previous = this.unified.get(key);
      const signal = endingSignal(event);
      if (
        previous !== undefined &&
        ((previous.endingSignal === signal &&
          previous.detectedEndedAt === event.detectedAt) ||
          (event.type === "PROVISIONAL_ROUND_ENDED" &&
            previous.endingSignal !== "clock_zero_provisional"))
      ) {
        return;
      }

      const espnStats =
        this.liveEspnStats.get(key) ?? previous?.espnStats;
      // Lifecycle confirmation and stats completeness are independent. A
      // confirmed ESPN period transition has a real post-round market
      // boundary even while ESPN round stats are still arriving; marking
      // that unified record provisional hid its already-persisted odds in the
      // FIGHT menu.
      const provisional = event.type === "PROVISIONAL_ROUND_ENDED";
      const next: UnifiedRoundRecord = {
        boutId: event.boutId,
        round: event.round,
        detectedEndedAt: event.detectedAt,
        endingSignal: signal,
        ...(espnStats === undefined
          ? {}
          : { espnStats: copyEspnStats(espnStats) }),
        ...(previous?.sherdog === undefined
          ? {}
          : { sherdog: copySherdog(previous.sherdog) }),
        marketAtEnd: this.marketAtEndFor(
          event.boutId,
          event.round,
          event.type === "PROVISIONAL_ROUND_ENDED"
            ? "provisional"
            : "confirmed",
        ),
        ...(previous?.expertConsensus === undefined
          ? {}
          : {
              expertConsensus: copyExpertConsensus(
                previous.expertConsensus,
              ),
            }),
        provisional,
        ...(!provisional
          ? {
              finalizedAt:
                previous?.finalizedAt ??
                new Date(this.clock.now()).toISOString(),
            }
          : {}),
      };
      if (
        next.provisional &&
        (previous === undefined || !previous.provisional)
      ) {
        this.metrics.increment(
          "provisional_records_total",
          "collector",
          1,
          { localTimestamp: event.detectedAt },
        );
      }
      await this.persistUnified(next);
    });
  }

  private async persistUnified(
    record: UnifiedRoundRecord,
  ): Promise<void> {
    const stored = copyUnified(record);
    await this.storage.append(UNIFIED_ROUNDS_STORAGE_STREAM, {
      version: 1,
      record: stored,
    } satisfies PersistedUnifiedRound);
    this.unified.set(roundKey(stored.boutId, stored.round), stored);
    if (this.publish !== undefined) {
      await this.publish(copyUnified(stored)).catch(() => undefined);
    }
  }

  private marketAtEndFor(
    boutId: string,
    round: number,
    boundaryType: MarketBoundaryType,
  ): MarketAtEnd {
    const result: MarketAtEnd = {};
    for (const source of [
      "kalshi",
      "polymarket",
      "odds-api-io",
      "the-odds-api",
    ] as const) {
      const snapshot = this.marketSnapshots.get(
        marketBoundaryKey(boutId, round, boundaryType, source),
      );
      if (snapshot !== undefined) {
        result[marketField(source)] = copyMarketSnapshot(snapshot);
      }
    }
    return result;
  }
}
