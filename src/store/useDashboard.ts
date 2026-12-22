/**
 * Assembles DashboardState from the source clients (all fixture mode until
 * credentials arrive). Adding a live source tomorrow = changing a
 * SourceConfig here, nothing else.
 */

import { useEffect, useRef, useState } from "react";
import type { BoutView, DashboardState, OddsSnapshot } from "../schema.ts";
import { marketMovesForBout } from "../lib/oddsMath.ts";
import type { SourceConfig } from "../sources/contract.ts";
import { createEspnSource } from "../sources/espn.ts";
import { createKalshiSource } from "../sources/kalshi.ts";
import { createOddsApiSource } from "../sources/oddsapi.ts";
import { createPolymarketSource } from "../sources/polymarket.ts";
import { createSherdogSource } from "../sources/sherdog.ts";
import {
  createCollectorClient,
  type CollectorSnapshot,
} from "./collectorClient.ts";
import { loadFixtureEvent } from "./fixtureEvent.ts";

const config: SourceConfig = { mode: "fixture" };

export type DashboardDemoState =
  | "default"
  | "loading"
  | "error"
  | "stale"
  | "live";

export interface DashboardLoadState {
  status: "loading" | "ready" | "error";
  data: DashboardState | null;
  stale: boolean;
  collector?: CollectorSnapshot;
  message?: string;
  reload: () => void;
  /** Loads everything again while the current card stays on screen. */
  refresh: () => Promise<void>;
}

export async function assembleDashboard(): Promise<DashboardState> {
  const event = loadFixtureEvent();
  const polymarket = createPolymarketSource(config);
  const oddsApi = createOddsApiSource(config);
  const sherdog = createSherdogSource(config);
  const kalshi = createKalshiSource(config);
  const espn = createEspnSource(config);

  const boutViews: Record<string, BoutView> = {};
  await Promise.all(
    event.bouts.map(async (bout) => {
      const [
        pm,
        book,
        kalshiSnap,
        sherdogRounds,
        espnRounds,
        kalshiTicks,
        pmTicks,
        bookTicks,
      ] = await Promise.all([
        polymarket.getOddsSnapshot(bout),
        oddsApi.getOddsSnapshot(bout),
        kalshi.getOddsSnapshot(bout),
        sherdog.getRoundUpdates(bout),
        espn.getRoundUpdates(bout),
        kalshi.getTickHistory(bout.id),
        polymarket.getTickHistory(bout.id),
        oddsApi.getTickHistory(bout.id),
      ]);

      const latestOdds: BoutView["latestOdds"] = {};
      const oddsHistory: BoutView["oddsHistory"] = {};
      // Populated from the collector's pre-fight snapshots.
      const preFightOdds: BoutView["preFightOdds"] = {};
      const record = (market: OddsSnapshot["market"], snap: OddsSnapshot | null) => {
        if (!snap) return;
        latestOdds[market] = snap;
        oddsHistory[market] = [snap];
      };
      record("kalshi", kalshiSnap);
      record("polymarket", pm);
      record("sportsbook", book);

      const marketMoves: BoutView["marketMoves"] = {};
      const recordMoves = (
        market: OddsSnapshot["market"],
        ticks: Awaited<ReturnType<typeof kalshi.getTickHistory>>,
      ) => {
        const moves = marketMovesForBout(bout, ticks);
        if (Object.keys(moves).length > 0) marketMoves[market] = moves;
      };
      recordMoves("kalshi", kalshiTicks);
      recordMoves("polymarket", pmTicks);
      recordMoves("sportsbook", bookTicks);

      const rounds: BoutView["rounds"] = {};
      if (sherdogRounds.length) rounds.sherdog = sherdogRounds;
      if (espnRounds.length) rounds.espn = espnRounds;

      boutViews[bout.id] = {
        bout,
        rounds,
        latestOdds,
        oddsHistory,
        marketMoves,
        preFightOdds,
      };
    }),
  );

  return { event, boutViews };
}

/**
 * Whether `?collector=off` asked the page to ignore a running collector. A
 * collector serving a real card shadows the fixture entirely, which hides the
 * fixture's live bout; this shows the fixture without having to stop it.
 */
export function collectorDisabled(search: string): boolean {
  return new URLSearchParams(search).get("collector") === "off";
}

export function dashboardDemoState(search: string): DashboardDemoState {
  const requested = new URLSearchParams(search).get("demo");
  return requested === "loading" ||
    requested === "error" ||
    requested === "stale" ||
    requested === "live"
    ? requested
    : "default";
}

function applyLiveDemo(state: DashboardState): DashboardState {
  const liveBout =
    state.event.bouts.find((bout) => bout.status === "between-rounds") ??
    state.event.bouts[0];
  if (!liveBout) return state;
  const baseView = state.boutViews[liveBout.id];
  if (!baseView) return state;

  const replacement = {
    ...liveBout,
    status: "in-round" as const,
    currentRound: Math.min(
      (liveBout.currentRound ?? 1) + 1,
      liveBout.scheduledRounds,
    ),
  };
  return {
    ...state,
    event: {
      ...state.event,
      bouts: state.event.bouts.map((bout) =>
        bout.id === replacement.id ? replacement : bout,
      ),
    },
    boutViews: {
      ...state.boutViews,
      [replacement.id]: {
        ...baseView,
        bout: replacement,
      },
    },
  };
}

