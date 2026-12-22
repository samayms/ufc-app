/**
 * Event-start load test: a whole card's markets firing at once, through the
 * real collector in live mode, with the real Polymarket transport, JSONL
 * storage, SQLite and SSE stream. Sockets, credentials and providers are fake
 * and outside fetches throw, so it uses no network and no quota.
 *
 *   npm run loadtest
 *   npm run loadtest -- --rate 300 --seconds 15 --freshness 25000 --clients 4
 *
 * Add --throttle to pause the process so it runs 10ms in every 80ms, which is
 * the sustained CPU allowance of the shared-cpu-2x machine in fly.toml with no
 * burst left, and to probe health from outside with Fly's 5s limit. This Mac's
 * cores are faster than Fly's, so a pass here is not proof for production.
 *
 * With --throttle, viewers connect from outside the server process:
 *   --viewers 200   phones that all open the app at once, then keep dropping
 *                   and reconnecting (each stays 3-10s)
 *   --stalled 50    phones on a dead signal, connected but never reading
 *   --late          the current card already has a whole night of rounds and
 *                   prices, which every phone downloads when it opens
 *   --rounds 5      round ends spread over the run
 *
 * Exits non-zero if the newest price for any market is not saved or not sent,
 * if prices end up marked stale, if /api/health is slow, or if the backlog takes too long to clear.
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { parseArgs } from "node:util";

import { createCollector, loadFixtureState, type Collector } from "../server/collector.ts";
import { LIVE_REQUIRED_CREDENTIALS } from "../server/config.ts";
import { closeDb } from "../server/db/client.ts";
import { runMigrations } from "../server/db/migrate.ts";
import type { MarketSocket, MarketSubscription } from "../server/marketTransport.ts";
import { createPolymarketLiveTransport } from "../server/polymarketTransport.ts";
import { JsonlStorage } from "../server/storage.ts";

const { values } = parseArgs({
  options: {
    rate: { type: "string", default: "300" },
    seconds: { type: "string", default: "15" },
    freshness: { type: "string", default: "25000" },
    clients: { type: "string", default: "4" },
    markets: { type: "string", default: "26" },
    history: { type: "string", default: "0" },
    viewers: { type: "string", default: "0" },
    stalled: { type: "string", default: "0" },
    rounds: { type: "string", default: "1" },
    late: { type: "boolean", default: false },
    throttle: { type: "boolean", default: false },
  },
});
const rate = Number(values.rate);
const seconds = Number(values.seconds);
const freshness = Number(values.freshness);
const clientCount = Number(values.clients);
const marketCount = Number(values.markets);
const history = Number(values.history);
const viewerCount = Number(values.viewers);
const stalledCount = Number(values.stalled);
const roundCount = Number(values.rounds);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeSocket implements MarketSocket {
  readyState = 0;
  private open: Array<() => void> = [];
  private message: Array<(data: unknown) => void> = [];
  private readonly onSubscribed: () => void;
  constructor(onSubscribed: () => void) {
    this.onSubscribed = onSubscribed;
    setTimeout(() => {
      this.readyState = 1;
      for (const listener of this.open) listener();
    }, 0);
  }
  send(data: string): void {
    if (data !== "PING") setTimeout(this.onSubscribed, 0);
  }
  close(): void { this.readyState = 3; }
  emit(data: unknown): void { for (const listener of this.message) listener(data); }
  onOpen(listener: () => void) { this.open.push(listener); return () => { this.open = []; }; }
  onMessage(listener: (data: unknown) => void) { this.message.push(listener); return () => { this.message = []; }; }
  onClose() { return () => undefined; }
  onError() { return () => undefined; }
}

if (!values.throttle && viewerCount + stalledCount > 0 && process.env.LOAD_TEST_THROTTLED !== "1") throw new Error("--viewers and --stalled need --throttle");
if (values.throttle) await runThrottled();

interface ViewerStats {
  openMs: number[];
  lagMs: number[];
  failures: number;
  /** Phones that opened at least once, and that have seen a price. */
  opened: Set<number>;
  priced: Set<number>;
  /** When each opening still in progress began. */
  opening: Map<number, number>;
  /** When each phone now watching last heard anything. */
  heard: Map<number, number>;
  stalled: number;
  /** Size of the data the app downloads when it opens. */
  openBytes: number;
}

