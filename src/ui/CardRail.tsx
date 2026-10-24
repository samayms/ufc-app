import type { Bout, BoutSegment } from "../schema.ts";
import { FitText, MatchupCard } from "./MatchupCard.tsx";
import { fmtFightPhase, fmtTime, WEIGHT_LABEL } from "./format.ts";
import { isTbaMatchup } from "../lib/tbaFighter.ts";
import type { LongPressPoint } from "../hooks/useLongPress.ts";
import "./newComponents.css";

const SEGMENT_LABEL = {
  "main-card": "Main card",
  prelims: "Prelims",
  "early-prelims": "Early prelims",
} as const;

function StatusChip({ bout }: { bout: Bout }) {
  const label = fmtFightPhase(bout.status, bout.currentRound, bout.result);
  switch (bout.status) {
    case "in-round":
    case "between-rounds":
      return <span className="chip chip-live">{label}</span>;
    case "final":
      return <span className="chip chip-final">{label}</span>;
    case "canceled":
    case "postponed":
      return <span className="chip chip-canceled">{label}</span>;
    default:
      return <span className="chip chip-upcoming">{label}</span>;
  }
}

export function CardRail({
  bouts,
  selectedId,
  onSelect,
  photosByBoutId,
  segmentStartTimes,
  activeBoutId,
  armedBoutIds,
  onNotifyLongPress,
}: {
  bouts: Bout[];
  selectedId: string;
  onSelect: (id: string) => void;
  /** Optional fighter photo URLs, keyed by bout id. Falls back to initials-in-circle when absent. */
  photosByBoutId?: Record<string, { red?: string; blue?: string }>;
  /** When each segment goes live, ISO 8601. Absent entries render no time — never a guessed one. */
  segmentStartTimes?: Partial<Record<BoutSegment, string>>;
  /** Current live bout, promoted above the card's static segment ordering. */
  activeBoutId?: string;
  /** Bouts armed for a walkout notification on this device. */
  armedBoutIds?: ReadonlySet<string>;
  /** Long-pressing a not-yet-started bout opens the notify popover. Omit to
   *  disable the gesture entirely (e.g. an archived card). */
  onNotifyLongPress?: (boutId: string, point: LongPressPoint) => void;
}) {
  const segments = ["main-card", "prelims", "early-prelims"] as const;
  const activeBout = activeBoutId === undefined
    ? undefined
    : bouts.find((bout) => bout.id === activeBoutId);
  const orderedSegments = activeBout === undefined
    ? segments
    : [activeBout.segment, ...segments.filter((segment) => segment !== activeBout.segment)];
  return (
    <nav className="rail" aria-label="Fight card">
      {orderedSegments.map((seg) => {
        const segBouts = bouts
          .filter((b) => b.segment === seg)
          .sort((left, right) =>
            left.id === activeBoutId ? -1 : right.id === activeBoutId ? 1 : 0,
          );
        if (segBouts.length === 0) return null;
        const startsAt = segmentStartTimes?.[seg];
        return (
          <section key={seg} className="rail-segment">
            <h2 className="rail-heading">
              {SEGMENT_LABEL[seg]}
              {startsAt ? ` · from ${fmtTime(startsAt)}` : ""}
            </h2>
            {segBouts.map((bout) => {
              const winner =
                bout.status === "final" && bout.result
                  ? bout.result.winner
                  : null;
              return (
                <MatchupCard
                  key={bout.id}
                  isSelected={bout.id === selectedId}
                  onSelect={() => onSelect(bout.id)}
                  disabled={isTbaMatchup(
                    bout.fighters.red.name,
                    bout.fighters.blue.name,
                  )}
                  red={{
                    name: bout.fighters.red.name,
                    photoUrl: photosByBoutId?.[bout.id]?.red,
                    ranking: bout.fighters.red.ranking,
                  }}
                  blue={{
                    name: bout.fighters.blue.name,
                    photoUrl: photosByBoutId?.[bout.id]?.blue,
                    ranking: bout.fighters.blue.ranking,
                  }}
                  redIsLoser={winner === "blue"}
                  blueIsLoser={winner === "red"}
                  winnerCorner={winner === "red" || winner === "blue" ? winner : undefined}
                  isLive={
                    bout.status === "in-round" || bout.status === "between-rounds"
                  }
                  center={<StatusChip bout={bout} />}
                  centerDetail={
                    <FitText
                      className="event-card-center-weight"
                      text={WEIGHT_LABEL[bout.weightClass] ?? ""}
                    />
                  }
                  notifyArmed={armedBoutIds?.has(bout.id)}
                  onNotifyLongPress={
                    bout.status === "upcoming" && onNotifyLongPress
                      ? (point) => onNotifyLongPress(bout.id, point)
                      : undefined
                  }
                />
              );
            })}
          </section>
        );
      })}
    </nav>
  );
}
