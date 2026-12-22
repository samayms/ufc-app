/**
 * Fills in what ESPN no longer offers once a fight is over, from Fight Canon
 * DB (github.com/Jadevit/fight-canon-db, MIT): round-by-round stats, and each
 * fighter's record going into the bout.
 *
 * Archived events are otherwise immutable. This path may only add rows with
 * source "fight-canon" to round_stats and correct the four record columns in
 * fighters.
 */
import { and, eq, inArray } from "drizzle-orm";

import { openReadOnlyDatabase, type AppDatabase } from "./db/client.ts";
import { bouts, fighters, people, roundStats } from "./db/schema.ts";
import type { Corner, FightRecord, RoundStats } from "../src/schema.ts";

export const PAST_ROUNDS_SOURCE = "fight-canon";
const DAY_MS = 24 * 60 * 60 * 1_000;

const STAT_COLUMNS = {
  knockdowns: "knockdowns",
  sig_str_land: "significantStrikesLanded",
  sig_str_att: "significantStrikesAttempted",
  total_str_land: "totalStrikesLanded",
  total_str_att: "totalStrikesAttempted",
  td_land: "takedownsLanded",
  td_att: "takedownsAttempted",
  sub_att: "submissionsAttempted",
  reversals: "reversals",
  ctrl_sec: "controlTimeSeconds",
  head_land: "headStrikesLanded",
  head_att: "headStrikesAttempted",
  body_land: "bodyStrikesLanded",
  body_att: "bodyStrikesAttempted",
  leg_land: "legStrikesLanded",
  leg_att: "legStrikesAttempted",
} as const satisfies Record<string, keyof RoundStats>;

export interface PastRound {
  round: number;
  stats: RoundStats;
}

export interface PastFighter {
  name: string;
  rounds: PastRound[];
  /** Professional results before this fight, and from it onwards. */
  before: FightRecord;
  since: FightRecord;
  /** The official record today. */
  total: FightRecord;
}

export interface PastFight {
  endRound: number;
  fighters: PastFighter[];
}

type CanonRow = {
  fight_id: number;
  date: string;
  wins: number | null;
  losses: number | null;
  draws: number | null;
  no_contests: number | null;
  end_round: number | null;
  fighter_id: number;
  name: string;
  round: number;
} & Record<keyof typeof STAT_COLUMNS, number | null>;

/** Reads the UFC fights held within a day of `startsAt` (dates are US local). */
export function readPastFights(path: string, startsAt: string): PastFight[] {
  const start = Date.parse(startsAt);
  const day = (offset: number) =>
    new Date(start + offset * DAY_MS).toISOString().slice(0, 10);
  const source = openReadOnlyDatabase(path);
  try {
    const rows = source.prepare(`
      SELECT f.fight_id, f.end_round, e.date, p.fighter_id, g.name, r.round,
             g.wins, g.losses, g.draws, g.no_contests,
             ${Object.keys(STAT_COLUMNS).map((column) => `r.${column}`).join(", ")}
      FROM events e
      JOIN fights f ON f.event_id = e.event_id
      JOIN fight_participants p ON p.fight_id = f.fight_id
      JOIN fighters g ON g.fighter_id = p.fighter_id
      JOIN round_stats r ON r.fight_id = f.fight_id
        AND r.fighter_id = p.fighter_id AND r.source = 'ufcstats'
      WHERE e.promotion = 'UFC' AND e.date BETWEEN ? AND ?
      ORDER BY f.fight_id, p.corner, r.round
    `).all(day(-1), day(1)) as CanonRow[];

    const history = source.prepare(`
      SELECT p.result, e.date < ? AS earlier, count(*) AS total
      FROM fight_participants p
      JOIN fights f ON f.fight_id = p.fight_id
      JOIN events e ON e.event_id = f.event_id
      WHERE p.fighter_id = ? GROUP BY 1, 2
    `);
    const results = (fighterId: number, date: string) => {
      const rows = history.all(date, fighterId) as
        { result: string | null; earlier: 0 | 1; total: number }[];
      const count = (earlier: 0 | 1, result: string) =>
        rows.find((row) => row.earlier === earlier && row.result === result)?.total ?? 0;
      const record = (earlier: 0 | 1): FightRecord => ({
        wins: count(earlier, "W"),
        losses: count(earlier, "L"),
        draws: count(earlier, "D"),
        noContests: count(earlier, "NC"),
      });
      return { before: record(1), since: record(0) };
    };

    const fights = new Map<number, {
      endRound: number;
      fighters: Map<number, PastFight["fighters"][number]>;
    }>();
    for (const row of rows) {
      if (row.end_round === null) continue;
      const fight = fights.get(row.fight_id) ??
        { endRound: row.end_round, fighters: new Map() };
      fights.set(row.fight_id, fight);
      const fighter = fight.fighters.get(row.fighter_id) ??
        {
          name: row.name,
          rounds: [],
          ...results(row.fighter_id, row.date),
          total: {
            wins: row.wins ?? 0,
            losses: row.losses ?? 0,
            draws: row.draws ?? 0,
            noContests: row.no_contests ?? 0,
          },
        };
      fight.fighters.set(row.fighter_id, fighter);
      const stats: RoundStats = {};
      for (const [column, stat] of Object.entries(STAT_COLUMNS)) {
        const value = row[column as keyof typeof STAT_COLUMNS];
        // NULL means "not recorded" there, so it must not become a zero.
        if (value !== null) stats[stat] = value;
      }
      fighter.rounds.push({ round: row.round, stats });
    }
    return [...fights.values()].map((fight) => ({
      endRound: fight.endRound,
      fighters: [...fight.fighters.values()],
    }));
  } finally {
    source.close();
  }
}

