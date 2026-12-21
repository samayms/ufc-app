import { describe, expect, it } from "vitest";
import { loadFixtureState } from "../../server/collector.ts";
import { applyPastRounds, withCardDetails } from "./pastRounds.ts";

const provenance = { source: "espn" as const, fetchedAt: "2026-12-21T00:00:00Z", synthetic: false };

describe("applyPastRounds", () => {
  it("replaces a total recorded under the last round but keeps its summary", async () => {
    const state = await loadFixtureState();
    const id = state.event.bouts[0]!.id;
    const round = (number: number, landed: number) => ({
      boutId: id, round: number, provenance, stats: { red: { significantStrikesLanded: landed } },
    });
    state.boutViews[id]!.rounds = {
      espn: [{ ...round(2, 30), summary: "Finished by punches." }],
      "fight-canon": [round(1, 10), round(2, 20)],
    };
    const rounds = applyPastRounds(state).boutViews[id]!.rounds;
    expect(rounds.espn!.map((entry) => entry.stats?.red?.significantStrikesLanded)).toEqual([10, 20]);
    expect(rounds.espn![1]!.summary).toBe("Finished by punches.");
    expect(rounds["fight-canon"]).toBeUndefined();
  });
});

describe("withCardDetails", () => {
  it("restores card sections and title fights, only for the same event", async () => {
    const state = await loadFixtureState();
    const bout = state.event.bouts[0]!;
    const card = {
      eventId: state.event.id, name: "x",
      sections: [{ key: "p", displayName: "Prelims", segment: "prelims" as const, fights: [{ competitionId: bout.id, titleFight: true }] }],
    } as never;
    const result = withCardDetails(state, card);
    const updated = result.event.bouts.find(({ id }) => id === bout.id)!;
    expect(updated).toMatchObject({ segment: "prelims", titleFight: true });
    expect(result.boutViews[bout.id]!.bout).toBe(updated);
    expect(withCardDetails({ ...state, event: { ...state.event, id: "other" } }, card).event.bouts[0]).toBe(bout);
  });
});
