import { describe, expect, it } from "vitest";
import {
  ROUND_SUMMARY_MAX_CHARS,
  ROUND_SUMMARY_MAX_WORDS,
  ROUND_SUMMARY_MIN_CHARS,
  ROUND_SUMMARY_MIN_WORDS,
  buildRoundSummaryPrompt,
  enforceRoundSummary,
  stripJudgeScores,
} from "./roundSummary.ts";

describe("the round summary budget", () => {
  it("fits the five-line clamp the dashboard renders", () => {
    // .round-summary p clamps at 5 lines; a line holds ~83 characters at the
    // phone width, so a perfectly packed clamp is ~417.
    expect(ROUND_SUMMARY_MAX_CHARS).toBeLessThan(417);
    expect(ROUND_SUMMARY_MAX_CHARS).toBeGreaterThan(ROUND_SUMMARY_MIN_CHARS);
  });

  it("leaves the floor high enough to fill four lines", () => {
    expect(ROUND_SUMMARY_MIN_CHARS).toBeGreaterThanOrEqual(83 * 3.5);
  });
});

describe("enforceRoundSummary", () => {
  it("never returns an em dash", () => {
    const result = enforceRoundSummary(
      "Reyes lands a check hook — Volkov staggers — and the round turns.",
    );

    expect(result).not.toContain("—");
    expect(result).toBe(
      "Reyes lands a check hook, Volkov staggers, and the round turns.",
    );
  });

  it("replaces en dashes and double hyphens used as em dashes", () => {
    expect(enforceRoundSummary("Reyes presses – Volkov circles.")).toBe(
      "Reyes presses, Volkov circles.",
    );
    expect(enforceRoundSummary("Reyes presses -- Volkov circles.")).toBe(
      "Reyes presses, Volkov circles.",
    );
  });

  it("removes a scoreline written with an en dash", () => {
    expect(
      enforceRoundSummary(
        "Reyes controls the round. The writers had it 10–9 Reyes.",
      ),
    ).toBe("Reyes controls the round.");
  });

  it("collapses newlines and stray whitespace into flowing prose", () => {
    expect(enforceRoundSummary("Reyes jabs.\n\n  Volkov  answers.\n")).toBe(
      "Reyes jabs. Volkov answers.",
    );
  });

  it("strips markdown and quoting the model may add", () => {
    expect(enforceRoundSummary('"Reyes controls the round."')).toBe(
      "Reyes controls the round.",
    );
    expect(enforceRoundSummary("- Reyes controls the round.")).toBe(
      "Reyes controls the round.",
    );
    expect(enforceRoundSummary("**Reyes** controls the round.")).toBe(
      "Reyes controls the round.",
    );
  });

  it("never exceeds the budget", () => {
    const long = "Reyes lands a hard low kick and circles away. ".repeat(20);

    expect(enforceRoundSummary(long).length).toBeLessThanOrEqual(
      ROUND_SUMMARY_MAX_CHARS,
    );
  });

  it("trims an overlong summary at a sentence boundary", () => {
    const sentences =
      "Reyes opens behind a jab and takes the center early on. " +
      "Volkov answers with a body kick that lands clean and loud. " +
      "Reyes shoots a double leg and finishes it against the fence. " +
      "Volkov works back up and resets in the middle of the cage. " +
      "Reyes closes the round with a combination upstairs to finish. " +
      "Volkov digs to the body once more before the ten second clap. " +
      "Volkov protests the call but the horn sounds on that action.";
    const result = enforceRoundSummary(sentences);

    expect(result.length).toBeLessThanOrEqual(ROUND_SUMMARY_MAX_CHARS);
    expect(result.endsWith(".")).toBe(true);
    expect(result).not.toContain("Volkov protests");
  });

  it("falls back to a word boundary when one sentence overruns the budget", () => {
    const runOn = `Reyes ${"presses forward ".repeat(40)}`;
    const result = enforceRoundSummary(runOn);

    expect(result.length).toBeLessThanOrEqual(ROUND_SUMMARY_MAX_CHARS);
    expect(result.endsWith(".")).toBe(true);
    expect(result).not.toMatch(/\s\.$/);
    expect(result).not.toMatch(/[a-z]{2,}$/);
  });

  it("returns an empty string for empty or unusable model output", () => {
    expect(enforceRoundSummary("")).toBe("");
    expect(enforceRoundSummary("   \n  ")).toBe("");
  });

  it("leaves a well-sized summary untouched", () => {
    const good =
      "Reyes opens behind the jab and takes the center, digging a low kick " +
      "each time Volkov resets. Volkov answers with a body lock against the " +
      "fence but cannot finish the takedown. Reyes scrambles free and lands " +
      "the sharper counters late to close the round.";
    expect(enforceRoundSummary(good)).toBe(good);
  });
});

