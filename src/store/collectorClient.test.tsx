import { readFile } from "node:fs/promises";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CREDENTIAL_ENV_NAMES } from "../../server/config.ts";
import { DeliveryFreshness } from "../ui/DeliveryFreshness.tsx";
import { SourceStatus } from "../ui/SourceStatus.tsx";
import { ROUND_SUMMARY_MAX_CHARS } from "../sources/roundSummary.ts";
import {
  collectorBaseUrl,
  createCollectorClient,
  getCollectorMarketDelivery,
  getCollectorRoundDelivery,
  shouldAdoptClockSync,
  type CollectorClockSync,
} from "./collectorClient.ts";
import {
  assembleDashboard,
  resolveDashboardData,
} from "./useDashboard.ts";

class MockEventSource {
  static readonly CONNECTING = 0;

  static readonly OPEN = 1;

  static readonly CLOSED = 2;

  static latest: MockEventSource | undefined;

  readonly listeners = new Map<string, EventListener[]>();

  onopen: ((event: Event) => void) | null = null;

  onerror: ((event: Event) => void) | null = null;

  closed = false;

  readyState: number = MockEventSource.CONNECTING;

  constructor(readonly url: string) {
    MockEventSource.latest = this;
  }

  addEventListener(type: string, listener: EventListener): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  emit(type: string, data: unknown): void {
    const event = {
      data: JSON.stringify(data),
    } as unknown as Event;
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  open(): void {
    this.readyState = MockEventSource.OPEN;
    this.onopen?.(new Event("open"));
  }

  close(): void {
    this.closed = true;
    this.readyState = MockEventSource.CLOSED;
  }
}

function bootstrapResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function roundRecord(
  provisional: boolean,
  revision: number,
  aiSummary?: string,
  commentary = "Collector-delivered commentary.",
) {
  return {
    boutId: "bout-main",
    round: 2,
    detectedEndedAt: "2026-07-28T01:02:03Z",
    endingSignal: provisional
      ? "clock_zero_provisional"
      : "period_transition",
    citoStats: {
      boutId: "bout-main",
      round: 2,
      fighterA: {
        significantStrikes: revision === 1 ? 40 : 42,
        totalStrikes: 52,
        takedowns: 1,
        takedownsAttempted: 3,
        controlTimeSeconds: 48,
        knockdowns: 0,
      },
      fighterB: {
        significantStrikes: 31,
        totalStrikes: 46,
        takedowns: 0,
        takedownsAttempted: 1,
        controlTimeSeconds: 17,
        knockdowns: 0,
      },
      provisional,
      revision,
      sourceUpdatedAt: "2026-07-28T01:02:00Z",
      firstObservedAt: "2026-07-28T01:02:04Z",
      lastObservedAt: `2026-07-28T01:02:0${revision + 3}Z`,
    },
    espnStats: {
      boutId: "bout-main",
      round: 2,
      fighterA: {
        significantStrikesLanded: 13,
        significantStrikesAttempted: 14,
        totalStrikesLanded: 13,
        totalStrikesAttempted: 14,
        takedownsLanded: 0,
        takedownsAttempted: 0,
        submissionsAttempted: 0,
        reversals: 0,
        controlTimeSeconds: 4,
        knockdowns: 1,
        headStrikesLanded: 11,
        headStrikesAttempted: 11,
        bodyStrikesLanded: 1,
        bodyStrikesAttempted: 2,
        legStrikesLanded: 1,
        legStrikesAttempted: 1,
      },
      fighterB: {
        significantStrikesLanded: 1,
        significantStrikesAttempted: 3,
        totalStrikesLanded: 1,
        totalStrikesAttempted: 3,
        takedownsLanded: 0,
        takedownsAttempted: 0,
        submissionsAttempted: 0,
        reversals: 0,
        controlTimeSeconds: 0,
        knockdowns: 0,
        headStrikesLanded: 0,
        headStrikesAttempted: 2,
        bodyStrikesLanded: 0,
        bodyStrikesAttempted: 0,
        legStrikesLanded: 1,
        legStrikesAttempted: 1,
      },
      observedAt: "2026-07-28T01:02:06Z",
      finalized: !provisional,
    },
    sherdog: {
      boutId: "bout-main",
      round: 2,
      commentary,
      ...(aiSummary === undefined ? {} : { aiSummary }),
      scorerCards: [
        {
          scorer: "Sherdog",
          winner: "Volkov",
          roundScore: "10-9",
        },
      ],
      sourceUrl: "https://www.sherdog.com/news/fixture",
      publishedAt: "2026-07-28T01:02:02Z",
      fetchedAt: "2026-07-28T01:02:05Z",
      parserVersion: "test",
      payloadHash: `hash-${revision}`,
    },
    expertConsensus: {
      sherdog: {
        source: "sherdog",
        redVotes: 0,
        blueVotes: 1,
        drawVotes: 0,
        total: 1,
        leader: "blue",
      },
      x: {
        source: "x",
        redVotes: 0,
        blueVotes: 1,
        drawVotes: 0,
        total: 1,
        leader: "blue",
      },
    },
    marketAtEnd: {},
    provisional,
    ...(provisional
      ? {}
      : { finalizedAt: "2026-07-28T01:02:06Z" }),
  };
}

describe("collector browser client", () => {
  it("uses same-origin collector routes in production", () => {
    expect(collectorBaseUrl(undefined, true)).toBe("");
    expect(collectorBaseUrl("https://collector.test/", true)).toBe(
      "https://collector.test",
    );
  });

  it("keeps the fixture dashboard unchanged when the collector is unavailable", async () => {
    const fixture = await assembleDashboard();
    const client = createCollectorClient({
      baseUrl: "http://collector.test",
      fetch: async () => {
        throw new TypeError("collector offline");
      },
      createEventSource: (url) => new MockEventSource(url),
    });

    await client.start();
    const snapshot = client.getSnapshot();

    expect(snapshot.connection).toBe("unavailable");
    expect(snapshot.dashboard).toBeNull();
    // Never having received real data yet is a loading state — the fixture
    // is a reasonable instant-paint placeholder for it.
    expect(resolveDashboardData(fixture, snapshot, false)).toBe(fixture);
    // Production must never show a fake card while waiting for live data.
    expect(resolveDashboardData(fixture, snapshot, false, false)).toBeNull();
    // Once the collector delivered real data at least once, a later null
    // must never fall back to the fixture — that would show fake prices as
    // though they were live.
    expect(resolveDashboardData(fixture, snapshot, true)).toBeNull();

    const sources = renderToStaticMarkup(
      <SourceStatus state={fixture} collector={snapshot} />,
    );
    expect(sources).toContain("Fixture data");
    expect(sources).toContain("Collector unavailable");
    client.close();
  });

  it("hydrates lifecycle, unified rounds, and health from bootstrap plus SSE", async () => {
    const fixture = await assembleDashboard();
    let tick = 0;
    const receivedTimes = [
      "2026-07-28T01:00:00Z",
      "2026-07-28T01:00:01Z",
      "2026-07-28T01:00:02Z",
      "2026-07-28T01:00:03Z",
      "2026-07-28T01:00:04Z",
    ];
    const client = createCollectorClient({
      baseUrl: "http://collector.test/",
      fetch: async () =>
        bootstrapResponse({
          state: fixture,
          boutMappings: [],
          health: {
            cito: {
              source: "cito",
              status: "healthy",
              fresh: true,
              checkedAt: "2026-07-28T00:59:59Z",
              sourceUpdatedAt: "2026-07-28T00:59:58Z",
            },
          },
          unifiedRounds: [roundRecord(true, 1)],
        }),
      createEventSource: (url) => new MockEventSource(url),
      now: () => receivedTimes[tick++] ?? receivedTimes.at(-1)!,
    });

    await client.start();
    const events = MockEventSource.latest;
    expect(events?.url).toBe("http://collector.test/api/events");
    events?.open();
    const bootstrapped = client.getSnapshot();
    expect(
      bootstrapped.dashboard?.boutViews["bout-main"]?.bout,
    ).toMatchObject({
      status: "between-rounds",
      currentRound: 2,
    });
    expect(
      bootstrapped.dashboard?.boutViews["bout-main"]?.rounds.espn
        ?.find((update) => update.round === 2)
        ?.stats?.red?.significantStrikesLanded,
    ).toBe(13);
    expect(
      bootstrapped.dashboard?.boutViews["bout-main"]?.rounds.cito
        ?.find((update) => update.round === 2)
        ?.stats?.red?.significantStrikes,
    ).toBe(40);
    expect(
      bootstrapped.dashboard?.boutViews["bout-main"]?.rounds.sherdog
        ?.find((update) => update.round === 2)?.summary,
    ).toBe("Collector-delivered commentary.");
    expect(bootstrapped.unifiedRounds[0]?.expertConsensus).toMatchObject({
      sherdog: { source: "sherdog" },
    });
    expect(
      getCollectorRoundDelivery(bootstrapped, "bout-main", 2),
    ).toMatchObject({
      provisional: true,
      revision: 1,
    });

    events?.emit("update", {
      kind: "lifecycle",
      event: {
        type: "ROUND_ENDED",
        boutId: "bout-main",
        round: 2,
        detectedAt: "2026-07-28T01:02:03Z",
        confirmation: "period_transition",
      },
    });
    events?.emit("health", {
      source: "cito",
      status: "stale",
      fresh: false,
      checkedAt: "2026-07-28T01:03:00Z",
      sourceUpdatedAt: "2026-07-28T01:02:00Z",
      message: "Awaiting a corrected round",
    });

    const snapshot = client.getSnapshot();
    const bout = snapshot.dashboard?.boutViews["bout-main"];
    const round = bout?.rounds.cito?.find((update) => update.round === 2);

    expect(snapshot.connection).toBe("connected");
    expect(bout?.bout).toMatchObject({
      status: "between-rounds",
      currentRound: 2,
    });
    expect(round?.stats?.red?.significantStrikes).toBe(40);
    expect(snapshot.health.cito).toMatchObject({
      status: "stale",
      fresh: false,
    });
    expect(snapshot.lifecycle["bout-main"]).toMatchObject({
      source: "collector lifecycle",
      provisional: false,
    });

    const provisional = getCollectorRoundDelivery(
      snapshot,
      "bout-main",
      2,
    );
    expect(provisional).toMatchObject({
      source: "Cito",
      stale: true,
      provisional: true,
      revision: 1,
    });
    const provisionalMarkup = renderToStaticMarkup(
      <DeliveryFreshness delivery={provisional!} />,
    );
    expect(provisionalMarkup).toContain("source");
    expect(provisionalMarkup).toContain("received");
    expect(provisionalMarkup).toContain("Provisional");
    expect(provisionalMarkup).toContain("rev 1");
    expect(provisionalMarkup).toContain("Stale");

    events?.emit("update", {
      kind: "round",
      record: roundRecord(false, 2),
    });
    const finalized = getCollectorRoundDelivery(
      client.getSnapshot(),
      "bout-main",
      2,
    );
    const finalMarkup = renderToStaticMarkup(
      <DeliveryFreshness delivery={finalized!} />,
    );
    expect(finalMarkup).toContain("Final");
    expect(finalMarkup).toContain("rev 2");
    expect(finalMarkup).not.toContain("Provisional");
    expect(
      client
        .getSnapshot()
        .dashboard?.boutViews["bout-main"]
        ?.rounds.cito?.find((update) => update.round === 2)
        ?.stats?.red?.significantStrikes,
    ).toBe(42);
    client.close();
    expect(events?.closed).toBe(true);
  });

  it("recovers from a failed REST bootstrap through the SSE bootstrap without a refresh", async () => {
    const fixture = await assembleDashboard();
    const client = createCollectorClient({
      baseUrl: "http://collector.test",
      fetch: async () => {
        throw new DOMException("bootstrap timed out", "AbortError");
      },
      createEventSource: (url) => new MockEventSource(url),
    });

    await client.start();
    expect(client.getSnapshot().dashboard).toBeNull();
    expect(MockEventSource.latest?.url).toBe("http://collector.test/api/events");
    MockEventSource.latest?.emit("bootstrap", {
      state: fixture,
      boutMappings: [],
      health: {},
      unifiedRounds: [],
    });

    expect(client.getSnapshot()).toMatchObject({
      connection: "connected",
      dashboard: expect.objectContaining({ event: fixture.event }),
    });
    client.close();
  });

  it("forces a fresh EventSource when the tab becomes visible again and the old one is stale", async () => {
    const fixture = await assembleDashboard();
    // A fake document/window the test drives directly, standing in for the
    // real DOM visibilitychange/pageshow targets the client listens on.
    const visibilityListeners: Array<() => void> = [];
    const pageshowListeners: Array<() => void> = [];
    let visibilityState = "visible";
    const visibilityDocument = {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener: (_type: "visibilitychange", listener: () => void) => {
        visibilityListeners.push(listener);
      },
      removeEventListener: (
        _type: "visibilitychange",
        listener: () => void,
      ) => {
        const index = visibilityListeners.indexOf(listener);
        if (index !== -1) visibilityListeners.splice(index, 1);
      },
    };
    const pageshowTarget = {
      addEventListener: (_type: "pageshow", listener: () => void) => {
        pageshowListeners.push(listener);
      },
      removeEventListener: (_type: "pageshow", listener: () => void) => {
        const index = pageshowListeners.indexOf(listener);
        if (index !== -1) pageshowListeners.splice(index, 1);
      },
    };

    let clockMs = Date.parse("2026-07-28T01:00:00Z");
    const client = createCollectorClient({
      baseUrl: "http://collector.test",
      fetch: async () =>
        bootstrapResponse({
          state: fixture,
          boutMappings: [],
          health: {},
          unifiedRounds: [],
        }),
      createEventSource: (url) => new MockEventSource(url),
      now: () => new Date(clockMs).toISOString(),
      staleAfterMs: 45_000,
      visibilityDocument,
      pageshowTarget,
    });

    await client.start();
    const firstEventSource = MockEventSource.latest;
    firstEventSource?.open();
    expect(client.getSnapshot().connection).toBe("connected");

    // Background the tab, then simulate the phone losing signal while
    // backgrounded: the EventSource's readyState stays OPEN (iOS can leave
    // it that way even though the socket is dead) and no event or heartbeat
    // ever reaches the page, but `onerror` never fires either.
    visibilityState = "hidden";
    for (const listener of visibilityListeners) listener();
    clockMs += 60_000; // longer than staleAfterMs while hidden/backgrounded
    expect(MockEventSource.latest).toBe(firstEventSource);
    expect(firstEventSource?.closed).toBe(false);

    // Returning to the foreground should notice the stale connection (still
    // "open" per readyState, but silent well past staleAfterMs) and force a
    // clean reconnect rather than waiting on an onerror that will never come.
    visibilityState = "visible";
    for (const listener of visibilityListeners) listener();

    expect(firstEventSource?.closed).toBe(true);
    const secondEventSource = MockEventSource.latest;
    expect(secondEventSource).not.toBe(firstEventSource);
    expect(secondEventSource?.url).toBe("http://collector.test/api/events");

    // The fresh connection resumes normally once it opens.
    secondEventSource?.open();
    expect(client.getSnapshot().connection).toBe("connected");

    client.close();
  });

  it("leaves a healthy connection alone when the tab becomes visible again", async () => {
    const fixture = await assembleDashboard();
    const visibilityListeners: Array<() => void> = [];
    let visibilityState = "visible";
    const visibilityDocument = {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener: (_type: "visibilitychange", listener: () => void) => {
        visibilityListeners.push(listener);
      },
      removeEventListener: () => {},
    };

    let clockMs = Date.parse("2026-07-28T01:00:00Z");
    const client = createCollectorClient({
      baseUrl: "http://collector.test",
      fetch: async () =>
        bootstrapResponse({
          state: fixture,
          boutMappings: [],
          health: {},
          unifiedRounds: [],
        }),
      createEventSource: (url) => new MockEventSource(url),
      now: () => new Date(clockMs).toISOString(),
      staleAfterMs: 45_000,
      visibilityDocument,
    });

    await client.start();
    const firstEventSource = MockEventSource.latest;
    firstEventSource?.open();

    // Briefly backgrounded, but a market tick keeps arriving and the gap
    // never exceeds staleAfterMs.
    visibilityState = "hidden";
    for (const listener of visibilityListeners) listener();
    clockMs += 5_000;
    firstEventSource?.emit("health", {
      source: "cito",
      status: "healthy",
      fresh: true,
      checkedAt: new Date(clockMs).toISOString(),
      sourceUpdatedAt: new Date(clockMs).toISOString(),
    });
    visibilityState = "visible";
    for (const listener of visibilityListeners) listener();

    expect(firstEventSource?.closed).toBe(false);
    expect(MockEventSource.latest).toBe(firstEventSource);

    client.close();
  });

  it("hydrates and refreshes ESPN clock synchronization points", async () => {
    const fixture = await assembleDashboard();
    let nowCall = 0;
    const receivedTimes = [
      "2026-07-28T01:00:01Z",
      "2026-07-28T01:00:06Z",
    ];
    const client = createCollectorClient({
      baseUrl: "http://collector.test",
      fetch: async () =>
        bootstrapResponse({
          state: fixture,
          boutMappings: [],
          health: {},
          unifiedRounds: [],
          lifecycleObservations: [
            {
              boutId: "bout-main",
              source: "espn",
              state: "in",
              period: 2,
              completed: false,
              clockSeconds: 197,
              receivedAt: "2026-07-28T01:00:00Z",
            },
          ],
        }),
      createEventSource: (url) => new MockEventSource(url),
      now: () => receivedTimes[nowCall++] ?? receivedTimes.at(-1)!,
    });

    await client.start();
    expect(client.getSnapshot().clocks["bout-main"]).toEqual({
      boutId: "bout-main",
      source: "espn",
      state: "in",
      period: 2,
      completed: false,
      clockSeconds: 197,
      sourceReceivedAt: "2026-07-28T01:00:00Z",
      receivedAt: "2026-07-28T01:00:01Z",
    });
    expect(
      client.getSnapshot().dashboard?.boutViews["bout-main"]?.bout,
    ).toMatchObject({
      status: "in-round",
      currentRound: 2,
    });

    MockEventSource.latest?.emit("update", {
      kind: "lifecycle-observations",
      observations: [
        {
          boutId: "bout-main",
          source: "espn",
          state: "in",
          period: 2,
          completed: false,
          clockSeconds: 192,
          receivedAt: "2026-07-28T01:00:05Z",
        },
      ],
    });

    expect(client.getSnapshot().clocks["bout-main"]).toMatchObject({
      source: "espn",
      period: 2,
      clockSeconds: 192,
      sourceReceivedAt: "2026-07-28T01:00:05Z",
      receivedAt: "2026-07-28T01:00:06Z",
    });
    client.close();
  });

  it("applies an authoritative result supplied with a final lifecycle observation", async () => {
    const fixture = await assembleDashboard();
    const client = createCollectorClient({
      baseUrl: "http://collector.test",
      fetch: async () => bootstrapResponse({
        state: fixture,
        boutMappings: [], health: {}, unifiedRounds: [],
        lifecycleObservations: [{
          boutId: "bout-main", source: "espn", state: "post", period: 2,
          completed: true, clockSeconds: 0, receivedAt: "2026-07-28T01:00:00Z",
          result: { winner: "blue", method: "submission", round: 2, time: "1:38" },
        }],
      }),
      createEventSource: (url) => new MockEventSource(url),
    });

    await client.start();
    expect(client.getSnapshot().dashboard?.boutViews["bout-main"]?.bout).toMatchObject({
      status: "final",
      result: { winner: "blue", method: "submission", round: 2, time: "1:38" },
    });
    client.close();
  });

  it("restores walkouts from a period-zero ESPN observation after a missed lifecycle push", async () => {
    const fixture = await assembleDashboard();
    const client = createCollectorClient({
      baseUrl: "http://collector.test",
      fetch: async () => bootstrapResponse({
        state: fixture,
        boutMappings: [], health: {}, unifiedRounds: [],
        lifecycleObservations: [{
          boutId: "bout-3", source: "espn", state: "in", period: 0,
          completed: false, receivedAt: "2026-07-28T01:00:00Z",
        }],
      }),
      createEventSource: (url) => new MockEventSource(url),
    });

    await client.start();
    expect(client.getSnapshot().dashboard?.boutViews["bout-3"]?.bout).toMatchObject({
      status: "in-round",
    });
    expect(client.getSnapshot().dashboard?.boutViews["bout-3"]?.bout.currentRound).toBeUndefined();
    client.close();
  });

  it("hydrates ESPN's normalized end-of-round and fight-over observations without a live clock", async () => {
    const fixture = await assembleDashboard();
    const client = createCollectorClient({
      baseUrl: "http://collector.test",
      fetch: async () => bootstrapResponse({
        state: fixture,
        boutMappings: [], health: {}, unifiedRounds: [],
        lifecycleObservations: [
          {
            boutId: "bout-main", source: "espn", state: "in", period: 1,
            completed: false, clockSeconds: 0, receivedAt: "2026-07-28T01:00:00Z",
          },
          {
            boutId: "bout-3", source: "espn", state: "post", period: 2,
            completed: true, receivedAt: "2026-07-28T01:00:00Z",
          },
        ],
      }),
      createEventSource: (url) => new MockEventSource(url),
    });

    await client.start();
    expect(client.getSnapshot().dashboard?.boutViews["bout-main"]?.bout).toMatchObject({
      status: "between-rounds", currentRound: 1,
    });
    expect(client.getSnapshot().dashboard?.boutViews["bout-3"]?.bout).toMatchObject({
      status: "final", currentRound: 2,
    });
    client.close();
  });

  it("stays in walkouts (no round yet) when FIGHT_STARTED fires, instead of defaulting straight to round 1", async () => {
    // ESPN flips a competition's state to "in" the moment the walkouts
    // broadcast begins — well before round 1 actually starts, when its own
    // `period` is still 0. FIGHT_STARTED must not invent round 1 ahead of
    // that; BoutHeader's walkouts branch depends on `currentRound` staying
    // unset (or 0) until a real observation reports period >= 1.
    const fixture = await assembleDashboard();
    const client = createCollectorClient({
      baseUrl: "http://collector.test",
      fetch: async () =>
        bootstrapResponse({
          state: fixture,
          boutMappings: [],
          health: {},
          unifiedRounds: [],
        }),
      createEventSource: (url) => new MockEventSource(url),
      now: () => "2026-07-28T01:00:00Z",
    });

    await client.start();
    expect(
      client.getSnapshot().dashboard?.boutViews["bout-3"]?.bout,
    ).toMatchObject({ status: "upcoming" });

    MockEventSource.latest?.emit("update", {
      kind: "lifecycle",
      event: {
        type: "FIGHT_STARTED",
        boutId: "bout-3",
        detectedAt: "2026-07-28T01:00:00Z",
      },
    });

    expect(
      client.getSnapshot().dashboard?.boutViews["bout-3"]?.bout,
    ).toMatchObject({ status: "in-round" });
    expect(
      client.getSnapshot().dashboard?.boutViews["bout-3"]?.bout.currentRound,
    ).toBeUndefined();

    // The next poll during walkouts: ESPN reports state "in" but round 1
    // hasn't started yet (period 0, no clock). This must not get promoted
    // to "between-rounds" — there's no round to have ended, and doing so
    // rendered "End round" / "R0" instead of "Walkouts".
    MockEventSource.latest?.emit("update", {
      kind: "lifecycle-observations",
      observations: [
        {
          boutId: "bout-3",
          source: "espn",
          state: "in",
          period: 0,
          completed: false,
          receivedAt: "2026-07-28T01:00:02Z",
        },
      ],
    });

    expect(
      client.getSnapshot().dashboard?.boutViews["bout-3"]?.bout,
    ).toMatchObject({ status: "in-round" });
    client.close();
  });

  it("shows the fight's result the moment FIGHT_ENDED carries one, without waiting for a fresh bootstrap", async () => {
    const fixture = await assembleDashboard();
    const client = createCollectorClient({
      baseUrl: "http://collector.test",
      fetch: async () =>
        bootstrapResponse({
          state: fixture,
          boutMappings: [],
          health: {},
          unifiedRounds: [],
        }),
      createEventSource: (url) => new MockEventSource(url),
      now: () => "2026-07-28T01:05:00Z",
    });

    await client.start();
    expect(
      client.getSnapshot().dashboard?.boutViews["bout-main"]?.bout.result,
    ).toBeUndefined();

    MockEventSource.latest?.emit("update", {
      kind: "lifecycle",
      event: {
        type: "FIGHT_ENDED",
        boutId: "bout-main",
        round: 2,
        detectedAt: "2026-07-28T01:05:00Z",
        result: {
          winner: "blue",
          method: "ko-tko",
          round: 2,
          time: "3:17",
        },
      },
    });

    expect(
      client.getSnapshot().dashboard?.boutViews["bout-main"]?.bout,
    ).toMatchObject({
      status: "final",
      result: { winner: "blue", method: "ko-tko", round: 2, time: "3:17" },
    });
    client.close();
  });

  it("doesn't regress an already-ended round back to in-round when the next raw poll's clock isn't a fresh positive number", async () => {
    // The "lifecycle" event stream (ROUND_ENDED etc.) is authoritative for
    // in-round vs. between-rounds. The "lifecycle-observations" stream keeps
    // arriving every ~2.5s purely to feed the live countdown, and ESPN
    // routinely omits (or hasn't yet advanced) the clock in the gap right
    // after a round ends — that must not overwrite a just-confirmed
    // between-rounds status back to in-round with a dead clock.
    const fixture = await assembleDashboard();
    const client = createCollectorClient({
      baseUrl: "http://collector.test",
      fetch: async () =>
        bootstrapResponse({
          state: fixture,
          boutMappings: [],
          health: {},
          unifiedRounds: [],
          lifecycleObservations: [
            {
              boutId: "bout-main",
              source: "espn",
              state: "in",
              period: 1,
              completed: false,
              clockSeconds: 3,
              receivedAt: "2026-07-28T01:00:00Z",
            },
          ],
        }),
      createEventSource: (url) => new MockEventSource(url),
      now: () => "2026-07-28T01:00:05Z",
    });

    await client.start();
    MockEventSource.latest?.emit("update", {
      kind: "lifecycle",
      event: {
        type: "ROUND_ENDED",
        boutId: "bout-main",
        round: 1,
        detectedAt: "2026-07-28T01:00:03Z",
        confirmation: "period_transition",
      },
    });
    expect(
      client.getSnapshot().dashboard?.boutViews["bout-main"]?.bout,
    ).toMatchObject({ status: "between-rounds", currentRound: 1 });

    // ESPN's period hasn't advanced yet on this particular poll, and it
    // isn't reporting a clock either — the round is still over, this poll
    // just has nothing new to say about it.
    MockEventSource.latest?.emit("update", {
      kind: "lifecycle-observations",
      observations: [
        {
          boutId: "bout-main",
          source: "espn",
          state: "in",
          period: 1,
          completed: false,
          receivedAt: "2026-07-28T01:00:06Z",
        },
      ],
    });

    expect(
      client.getSnapshot().dashboard?.boutViews["bout-main"]?.bout,
    ).toMatchObject({ status: "between-rounds", currentRound: 1 });
    client.close();
  });

  it("renders the model's summary in place of the raw play-by-play", async () => {
    const fixture = await assembleDashboard();
    const client = createCollectorClient({
      baseUrl: "http://collector.test/",
      fetch: async () =>
        bootstrapResponse({
          state: fixture,
          boutMappings: [],
          health: {},
          unifiedRounds: [
            roundRecord(false, 1, "Volkov takes the round behind the jab."),
          ],
        }),
      createEventSource: (url) => new MockEventSource(url),
      now: () => "2026-07-28T01:00:00Z",
    });

    await client.start();
    MockEventSource.latest?.open();

    expect(
      client
        .getSnapshot()
        .dashboard?.boutViews["bout-main"]?.rounds.sherdog?.find(
          (update) => update.round === 2,
        )?.summary,
    ).toBe("Volkov takes the round behind the jab.");
  });

  it("falls back to the raw play-by-play when no summary was produced", async () => {
    const fixture = await assembleDashboard();
    const client = createCollectorClient({
      baseUrl: "http://collector.test/",
      fetch: async () =>
        bootstrapResponse({
          state: fixture,
          boutMappings: [],
          health: {},
          unifiedRounds: [roundRecord(false, 1)],
        }),
      createEventSource: (url) => new MockEventSource(url),
      now: () => "2026-07-28T01:00:00Z",
    });

    await client.start();
    MockEventSource.latest?.open();

    expect(
      client
        .getSnapshot()
        .dashboard?.boutViews["bout-main"]?.rounds.sherdog?.find(
          (update) => update.round === 2,
        )?.summary,
    ).toBe("Collector-delivered commentary.");
  });

  it("bounds and normalizes the raw commentary fallback instead of showing it unbounded", async () => {
    const fixture = await assembleDashboard();
    const longCommentary = `Volkov presses forward — Reyes circles out ${"and resets behind the jab ".repeat(30)}Volkov lands the clean counter.`;
    const client = createCollectorClient({
      baseUrl: "http://collector.test/",
      fetch: async () =>
        bootstrapResponse({
          state: fixture,
          boutMappings: [],
          health: {},
          unifiedRounds: [
            roundRecord(false, 1, undefined, longCommentary),
          ],
        }),
      createEventSource: (url) => new MockEventSource(url),
      now: () => "2026-07-28T01:00:00Z",
    });

    await client.start();
    MockEventSource.latest?.open();

    const summary = client
      .getSnapshot()
      .dashboard?.boutViews["bout-main"]?.rounds.sherdog?.find(
        (update) => update.round === 2,
      )?.summary;

    expect(summary).toBeDefined();
    expect(summary?.length).toBeLessThanOrEqual(ROUND_SUMMARY_MAX_CHARS);
    expect(summary).not.toContain("—");
  });

  it("hydrates latestOdds from bootstrap latestMarkets, replacing fixture odds", async () => {
    const fixture = await assembleDashboard();
    const client = createCollectorClient({
      baseUrl: "http://collector.test",
      fetch: async () =>
        bootstrapResponse({
          state: fixture,
          boutMappings: [],
          health: {},
          unifiedRounds: [],
          latestMarkets: [
            {
              source: "kalshi",
              boutId: "bout-main",
              marketType: "fight-winner",
              outcome: "Danilo Reyes",
              bid: 70,
              ask: 74,
              midpoint: 72,
              impliedProbability: 0.72,
              volume: 48210,
              sourceUpdatedAt: "2026-07-28T01:10:00Z",
              receivedAt: "2026-07-28T01:10:01Z",
              stale: false,
              fresh: true,
            },
            {
              source: "kalshi",
              boutId: "bout-main",
              marketType: "fight-winner",
              outcome: "Artem Volkov",
              bid: 24,
              ask: 28,
              midpoint: 26,
              impliedProbability: 0.26,
              volume: 47980,
              sourceUpdatedAt: "2026-07-28T01:10:00Z",
              receivedAt: "2026-07-28T01:10:01Z",
              stale: false,
              fresh: true,
            },
          ],
        }),
      createEventSource: (url) => new MockEventSource(url),
    });

    await client.start();
    const snapshot = client.getSnapshot();
    const view = snapshot.dashboard?.boutViews["bout-main"];

    // Fixture-only Kalshi odds mid to ~0.605; the bootstrap entries above
    // must win, proving the seed replaced fixture odds rather than merging
    // stale fixture history.
    expect(view?.latestOdds.kalshi?.quotes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ corner: "red", impliedProbability: 0.72 }),
        expect.objectContaining({ corner: "blue", impliedProbability: 0.26 }),
      ]),
    );
    expect(view?.latestOdds.kalshi?.provenance).toMatchObject({
      source: "kalshi",
      synthetic: false,
    });
    expect(view?.oddsHistory.kalshi).toHaveLength(1);
    // `latestMarkets` is a server BookState superset. Its volume must cross
    // the browser parser so the live Kalshi footer can render it.
    expect(view?.latestOdds.kalshi?.volume).toBe(47980);
    expect(
      getCollectorMarketDelivery(snapshot, "bout-main", "kalshi"),
    ).toMatchObject({ source: "Kalshi", stale: false });
    client.close();
  });

  it("hydrates durable pre-fight snapshots separately from live odds", async () => {
    const fixture = await assembleDashboard();
    const client = createCollectorClient({
      baseUrl: "http://collector.test",
      fetch: async () =>
        bootstrapResponse({
          state: fixture,
          boutMappings: [],
          health: {},
          unifiedRounds: [],
          marketSnapshots: [
            {
              source: "kalshi",
              boutId: "bout-main",
              round: 0,
              boundaryType: "pre-fight",
              label: "pre-fight-open",
              takenAt: "2026-07-28T00:59:59Z",
              fresh: true,
              outcomes: [
                {
                  outcome: "Danilo Reyes",
                  marketType: "fight-winner",
                  midpoint: 61,
                  impliedProbability: 0.61,
                  receivedAt: "2026-07-28T00:59:59Z",
                  stale: false,
                },
                {
                  outcome: "Artem Volkov",
                  marketType: "fight-winner",
                  midpoint: 39,
                  impliedProbability: 0.39,
                  receivedAt: "2026-07-28T00:59:59Z",
                  stale: false,
                },
              ],
            },
          ],
          latestMarkets: [],
        }),
      createEventSource: (url) => new MockEventSource(url),
    });

    await client.start();
    const opening = client.getSnapshot().dashboard?.boutViews["bout-main"]
      ?.preFightOdds.kalshi;
    expect(opening?.quotes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ corner: "red", impliedProbability: 0.61 }),
        expect.objectContaining({ corner: "blue", impliedProbability: 0.39 }),
      ]),
    );
    expect(opening?.marketUpdatedAt).toBe("2026-07-28T00:59:59Z");
    client.close();
  });

  it("applies a market-tick SSE event to the right latest odds entry, appends history, and propagates staleness", async () => {
    const fixture = await assembleDashboard();
    const client = createCollectorClient({
      baseUrl: "http://collector.test",
      fetch: async () =>
        bootstrapResponse({
          state: fixture,
          boutMappings: [],
          health: {},
          unifiedRounds: [],
        }),
      createEventSource: (url) => new MockEventSource(url),
    });

    await client.start();
    const events = MockEventSource.latest;
    events?.open();

    const beforeHistory =
      client.getSnapshot().dashboard?.boutViews["bout-main"]?.oddsHistory
        .sportsbook?.length ?? 0;

    events?.emit("update", {
      kind: "market-tick",
      tick: {
        source: "odds-api-io",
        boutId: "bout-main",
        bookmaker: "draftkings",
        marketType: "h2h",
        outcome: "Danilo Reyes",
        rawOdds: -150,
        impliedProbability: 0.6,
        sourceUpdatedAt: "2026-07-28T01:20:00Z",
        receivedAt: "2026-07-28T01:20:01Z",
        stale: true,
      },
    });

    const snapshot = client.getSnapshot();
    const view = snapshot.dashboard?.boutViews["bout-main"];
    const quote = view?.latestOdds.sportsbook?.quotes.find(
      (q) =>
        q.corner === "red" &&
        q.native.kind === "american-moneyline" &&
        q.native.book === "draftkings",
    );
    expect(quote).toMatchObject({ impliedProbability: 0.6 });
    expect(quote?.native).toMatchObject({
      kind: "american-moneyline",
      moneyline: -150,
    });
    expect(view?.oddsHistory.sportsbook).toHaveLength(beforeHistory + 1);

    const delivery = getCollectorMarketDelivery(
      snapshot,
      "bout-main",
      "sportsbook",
    );
    expect(delivery).toMatchObject({
      source: "Odds-API.io",
      stale: true,
      provisional: false,
    });
    const markup = renderToStaticMarkup(
      <DeliveryFreshness delivery={delivery!} />,
    );
    expect(markup).toContain("Stale");
    client.close();
  });

  it("updates and de-vigs paired live distance ticks without a refresh", async () => {
    const fixture = await assembleDashboard();
    const client = createCollectorClient({
      baseUrl: "http://collector.test",
      fetch: async () => bootstrapResponse({ state: fixture, boutMappings: [], health: {}, unifiedRounds: [] }),
      createEventSource: (url) => new MockEventSource(url),
    });
    await client.start();
    const events = MockEventSource.latest;
    events?.open();
    const baseTick = {
      source: "polymarket",
      boutId: "bout-main",
      marketType: "fight-distance",
      receivedAt: "2026-07-28T01:20:01Z",
      stale: false,
    } as const;

    events?.emit("update", { kind: "market-tick", tick: {
      ...baseTick, outcome: "Decision", bid: 0.59, ask: 0.61,
      sourceUpdatedAt: "2026-07-28T01:20:00Z",
    } });
    events?.emit("update", { kind: "market-tick", tick: {
      ...baseTick, outcome: "Finish", bid: 0.49, ask: 0.51,
      sourceUpdatedAt: "2026-07-28T01:20:00Z",
    } });

    expect(client.getSnapshot().dashboard?.boutViews["bout-main"]?.liveDecisionOdds?.polymarket)
      .toMatchObject({ decisionProbability: 6 / 11, finishProbability: 5 / 11 });

    events?.emit("update", { kind: "market-tick", tick: {
      ...baseTick, outcome: "Finish", bid: 0.39, ask: 0.41,
      receivedAt: "2026-07-28T01:20:03Z",
      sourceUpdatedAt: "2026-07-28T01:20:02Z",
    } });
    expect(client.getSnapshot().dashboard?.boutViews["bout-main"]?.liveDecisionOdds?.polymarket)
      .toMatchObject({ decisionProbability: 0.6, finishProbability: 0.4 });

    // A delayed provider message must not roll the live display backward.
    events?.emit("update", { kind: "market-tick", tick: {
      ...baseTick, outcome: "Finish", bid: 0.69, ask: 0.71,
      receivedAt: "2026-07-28T01:20:04Z",
      sourceUpdatedAt: "2026-07-28T01:19:59Z",
    } });
    expect(client.getSnapshot().dashboard?.boutViews["bout-main"]?.liveDecisionOdds?.polymarket)
      .toMatchObject({ decisionProbability: 0.6, finishProbability: 0.4 });
    client.close();
  });

  it("keeps a live prediction-market volume through later quote-only ticks", async () => {
    const fixture = await assembleDashboard();
    const client = createCollectorClient({
      baseUrl: "http://collector.test",
      fetch: async () =>
        bootstrapResponse({
          state: fixture,
          boutMappings: [],
          health: {},
          unifiedRounds: [],
        }),
      createEventSource: (url) => new MockEventSource(url),
    });

    await client.start();
    const events = MockEventSource.latest;
    events?.open();

    const baseTick = {
      source: "polymarket",
      boutId: "bout-main",
      marketType: "fight-winner",
      outcome: "Danilo Reyes",
      sourceUpdatedAt: "2026-07-28T01:20:00Z",
      receivedAt: "2026-07-28T01:20:01Z",
      stale: false,
    } as const;
    events?.emit("update", {
      kind: "market-tick",
      tick: { ...baseTick, bid: 0.6, ask: 0.62, volume: 12500 },
    });
    events?.emit("update", {
      kind: "market-tick",
      tick: {
        ...baseTick,
        bid: 0.61,
        ask: 0.63,
        sourceUpdatedAt: "2026-07-28T01:20:02Z",
        receivedAt: "2026-07-28T01:20:03Z",
      },
    });

    expect(
      client.getSnapshot().dashboard?.boutViews["bout-main"]?.latestOdds
        .polymarket?.volume,
    ).toBe(12500);
    client.close();
  });

  it("does not let an older source timestamp overwrite a newer market outcome", async () => {
    const fixture = await assembleDashboard();
    const client = createCollectorClient({
      baseUrl: "http://collector.test",
      fetch: async () => bootstrapResponse({ state: fixture, boutMappings: [], health: {}, unifiedRounds: [] }),
      createEventSource: (url) => new MockEventSource(url),
    });
    await client.start();
    const events = MockEventSource.latest;
    events?.open();
    const baseTick = {
      source: "polymarket",
      boutId: "bout-main",
      marketType: "fight-winner",
      outcome: "Danilo Reyes",
      receivedAt: "2026-07-28T01:55:58Z",
      stale: false,
    } as const;
    events?.emit("update", {
      kind: "market-tick",
      tick: { ...baseTick, bid: 0.95, ask: 0.97, sourceUpdatedAt: "2026-07-28T01:55:42Z", volume: 12345 },
    });
    events?.emit("update", {
      kind: "market-tick",
      tick: { ...baseTick, bid: 0.36, ask: 0.39, sourceUpdatedAt: "2026-07-28T01:49:55Z" },
    });

    const current = client.getSnapshot().dashboard?.boutViews["bout-main"]?.latestOdds.polymarket;
    expect(current?.quotes.find((quote) => quote.corner === "red")?.native).toEqual(
      { kind: "polymarket-price", price: 0.96 },
    );
    expect(current?.volume).toBe(12345);
    client.close();
  });

  it("applies a market-snapshot SSE event into the matching unified round's marketAtEnd", async () => {
    const fixture = await assembleDashboard();
    const client = createCollectorClient({
      baseUrl: "http://collector.test",
      fetch: async () =>
        bootstrapResponse({
          state: fixture,
          boutMappings: [],
          health: {},
          unifiedRounds: [roundRecord(true, 1)],
        }),
      createEventSource: (url) => new MockEventSource(url),
    });

    await client.start();
    const events = MockEventSource.latest;
    events?.open();

    events?.emit("update", {
      kind: "market-snapshot",
      snapshot: {
        source: "kalshi",
        boutId: "bout-main",
        round: 2,
        boundaryType: "provisional",
        takenAt: "2026-07-28T01:02:03Z",
        fresh: true,
        outcomes: [
          {
            marketType: "fight-winner",
            outcome: "Danilo Reyes",
            midpoint: 61,
            impliedProbability: 0.61,
            receivedAt: "2026-07-28T01:02:02Z",
            stale: false,
          },
        ],
      },
    });

    const record = client
      .getSnapshot()
      .unifiedRounds.find(
        (candidate) =>
          candidate.boutId === "bout-main" && candidate.round === 2,
      );
    expect(record?.marketAtEnd.kalshi).toMatchObject({
      boundaryType: "provisional",
      outcomes: [
        expect.objectContaining({ outcome: "Danilo Reyes", midpoint: 61 }),
      ],
    });
    // The lifecycle/round record itself is untouched by the market-snapshot
    // event other than the patched marketAtEnd field.
    expect(record).toMatchObject({ round: 2, provisional: true });
    client.close();
  });

  it("contains no server credential environment names in browser entry source", async () => {
    const browserSources = await Promise.all(
      [
        "src/store/collectorClient.ts",
        "src/store/useDashboard.ts",
        "src/App.tsx",
      ].map((path) => readFile(path, "utf8")),
    );
    const source = browserSources.join("\n");

    for (const credentialName of CREDENTIAL_ENV_NAMES) {
      expect(source).not.toContain(credentialName);
    }
  });
});

