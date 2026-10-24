import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MatchupCard, MatchupFighter } from "./MatchupCard.tsx";

const RED = { name: "Danilo Reyes" };
const BLUE = { name: "Marco Silva" };

function slots(markup: string): string[] {
  const matches = [
    ...markup.matchAll(/<span class="event-card-arrow-slot[^"]*">/g),
  ];
  return matches.map((m) => m[0]);
}

describe("MatchupCard winner arrow", () => {
  it("reserves a fixed-width slot on both sides regardless of winner", () => {
    const noWinner = renderToStaticMarkup(
      <MatchupCard
        red={RED}
        blue={BLUE}
        center={<span>vs</span>}
        isSelected={false}
        onSelect={() => {}}
      />,
    );
    const redWon = renderToStaticMarkup(
      <MatchupCard
        red={RED}
        blue={BLUE}
        center={<span>KO/TKO</span>}
        winnerCorner="red"
        isSelected={false}
        onSelect={() => {}}
      />,
    );
    const blueWon = renderToStaticMarkup(
      <MatchupCard
        red={RED}
        blue={BLUE}
        center={<span>SUB</span>}
        winnerCorner="blue"
        isSelected={false}
        onSelect={() => {}}
      />,
    );

    // Exactly two slots, always, regardless of winner.
    expect(slots(noWinner)).toHaveLength(2);
    expect(slots(redWon)).toHaveLength(2);
    expect(slots(blueWon)).toHaveLength(2);

    // The winner's arrow lives in its own corner's slot, the other slot
    // stays present but empty — so the DOM order/width around `center`
    // never changes.
    expect(redWon).toContain("tot-winner-arrow-red");
    expect(redWon.indexOf("tot-winner-arrow-red")).toBeLessThan(
      redWon.indexOf(">KO/TKO<"),
    );
    expect(blueWon).toContain("tot-winner-arrow-blue");
    expect(blueWon.indexOf("tot-winner-arrow-blue")).toBeGreaterThan(
      blueWon.indexOf(">SUB<"),
    );
  });
});

describe("MatchupCard notify indicator", () => {
  it("renders the bell only when armed", () => {
    const armed = renderToStaticMarkup(
      <MatchupCard
        red={RED}
        blue={BLUE}
        center={<span>vs</span>}
        isSelected={false}
        onSelect={() => {}}
        notifyArmed
      />,
    );
    const unarmed = renderToStaticMarkup(
      <MatchupCard
        red={RED}
        blue={BLUE}
        center={<span>vs</span>}
        isSelected={false}
        onSelect={() => {}}
      />,
    );

    expect(armed).toContain("event-card-notify-indicator");
    expect(unarmed).not.toContain("event-card-notify-indicator");
  });
});

describe("MatchupFighter winner tint", () => {
  it("tints only the winning corner's block, leaving the loser plain", () => {
    const redWon = renderToStaticMarkup(
      <MatchupFighter fighter={RED} corner="red" isWinner />,
    );
    const redLost = renderToStaticMarkup(
      <MatchupFighter fighter={RED} corner="red" isWinner={false} />,
    );
    const blueWon = renderToStaticMarkup(
      <MatchupFighter fighter={BLUE} corner="blue" isWinner />,
    );

    expect(redWon).toContain('class="event-card-fighter is-winner"');
    expect(redLost).not.toContain("is-winner");
    expect(blueWon).toContain('class="event-card-fighter is-blue is-winner"');
  });
});

describe("MatchupFighter ranking badge", () => {
  it("renders the rank badge for a ranked fighter and omits it for an unranked one", () => {
    const ranked = renderToStaticMarkup(
      <MatchupFighter
        fighter={{ ...RED, ranking: "#3 Lightweight" }}
        corner="red"
      />,
    );
    const unranked = renderToStaticMarkup(
      <MatchupFighter fighter={RED} corner="red" />,
    );

    expect(ranked).toContain("rank-badge");
    expect(unranked).not.toContain("rank-badge");
  });

  it("renders the champion badge variant for a title holder", () => {
    const champion = renderToStaticMarkup(
      <MatchupFighter
        fighter={{ ...BLUE, ranking: "Lightweight Champion" }}
        corner="blue"
      />,
    );

    expect(champion).toContain("rank-badge-champion");
  });

  it("pins the badge to the photo wrapper with the photo modifier class", () => {
    const red = renderToStaticMarkup(
      <MatchupFighter
        fighter={{ ...RED, ranking: "#3 Lightweight" }}
        corner="red"
      />,
    );
    const blue = renderToStaticMarkup(
      <MatchupFighter
        fighter={{ ...BLUE, ranking: "#5 Lightweight" }}
        corner="blue"
      />,
    );

    // Badge sits inside the photo wrapper, not the lastname row.
    const wrapStart = red.indexOf("event-card-fighter-photo-wrap");
    const lastnameRowStart = red.indexOf("event-card-fighter-lastname-row");
    const badgeIndex = red.indexOf("rank-badge-photo");
    expect(badgeIndex).toBeGreaterThan(wrapStart);
    expect(badgeIndex).toBeLessThan(lastnameRowStart);

    expect(red).toContain('class="rank-badge rank-badge-photo"');
    expect(blue).toContain('class="rank-badge rank-badge-photo is-blue"');
  });
});
