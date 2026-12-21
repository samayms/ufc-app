import type {
  IncomingMessage,
  ServerResponse,
} from "node:http";
import { readStorageRecords, type Storage } from "./storage.ts";
import { isRecord } from "../src/lib/isRecord.ts";

export const DEFAULT_SSE_PATH = "/api/events";
export const DEFAULT_SSE_STORAGE_STREAM = "sse-events";
export const DEFAULT_SSE_BUFFER_SIZE = 256;
export const DEFAULT_HEARTBEAT_MS = 15_000;
/** UI flush cadence: client writes are coalesced to fire at most this often. */
export const DEFAULT_FLUSH_MS = 500;
/**
 * A client with this much unsent data has stopped reading (a sleeping phone,
 * a dropped network). It is disconnected so the backlog cannot exhaust memory;
 * the browser reconnects and gets a fresh bootstrap.
 */
export const MAX_CLIENT_BACKLOG_BYTES = 8 * 1024 * 1024;
/** Bound replay history without rewriting the stream on every event. */
const SSE_EVENT_COMPACTION_INTERVAL = 100;

export interface SsePushTimer {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface PersistedSseEvent {
  version: 1;
  id: number;
  event: string;
  data: unknown;
  createdAt: string;
}

export interface SsePushOptions {
  storage: Storage;
  getBootstrap: () => unknown;
  /**
   * Live mode sets this false: past events are neither replayed at startup nor
   * written to disk, since nothing would read them back.
   */
  restoreHistory?: boolean;
  secrets?: readonly string[];
  path?: string;
  storageStream?: string;
  bufferSize?: number;
  heartbeatMs?: number;
  /**
   * Coalescing window for client writes: publishes arriving within this
   * window are batched into a single socket write per client. `0` disables
   * batching and writes synchronously (used by tests asserting immediate
   * delivery).
   */
  flushIntervalMs?: number;
  timer?: SsePushTimer;
  now?: () => string;
}

const SENSITIVE_KEY =
  /^(?:authorization|auth(?:entication)?(?:[-_]?(?:details?|headers?))?|credentials?|api[-_]?keys?|bearer(?:[-_]?token)?|tokens?|private[-_]?keys?|signatures?)$/i;

function sanitizeString(value: string, secrets: readonly string[]): string {
  let sanitized = value;

  for (const secret of secrets) {
    if (secret.length > 0) {
      sanitized = sanitized.split(secret).join("[REDACTED]");
    }
  }

  return sanitized;
}

export function sanitizeClientPayload(
  value: unknown,
  secrets: readonly string[] = [],
): unknown {
  if (typeof value === "string") {
    return sanitizeString(value, secrets);
  }

  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeClientPayload(entry, secrets));
  }

  if (!isRecord(value)) {
    return value;
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!SENSITIVE_KEY.test(key)) {
      sanitized[key] = sanitizeClientPayload(entry, secrets);
    }
  }

  return sanitized;
}

function isPersistedSseEvent(value: unknown): value is PersistedSseEvent {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.id === "number" &&
    Number.isSafeInteger(value.id) &&
    value.id > 0 &&
    typeof value.event === "string" &&
    value.event.length > 0 &&
    typeof value.createdAt === "string" &&
    "data" in value
  );
}

interface RestoredSseEvents {
  records: PersistedSseEvent[];
  lastEventId: number;
}

async function readLatestSseEvents(
  storage: Storage,
  storageStream: string,
  bufferSize: number,
): Promise<RestoredSseEvents> {
  const unique = new Map<number, PersistedSseEvent>();
  let lastEventId = 0;
  await readStorageRecords(storage, storageStream, (record) => {
    if (!isPersistedSseEvent(record)) return;
    unique.set(record.id, record);
    if (unique.size > bufferSize) {
      // IDs increase monotonically, so Map insertion order makes eviction
      // O(1) instead of sorting every retained ID for every historical row.
      const oldest = unique.keys().next().value as number | undefined;
      if (oldest !== undefined) unique.delete(oldest);
    }
    lastEventId = Math.max(lastEventId, record.id);
  });
  return {
    records: [...unique.values()].sort((left, right) => left.id - right.id),
    lastEventId,
  };
}

