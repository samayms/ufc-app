/**
 * Regressions for the event-start outage: each update cost so much work that
 * the server ran out of CPU when a whole card's markets started moving.
 * `npm run loadtest` measures the same path end to end.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CollectorEventBus } from "./eventBus.ts";
import {
  SupervisedMarketTransport,
  type MarketSocket,
  type NormalizedTransportMessage,
} from "./marketTransport.ts";
import { MAX_CLIENT_BACKLOG_BYTES, SsePush } from "./push.ts";
import { JsonlStorage, MemoryStorage } from "./storage.ts";
import {
  MARKET_FRESHNESS_STORAGE_STREAM,
  MARKET_TICKS_STORAGE_STREAM,
  MarketTickStore,
} from "./tickStore.ts";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const at = (second: number) =>
  new Date(Date.parse("2026-12-19T23:00:00Z") + second * 1_000).toISOString();

async function tickStore(storage = new MemoryStorage()) {
  const store = await MarketTickStore.create({
    eventBus: new CollectorEventBus(),
    storage,
    clock: { now: () => Date.parse(at(100_000)) },
    staleAfterMs: 1e12,
    persistIntervalMs: 0,
  });
  cleanups.push(() => store.close());
  return { store, storage };
}

const redTick = {
  source: "polymarket", boutId: "bout-1", marketType: "fight-winner", outcome: "red",
  bid: 0.5, ask: 0.52, receivedAt: at(50_000), stale: false,
} as const;

describe("market freshness history", () => {
  it("records changes only, not every repeat of the same state", async () => {
    const { store, storage } = await tickStore();
    for (let second = 0; second < 50; second += 1) await store.markFresh("polymarket", at(second));
    await store.markStale("polymarket", at(50));
    await store.markStale("polymarket", at(51));
    await store.markFresh("polymarket", at(52));

    const rows = await storage.read<{ fresh: boolean; changedAt: string }>(MARKET_FRESHNESS_STORAGE_STREAM);
    expect(rows.map(({ fresh, changedAt }) => [fresh, changedAt])).toEqual([
      [true, at(0)], [false, at(50)], [true, at(52)],
    ]);
  });

  it("still records a repeat that arrives out of order", async () => {
    const { store, storage } = await tickStore();
    await store.markStale("polymarket", at(10));
    await store.markStale("polymarket", at(5));
    expect(await storage.read(MARKET_FRESHNESS_STORAGE_STREAM)).toHaveLength(2);
  });

  it("keeps the newest state when a late record arrives after a repeat", async () => {
    const { store } = await tickStore();
    await store.markFresh("polymarket", at(10));
    await store.markFresh("polymarket", at(20));
    await store.markStale("polymarket", at(15));
    expect((await store.ingest(redTick)).fresh).toBe(true);
  });

  it("does not rescan a long history for each update", async () => {
    const storage = new MemoryStorage();
    await storage.replace(
      MARKET_FRESHNESS_STORAGE_STREAM,
      Array.from({ length: 5_000 }, (_, second) => ({
        version: 1, source: "polymarket", fresh: second % 2 === 0, changedAt: at(second),
      })),
    );
    const { store } = await tickStore(storage);
    const parse = vi.spyOn(Date, "parse");
    try {
      const state = await store.ingest(redTick);
      // The last stored state (odd second) is stale.
      expect(state.fresh).toBe(false);
      expect(parse.mock.calls.length).toBeLessThan(100);
    } finally {
      parse.mockRestore();
    }
  });
});

describe("market transport", () => {
  it("marks a source fresh once per rebuild, not on every later full book", async () => {
    let onOpen = () => undefined as void;
    let onMessage = (_: unknown) => undefined as void;
    const socket: MarketSocket = {
      readyState: 1, send: () => undefined, close: () => undefined,
      onOpen: (listener) => { onOpen = listener; return () => undefined; },
      onMessage: (listener) => { onMessage = listener; return () => undefined; },
      onClose: () => () => undefined, onError: () => () => undefined,
    };
    const markFresh = vi.fn(async () => undefined);
    const transport = new SupervisedMarketTransport({
      source: "polymarket",
      tickStore: { ingest: async (tick) => tick as never, markFresh, markStale: async () => undefined },
      subscriptions: [{ source: "polymarket", boutId: "bout-1", externalId: "token", marketType: "fight-winner", outcome: "red" }],
      socketFactory: () => socket,
      subscribe: () => undefined,
      normalize: (raw) => raw as NormalizedTransportMessage,
    });
    cleanups.push(() => transport.disconnect());
    await transport.connect();
    onOpen();
    for (let index = 0; index < 20; index += 1) {
      onMessage({ kind: "snapshot", subscriptionId: "token", ticks: [redTick] } satisfies NormalizedTransportMessage);
    }
    await transport.idle();
    expect(transport.connected).toBe(true);
    expect(markFresh).toHaveBeenCalledTimes(1);
  });
});

/** Sockets that only do what the test tells them to. */
function manualTransport(markFresh: () => Promise<void>) {
  const calls: string[] = [];
  const sockets: Array<{ open: () => void; book: (id: string) => void }> = [];
  const subscription = (id: string) => ({
    source: "polymarket" as const, boutId: "bout-1", externalId: id, marketType: "fight-winner", outcome: id,
  });
  const transport = new SupervisedMarketTransport({
    source: "polymarket",
    tickStore: {
      ingest: async (tick) => tick as never,
      markFresh: async () => { calls.push("fresh"); await markFresh(); },
      markStale: async () => { calls.push("stale"); },
    },
    subscriptions: ["red", "blue", "other"].map(subscription),
    socketFactory: () => {
      let onOpen = () => undefined as void;
      let onMessage = (_: unknown) => undefined as void;
      sockets.push({
        open: () => onOpen(),
        book: (id) => onMessage({ kind: "snapshot", subscriptionId: id, ticks: [redTick] } satisfies NormalizedTransportMessage),
      });
      return {
        readyState: 1, send: () => undefined, close: () => undefined,
        onOpen: (listener) => { onOpen = listener; return () => undefined; },
        onMessage: (listener) => { onMessage = listener; return () => undefined; },
        onClose: () => () => undefined, onError: () => () => undefined,
      };
    },
    subscribe: () => undefined,
    normalize: (raw) => raw as NormalizedTransportMessage,
  });
  cleanups.push(() => transport.disconnect());
  return { transport, calls, sockets, subscription };
}

