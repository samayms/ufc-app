import { describe, expect, it } from "vitest";
import liveScoreboard from "../fixtures/espnScoreboardLive.json" with {
  type: "json",
};
import type { Bout } from "../schema.ts";
import {
  buildEspnScoreboardUrl,
  createEspnSource,
  createLiveEspnLifecycleFetcher,
  parseEspnScoreboardLifecycle,
} from "./espn.ts";

const espn = createEspnSource({ mode: "fixture" });

describe("createEspnSource", () => {
  it("normalizes the fixture event, bout statuses, and results", async () => {
    const event = await espn.getEvent({ source: "espn", id: "600051234" });

    expect(event).not.toBeNull();
    expect(event?.id).toBe("evt-fixture-001");
    expect(event?.bouts).toHaveLength(5);
    expect(event?.bouts.map((bout) => bout.status)).toEqual([
      "between-rounds",
      "final",
      "upcoming",
      "upcoming",
      "final",
    ]);
    expect(event?.bouts[0]).toMatchObject({
      id: "bout-main",
      currentRound: 2,
    });
    expect(event?.bouts[1]?.result).toEqual({
      winner: "blue",
      method: "submission",
      round: 2,
      time: "3:17",
    });
    expect(event?.bouts[4]?.result).toEqual({
      winner: "red",
      method: "ko-tko",
      round: 1,
      time: "0:48",
    });
    expect(event?.provenance).toEqual({
      source: "espn",
      fetchedAt: "2026-07-26T02:41:00Z",
      synthetic: true,
    });
  });

  it("returns the main event's completed rounds in order", async () => {
    const event = await espn.getEvent({ source: "espn", id: "600051234" });
    const mainEvent = event?.bouts[0];

    expect(mainEvent).toBeDefined();
    const updates = await espn.getRoundUpdates(mainEvent as Bout);

    expect(updates.map((update) => update.round)).toEqual([1, 2]);
    expect(updates.every((update) => update.boutId === "bout-main")).toBe(true);
    expect(updates.every((update) => update.summary)).toBe(true);
    expect(updates.map((update) => update.stats?.red?.significantStrikes)).toEqual(
      [24, 21],
    );
    expect(updates.map((update) => update.stats?.blue?.significantStrikes)).toEqual(
      [19, 30],
    );
  });

  it("normalizes fighter records and profile fields", async () => {
    const fighter = await espn.getFighter({
      source: "espn",
      id: "5088801",
    });

    expect(fighter).toMatchObject({
      id: "ftr-reyes",
      name: "Danilo Reyes",
      nickname: "El Rayo",
      record: {
        wins: 17,
        losses: 3,
        draws: 0,
        noContests: 0,
      },
      stance: "southpaw",
      heightCm: 178,
      reachCm: 183,
      age: 29,
      country: "Mexico",
    });
    expect(fighter?.recentBouts).toHaveLength(3);
    expect(fighter?.provenance.source).toBe("espn");
    expect(fighter?.provenance.synthetic).toBe(true);
  });

  it("returns null or an empty list for unknown references", async () => {
    await expect(
      espn.getEvent({ source: "espn", id: "unknown-event" }),
    ).resolves.toBeNull();
    await expect(
      espn.getEvent({ source: "sherdog", id: "600051234" }),
    ).resolves.toBeNull();
    await expect(
      espn.getFighter({ source: "espn", id: "unknown-fighter" }),
    ).resolves.toBeNull();
    await expect(
      espn.getRoundUpdates({
        id: "unknown-bout",
        externalRefs: [{ source: "espn", id: "unknown-bout" }],
      } as Bout),
    ).resolves.toEqual([]);
    await expect(
      espn.getRoundUpdates({
        id: "bout-without-espn",
        externalRefs: [],
      } as unknown as Bout),
    ).resolves.toEqual([]);
  });
});

describe("buildEspnScoreboardUrl", () => {
  it("builds a bare scoreboard URL when no date is given", () => {
    const url = buildEspnScoreboardUrl();

    expect(() => new URL(url)).not.toThrow();
    expect(new URL(url).search).toBe("");
  });

  it("addresses a specific card by date", () => {
    const url = buildEspnScoreboardUrl({
      date: new Date("2026-07-11T23:00:00Z"),
    });

    expect(new URL(url).searchParams.get("dates")).toBe("20260711");
  });

  // Regression guard. ESPN silently ignores an `event` parameter — verified
  // 2026-07-30, where a bogus id returned the current scoreboard unchanged —
  // so emitting one would look like event-scoped addressing while actually
  // returning whatever card happens to be live.
  it("never emits an event query parameter", () => {
    expect(new URL(buildEspnScoreboardUrl()).searchParams.has("event")).toBe(
      false,
    );
    expect(
      new URL(
        buildEspnScoreboardUrl({ date: new Date("2026-07-11T23:00:00Z") }),
      ).searchParams.has("event"),
    ).toBe(false);
  });

  it("rejects an invalid date", () => {
    expect(() => buildEspnScoreboardUrl({ date: new Date("nonsense") })).toThrow(
      /valid date/,
    );
  });
});