export async function compactSseEventStream(
  storage: Storage,
  bufferSize: number,
  storageStream = DEFAULT_SSE_STORAGE_STREAM,
): Promise<RestoredSseEvents> {
  const restored = await readLatestSseEvents(
    storage,
    storageStream,
    bufferSize,
  );
  await storage.replace(storageStream, restored.records);
  return restored;
}

function formatEvent(event: {
  id: number;
  event: string;
  data: unknown;
}): string {
  return [
    `id: ${event.id}`,
    `event: ${event.event}`,
    `data: ${JSON.stringify(event.data)}`,
    "",
    "",
  ].join("\n");
}

const DEFAULT_TIMER: SsePushTimer = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) =>
    clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function parseLastEventId(request: IncomingMessage): number | undefined {
  const raw = request.headers["last-event-id"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || value.trim() === "") return undefined;

  const id = Number(value);
  return Number.isSafeInteger(id) && id >= 0 ? id : undefined;
}

/**
 * The live markets can emit many identical outcome updates during a socket
 * rebuild.  They are independently persisted for audit/replay, but a browser
 * only needs the newest value for each outcome in one outbound flush window.
 */
function marketTickKey(data: unknown): string | undefined {
  if (!isRecord(data) || data.kind !== "market-tick" || !isRecord(data.tick)) {
    return undefined;
  }
  const tick = data.tick;
  if (
    typeof tick.source !== "string" ||
    typeof tick.boutId !== "string" ||
    typeof tick.marketType !== "string" ||
    typeof tick.outcome !== "string" ||
    (tick.bookmaker !== undefined && typeof tick.bookmaker !== "string")
  ) {
    return undefined;
  }
  return JSON.stringify([
    tick.source,
    tick.boutId,
    tick.bookmaker ?? null,
    tick.marketType,
    tick.outcome,
  ]);
}

/**
 * A quote-only delta must not erase volume/depth/status supplied by an
 * earlier tick in the same flush. This mirrors the client/store's
 * last-defined-field behavior while retaining the newest timestamp and price.
 */
function mergePendingMarketTick(
  previous: PersistedSseEvent,
  next: PersistedSseEvent,
): PersistedSseEvent {
  if (!isRecord(previous.data) || !isRecord(previous.data.tick) ||
    !isRecord(next.data) || !isRecord(next.data.tick)) {
    return next;
  }
  const definedNextTick = Object.fromEntries(
    Object.entries(next.data.tick).filter(([, value]) => value !== undefined),
  );
  return {
    ...next,
    data: {
      ...previous.data,
      ...next.data,
      tick: { ...previous.data.tick, ...definedNextTick },
    },
  };
}

export class SsePush {
  private readonly storage: Storage;

  private readonly getBootstrap: () => unknown;

  private readonly secrets: readonly string[];

  private readonly path: string;

  private readonly storageStream: string;

  private readonly bufferSize: number;

  private readonly now: () => string;

  private readonly flushIntervalMs: number;

  private readonly timer: SsePushTimer;

  private readonly restoreHistory: boolean;

  private readonly clients = new Set<ServerResponse>();

  private buffer: PersistedSseEvent[] = [];

  private lastEventId = 0;

  private restorePromise: Promise<void> | undefined;

  private publishQueue: Promise<void> = Promise.resolve();

  private appendsSinceCompaction = 0;

  private readonly heartbeat: ReturnType<typeof setInterval>;

  /** Non-market events retain their complete sequence within the flush. */
  private pendingOutbound: PersistedSseEvent[] = [];

  /** Latest pending tick per stable source/bout/book/outcome slot. */
  private readonly pendingMarketTicks = new Map<string, PersistedSseEvent>();