describe("market transport under a backlog", () => {
  it("becomes fresh on the new socket when old messages are still queued", async () => {
    const { transport, calls, sockets, subscription } = manualTransport(async () => undefined);
    await transport.connect();
    sockets[0]!.open();
    for (const id of ["red", "blue", "other"]) sockets[0]!.book(id);
    await transport.idle();

    // The fight starts while books from the old socket are still queued.
    sockets[0]!.book("red");
    sockets[0]!.book("blue");
    transport.setSubscriptions(["red", "blue"].map(subscription));
    await transport.idle();
    expect(transport.connected).toBe(false);

    sockets[1]!.open();
    await transport.idle();
    expect(calls.at(-1)).toBe("stale");
    sockets[1]!.book("red");
    sockets[1]!.book("blue");
    await transport.idle();
    expect(calls.at(-1)).toBe("fresh");
    expect(transport.connected).toBe(true);
  });

  it("tries again on the next book when marking fresh fails", async () => {
    let failures = 1;
    const { transport, sockets } = manualTransport(async () => {
      if (failures-- > 0) throw new Error("disk full");
    });
    await transport.connect();
    sockets[0]!.open();
    for (const id of ["red", "blue", "other"]) sockets[0]!.book(id);
    await transport.idle();
    expect(transport.connected).toBe(false);
    sockets[0]!.book("red");
    await transport.idle();
    expect(transport.connected).toBe(true);
  });
});

describe("live stream", () => {
  it("does not write events to disk when they are never read back", async () => {
    const storage = new MemoryStorage();
    const push = new SsePush({ storage, getBootstrap: () => ({}), restoreHistory: false });
    cleanups.push(() => push.close());
    const published = await push.publish("update", { value: 1 });
    expect(published.id).toBe(1);
    expect(await storage.listStreams()).toEqual([]);
  });

  it.each([0, 1])("drops a client that stops reading and keeps serving the others (flush %i ms)", async (flushIntervalMs) => {
    const push = new SsePush({ storage: new MemoryStorage(), getBootstrap: () => ({}), flushIntervalMs });
    cleanups.push(() => push.close());
    const client = (writableLength: number) => ({
      writableLength, writeHead: () => undefined, flushHeaders: () => undefined, end: () => undefined,
      on: () => undefined, write: vi.fn(() => true), destroy: vi.fn(),
    });
    const stuck = client(0);
    const healthy = client(0);
    const request = { method: "GET", url: "/api/events", headers: {}, on: () => undefined };
    for (const response of [stuck, healthy]) {
      await push.handle(request as unknown as IncomingMessage, response as unknown as ServerResponse);
    }
    stuck.writableLength = MAX_CLIENT_BACKLOG_BYTES + 1;
    await push.publish("update", { value: 1 });

    await vi.waitFor(() => expect(stuck.destroy).toHaveBeenCalledTimes(1));
    expect(stuck.write).toHaveBeenCalledTimes(1); // bootstrap only
    expect(healthy.write).toHaveBeenCalledTimes(2);
    expect(push.getClientCount()).toBe(1);
  });
});