describe("shouldAdoptClockSync", () => {
  function sync(overrides: Partial<CollectorClockSync> = {}): CollectorClockSync {
    return {
      boutId: "bout-main",
      source: "espn",
      state: "in",
      period: 1,
      completed: false,
      clockSeconds: 200,
      sourceReceivedAt: "2026-08-01T00:00:00Z",
      receivedAt: "2026-08-01T00:00:00Z",
      ...overrides,
    };
  }

  it("always adopts when there is no existing sync yet", () => {
    expect(shouldAdoptClockSync(undefined, sync())).toBe(true);
  });

  it("ignores a same-round poll that repeats or exceeds the previous poll's clock", () => {
    const existing = sync({ clockSeconds: 200 });
    expect(shouldAdoptClockSync(existing, sync({ clockSeconds: 200 }))).toBe(
      false,
    );
    expect(shouldAdoptClockSync(existing, sync({ clockSeconds: 205 }))).toBe(
      false,
    );
  });

  it("adopts a same-round poll once it's strictly less than the previous poll", () => {
    const existing = sync({ clockSeconds: 200 });
    const candidate = sync({ clockSeconds: 195 });
    expect(shouldAdoptClockSync(existing, candidate)).toBe(true);
  });

  it("always adopts once the round or fight is reported over, regardless of the clock", () => {
    const existing = sync({ clockSeconds: 200 });
    const roundOver = sync({ state: "post", clockSeconds: 999 });
    const completed = sync({ completed: true, clockSeconds: 999 });
    const nextRound = sync({ period: 2, clockSeconds: 999 });
    expect(shouldAdoptClockSync(existing, roundOver)).toBe(true);
    expect(shouldAdoptClockSync(existing, completed)).toBe(true);
    expect(shouldAdoptClockSync(existing, nextRound)).toBe(true);
  });

  it("does not adopt a same-round update with no clock reading", () => {
    const existing = sync({ clockSeconds: 200 });
    const candidate = sync({ clockSeconds: undefined });
    expect(shouldAdoptClockSync(existing, candidate)).toBe(false);
  });

  it("adopts the first real clock reading when the existing sync had none", () => {
    const existing = sync({ clockSeconds: undefined });
    const candidate = sync({ clockSeconds: 150 });
    expect(shouldAdoptClockSync(existing, candidate)).toBe(true);
  });

  it("never gives Cito authority over the live clock", () => {
    const cito = sync({ source: "cito", clockSeconds: 150 });
    expect(shouldAdoptClockSync(undefined, cito)).toBe(false);
    expect(shouldAdoptClockSync(sync(), cito)).toBe(false);
  });
});
