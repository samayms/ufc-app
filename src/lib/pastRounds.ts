import type { BoutView, DashboardState, RoundUpdate } from "../schema.ts";
import type { EspnScheduledCard } from "../sources/espnSchedule.ts";

/**
 * Uses the complete round-by-round stats saved for a finished fight in place
 * of whatever the app managed to record live, which can miss rounds or hold
 * whole-fight totals under one round. Recorded summaries are kept.
 */
function withPastRounds(view: BoutView): BoutView {
  const { "fight-canon": past, ...recorded } = view.rounds;
  if (past === undefined || past.length === 0) return view;
  const live = new Map((recorded.espn ?? []).map((round) => [round.round, round]));
  const espn: RoundUpdate[] = past.map((round) => ({
    ...live.get(round.round),
    ...round,
  }));
  return { ...view, rounds: { ...recorded, espn } };
}

export function applyPastRounds<State extends DashboardState>(state: State): State {
  return {
    ...state,
    boutViews: Object.fromEntries(
      Object.entries(state.boutViews).map(([id, view]) => [id, withPastRounds(view)]),
    ),
  };
}

/**
 * The archive does not store where a bout sat on the card or whether a title
 * was at stake. ESPN's card does, so take both from there once it loads.
 */
export function withCardDetails<State extends DashboardState>(
  state: State,
  card: EspnScheduledCard | null | undefined,
): State {
  if (!card || card.eventId !== state.event.id) return state;
  const details = new Map(card.sections.flatMap((section) =>
    section.fights.map((fight) => [fight.competitionId, {
      ...(section.segment === undefined ? {} : { segment: section.segment }),
      titleFight: fight.titleFight,
    }] as const)
  ));
  const bouts = state.event.bouts
    .map((bout) => ({ ...bout, ...details.get(bout.id) }))
    .sort((left, right) => left.cardPosition - right.cardPosition);
  const byId = new Map(bouts.map((bout) => [bout.id, bout]));
  return {
    ...state,
    event: { ...state.event, bouts },
    boutViews: Object.fromEntries(
      Object.entries(state.boutViews).map(([id, view]) => [
        id, { ...view, bout: byId.get(id) ?? view.bout },
      ]),
    ),
  };
}