describe("large history rewrite", () => {
  it("lets other work run while it saves, and keeps every row in order", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ufc-rewrite-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const storage = new JsonlStorage(directory);
    let serialized = 0;
    const turns: number[] = [];
    const records = Array.from({ length: 10_000 }, (_, id) => ({
      toJSON: () => { serialized += 1; return { id }; },
    }));
    const ticker = setInterval(() => { turns.push(serialized); }, 0);
    const rewrite = storage.replace("ticks", records);
    const append = storage.append("ticks", { id: 10_000 });
    await Promise.all([rewrite, append]);
    clearInterval(ticker);

    expect(turns.some((count) => count > 0 && count < records.length)).toBe(true);
    const saved = await storage.read<{ id: number }>("ticks");
    expect(saved.map(({ id }) => id)).toEqual(Array.from({ length: 10_001 }, (_, id) => id));
  });

  it("also yields while compacting", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ufc-compact-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const storage = new JsonlStorage(directory);
    await storage.replace("ticks", Array.from({ length: 10_000 }, (_, id) => ({ id })));
    let stringified = 0;
    const turns: number[] = [];
    const stringify = JSON.stringify;
    const spy = vi.spyOn(JSON, "stringify").mockImplementation((value: unknown) => { stringified += 1; return stringify(value); });
    const ticker = setInterval(() => { turns.push(stringified); }, 0);
    try {
      expect(await storage.compact("ticks", { kind: "newest", limit: 9_000 })).toEqual({ before: 10_000, after: 9_000 });
    } finally {
      clearInterval(ticker);
      spy.mockRestore();
    }
    expect(turns.some((count) => count > 0 && count < 9_000)).toBe(true);
    const saved = await storage.read<{ id: number }>("ticks");
    expect([saved.length, saved[0]?.id, saved.at(-1)?.id]).toEqual([9_000, 1_000, 9_999]);
  });

  it("does not hold up live prices, and still saves the ones that arrive", async () => {
    let release = () => undefined as void;
    class SlowRewriteStorage extends MemoryStorage {
      private rewrite: Promise<void> = Promise.resolve();
      override replace(stream: string, records: readonly unknown[]): Promise<void> {
        if (stream !== MARKET_TICKS_STORAGE_STREAM) return super.replace(stream, records);
        this.rewrite = new Promise<void>((resolve) => { release = resolve; })
          .then(() => super.replace(stream, records));
        return this.rewrite;
      }
      // Like JsonlStorage, a write to a stream waits for the one before it.
      override async append(stream: string, record: unknown): Promise<void> {
        if (stream === MARKET_TICKS_STORAGE_STREAM) await this.rewrite;
        await super.append(stream, record);
      }
    }
    const storage = new SlowRewriteStorage();
    const store = await MarketTickStore.create({
      eventBus: new CollectorEventBus(), storage, persistIntervalMs: 0, maxRestoredTicks: 2,
    });
    const send = (second: number) => store.ingest({ ...redTick, bid: second / 100, ask: 0.9, receivedAt: at(second) });
    // The fourth price trims the history to two rows and starts a rewrite.
    for (const second of [1, 2, 3, 4]) await send(second);

    const outcome = await Promise.race([
      send(5).then(() => "accepted"),
      new Promise((resolve) => setTimeout(() => resolve("blocked"), 500)),
    ]);
    release();
    await store.close();

    expect(outcome).toBe("accepted");
    const saved = await storage.read<{ tick: { bid: number } }>(MARKET_TICKS_STORAGE_STREAM);
    expect(saved.map(({ tick }) => tick.bid)).toContain(0.05);
    expect(saved.at(-1)?.tick.bid).toBe(0.05);
  });
});