// ESPN is the only source backing "completed-round data" (what the stale
// notice claims to be showing a cached copy of). Market sources and commentary
// sources idle normally: a quiet betting market or a commentary lull between
// rounds is not a round-data outage, so they must not flip this flag.
const ROUND_DATA_HEALTH_SOURCES = ["espn"] as const;

export function collectorSnapshotIsStale(
  snapshot: CollectorSnapshot,
): boolean {
  const hasActiveBout = snapshot.dashboard?.event.bouts.some(
    ({ status }) =>
      status === "in-round" || status === "between-rounds",
  );
  return (
    hasActiveBout === true &&
    (snapshot.connection !== "connected" ||
      ROUND_DATA_HEALTH_SOURCES.some(
        (source) => snapshot.health[source]?.fresh === false,
      ))
  );
}

/**
 * Fixtures may be used as a local-development placeholder, but production
 * must wait for its real collector bootstrap. Once the collector has
 * delivered real data even once, a later `null` (a reconnect that hasn't
 * re-bootstrapped yet) must not silently fall back to fixture odds.
 */
export function resolveDashboardData(
  fixture: DashboardState,
  snapshot: CollectorSnapshot,
  hasReceivedLiveData: boolean,
  allowFixtureFallback = true,
): DashboardState | null {
  if (snapshot.dashboard !== null) return snapshot.dashboard;
  return hasReceivedLiveData || !allowFixtureFallback ? null : fixture;
}

type DashboardData = Omit<DashboardLoadState, "reload" | "refresh">;

/**
 * A refresh starts a new collector connection, which has no card until it has
 * loaded one. Until then the card on screen stays, and only the connection
 * status changes, so a refresh with no signal never blanks the app.
 */
export function keepCardWhileRefreshing(
  current: DashboardData,
  snapshot: CollectorSnapshot,
): DashboardData {
  const collector = {
    ...(current.collector ?? snapshot),
    connection: snapshot.connection,
  };
  return {
    ...current,
    stale: collectorSnapshotIsStale(collector),
    collector,
  };
}

export function useDashboard(): DashboardLoadState {
  const [attempt, setAttempt] = useState(0);
  // Set by `refresh` for the next run of the effect below, which takes it.
  const pendingRefresh = useRef<(() => void) | null>(null);
  const [state, setState] = useState<DashboardData>({
    status: "loading",
    data: null,
    stale: false,
  });

  useEffect(() => {
    let cancelled = false;
    const demo = dashboardDemoState(window.location.search);
    const finishRefresh = pendingRefresh.current;
    pendingRefresh.current = null;
    const refreshing = finishRefresh !== null;
    if (!refreshing) setState({ status: "loading", data: null, stale: false });

    if (demo === "loading" || demo === "error") finishRefresh?.();
    if (demo === "loading") {
      return () => {
        cancelled = true;
      };
    }
    if (demo === "error") {
      setState({
        status: "error",
        data: null,
        stale: false,
        message:
          "The event snapshot could not be assembled. No cached fight data was replaced.",
      });
      return () => {
        cancelled = true;
      };
    }

    let closeCollector: (() => void) | undefined;
    assembleDashboard()
      .then((next) => {
        if (cancelled) return;
        const fixture =
          demo === "live" ? applyLiveDemo(next) : next;
        const collectorEnabled =
          demo === "default" &&
          !collectorDisabled(window.location.search);
        const allowFixtureFallback = !import.meta.env.PROD;
        if (!refreshing || !collectorEnabled) {
          setState({
            status:
              collectorEnabled && !allowFixtureFallback ? "loading" : "ready",
            data:
              collectorEnabled && !allowFixtureFallback ? null : fixture,
            stale: demo === "stale",
          });
        }

        if (!collectorEnabled) {
          finishRefresh?.();
          return;
        }

        const collector = createCollectorClient();
        let hasReceivedLiveData = false;
        const unsubscribe = collector.subscribe((snapshot) => {
          if (cancelled) return;
          if (snapshot.dashboard !== null) hasReceivedLiveData = true;
          if (refreshing && !hasReceivedLiveData) {
            setState((current) => keepCardWhileRefreshing(current, snapshot));
            return;
          }
          const data = resolveDashboardData(
            fixture,
            snapshot,
            hasReceivedLiveData,
            allowFixtureFallback,
          );
          setState((current) => ({
            status: data === null ? "loading" : "ready",
            data,
            stale: data !== null && collectorSnapshotIsStale(snapshot),
            collector: snapshot,
            ...(current.message === undefined
              ? {}
              : { message: current.message }),
          }));
        });
        closeCollector = () => {
          unsubscribe();
          collector.close();
        };
        void collector.start().finally(() => finishRefresh?.());
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (refreshing) {
          finishRefresh();
          return;
        }
        setState({
          status: "error",
          data: null,
          stale: false,
          message:
            error instanceof Error
              ? error.message
              : "The event snapshot could not be assembled.",
        });
      });

    return () => {
      cancelled = true;
      closeCollector?.();
      finishRefresh?.();
    };
  }, [attempt]);

  return {
    ...state,
    reload: () => setAttempt((current) => current + 1),
    refresh: () =>
      new Promise<void>((resolve) => {
        pendingRefresh.current?.();
        pendingRefresh.current = resolve;
        setAttempt((current) => current + 1);
      }),
  };
}