  private flushHandle: unknown;

  constructor(options: SsePushOptions) {
    const bufferSize = options.bufferSize ?? DEFAULT_SSE_BUFFER_SIZE;
    const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    const flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_MS;

    if (!Number.isSafeInteger(bufferSize) || bufferSize < 1) {
      throw new TypeError("bufferSize must be a positive integer");
    }
    if (!Number.isFinite(heartbeatMs) || heartbeatMs < 1) {
      throw new TypeError("heartbeatMs must be a positive number");
    }
    if (!Number.isFinite(flushIntervalMs) || flushIntervalMs < 0) {
      throw new TypeError("flushIntervalMs must be a non-negative number");
    }

    this.storage = options.storage;
    this.getBootstrap = options.getBootstrap;
    this.secrets = [...(options.secrets ?? [])].filter(Boolean);
    this.path = options.path ?? DEFAULT_SSE_PATH;
    this.storageStream =
      options.storageStream ?? DEFAULT_SSE_STORAGE_STREAM;
    this.bufferSize = bufferSize;
    this.now = options.now ?? (() => new Date().toISOString());
    this.flushIntervalMs = flushIntervalMs;
    this.timer = options.timer ?? DEFAULT_TIMER;
    this.restoreHistory = options.restoreHistory ?? true;
    this.heartbeat = setInterval(() => {
      const comment = `: heartbeat ${this.now()}\n\n`;
      for (const client of this.clients) {
        this.writeToClient(client, comment);
      }
    }, heartbeatMs);
    (
      this.heartbeat as unknown as { unref?: () => void }
    ).unref?.();
  }

  async restore(): Promise<void> {
    if (!this.restoreHistory) return;
    this.restorePromise ??= this.restoreFromStorage();
    await this.restorePromise;
  }

  async handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<boolean> {
    const url = new URL(request.url ?? "/", "http://collector.local");
    if (request.method !== "GET" || url.pathname !== this.path) {
      return false;
    }

    await this.restore();
    // Pending broadcasts can have lower IDs than the current bootstrap after
    // a busy interval. Flush them to already-connected clients first so a new
    // browser never receives bootstrap ID N followed by delayed IDs below N.
    this.flushOutbound();
    response.writeHead(200, {
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "Content-Type": "text/event-stream; charset=utf-8",
      "X-Accel-Buffering": "no",
    });
    response.flushHeaders();

    const requestedId = parseLastEventId(request);
    const oldestId = this.buffer[0]?.id;
    const canResume =
      requestedId !== undefined &&
      requestedId <= this.lastEventId &&
      (oldestId === undefined
        ? requestedId === this.lastEventId
        : requestedId >= oldestId - 1);

    if (canResume && requestedId !== undefined) {
      for (const event of this.buffer) {
        if (event.id > requestedId) {
          response.write(formatEvent(this.forClient(event)));
        }
      }
    } else {
      response.write(
        formatEvent({
          id: this.lastEventId,
          event: "bootstrap",
          data: sanitizeClientPayload(
            this.getBootstrap(),
            this.secrets,
          ),
        }),
      );
    }

    this.clients.add(response);
    const remove = (): void => {
      this.clients.delete(response);
    };
    request.on("close", remove);
    response.on("close", remove);
    return true;
  }

  publish(event: string, data: unknown): Promise<PersistedSseEvent> {
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(event)) {
      return Promise.reject(
        new TypeError(
          "event must contain only letters, numbers, underscores, or hyphens",
        ),
      );
    }