describe("parseEspnScoreboardLifecycle", () => {
  it("normalizes a realistic scoreboard payload into lifecycle entries", () => {
    const payload = {
      event: {
        header: {
          id: "600051234",
          competitions: [
            {
              id: "401770001",
              status: {
                period: 2,
                displayClock: "0:00",
                type: {
                  name: "STATUS_HALFTIME",
                  state: "in",
                  completed: false,
                },
              },
            },
            {
              id: "401770002",
              status: {
                period: 2,
                displayClock: "3:17",
                type: { name: "STATUS_FINAL", state: "post", completed: true },
                result: { displayName: "Submission" },
              },
              competitors: [
                { order: 1, winner: true },
                { order: 2, winner: false },
              ],
            },
            {
              id: "401770003",
              status: {
                period: 0,
                displayClock: "5:00",
                type: {
                  name: "STATUS_SCHEDULED",
                  state: "pre",
                  completed: false,
                },
              },
            },
          ],
        },
      },
    };

    expect(parseEspnScoreboardLifecycle(payload)).toEqual([
      {
        externalId: "401770001",
        state: "in",
        period: 2,
        completed: false,
        clockSeconds: 0,
        namedRoundBoundary: true,
      },
      {
        externalId: "401770002",
        state: "post",
        period: 2,
        completed: true,
        clockSeconds: 197,
        result: {
          winner: "red",
          method: "submission",
          round: 2,
          time: "3:17",
        },
      },
      {
        externalId: "401770003",
        state: "pre",
        period: 0,
        completed: false,
        clockSeconds: 300,
      },
    ]);
  });

  it("includes the fight result once a competition is final", () => {
    const payload = {
      event: {
        header: {
          id: "600051234",
          competitions: [
            {
              id: "401770002",
              status: {
                period: 2,
                displayClock: "3:17",
                type: { name: "STATUS_FINAL", state: "post", completed: true },
                result: { displayName: "KO/TKO" },
              },
              competitors: [
                { order: 1, winner: false },
                { order: 2, winner: true },
              ],
            },
          ],
        },
      },
    };

    expect(parseEspnScoreboardLifecycle(payload)).toEqual([
      {
        externalId: "401770002",
        state: "post",
        period: 2,
        completed: true,
        clockSeconds: 197,
        result: {
          winner: "blue",
          method: "ko-tko",
          round: 2,
          time: "3:17",
        },
      },
    ]);
  });

  it("keeps a scheduled fight pre-fight even if its generic state is stale", () => {
    const payload = {
      event: {
        header: {
          competitions: [
            {
              id: "401770004",
              status: {
                period: 0,
                displayClock: "-",
                type: { name: "STATUS_SCHEDULED", state: "in", completed: false },
              },
            },
          ],
        },
      },
    };

    expect(parseEspnScoreboardLifecycle(payload)).toEqual([
      {
        externalId: "401770004",
        state: "pre",
        period: 0,
        completed: false,
      },
    ]);
  });

  it("keeps ESPN's named pre-fight status out of walkouts despite state in", () => {
    // Captured live for Goff vs. Miller (401902681) on 2026-08-08. ESPN
    // marks the event broadcast in-progress while this specific bout is
    // still explicitly pre-fight.
    const payload = {
      event: { header: { competitions: [{
        id: "401902681",
        status: {
          period: 0,
          displayClock: "-",
          type: {
            name: "STATUS_PRE_FIGHT", state: "in", completed: false,
            description: "Pre-fight", detail: "Pre-fight",
          },
        },
      }] } },
    };

    expect(parseEspnScoreboardLifecycle(payload)).toEqual([
      {
        externalId: "401902681", state: "pre", period: 0,
        completed: false, preFight: true,
      },
    ]);
  });

  it("does not fabricate a draw while ESPN has only marked the bout final", () => {
    const payload = {
      event: {
        header: {
          competitions: [
            {
              id: "401770005",
              status: {
                period: 3,
                displayClock: "0:00",
                type: { name: "STATUS_FINAL", state: "post", completed: true },
              },
              competitors: [
                { order: 1, winner: false },
                { order: 2, winner: false },
              ],
            },
          ],
        },
      },
    };

    expect(parseEspnScoreboardLifecycle(payload)).toEqual([
      {
        externalId: "401770005",
        state: "post",
        period: 3,
        completed: true,
        clockSeconds: 0,
      },
    ]);
  });

  it("normalizes ESPN's named end-of-round and fight-over states", () => {
    const payload = {
      event: { header: { competitions: [
        {
          id: "401770006",
          status: {
            period: 1, displayClock: "-",
            type: { name: "STATUS_END_OF_ROUND", state: "in", completed: false },
          },
        },
        {
          id: "401770007",
          status: {
            period: 2, displayClock: "-",
            type: { name: "STATUS_END_OF_FIGHT", state: "in", completed: false },
          },
        },
      ] } },
    };

    expect(parseEspnScoreboardLifecycle(payload)).toEqual([
      { externalId: "401770006", state: "in", period: 1, completed: false, clockSeconds: 0, namedRoundBoundary: true },
      { externalId: "401770007", state: "post", period: 2, completed: true },
    ]);
  });

  it("skips competitions without an id and omits an unparseable clock", () => {
    const payload = {
      event: {
        header: {
          competitions: [
            { status: { period: 1, type: { state: "in" } } },
            {
              id: "401770099",
              status: {
                period: 1,
                displayClock: "--",
                type: { state: "in" },
              },
            },
          ],
        },
      },
    };

    expect(parseEspnScoreboardLifecycle(payload)).toEqual([
      {
        externalId: "401770099",
        state: "in",
        period: 1,
        completed: false,
      },
    ]);
  });

  // ESPN ignores the `event` query parameter, so a scoreboard response can
  // carry a card the caller never asked for. Selecting the event here is the
  // only thing standing between the lifecycle machine and another fight's
  // clock, so an absent event must fail loudly rather than fall through to
  // whatever happens to be on the board.
  it("selects only the requested event when several are on the board", () => {
    const payload = {
      events: [
        {
          id: "600051234",
          competitions: [
            {
              id: "401770001",
              status: { period: 1, displayClock: "2:30", type: { state: "in" } },
            },
          ],
        },
        {
          id: "600059999",
          competitions: [
            {
              id: "401880001",
              status: { period: 3, displayClock: "5:00", type: { state: "in" } },
            },
          ],
        },
      ],
    };

    expect(parseEspnScoreboardLifecycle(payload, "600051234")).toEqual([
      {
        externalId: "401770001",
        state: "in",
        period: 1,
        completed: false,
        clockSeconds: 150,
      },
    ]);
  });

  it("throws when the requested event is absent from the scoreboard", () => {
    const payload = {
      events: [{ id: "600059999", competitions: [] }],
    };

    expect(() =>
      parseEspnScoreboardLifecycle(payload, "600051234"),
    ).toThrow(/did not contain event 600051234/);
  });

  it("throws when a summary payload is for a different event", () => {
    const payload = {
      event: { header: { id: "600059999", competitions: [] } },
    };

    expect(() =>
      parseEspnScoreboardLifecycle(payload, "600051234"),
    ).toThrow(/was for event 600059999/);
  });

  it("rejects a non-object payload", () => {
    expect(() => parseEspnScoreboardLifecycle(null)).toThrow(/JSON object/);
    expect(() => parseEspnScoreboardLifecycle("nope")).toThrow(/JSON object/);
  });

  it("returns an empty array when the payload has no competitions", () => {
    expect(parseEspnScoreboardLifecycle({})).toEqual([]);
  });

  // Regression guard for the shape captured live on 2026-07-28: the real
  // scoreboard nests competitions under `events[]`, not `event.header`.
  // Parsing the captured payload must yield one entry per bout.
  it("parses the captured live scoreboard payload", () => {
    const entries = parseEspnScoreboardLifecycle(liveScoreboard);

    expect(entries).toHaveLength(2);
    expect(entries[0]).toEqual({
      externalId: "401870844",
      state: "pre",
      period: 0,
      completed: false,
    });
    expect(entries.every((entry) => entry.externalId.length > 0)).toBe(true);
  });
});