/** One phone: opens the app, watches for a while, drops, comes back. */
async function watch(id: number, port: number, stats: ViewerStats, isOver: () => boolean): Promise<void> {
  while (!isOver()) {
    const began = performance.now();
    stats.opening.set(id, began);
    // The app loads its first screen this way, then opens the stream.
    const loaded = await fetch(`http://127.0.0.1:${port}/api/bootstrap`, { signal: AbortSignal.timeout(10_000) })
      .then(async (response) => { stats.openBytes = (await response.arrayBuffer()).byteLength; return response.ok; })
      .catch(() => false);
    if (isOver()) return;
    if (!loaded) { stats.failures += 1; await sleep(200); continue; }
    await new Promise<void>((resolve) => {
      let opened = false;
      let left = false;
      const finish = () => { left = true; stats.heard.delete(id); clearTimeout(limit); clearTimeout(stay); request.destroy(); resolve(); };
      let stay: ReturnType<typeof setTimeout> | undefined;
      const limit = setTimeout(() => {
        if (!opened && !isOver()) stats.failures += 1;
        finish();
      }, 10_000);
      const dropped = () => {
        if (left) return;
        if (!isOver()) stats.failures += 1;
        finish();
      };
      const request = get(`http://127.0.0.1:${port}/api/events`, { agent: false }, (response) => {
        let text = "";
        response.on("error", dropped).on("end", dropped);
        response.setEncoding("utf8").on("data", (chunk: string) => {
          if (left) return;
          text += chunk;
          stats.heard.set(id, performance.now());
          const frames = text.split("\n\n");
          text = frames.pop() ?? "";
          if (!opened && frames.length > 0) {
            opened = true;
            clearTimeout(limit);
            stats.openMs.push(performance.now() - began);
            stats.opened.add(id);
            stats.opening.delete(id);
            stay = setTimeout(finish, 3_000 + Math.random() * 7_000);
          }
          const newest = /"kind":"market-tick".*"receivedAt":"([^"]+)"/.exec(frames.at(-1) ?? "")?.[1];
          if (newest !== undefined) {
            stats.lagMs.push(Date.now() - Date.parse(newest));
            stats.priced.add(id);
          }
        });
      }).on("error", dropped);
    });
    await sleep(200);
  }
}

function percentile(list: number[], share: number): number {
  return Math.round([...list].sort((a, b) => a - b)[Math.floor((list.length - 1) * share)] ?? 0);
}

/** Runs this script in a child process that only gets 10ms of every 80ms. */
async function runThrottled(): Promise<never> {
  const child = spawn(
    process.execPath,
    [...process.execArgv, import.meta.filename, ...process.argv.slice(2).filter((arg) => arg !== "--throttle")],
    { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, LOAD_TEST_THROTTLED: "1" } },
  );
  let port: number | undefined;
  let running = true;
  let ready = false;
  child.stdout.setEncoding("utf8").on("data", (text: string) => {
    process.stdout.write(text);
    const match = /LOAD_START port=(\d+)/.exec(text);
    if (match) { 
      port = Number(match[1]);
      ready = true;
      startViewers(port);
      deadline = setTimeout(() => {
        console.log("FAIL: backlog did not clear before the time limit");
        child.kill("SIGKILL");
      }, (seconds + 30) * 1_000);
    }
    if (text.includes("LOAD_END")) {
      ready = false;
      const now = performance.now();
      slowestPending = Math.max(0, ...[...viewers.opening.values()].map((began) => now - began));
      quietest = Math.max(0, ...[...viewers.heard.values()].map((at) => now - at));
    }
  });
  const exit = new Promise<number>((resolve) => child.on("exit", (code) => { running = false; resolve(code ?? 1); }));
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const viewers: ViewerStats = { openMs: [], lagMs: [], failures: 0, openBytes: 0, stalled: 0,
    opened: new Set(), priced: new Set(), opening: new Map(), heard: new Map() };
  // Measured when the load ends, while phones are still connected.
  let slowestPending = 0;
  let quietest = 0;
  const startViewers = (openPort: number) => {
    for (let index = 0; index < viewerCount; index += 1) void watch(index, openPort, viewers, () => !ready);
    for (let index = 0; index < stalledCount; index += 1) {
      get(`http://127.0.0.1:${openPort}/api/events`, { agent: false }, (response) => {
        viewers.stalled += 1;
        response.on("error", () => undefined).pause();
      }).on("error", () => undefined);
    }
  };
  const checks: number[] = [];
  const health = (async () => {
    while (running) {
      await sleep(500);
      if (!ready) continue;
      const began = performance.now();
      const ok = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(5_000) })
        .then(async (response) => { await response.text(); return response.ok; })
        .catch(() => false);
      if (running && ready) checks.push(ok ? performance.now() - began : Infinity);
    }
  })();
  while (running) {
    if (!ready) { child.kill("SIGCONT"); await sleep(20); continue; }
    child.kill("SIGCONT");
    await sleep(10);
    child.kill("SIGSTOP");
    await sleep(70);
  }
  clearTimeout(deadline);
  const code = await exit;
  await health;
  const timedOut = checks.filter((ms) => ms === Infinity).length;
  const answered = checks.filter((ms) => ms !== Infinity);
  console.log(`Fly-style health checks: ${checks.length}, timed out: ${timedOut}, slowest answered: ${Math.round(Math.max(0, ...answered))}ms`);
  const openSlowest = Math.round(Math.max(percentile(viewers.openMs, 1), slowestPending));
  const lag95 = percentile(viewers.lagMs, 0.95);
  if (viewerCount > 0) {
    console.log(`Viewers: ${viewerCount} (+${viewers.stalled} stalled), ${viewers.opened.size} got in, ${viewers.priced.size} got prices, opened ${viewers.openMs.length} times (${Math.round(viewers.openBytes / 1024)} KB), ` +
      `median ${percentile(viewers.openMs, 0.5)}ms, slowest ${openSlowest}ms, failed ${viewers.failures}, ` +
      `price delay median ${percentile(viewers.lagMs, 0.5)}ms, 95% under ${lag95}ms, longest silence ${Math.round(quietest)}ms`);
  }
  const viewersBad = viewerCount > 0 &&
    (viewers.failures > 0 || viewers.opened.size < viewerCount || viewers.priced.size < viewerCount ||
      viewers.stalled < stalledCount || openSlowest > 5_000 || lag95 > 3_000 || quietest > 3_000);
  const bad = code !== 0 || timedOut > 0 || checks.length === 0 || viewersBad;
  console.log(bad ? "THROTTLED FAIL" : "THROTTLED PASS");
  process.exit(bad ? 1 : 0);
}

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith("http://127.0.0.1:")) return Promise.reject(new Error("load test blocks outside requests"));
  return realFetch(input, init);
};