describe("buildRoundSummaryPrompt", () => {
  const input = {
    round: 2,
    redName: "Danilo Reyes",
    blueName: "Artem Volkov",
    commentary:
      "Volkov changes levels behind his jab and briefly puts Reyes on the canvas.",
    scorerCards: [
      { scorer: "Jay Pettry", winner: "Volkov", roundScore: "10-9" },
    ],
  };

  it("grounds the model in the round, the fighters, and the commentary", () => {
    const prompt = buildRoundSummaryPrompt(input);

    expect(prompt).toContain("Round 2");
    expect(prompt).toContain("Danilo Reyes");
    expect(prompt).toContain("Artem Volkov");
    expect(prompt).toContain(input.commentary);
  });

  it("asks for a length in words and states the hard character ceiling", () => {
    const prompt = buildRoundSummaryPrompt(input);

    // Asking in characters produced summaries a third under the box; models
    // hold a word count far better than a character count.
    expect(prompt).toContain(String(ROUND_SUMMARY_MIN_WORDS));
    expect(prompt).toContain(String(ROUND_SUMMARY_MAX_WORDS));
    expect(prompt).toContain(String(ROUND_SUMMARY_MAX_CHARS));
  });

  it("forbids em dashes explicitly", () => {
    expect(buildRoundSummaryPrompt(input).toLowerCase()).toContain("em dash");
  });

  it("tells the model to ignore post-fight material", () => {
    // A real page runs the scorecard reading, the interview, and the writer's
    // sign-off inside the final round's section.
    const prompt = buildRoundSummaryPrompt(input).toLowerCase();

    expect(prompt).toContain("post-fight interview");
    expect(prompt).toContain("between the horns");
  });

  it("tells the model that a first round opens with scene setting", () => {
    expect(buildRoundSummaryPrompt(input).toLowerCase()).toContain(
      "that is context, not action",
    );
  });

  it("passes the scorers' read of the round as grounding", () => {
    expect(buildRoundSummaryPrompt(input)).toContain("Jay Pettry");
  });

  it("omits the scorer section when no card exists yet", () => {
    const prompt = buildRoundSummaryPrompt({ ...input, scorerCards: [] });

    expect(prompt).not.toContain("Jay Pettry");
    expect(prompt).toContain(input.commentary);
  });

  it("asks for a chronological story rather than a leaderboard of stats", () => {
    const prompt = buildRoundSummaryPrompt(input).toLowerCase();

    expect(prompt).toContain("short story of the round");
    expect(prompt).toContain("in the order it happened");
    expect(prompt).toContain("not as a list of stats or a leaderboard");
  });

  it("asks for a closing sentence in the model's own words, not a fixed template", () => {
    const prompt = buildRoundSummaryPrompt(input).toLowerCase();

    expect(prompt).toContain("end with one closing sentence");
    expect(prompt).toContain("do not use a fixed template");
  });
});

describe("stripJudgeScores", () => {
  it("drops the clauses that carry a score", () => {
    expect(
      stripJudgeScores(
        "Coria took it clearly, up 10-9 on two cards and 30-27 overall entering the third.",
      ),
    ).toBe("Coria took it clearly.");
  });

  it("handles en dash, reversed order and the word to", () => {
    expect(stripJudgeScores("Reyes wins. Judges had it 10\u20139 there.")).toBe(
      "Reyes wins.",
    );
    expect(
      stripJudgeScores("Reyes wins. Two cards read 9-10 for Volkov."),
    ).toBe("Reyes wins.");
    expect(stripJudgeScores("Reyes wins. One judge saw it 10 to 9.")).toBe(
      "Reyes wins.",
    );
    expect(stripJudgeScores("Reyes wins. It was 29 - 28 on one card.")).toBe(
      "Reyes wins.",
    );
  });

  it("drops a score-only sentence between two good ones", () => {
    expect(
      stripJudgeScores("Reyes jabs. It was 10-9 Reyes. Volkov answers."),
    ).toBe("Reyes jabs. Volkov answers.");
  });

  it("drops a leading clause with the score and recapitalizes", () => {
    expect(stripJudgeScores("Up 10-9, reyes took the round!")).toBe(
      "Reyes took the round!",
    );
  });

  it("returns an empty string when every sentence goes", () => {
    expect(stripJudgeScores("10-9 Reyes. Final 30-27.")).toBe("");
  });

  it("accepts totals over two to five rounds", () => {
    for (const score of ["20-18", "29-28", "30-27", "48-47", "50-45"]) {
      expect(stripJudgeScores(`Reyes won. Cards read ${score}.`)).toBe(
        "Reyes won.",
      );
    }
  });

  it("leaves ordinary numbers alone", () => {
    for (const text of [
      "Reyes lands 12-4 in strikes.",
      "He holds a 3-1 lead in takedowns.",
      "Reyes outlands him 29-14.",
      "Volkov is 15-3 as a pro.",
      "Volkov is 10-9-1 as a pro.",
      "It was 10-9-2024 on the poster.",
      "Reyes lands 10.9 strikes a minute.",
      "Reyes lands 5-10 body kicks.",
    ]) {
      expect(stripJudgeScores(text)).toBe(text);
    }
  });

  it("returns text without a score exactly as given", () => {
    const text = "  Reyes jabs;  Volkov answers.\nNo score here ";
    expect(stripJudgeScores(text)).toBe(text);
  });

  it("is applied by enforceRoundSummary before truncation", () => {
    expect(enforceRoundSummary("Reyes presses. Scored 10\u20139 Reyes.")).toBe(
      "Reyes presses.",
    );
  });
});
