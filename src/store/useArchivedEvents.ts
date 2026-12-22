/**
 * Client-side access to the permanently-archived event history served by
 * GET /api/archived-events and GET /api/archived-events/:id
 * (server/collector.ts). Deliberately not /api/events — that path is
 * already the live SSE stream (server/push.ts's DEFAULT_SSE_PATH, wired up
 * in src/store/collectorClient.ts), and a GET to an identical path can't be
 * routed both ways. Matches the
 * hand-rolled useEffect + useState pattern used by useEspnSchedule.ts and
 * useUpcomingOdds.ts (no React Query/SWR in this project): a pure fetch
 * function that is unit-testable without a renderer, plus a thin hook that
 * folds it into loading/ready/error state.
 */

import { useEffect, useRef, useState } from "react";
import { applyPastRounds } from "../lib/pastRounds.ts";
import type { DashboardState } from "../schema.ts";
import type { MarketSnapshot } from "../sources/contract.ts";
import {
  applyCollectorRound,
  applyPreFightMarketSnapshots,
  type CollectorUnifiedRound,
} from "./collectorClient.ts";

// Mirrors the server's ArchivedEventSummary shape (server/collector.ts).
// Redeclared here rather than imported so client code never depends on
// server code.
export interface ArchivedEventSummary {
  id: string;
  name: string;
  startsAt: string;
  archivedAt: string;
}

export interface ArchivedEventsState {
  status: "loading" | "ready" | "error";
  events: ArchivedEventSummary[];
  message?: string;
  reload: () => void;
  /** Fetches again while the current list stays up; keeps it on failure. */
  refresh: () => Promise<void>;
}

/**
 * Fetches and decodes the archived-event list. Pure so the decoding/error
 * behavior is testable without a renderer.
 */
export async function fetchArchivedEvents(
  fetchImpl: typeof fetch = fetch,
): Promise<ArchivedEventSummary[]> {
  const response = await fetchImpl("/api/archived-events");
  if (!response.ok) {
    throw new Error(`archived events request failed: ${response.status}`);
  }
  return (await response.json()) as ArchivedEventSummary[];
}

export function useArchivedEvents(): ArchivedEventsState {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<Omit<ArchivedEventsState, "reload" | "refresh">>({
    status: "loading",
    events: [],
  });

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading", events: [] });

    fetchArchivedEvents()
      .then((events) => {
        if (cancelled) return;
        setState({ status: "ready", events });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setState({
          status: "error",
          events: [],
          message:
            error instanceof Error
              ? error.message
              : "The archived event list could not be loaded.",
        });
      });

    return () => {
      cancelled = true;
    };
  }, [attempt]);

  return {
    ...state,
    reload: () => setAttempt((current) => current + 1),
    refresh: async () => {
      setState({ status: "ready", events: await fetchArchivedEvents() });
    },
  };
}

export interface ArchivedEventState {
  status: "idle" | "loading" | "ready" | "error";
  data: ArchivedDashboardState | null;
  message?: string;
  /** Fetches again while the current event stays up; keeps it on failure. */
  refresh: () => Promise<void>;
}

export interface ArchivedDashboardState extends DashboardState {
  unifiedRounds: CollectorUnifiedRound[];
  marketSnapshots: MarketSnapshot[];
}

/**
 * Fetches and decodes a single archived event's DashboardState. Pure for the
 * same reason as fetchArchivedEvents above.
 */
export async function fetchArchivedEvent(
  eventId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ArchivedDashboardState> {
  const response = await fetchImpl(
    `/api/archived-events/${encodeURIComponent(eventId)}`,
  );
  if (!response.ok) {
    throw new Error(`archived event request failed: ${response.status}`);
  }
  const payload = (await response.json()) as DashboardState & {
    unifiedRounds?: CollectorUnifiedRound[];
    marketSnapshots?: MarketSnapshot[];
  };
  const unifiedRounds = Array.isArray(payload.unifiedRounds)
    ? payload.unifiedRounds
    : [];
  const dashboard = unifiedRounds.reduce(
    (state, record) => applyCollectorRound(state, record),
    payload as DashboardState,
  );
  const marketSnapshots = Array.isArray(payload.marketSnapshots)
    ? payload.marketSnapshots
    : [];
  const hydrated = applyPreFightMarketSnapshots(dashboard, marketSnapshots) ?? dashboard;
  return {
    ...applyPastRounds(hydrated),
    unifiedRounds,
    marketSnapshots,
  };
}

export function useArchivedEvent(eventId: string | null): ArchivedEventState {
  const [state, setState] = useState<Omit<ArchivedEventState, "refresh">>({
    status: "idle",
    data: null,
  });
  const openEventId = useRef(eventId);
  openEventId.current = eventId;

  useEffect(() => {
    if (eventId === null) {
      setState({ status: "idle", data: null });
      return;
    }

    let cancelled = false;
    setState({ status: "loading", data: null });

    fetchArchivedEvent(eventId)
      .then((data) => {
        if (cancelled) return;
        setState({ status: "ready", data });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setState({
          status: "error",
          data: null,
          message:
            error instanceof Error
              ? error.message
              : "The archived event could not be loaded.",
        });
      });

    return () => {
      cancelled = true;
    };
  }, [eventId]);

  return {
    ...state,
    refresh: async () => {
      if (eventId === null) return;
      const data = await fetchArchivedEvent(eventId);
      // The reader may have opened another event while this one loaded.
      if (openEventId.current === eventId) setState({ status: "ready", data });
    },
  };
}