describe("createLiveEspnLifecycleFetcher", () => {
  it("fails closed outside of live mode", () => {
    expect(() =>
      createLiveEspnLifecycleFetcher({ mode: "fixture" }),
    ).toThrow(/DATA_MODE=live/);
  });

  it("constructs without requiring credentials in live mode", () => {
    expect(() =>
      createLiveEspnLifecycleFetcher({ mode: "live" }),
    ).not.toThrow();
  });

  it("enriches a scoreboard final with Fightcenter's authoritative finish", async () => {
    const scoreboard = {
      events: [{
        id: "600060621",
        competitions: [{
          id: "401902680",
          status: {
            period: 2,
            displayClock: "1:38",
            type: { name: "STATUS_FINAL", state: "post", completed: true },
          },
          competitors: [{ order: 1, winner: true }, { order: 2, winner: false }],
        }],
      }],
    };
    const fightcenter = {
      event: { id: "600060621", name: "UFC Test" },
      cards: { main: { competitions: [{
        id: "401902680",
        matchNumber: 1,
        status: {
          period: 2,
          displayClock: "1:38",
          type: { name: "STATUS_FINAL", state: "post", completed: true },
          result: { name: "submission", displayName: "Submission" },
        },
        competitors: [
          { order: 1, winner: true, athlete: { id: "a", displayName: "Red" } },
          { order: 2, winner: false, athlete: { id: "b", displayName: "Blue" } },
        ],
      }] } },
    };
    const fetchImpl = async (url: string | URL) =>
      new Response(JSON.stringify(String(url).includes("fightcenter") ? fightcenter : scoreboard), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const fetcher = createLiveEspnLifecycleFetcher({ mode: "live" }, fetchImpl as typeof fetch);

    await expect(fetcher.fetchLifecycle("600060621")).resolves.toEqual([
      {
        externalId: "401902680",
        state: "post",
        period: 2,
        completed: true,
        clockSeconds: 98,
        result: { winner: "red", method: "submission", round: 2, time: "1:38" },
      },
    ]);
  });
});