    let published: PersistedSseEvent | undefined;
    const operation = this.publishQueue.then(async () => {
      await this.restore();
      published = {
        version: 1,
        id: this.lastEventId + 1,
        event,
        data: sanitizeClientPayload(data, this.secrets),
        createdAt: this.now(),
      };
      if (this.restoreHistory) {
        await this.storage.append(this.storageStream, published);
        this.appendsSinceCompaction += 1;
      }
      this.lastEventId = published.id;
      this.buffer.push(published);
      this.trimBuffer();
      if (
        this.appendsSinceCompaction >= SSE_EVENT_COMPACTION_INTERVAL
      ) {
        await compactSseEventStream(
          this.storage,
          this.bufferSize,
          this.storageStream,
        );
        this.appendsSinceCompaction = 0;
      }

      this.enqueueOutbound(this.forClient(published));
    });

    // Appends and rewrites run inside one queue so compaction cannot race a
    // newer publish and accidentally discard its durable event.
    this.publishQueue = operation.then(
      () => undefined,
      () => undefined,
    );

    return operation.then(() => {
      if (published === undefined) {
        throw new Error("SSE event was not published");
      }
      return { ...published };
    });
  }

  getClientCount(): number {
    return this.clients.size;
  }

  getLastEventId(): number {
    return this.lastEventId;
  }

  async close(): Promise<void> {
    clearInterval(this.heartbeat);
    await this.publishQueue;
    if (this.flushHandle !== undefined) {
      this.timer.clearTimeout(this.flushHandle);
      this.flushHandle = undefined;
    }
    this.flushOutbound();
    for (const client of this.clients) {
      client.end();
    }
    this.clients.clear();
  }

  /**
   * Batches client writes so a burst of publishes within `flushIntervalMs`
   * costs one socket write per client instead of one per event. The append
   * to storage and the buffer above still happen synchronously per publish,
   * so replay/resume behavior is unaffected — only the live write is
   * coalesced. `flushIntervalMs: 0` opts out and writes immediately.
   */
  private enqueueOutbound(event: PersistedSseEvent): void {
    if (this.flushIntervalMs === 0) {
      const formatted = formatEvent(event);
      for (const client of this.clients) this.writeToClient(client, formatted);
      return;
    }
    const key = marketTickKey(event.data);
    if (key === undefined) {
      this.pendingOutbound.push(event);
    } else {
      const previous = this.pendingMarketTicks.get(key);
      this.pendingMarketTicks.set(
        key,
        previous === undefined ? event : mergePendingMarketTick(previous, event),
      );
    }
    if (this.flushHandle !== undefined) return;
    this.flushHandle = this.timer.setTimeout(() => {
      this.flushHandle = undefined;
      this.flushOutbound();
    }, this.flushIntervalMs);
  }

  private flushOutbound(): void {
    if (
      this.pendingOutbound.length === 0 &&
      this.pendingMarketTicks.size === 0
    ) {
      return;
    }
    const outbound = [...this.pendingOutbound, ...this.pendingMarketTicks.values()]
      .sort((left, right) => left.id - right.id)
      .map((event) => formatEvent(event))
      .join("");
    this.pendingOutbound = [];
    this.pendingMarketTicks.clear();
    for (const client of this.clients) {
      this.writeToClient(client, outbound);
    }
  }

  private writeToClient(client: ServerResponse, text: string): void {
    if (client.writableLength > MAX_CLIENT_BACKLOG_BYTES) {
      this.clients.delete(client);
      client.destroy();
      return;
    }
    client.write(text);
  }

  private async restoreFromStorage(): Promise<void> {
    const restored = await compactSseEventStream(
      this.storage,
      this.bufferSize,
      this.storageStream,
    );
    this.lastEventId = Math.max(this.lastEventId, restored.lastEventId);
    this.buffer = restored.records;
  }

  private trimBuffer(): void {
    if (this.buffer.length > this.bufferSize) {
      this.buffer.splice(0, this.buffer.length - this.bufferSize);
    }
  }

  private forClient(event: PersistedSseEvent): PersistedSseEvent {
    return {
      ...event,
      event: sanitizeString(event.event, this.secrets),
      data: sanitizeClientPayload(event.data, this.secrets),
    };
  }
}
