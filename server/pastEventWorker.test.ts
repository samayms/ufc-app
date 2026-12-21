import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadArchivedEvent, loadArchivedEventSnapshot } from "./archivedEvents.ts";
import { COLLECTOR_STATE_STREAM } from "./collector.ts";
import type { AppDatabase } from "./db/client.ts";
import * as schema from "./db/schema.ts";
import { persistDashboardState } from "./eventPersistence.ts";
import { espnCardToDashboardState } from "./liveEventState.ts";
import { archiveFinishedCard, PAST_ROUNDS_DATABASE_URL, PastEventWorker } from "./pastEventWorker.ts";
import { MemoryStorage } from "./storage.ts";
import { matchPastFight, type PastFight } from "./pastRounds.ts";
import type { EspnScheduledCard } from "../src/sources/espnSchedule.ts";

const NOW = new Date("2026-12-21T12:00:00Z");
const STARTS_AT = "2026-12-05T20:00Z";

function memoryDb(): AppDatabase {
  const db = drizzle(new Database(":memory:"), { schema });
  migrate(db, { migrationsFolder: new URL("./db/migrations", import.meta.url).pathname });
  return db;
}

function card(blue = { athleteId: "2", name: "Jingnan Xiong" }): EspnScheduledCard {
  return {
    eventId: "e1", name: "UFC Test", startsAt: STARTS_AT,
    sections: [{
      key: "main", displayName: "Main Card", segment: "main-card",
      fights: [{
        competitionId: "b1", titleFight: false, mainEvent: true, status: "final",
        red: { athleteId: "1", name: "Angela Hill" }, blue,
        result: { winner: "red", method: "ko-tko", round: 2, time: "1:00" },
      }],
    }],
  };
}