const directory = await mkdtemp(join(tmpdir(), "ufc-load-"));
let failed = false;
let collector: Collector | undefined;
try {
  process.env.DB_PATH = join(directory, "load.db");
  runMigrations();
  const start = Date.now() - 86_400_000;
  await writeFile(
    join(directory, "market-freshness.jsonl"),
    Array.from({ length: freshness }, (_, index) =>
      `${JSON.stringify({ version: 1, source: "polymarket", fresh: true, changedAt: new Date(start + index * 1_000).toISOString() })}\n`,
    ).join(""),
  );

  // Rounds and price snapshots kept from past events, at December 2026's size.
  const past = new Date(start).toISOString();
  const state = await loadFixtureState();
  // One card leaves about 37 rounds and 114 price snapshots behind.
  const place = (index: number, perCard: number) => values.late && index < perCard
    ? { boutId: state.event.bouts[0]!.id, round: index + 1 }
    : { boutId: `past-${index}`, round: 1 };
  const pastSnapshot = (index: number, perCard: number) => ({
    source: "polymarket", ...place(index, perCard), boundaryType: "confirmed", takenAt: past, fresh: false,
    outcomes: ["Red Fighter", "Blue Fighter"].map((outcome) => ({
      marketType: "fight-winner", outcome, bid: 0.4, ask: 0.6, impliedProbability: 0.5,
      depth: { bids: Array(40).fill(0.4), asks: Array(40).fill(0.6) }, receivedAt: past, stale: true,
    })),
  });
  await writeFile(join(directory, "market-snapshots.jsonl"), Array.from({ length: 570 }, (_, index) =>
    `${JSON.stringify({ version: 1, snapshot: pastSnapshot(index, 114) })}\n`).join(""));
  await writeFile(join(directory, "unified-rounds.jsonl"), Array.from({ length: 190 }, (_, index) =>
    `${JSON.stringify({ version: 1, record: {
      ...place(index, 37), detectedEndedAt: past, endingSignal: "period_transition", provisional: false, finalizedAt: past,
      marketAtEnd: { polymarket: pastSnapshot(index, 37), kalshi: { ...pastSnapshot(index, 37), source: "kalshi" } },
      sherdog: {
        ...place(index, 37), commentary: "Red controlled the round. ".repeat(70), scorerCards: [],
        sourceUrl: "https://example.com/round", fetchedAt: past, parserVersion: "test", payloadHash: "hash",
      },
    } })}\n`).join(""));

  const subscriptions: MarketSubscription[] = Array.from({ length: marketCount }, (_, index) => ({
    source: "polymarket",
    boutId: `card-${Math.floor(index / 2) + 1}`,
    externalId: `token-${index}`,
    marketType: "fight-winner",
    outcome: index % 2 === 0 ? "red" : "blue",
  }));
  const priceOf = (index: number, sequence: number) => 0.1 + ((index * 7 + sequence) % 700) / 1000;
  const latest = new Map<number, number>();
  let sequence = 0;
  const book = (index: number) => {
    const bid = Number(priceOf(index, sequence++).toFixed(3));
    latest.set(index, bid);
    const levels = (from: number, step: number) =>
      Array.from({ length: 40 }, (_, level) => ({ price: String(Math.min(1, Math.max(0, from + step * level))), size: "10" }));
    return JSON.stringify({ event_type: "book", asset_id: `token-${index}`, timestamp: String(Date.now()), bids: levels(bid, -0.001), asks: levels(bid + 0.01, 0.001) });
  };
  let socket: FakeSocket | undefined;
  const transport = createPolymarketLiveTransport({ dataMode: "live" }, {
    // The collector creates the store after its transports are supplied.
    tickStore: {
      ingest: (tick) => collector!.tickStore.ingest(tick),
      markFresh: (source, at) => collector!.tickStore.markFresh(source, at),
      markStale: (source, at) => collector!.tickStore.markStale(source, at),
    },
    subscriptions,
    socketFactory: () => {
      const created = new FakeSocket(() => {
        for (let index = 0; index < marketCount; index += 1) created.emit(book(index));
      });
      socket = created;
      return created;
    },
    fetchImpl: async () => new Response("[]", { status: 503 }),
  });
  let polls = 0;
  collector = await createCollector({
    env: {
      DATA_MODE: "live",
      COLLECTOR_PORT: "0",
      PERSISTENCE_PATH: directory,
      ...Object.fromEntries(LIVE_REQUIRED_CREDENTIALS.map((name) => [name, `load-test-${name}`])),
    },
    storage: new JsonlStorage(directory),
    stateLoader: async () => state,
    market: { transports: [transport] },
    // A live fight with no mapped market: ESPN polls every second while every
    // market on the card stays subscribed, which is the worst case.
    lifecycle: {
      enabled: true,
      espnProvider: {
        fetchObservations: async (now) => {
          polls += 1;
          return state.event.bouts.map((bout, index) => ({
            boutId: bout.id,
            state: index === 0 ? "in" as const : "pre" as const,
            period: index === 0 ? 1 : 0,
            completed: false,
            ...(index === 0 ? { clockSeconds: Math.max(1, 300 - polls) } : {}),
            receivedAt: new Date(now).toISOString(),
          }));
        },
      },
    },
    preEventPoll: { enabled: false },
    sherdog: { fetcher: { fetchBout: async () => ({ status: 503, html: "", sourceUrl: "" }) } },
  });
  for (let index = 0; index < history; index += 1) {
    const market = index % marketCount;
    await collector.tickStore.ingest({
      source: "polymarket", boutId: subscriptions[market]!.boutId, marketType: "fight-winner",
      outcome: subscriptions[market]!.outcome, bid: 0.4, ask: 0.6,
      depth: { bids: Array(40).fill(0.4), asks: Array(40).fill(0.6) },
      sourceUpdatedAt: new Date(start).toISOString(), receivedAt: new Date(start).toISOString(), stale: false,
    });
  }
  const port = await collector.start();

  const received = new Map<string, number>();
  for (let client = 0; client < clientCount; client += 1) {
    get(`http://127.0.0.1:${port}/api/events`, (response) => {
      response.on("error", () => undefined);
      let text = "";
      response.setEncoding("utf8").on("data", (chunk: string) => {
        text += chunk;
        const frames = text.split("\n\n");
        text = frames.pop() ?? "";
        if (client !== 0) return;
        for (const frame of frames) {
          const data = frame.split("\n").find((line) => line.startsWith("data: "));
          if (data === undefined) continue;
          const parsed = JSON.parse(data.slice(6)) as { kind?: string; tick?: { boutId: string; outcome: string; bid: number } };
          if (parsed.kind === "market-tick" && parsed.tick) received.set(`${parsed.tick.boutId}/${parsed.tick.outcome}`, parsed.tick.bid);
        }
      });
    }).on("error", () => undefined);
  }
  await sleep(300);

  const healthMs: number[] = [];
  let probing = true;
  const probe = (async () => {
    while (probing) {
      const began = performance.now();
      const answered = await fetch(`http://127.0.0.1:${port}/api/health`)
        .then((response) => response.text()).then(() => true, () => false);
      healthMs.push(answered ? performance.now() - began : Infinity);
      await sleep(100);
    }
  })();

  console.log(`LOAD_START port=${port}`);
  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  const cpu = process.cpuUsage();
  const began = performance.now();
  let sent = 0;
  let fightStarted = false;
  let roundsEnded = 0;
  let narrowed = false;
  let active = marketCount;
  while (performance.now() - began < seconds * 1_000) {
    const progress = (performance.now() - began) / (seconds * 1_000);
    const detectedAt = new Date().toISOString();
    if (!fightStarted && progress > 0.3) {
      fightStarted = true;
      collector.eventBus.emit({ type: "FIGHT_STARTED", boutId: "card-1", detectedAt });
    }
    // The last round ends at 60% of the run, before the market list is cut.
    if (roundsEnded < roundCount && progress > 0.3 + (0.3 * (roundsEnded + 1)) / roundCount) {
      roundsEnded += 1;
      collector.eventBus.emit({ type: "ROUND_ENDED", boutId: "card-1", round: roundsEnded, detectedAt, confirmation: "period_transition" });
    }
    if (!narrowed && progress > 0.8) {
      // The stream is cut to half the card while messages are still queued.
      narrowed = true;
      active = Math.ceil(marketCount / 2);
      transport.setSubscriptions(subscriptions.slice(0, active));
    }
    const due = Math.floor(((performance.now() - began) / 1_000) * rate);
    while (sent < due) socket!.emit(book(sent++ % active));
    await sleep(10);
  }
  const inputMs = performance.now() - began;
  await transport.idle();
  // publish() resolves only after everything queued ahead of it.
  await collector.push.publish("update", { kind: "load-test-done" });
  // How far the live dashboard was behind when the flurry ended.
  const drainMs = performance.now() - began - inputMs;
  await collector.tickStore.idle();
  const saveMs = performance.now() - began - inputMs;
  const used = process.cpuUsage(cpu);
  console.log("LOAD_END");
  const cpuPerUpdateMs = (used.user + used.system) / 1_000 / sent;
  const heapMb = process.memoryUsage().heapUsed / 1_048_576;
  await sleep(1_500);
  probing = false;
  await probe;
  loop.disable();

  const activeKeys = new Set(subscriptions.slice(0, active).map(({ boutId, outcome }) => `${boutId}/${outcome}`));
  const stale = collector.tickStore.getLatest(undefined, "polymarket")
    .filter((entry) => activeKeys.has(`${entry.boutId}/${entry.outcome}`) && !entry.fresh).length;
  const saved = new Map<string, number>();
  await collector.close();
  collector = undefined;
  for (const line of (await readFile(join(directory, "market-ticks.jsonl"), "utf8")).trim().split("\n")) {
    const { tick } = JSON.parse(line) as { tick: { source: string; boutId: string; outcome: string; bid: number } };
    if (tick.source === "polymarket") saved.set(`${tick.boutId}/${tick.outcome}`, tick.bid);
  }
  let unsaved = 0;
  let unsent = 0;
  subscriptions.slice(0, active).forEach(({ boutId, outcome }, index) => {
    if (saved.get(`${boutId}/${outcome}`) !== latest.get(index)) unsaved += 1;
    if (received.get(`${boutId}/${outcome}`) !== latest.get(index)) unsent += 1;
  });
  const freshRows = (await readFile(join(directory, "market-freshness.jsonl"), "utf8")).trim().split("\n").length;
  healthMs.sort((left, right) => left - right);
  const healthMax = healthMs.at(-1) ?? Infinity;
  const result = {
    updates: sent,
    espnPolls: polls,
    drainSeconds: +(drainMs / 1_000).toFixed(2),
    savedAfterSeconds: +(saveMs / 1_000).toFixed(2),
    cpuPerUpdateMs: +cpuPerUpdateMs.toFixed(3),
    healthMedianMs: +(healthMs[Math.floor(healthMs.length / 2)] ?? 0).toFixed(1),
    healthMaxMs: +healthMax.toFixed(1),
    eventLoopMaxMs: +(loop.max / 1e6).toFixed(1),
    heapMb: +heapMb.toFixed(0),
    memoryMb: +(process.memoryUsage().rss / 1_048_576).toFixed(0),
    freshnessRowsAdded: freshRows - freshness,
    marketsStuckStale: stale,
    marketsNotSaved: unsaved,
    marketsNotSent: unsent,
  };
  console.log(JSON.stringify(result, null, 2));
  failed = stale > 0 || unsaved > 0 || unsent > 0 || healthMax > 5_000 || drainMs > 2_000 || saveMs > 30_000;
  console.log(failed ? "FAIL" : "PASS");
} finally {
  await collector?.close();
  closeDb();
  await rm(directory, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