const LETTERS: Record<string, string> = { ł: "l", ø: "o", đ: "d", ß: "ss", æ: "ae" };

function nameParts(name: string): Set<string> {
  return new Set(
    name.toLowerCase()
      .replace(/[łøđßæ]/gu, (letter) => LETTERS[letter]!)
      .normalize("NFKD")
      .replace(/[\u0300-\u036f'’.]/gu, "")
      .split(/[^a-z0-9]+/u)
      .filter((part) => part.length > 1 && part !== "jr" && part !== "sr"),
  );
}

function sharedParts(left: string, right: string): number {
  const other = nameParts(right);
  return [...nameParts(left)].filter((part) => other.has(part)).length;
}

/**
 * Finds a fight on the card by both fighters' names. Sources order and spell
 * names differently ("Jingnan Xiong" / "Xiong Jingnan"), so each side must
 * share a name part and the best match must be the only one that good.
 */
export function matchPastFighters(
  names: Record<Corner, string>,
  fights: readonly PastFight[],
): Record<Corner, PastFighter> | undefined {
  let best: { score: number; fighters: Record<Corner, PastFighter> } | undefined;
  let tied = false;
  for (const fight of fights) {
    const [first, second] = fight.fighters;
    if (first === undefined || second === undefined) continue;
    for (const [red, blue] of [[first, second], [second, first]] as const) {
      const redScore = sharedParts(names.red, red.name);
      const blueScore = sharedParts(names.blue, blue.name);
      if (redScore === 0 || blueScore === 0) continue;
      const score = redScore + blueScore;
      if (best !== undefined && score < best.score) continue;
      tied = best !== undefined && score === best.score;
      best = { score, fighters: { red, blue } };
    }
  }
  return tied ? undefined : best?.fighters;
}

export function matchPastFight(
  names: Record<Corner, string>,
  endRound: number,
  fights: readonly PastFight[],
): Record<Corner, PastRound[]> | undefined {
  const match = matchPastFighters(names, fights);
  if (match === undefined) return undefined;
  // Every round up to the finish, for both fighters, or nothing at all.
  const complete = (rounds: readonly PastRound[]) =>
    rounds.length === endRound &&
    rounds.every((entry, index) => entry.round === index + 1);
  return complete(match.red.rounds) && complete(match.blue.rounds)
    ? { red: match.red.rounds, blue: match.blue.rounds }
    : undefined;
}

/**
 * A fighter's record going into a fight. Two independent counts must agree:
 * the fights listed before it, and the official total minus those since. When
 * they do not, or when they are more than a fight away from ESPN (a sign that
 * the database split or mixed up two people), use ESPN's record today minus
 * the results since. No-contests are left out, because ESPN omits them and
 * every other record in the app comes from ESPN.
 */
export function recordBeforeFight(
  fighter: Pick<PastFighter, "before" | "since" | "total">,
  espnToday: FightRecord,
): FightRecord | undefined {
  const { before, since, total } = fighter;
  const minusSince = (record: FightRecord) => ({
    wins: record.wins - since.wins,
    losses: record.losses - since.losses,
    draws: record.draws - since.draws,
  });
  const fights = (record: Omit<FightRecord, "noContests">) =>
    record.wins + record.losses + record.draws;
  const official = minusSince(total);
  const espn = minusSince(espnToday);
  const agreed = official.wins === before.wins &&
    official.losses === before.losses && official.draws === before.draws;
  const chosen = agreed && Math.abs(fights(before) - fights(espn)) <= 1
    ? before
    : espn;
  if (Math.min(chosen.wins, chosen.losses, chosen.draws) < 0) return undefined;
  return {
    wins: chosen.wins,
    losses: chosen.losses,
    draws: chosen.draws,
    noContests: 0,
  };
}

/** Corrects the saved records for one event. Returns names it could not do. */
export function savePastRecords(
  db: AppDatabase,
  eventId: string,
  fights: readonly PastFight[],
  espnToday: ReadonlyMap<string, FightRecord>,
): string[] {
  const missing: string[] = [];
  db.transaction(() => {
    for (const bout of db.select().from(bouts).where(eq(bouts.eventId, eventId)).all()) {
      if (bout.resultWinnerCorner === null) continue;
      const saved = db.select({
        id: fighters.id, corner: fighters.corner,
        personId: fighters.personId, name: people.name,
      }).from(fighters).innerJoin(people, eq(people.id, fighters.personId))
        .where(eq(fighters.boutId, bout.id)).all();
      const red = saved.find((row) => row.corner === "red");
      const blue = saved.find((row) => row.corner === "blue");
      if (red === undefined || blue === undefined) continue;
      const match = matchPastFighters({ red: red.name, blue: blue.name }, fights);
      for (const [row, past] of [[red, match?.red], [blue, match?.blue]] as const) {
        const today = espnToday.get(row.personId);
        const record = past && today && recordBeforeFight(past, today);
        if (record === undefined) missing.push(row.name);
        else db.update(fighters).set(record).where(eq(fighters.id, row.id)).run();
      }
    }
  });
  return missing;
}

interface DecidedBout {
  id: string;
  endRound: number;
  names: Record<Corner, string>;
}

/** Fought bouts on a saved event that still have no complete past rounds. */
export function boutsMissingRounds(db: AppDatabase, eventId: string): DecidedBout[] {
  const missing: DecidedBout[] = [];
  for (const bout of db.select().from(bouts).where(eq(bouts.eventId, eventId)).all()) {
    if (bout.resultRound === null || bout.resultWinnerCorner === null) continue;
    const saved = db.selectDistinct({ round: roundStats.round }).from(roundStats)
      .where(and(
        eq(roundStats.boutId, bout.id),
        eq(roundStats.source, PAST_ROUNDS_SOURCE),
      )).all();
    if (saved.length >= bout.resultRound) continue;
    const names = Object.fromEntries(
      db.select({ corner: fighters.corner, name: people.name })
        .from(fighters)
        .innerJoin(people, eq(people.id, fighters.personId))
        .where(eq(fighters.boutId, bout.id)).all()
        .map((row) => [row.corner, row.name]),
    ) as Partial<Record<Corner, string>>;
    if (names.red === undefined || names.blue === undefined) continue;
    missing.push({
      id: bout.id,
      endRound: bout.resultRound,
      names: { red: names.red, blue: names.blue },
    });
  }
  return missing;
}

/** Saves every match for one event in one transaction. Returns the counts. */
export function savePastRounds(
  db: AppDatabase,
  eventId: string,
  fights: readonly PastFight[],
  fetchedAt: string,
): { filled: number; unmatched: string[] } {
  const rows: (typeof roundStats.$inferInsert)[] = [];
  const filled: string[] = [];
  const unmatched: string[] = [];
  for (const bout of boutsMissingRounds(db, eventId)) {
    const match = matchPastFight(bout.names, bout.endRound, fights);
    if (match === undefined) {
      unmatched.push(`${bout.names.red} vs ${bout.names.blue}`);
      continue;
    }
    filled.push(bout.id);
    for (const corner of ["red", "blue"] as const) {
      for (const { round, stats } of match[corner]) {
        for (const [statName, statValue] of Object.entries(stats)) {
          rows.push({
            boutId: bout.id, round, corner, statName, statValue,
            source: PAST_ROUNDS_SOURCE, fetchedAt,
          });
        }
      }
    }
  }
  if (filled.length > 0) {
    db.transaction((tx) => {
      tx.delete(roundStats).where(and(
        inArray(roundStats.boutId, filled),
        eq(roundStats.source, PAST_ROUNDS_SOURCE),
      )).run();
      // SQLite limits how many values one statement can bind.
      for (let index = 0; index < rows.length; index += 500) {
        tx.insert(roundStats).values(rows.slice(index, index + 500)).run();
      }
    });
  }
  return { filled: filled.length, unmatched };
}