/** A tiny copy of the round database's layout, with the corners swapped. */
function writeRounds(path: string, rounds = [1, 2]): void {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE events (event_id INTEGER, date TEXT, promotion TEXT);
    CREATE TABLE fights (fight_id INTEGER, event_id INTEGER, end_round INTEGER);
    CREATE TABLE fight_participants (fight_id INTEGER, fighter_id INTEGER, corner INTEGER);
    CREATE TABLE fighters (fighter_id INTEGER, name TEXT);
    CREATE TABLE round_stats (fight_id INTEGER, fighter_id INTEGER, round INTEGER, source TEXT,
      knockdowns, sig_str_land, sig_str_att, total_str_land, total_str_att, td_land, td_att, sub_att,
      reversals, ctrl_sec, head_land, head_att, body_land, body_att, leg_land, leg_att);
    INSERT INTO events VALUES (1, '2026-12-05', 'UFC');
    INSERT INTO fights VALUES (1, 1, 2);
    INSERT INTO fighters VALUES (10, 'Xiong Jingnan'), (11, 'Angela Hill');
    INSERT INTO fight_participants VALUES (1, 10, 0), (1, 11, 1);
  `);
  for (const round of rounds) {
    for (const [fighter, landed] of [[10, round], [11, round * 10]] as const) {
      db.prepare("INSERT INTO round_stats (fight_id, fighter_id, round, source, sig_str_land) VALUES (1, ?, ?, 'ufcstats', ?)")
        .run(fighter, round, landed);
    }
  }
  db.close();
}

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "ufc-past-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function setup(overrides: Partial<ConstructorParameters<typeof PastEventWorker>[0]> = {}) {
  const db = overrides.db ?? memoryDb();
  const fetchImpl = vi.fn(async () =>
    new Response(await readFile(join(directory, "source.sqlite"))));
  const getCard = vi.fn(async () => card());
  const worker = new PastEventWorker({
    db, directory, pauseMs: 0, now: () => NOW, onLog: () => undefined,
    currentEvent: () => ({ id: "next", startsAt: "2027-01-16T22:00Z" }),
    fetchImpl: fetchImpl as typeof fetch,
    scheduleSource: {
      listUpcomingEvents: async () => [
        { eventId: "e1", name: "UFC Test", startsAt: STARTS_AT, status: "completed" },
        { eventId: "next", name: "Next", startsAt: "2027-01-16T22:00Z", status: "upcoming" },
      ],
      getCard,
    },
    ...overrides,
  });
  return { db, worker, fetchImpl, getCard };
}

describe("PastEventWorker", () => {
  it("saves a finished event with its rounds under the right fighters", async () => {
    writeRounds(join(directory, "source.sqlite"));
    const { db, worker, fetchImpl, getCard } = setup();
    expect(await worker.runOnce()).toEqual({ archived: ["e1"], filledBouts: 1, unmatched: [] });
    expect(fetchImpl).toHaveBeenCalledWith(PAST_ROUNDS_DATABASE_URL, expect.anything());

    const rounds = (await loadArchivedEvent(db, "e1"))!.boutViews.b1!.rounds["fight-canon"]!;
    expect(rounds.map((round) => [
      round.round, round.stats?.red?.significantStrikesLanded, round.stats?.blue?.significantStrikesLanded,
    ])).toEqual([[1, 10, 1], [2, 20, 2]]);
    // The source recorded no knockdown count, so none is invented.
    expect(rounds[0]!.stats?.red).not.toHaveProperty("knockdowns");
    expect(await readdir(directory)).not.toContainEqual(expect.stringContaining("download"));

    // Nothing is missing any more, so a second run asks for nothing.
    await worker.runOnce();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(getCard).toHaveBeenCalledTimes(1);
  });

  it("leaves rounds blank rather than saving an incomplete fight", async () => {
    writeRounds(join(directory, "source.sqlite"), [1]);
    const { db, worker } = setup();
    expect((await worker.runOnce()).unmatched).toEqual(["Angela Hill vs Jingnan Xiong"]);
    expect(db.select().from(schema.roundStats).all()).toEqual([]);
  });

  it("replaces an opponent who dropped out after the card was first saved", async () => {
    writeRounds(join(directory, "source.sqlite"));
    const early = card({ athleteId: "9", name: "Late Withdrawal" });
    Object.assign(early.sections[0]!.fights[0]!, { status: "upcoming", result: undefined });
    const db = memoryDb();
    await persistDashboardState(db, espnCardToDashboardState(early, NOW.toISOString()));
    await setup({ db }).worker.runOnce();
    const saved = (await loadArchivedEvent(db, "e1"))!;
    expect(saved.event.bouts[0]!.fighters.blue.name).toBe("Jingnan Xiong");
    expect(saved.boutViews.b1!.rounds["fight-canon"]).toHaveLength(2);

    // The app reads this version, which also merges the older live snapshot.
    const storage = new MemoryStorage();
    await storage.append(COLLECTOR_STATE_STREAM, {
      state: espnCardToDashboardState(early, NOW.toISOString()),
    });
    const shown = (await loadArchivedEventSnapshot(db, "e1", storage))!;
    expect(shown.boutViews.b1!.bout.fighters.blue.name).toBe("Jingnan Xiong");
    expect(shown.event.bouts[0]!.fighters.blue.name).toBe("Jingnan Xiong");
  });

  it("does not download again and again for rounds that do not exist", async () => {
    writeRounds(join(directory, "source.sqlite"), [1]);
    let now = NOW;
    const { worker, fetchImpl } = setup({ now: () => now });
    for (let day = 0; day < 120; day += 1) {
      now = new Date(NOW.getTime() + day * 86_400_000);
      // Keep the next card far away, so only the download rule is tested.
      await worker.runOnce();
    }
    expect(fetchImpl.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it("does not download again after a file it cannot read", async () => {
    await writeFile(join(directory, "source.sqlite"), "not a database");
    const { worker, fetchImpl } = setup();
    await expect(worker.runOnce()).rejects.toThrow();
    await worker.runOnce();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await readdir(directory)).not.toContainEqual(expect.stringContaining("download"));
  });

  it("never changes an event that is already archived", async () => {
    const db = memoryDb();
    const saved = espnCardToDashboardState(card(), NOW.toISOString());
    expect(archiveFinishedCard(db, saved, NOW)).toBe(true);
    const before = db.select().from(schema.fighters).all();
    const other = espnCardToDashboardState(card({ athleteId: "9", name: "Other" }), NOW.toISOString());
    expect(archiveFinishedCard(db, other, new Date("2026-12-22T00:00:00Z"))).toBe(false);
    expect(db.select().from(schema.fighters).all()).toEqual(before);
    expect(db.select().from(schema.boutParticipants).all()).toHaveLength(2);
  });

  it("saves nothing when a save fails halfway", () => {
    const db = memoryDb();
    const state = espnCardToDashboardState(card(), NOW.toISOString());
    const broken = { ...state.event.bouts[0]!, id: "b2", cardPosition: null } as never;
    Object.defineProperty(broken, "weightClass", { get() { throw new Error("disk full"); }, enumerable: true });
    const bad = { ...state, event: { ...state.event, bouts: [...state.event.bouts, broken] } };
    expect(() => archiveFinishedCard(db, bad, NOW)).toThrow();
    expect(db.select().from(schema.events).all()).toEqual([]);
    expect(db.select().from(schema.bouts).all()).toEqual([]);
  });

  it("keeps the record and ranking saved before the fight, never today's", async () => {
    const withStats = (record: string, ranking: string) => {
      const value = card();
      Object.assign(value.sections[0]!.fights[0]!.red, { record, ranking });
      return espnCardToDashboardState(value, NOW.toISOString());
    };
    const fresh = memoryDb();
    archiveFinishedCard(fresh, withStats("20-1-0", "Champion"), NOW);
    expect((await loadArchivedEvent(fresh, "e1"))!.event.bouts[0]!.fighters.red.ranking).toBeUndefined();

    const seen = memoryDb();
    const before = withStats("18-1-0", "#5 Flyweight");
    before.event.bouts[0]!.status = "upcoming";
    delete before.event.bouts[0]!.result;
    await persistDashboardState(seen, before);
    archiveFinishedCard(seen, withStats("20-1-0", "Champion"), NOW);
    expect((await loadArchivedEvent(seen, "e1"))!.event.bouts[0]!.fighters.red)
      .toMatchObject({ ranking: "#5 Flyweight", record: { wins: 18 } });
  });

  it("archives a card with a bout that never happened, after a week", () => {
    const value = card();
    value.sections[0]!.fights.push({
      ...value.sections[0]!.fights[0]!, competitionId: "b2", status: "upcoming", result: undefined,
    } as never);
    const state = espnCardToDashboardState(value, NOW.toISOString());
    expect(archiveFinishedCard(memoryDb(), state, new Date("2026-12-07T00:00:00Z"))).toBe(false);
    expect(archiveFinishedCard(memoryDb(), state, NOW)).toBe(true);
  });

  it("stays idle when ESPN refuses and the card on screen is old", async () => {
    const { worker, fetchImpl, db } = setup({
      currentEvent: () => ({ id: "old", startsAt: STARTS_AT }),
      scheduleSource: {
        listUpcomingEvents: () => Promise.reject(new Error("HTTP 403")),
        getCard: () => Promise.reject(new Error("HTTP 403")),
      },
    });
    archiveFinishedCard(db, espnCardToDashboardState(card(), NOW.toISOString()), NOW);
    await worker.runOnce();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("stops working when a scheduled event comes near, even if an old card is on screen", async () => {
    const live = { eventId: "live", name: "Live", startsAt: "2026-12-21T11:00Z", status: "live" as const };
    const { worker, getCard } = setup({
      currentEvent: () => ({ id: "old", startsAt: STARTS_AT }),
    });
    const source = (worker as unknown as { options: { scheduleSource: { listUpcomingEvents: () => Promise<unknown[]> } } }).options.scheduleSource;
    const events = await source.listUpcomingEvents();
    source.listUpcomingEvents = async () => [...events, live];
    await worker.runOnce();
    expect(getCard).not.toHaveBeenCalled();
  });

  it("does no work around a live event", async () => {
    const { worker, fetchImpl, getCard } = setup({
      currentEvent: () => ({ id: "next", startsAt: "2026-12-21T10:00:00Z" }),
    });
    await worker.runOnce();
    expect(getCard).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("still fills saved events when ESPN refuses, and removes old partial downloads", async () => {
    writeRounds(join(directory, "source.sqlite"));
    const { db, worker } = setup();
    await worker.runOnce();
    db.delete(schema.roundStats).run();
    await writeFile(join(directory, "past-rounds-download-1.db"), "partial");
    const refused = setup({
      db, now: () => new Date("2026-12-30T12:00:00Z"),
      scheduleSource: {
        listUpcomingEvents: () => Promise.reject(new Error("HTTP 403")),
        getCard: () => Promise.reject(new Error("HTTP 403")),
      },
    });
    expect((await refused.worker.runOnce()).filledBouts).toBe(1);
    expect(await readdir(directory)).not.toContainEqual(expect.stringContaining("download"));
  });

  it("stops promptly", async () => {
    const { worker } = setup({ pauseMs: 60_000 });
    const run = worker.runOnce().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await worker.stop();
    await run;
  });
});

describe("matchPastFight", () => {
  const fight = (red: string, blue: string): PastFight => ({
    endRound: 1,
    fighters: [red, blue].map((name) => ({ name, rounds: [{ round: 1, stats: { knockdowns: name.length } }] })),
  });

  it("copes with the spelling differences seen between the two sources", () => {
    for (const [red, blue, theirRed, theirBlue] of [
      ["Dustin Jacoby", "Muhammad Said", "Muhammad Saidov", "Dustin Jacoby"],
      ["Mehemmedeli Osmanli", "Ilimbek Akylbek Uulu", "Mahammadali Osmanli", "Ilimbek Akylbek"],
      ["Matthieu Letho Duclos", "Luis Felipe Dias", "Matthieu Letho-Duclos", "Luis Felipe Dias"],
      ["Jan Błachowicz", "Michael Aswell", "Jan Blachowicz", "Michael Aswell Jr."],
    ] as const) {
      const match = matchPastFight({ red, blue }, 1, [fight("Someone Else", "Another Person"), fight(theirRed, theirBlue)]);
      const redName = theirRed.split(/[ -]/).some((part) => red.includes(part)) ? theirRed : theirBlue;
      expect(match?.red[0]!.stats.knockdowns).toBe(redName.length);
    }
  });

  it("refuses to guess between equally good matches", () => {
    expect(matchPastFight({ red: "A Silva", blue: "B Santos" }, 1, [
      fight("Joao Silva", "Luis Santos"), fight("Bruno Silva", "Daniel Santos"),
    ])).toBeUndefined();
  });
});
