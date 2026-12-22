/**
 * Background worker that completes past events: it archives finished cards
 * the app never watched live, then fills in their round-by-round stats and
 * each fighter's record going into the bout.
 *
 * It works one event at a time with a pause between them, stays idle around a
 * live card, and downloads the round database only when something is missing.
 */
import { createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rm, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";

import { and, eq, isNotNull, isNull, notInArray } from "drizzle-orm";

import type { AppDatabase } from "./db/client.ts";
import { boutParticipants, bouts, events, fighters } from "./db/schema.ts";
import { EventArchivedError, checkEventNotArchived } from "./eventArchiveGuard.ts";
import { writeDashboardState } from "./eventPersistence.ts";
import { espnCardToDashboardState } from "./liveEventState.ts";
import {
  boutsMissingRounds,
  readPastFights,
  savePastRecords,
  savePastRounds,
} from "./pastRounds.ts";
import { isEventOver } from "../src/lib/eventIdentity.ts";
import type { DashboardState, FightRecord } from "../src/schema.ts";
import type {
  EspnScheduledCard,
  EspnScheduledEventSummary, EspnScheduleSource } from "../src/sources/espnSchedule.ts";

export const PAST_ROUNDS_DATABASE_URL =
  "https://github.com/Jadevit/fight-canon-db/releases/latest/download/canon.db";
/**
 * The outside database was a one-time import, by the owner's choice. Events
 * from this date on use only what ESPN provides.
 */
const OUTSIDE_IMPORT_ENDS = Date.parse("2026-12-22T00:00:00Z");
const DOWNLOAD_PREFIX = "past-rounds-download-";
const MAX_DOWNLOAD_BYTES = 600 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 20 * 60_000;
const ATTEMPTS_FILE = "past-event-attempts.json";
/** Never let the temporary download squeeze the live database and logs. */
const MIN_FREE_BYTES = 1024 * 1024 * 1024;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** After this long, whatever is still missing is accepted as a gap. */
const KEEP_TRYING_MS = 30 * DAY_MS;
/** A bout ESPN still lists without a result by now never took place. */
const NEVER_FOUGHT_MS = 7 * DAY_MS;

export interface PastEventWorkerOptions {
  db: AppDatabase;
  scheduleSource: EspnScheduleSource;
  /** Where the temporary download goes; it needs a few hundred MB free. */
  directory: string;
  /** The card on screen now; the worker never touches it. */
  currentEvent: () => { id: string; startsAt: string } | undefined;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  pauseMs?: number;
  onLog?: (message: string) => void;
}

export interface PastEventRun {
  archived: string[];
  filledBouts: number;
  unmatched: string[];
}

/** Saves one finished ESPN card as an archived event, if it is truly settled. */
export function archiveFinishedCard(
  db: AppDatabase,
  card: DashboardState,
  now: Date,
): boolean {
  const neverFought = now.getTime() - Date.parse(card.event.startsAt) > NEVER_FOUGHT_MS;
  const state: DashboardState = {
    ...card,
    event: {
      ...card.event,
      bouts: card.event.bouts.map((bout) => {
        // The card carries today's records and rankings. Prefer what was saved
        // before the fight, and never record today's ranking as history.
        const asOfFight = (corner: "red" | "blue") => {
          const { ranking: _today, ...fighter } = bout.fighters[corner];
          const saved = db.select().from(fighters)
            .where(and(eq(fighters.boutId, bout.id), eq(fighters.personId, fighter.id)))
            .get();
          if (saved === undefined) return fighter;
          const { wins, losses, draws, noContests, ranking } = saved;
          return {
            ...fighter,
            record: { wins, losses, draws, noContests },
            ...(ranking ? { ranking } : {}),
          };
        };
        return {
          ...bout,
          ...(neverFought && bout.result === undefined
            ? { status: "canceled" as const }
            : {}),
          fighters: { red: asOfFight("red"), blue: asOfFight("blue") },
        };
      }),
    },
  };
  const settled = state.event.bouts.length > 0 && state.event.bouts.every((bout) =>
    bout.status === "canceled" || bout.status === "postponed" ||
    (bout.status === "final" && bout.result !== undefined)
  );
  if (!settled) return false;

  // All or nothing: a half-saved card would look finished and be frozen.
  return db.transaction(() => {
    try {
      checkEventNotArchived(db, state.event.id);
    } catch (error) {
      if (error instanceof EventArchivedError) return false;
      throw error;
    }
    // The app may have saved this card before a late opponent change or a
    // cancelled bout. Clear those leftovers so the final card is what shows.
    for (const bout of state.event.bouts) {
      const people = [bout.fighters.red.id, bout.fighters.blue.id];
      db.delete(fighters).where(and(
        eq(fighters.boutId, bout.id), notInArray(fighters.personId, people),
      )).run();
      db.delete(boutParticipants).where(eq(boutParticipants.boutId, bout.id)).run();
    }
    db.update(bouts).set({ status: "canceled" }).where(and(
      eq(bouts.eventId, state.event.id),
      notInArray(bouts.id, state.event.bouts.map((bout) => bout.id)),
      isNull(bouts.resultWinnerCorner),
    )).run();

    writeDashboardState(db, state, () => now);
    db.update(events).set({ archivedAt: now.toISOString() })
      .where(eq(events.id, state.event.id)).run();
    return true;
  });
}

export class PastEventWorker {
  private readonly options: PastEventWorkerOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly log: (message: string) => void;
  private readonly abort = new AbortController();
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<PastEventRun> | undefined;
  private scheduledStarts: string[] = [];
  private attempts: Record<string, number> = {};
  /** ESPN's records today, by event then person, from cards read this run. */
  private readonly espnRecords = new Map<string, Map<string, FightRecord>>();

  constructor(options: PastEventWorkerOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.log = options.onLog ?? ((message) => console.log(`[past events] ${message}`));
  }

  /** Runs soon after startup, then every six hours. An idle run is cheap. */
  start(delayMs = 2 * 60_000, intervalMs = 6 * HOUR_MS): void {
    const next = (wait: number) => {
      this.timer = setTimeout(() => {
        void this.runOnce()
          .catch((error: unknown) => {
            if (!this.abort.signal.aborted) this.log(`run failed: ${String(error)}`);
          })
          .finally(() => {
            if (!this.abort.signal.aborted) next(intervalMs);
          });
      }, wait);
      this.timer.unref?.();
    };
    next(delayMs);
  }

  async stop(): Promise<void> {
    this.abort.abort();
    clearTimeout(this.timer);
    // Saving is never interrupted halfway, but do not hold up shutdown for a
    // slow request: once aborted, the worker writes nothing more.
    await Promise.race([
      this.running?.catch(() => undefined),
      sleep(2_000, undefined, { ref: false }),
    ]);
  }

  runOnce(): Promise<PastEventRun> {
    this.running ??= this.run().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  /** True when stopping, or from six hours before a card to a day after. */
  private mustPause(): boolean {
    const now = this.now().getTime();
    const current = this.options.currentEvent();
    return this.abort.signal.aborted ||
      [current?.startsAt, ...this.scheduledStarts].some((startsAt) =>
        startsAt !== undefined &&
        Date.parse(startsAt) - now < DAY_MS / 4 &&
        !isEventOver(startsAt, false, now)
      );
  }

  private async run(): Promise<PastEventRun> {
    const result: PastEventRun = { archived: [], filledBouts: 0, unmatched: [] };
    if (this.mustPause()) return result;
    let schedule: EspnScheduledEventSummary[] = [];
    try {
      schedule = await this.options.scheduleSource.listUpcomingEvents();
      this.scheduledStarts = schedule.map((event) => event.startsAt);
    } catch (error) {
      this.log(`event list unavailable: ${String(error)}`);
      // Showing an old card and unable to see the schedule: another event
      // could be live right now, so do nothing.
      const current = this.options.currentEvent();
      if (
        current === undefined ||
        isEventOver(current.startsAt, false, this.now().getTime())
      ) return result;
    }
    await this.loadAttempts();
    await this.archiveMissingEvents(schedule, result);
    await this.fillMissingRounds(result);
    this.espnRecords.clear();
    if (result.archived.length > 0 || result.filledBouts > 0 || result.unmatched.length > 0) {
      this.log(
        `saved ${result.archived.length} events, filled ${result.filledBouts} fights` +
        (result.unmatched.length > 0 ? `; no rounds for ${result.unmatched.join(", ")}` : ""),
      );
    }
    return result;
  }

  private async loadAttempts(): Promise<void> {
    try {
      this.attempts = JSON.parse(
        await readFile(join(this.options.directory, ATTEMPTS_FILE), "utf8"),
      ) as Record<string, number>;
    } catch {
      this.attempts = {};
    }
  }

  private async recordAttempts(keys: readonly string[]): Promise<void> {
    for (const key of keys) this.attempts[key] = this.now().getTime();
    await mkdir(this.options.directory, { recursive: true });
    await writeFile(
      join(this.options.directory, ATTEMPTS_FILE),
      JSON.stringify(this.attempts),
    );
  }

  /**
   * Everything gets one try. Recent events get more, ever further apart, so
   * a permanent gap costs a handful of requests rather than one every day.
   */
  private isDue(key: string, startsAt: string): boolean {
    const last = this.attempts[key];
    if (last === undefined) return true;
    const start = Date.parse(startsAt);
    const now = this.now().getTime();
    return now - start < KEEP_TRYING_MS &&
      now - last >= Math.max(DAY_MS, (last - start) / 2);
  }

  private archivedIds(): Set<string> {
    return new Set(
      this.options.db.select({ id: events.id }).from(events)
        .where(isNotNull(events.archivedAt)).all().map((row) => row.id),
    );
  }

  private async archiveMissingEvents(
    schedule: readonly EspnScheduledEventSummary[],
    result: PastEventRun,
  ): Promise<void> {
    const archived = this.archivedIds();
    for (const event of schedule) {
      const key = `card:${event.eventId}`;
      if (
        archived.has(event.eventId) ||
        event.eventId === this.options.currentEvent()?.id ||
        !isEventOver(event.startsAt, false, this.now().getTime()) ||
        !this.isDue(key, event.startsAt)
      ) continue;
      if (this.mustPause()) return;
      try {
        const card = await this.options.scheduleSource.getCard(event.eventId);
        if (this.mustPause()) return;
        if (
          card !== null &&
          event.eventId !== this.options.currentEvent()?.id &&
          archiveFinishedCard(this.options.db, this.readCard(card), this.now())
        ) result.archived.push(event.eventId);
        else await this.recordAttempts([key]);
      } catch (error) {
        this.log(`could not save ${event.name}: ${String(error)}`);
      }
      await sleep(this.options.pauseMs ?? 15_000, undefined, {
        signal: this.abort.signal,
      });
    }
  }

  private async fillMissingRounds(result: PastEventRun): Promise<void> {
    const wanted = this.options.db.select({ id: events.id, startsAt: events.startTime })
      .from(events).where(isNotNull(events.archivedAt)).all()
      .filter((event) =>
        Date.parse(event.startsAt ?? "") < OUTSIDE_IMPORT_ENDS &&
        this.isDue(`rounds:${event.id}`, event.startsAt!) &&
        (this.attempts[`records:${event.id}`] === undefined ||
          boutsMissingRounds(this.options.db, event.id).length > 0)
      );
    if (wanted.length === 0 || this.mustPause()) return;

    const path = await this.download();
    try {
      for (const event of wanted) {
        if (this.mustPause()) return;
        // Recorded first, so a file that cannot be read is not fetched again
        // on every run.
        await this.recordAttempts([`rounds:${event.id}`]);
        const fights = readPastFights(path, event.startsAt!);
        const saved = savePastRounds(
          this.options.db,
          event.id,
          fights,
          this.now().toISOString(),
        );
        if (this.attempts[`records:${event.id}`] === undefined && fights.length > 0) {
          await this.fillRecords(event.id, fights);
        }
        result.filledBouts += saved.filled;
        result.unmatched.push(...saved.unmatched);
        // Let the live server answer requests between events.
        await sleep(50);
      }
    } finally {
      await rm(path, { force: true });
    }
  }

  private readCard(card: EspnScheduledCard): DashboardState {
    const state = espnCardToDashboardState(card, this.now().toISOString());
    this.espnRecords.set(state.event.id, new Map(
      state.event.bouts.flatMap(({ fighters: { red, blue } }) =>
        [red, blue].map((fighter) => [fighter.id, fighter.record] as const)
      ),
    ));
    return state;
  }

  private async fillRecords(
    eventId: string,
    fights: ReturnType<typeof readPastFights>,
  ): Promise<void> {
    try {
      if (!this.espnRecords.has(eventId)) {
        const card = await this.options.scheduleSource.getCard(eventId);
        if (card === null || this.abort.signal.aborted) return;
        this.readCard(card);
        await sleep(this.options.pauseMs ?? 15_000, undefined, {
          signal: this.abort.signal,
        });
      }
      const missing = savePastRecords(
        this.options.db, eventId, fights, this.espnRecords.get(eventId)!,
      );
      if (missing.length > 0) {
        this.log(`no fight-time record for ${missing.join(", ")}`);
      } else {
        await this.recordAttempts([`records:${eventId}`]);
      }
    } catch (error) {
      if (this.abort.signal.aborted) throw error;
      this.log(`could not correct records for ${eventId}: ${String(error)}`);
    }
  }

  private async download(): Promise<string> {
    const { directory } = this.options;
    await mkdir(directory, { recursive: true });
    // A crash can leave a partial download behind; never let them pile up.
    for (const name of await readdir(directory)) {
      if (name.startsWith(DOWNLOAD_PREFIX)) await rm(join(directory, name), { force: true });
    }
    const disk = await statfs(directory);
    if (disk.bavail * disk.bsize < MIN_FREE_BYTES) {
      throw new Error("not enough free disk space for the round database");
    }
    const response = await this.fetchImpl(PAST_ROUNDS_DATABASE_URL, {
      signal: AbortSignal.any([
        this.abort.signal,
        AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      ]),
    });
    if (!response.ok || response.body === null) {
      throw new Error(`round database download failed with HTTP ${response.status}`);
    }
    const path = join(directory, `${DOWNLOAD_PREFIX}${this.now().getTime()}.db`);
    let received = 0;
    const limit = new Transform({
      transform(chunk: Uint8Array, _encoding, done) {
        received += chunk.byteLength;
        done(
          received > MAX_DOWNLOAD_BYTES
            ? new Error("round database is larger than expected")
            : null,
          chunk,
        );
      },
    });
    try {
      await pipeline(
        Readable.fromWeb(response.body as never),
        limit,
        createWriteStream(path),
      );
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    }
    return path;
  }
}
