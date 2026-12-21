/**
 * Production entry point: the one Node process Fly runs.
 *
 * Order matters:
 *   1. run migrations against the SQLite volume
 *   2. hydrate the collector from persisted state (createCollector already
 *      does this from the JSONL append log; SQLite-backed hydration slots
 *      in here as tables gain writers)
 *   3. start the HTTP API + SSE server (createCollector's own server)
 *   4. in live mode, supervise ESPN event changes and rebuild the collector
 *
 * The collector itself already runs in-process (see server/collector.ts) —
 * there is no second Node process to spawn.
 */

import { pathToFileURL } from "node:url";

import { createCollector } from "./collector.ts";
import { loadConfig } from "./config.ts";
import { closeDb, getDb } from "./db/client.ts";
import { runMigrations } from "./db/migrate.ts";
import { EventArchiver } from "./eventArchiver.ts";
import { persistDashboardState } from "./eventPersistence.ts";
import { reconcileEspnEventResults } from "./eventResultReconciler.ts";
import {
  EVENT_ROTATION_STORAGE_STREAM,
  EventRotationSupervisor,
} from "./eventRotationSupervisor.ts";
import { materializeKalshiPrivateKey } from "./kalshiKeyMaterializer.ts";
import { loadEspnEventState, loadLiveEventState } from "./liveEventState.ts";
import { PastEventWorker } from "./pastEventWorker.ts";
import { loadStateOrSaved } from "./startupState.ts";
import { JsonlStorage } from "./storage.ts";
import {
  createEspnScheduleSource,
  eventWithinReviewWindow,
} from "../src/sources/espnSchedule.ts";
import { nextUpcomingEventId } from "../src/lib/eventIdentity.ts";
import { readUpcomingOddsDocument } from "./upcomingOddsStore.ts";
import { StreamJanitor } from "./retention.ts";

export const EVENT_ROTATION_INTERVAL_MS = 15 * 60 * 1_000;

export async function startApp(): Promise<{
  stop: () => Promise<void>;
}> {
  materializeKalshiPrivateKey();
  const config = loadConfig(process.env);
  const storage = new JsonlStorage(config.persistencePath);
  const streamJanitor = new StreamJanitor({ storage });

  // Compact before restore so a legacy oversized stream cannot make startup
  // pay its full historical cost, then keep sweeping on wall-clock time even
  // after the final fight has ended and lifecycle events stop arriving.
  await streamJanitor.start();

  console.log("Running database migrations…");
  runMigrations();

  console.log("Starting collector (API + SSE + collector)…");
  const scheduleSource = createEspnScheduleSource();
  const nowMs = Date.now();
  const preferredEventIds: string[] = [];
  if (config.dataMode === "live") {
    const upcoming = await readUpcomingOddsDocument(config.persistencePath);
    preferredEventIds.push(
      ...(upcoming?.events ?? [])
        .filter((event) => {
          if (event.startsAt === undefined) return false;
          return eventWithinReviewWindow(event.startsAt, new Date(nowMs));
        })
        .sort(
          (left, right) =>
            Date.parse(right.startsAt ?? "") - Date.parse(left.startsAt ?? ""),
        )
        .map((event) => event.espnEventId),
    );
    const persistedEventId = (await storage.read<Record<string, unknown>>(
      EVENT_ROTATION_STORAGE_STREAM,
    )).flatMap((entry) =>
      typeof entry.eventId === "string" ? [entry.eventId] : []
    ).at(-1);
    if (persistedEventId !== undefined) preferredEventIds.push(persistedEventId);
  }
  // Bind every interface in production so Fly's proxy can reach the
  // Machine; local dev tooling still gets collector.ts's 127.0.0.1 default.
  let startedFromSavedCard = false;
  const collectorOptions = {
    host: process.env.HOST ?? "0.0.0.0",
    storage,
    ...(config.dataMode === "live"
      ? {
          stateLoader: async () => {
            const result = await loadStateOrSaved({
              load: () => loadLiveEventState({
                scheduleSource,
                preferredEventIds: [...new Set(preferredEventIds)],
              }),
              storage,
            });
            startedFromSavedCard = result.saved;
            return result.state;
          },
        }
      : {}),
  } as const;
  let collector = await createCollector(collectorOptions);
  const port = await collector.start();
  console.log(`UFC app listening on http://127.0.0.1:${port}`);

  const eventArchiver = new EventArchiver({ db: getDb() });
  // Repair a missed prior rotation on startup without ever freezing the card
  // this collector is serving or any later scheduled card.
  await eventArchiver.sweepOnce({
    excludeEventId: collector.getBootstrap().state?.event.id,
    supersededBefore: collector.getBootstrap().state?.event.startsAt,
    immediate: true,
  });
  eventArchiver.start();

  // A saved card may be out of date, so do not treat its event as loaded: the
  // first successful ESPN check then replaces it, even with the same event.
  let activeEventId = startedFromSavedCard
    ? undefined
    : collector.getBootstrap().state?.event.id;
  if (startedFromSavedCard) {
    await storage.replace(EVENT_ROTATION_STORAGE_STREAM, []);
  }
  const rotation =
    config.dataMode === "live"
      ? new EventRotationSupervisor({
          storage,
          ...(activeEventId === undefined
            ? {}
            : { initialEventId: activeEventId }),
          intervalMs: EVENT_ROTATION_INTERVAL_MS,
          resolveEventId: async () => {
            const activeStartsAt = collector.getBootstrap().state?.event.startsAt;
            if (activeEventId !== undefined && activeStartsAt !== undefined) {
              if (eventWithinReviewWindow(activeStartsAt, new Date())) {
                return activeEventId;
              }
            }
            return nextUpcomingEventId(
              await scheduleSource.listUpcomingEvents(),
            );
          },
          rotate: async (eventId) => {
            if (eventId === activeEventId) return;
            console.log(`ESPN event changed to ${eventId}; rotating collector…`);
            const nextState = await loadLiveEventState({});
            if (nextState.event.id !== eventId) {
              throw new Error(
                `ESPN event changed during rotation (${eventId} -> ${nextState.event.id})`,
              );
            }
            const nextCollector = await createCollector({
              ...collectorOptions,
              stateLoader: async () => nextState,
            });
            // ESPN can settle the outgoing card only after it has stopped
            // being the schedule's current event. Capture that authoritative
            // fightcenter card before the archival sweep makes the old rows
            // immutable. A failed refresh is safe: the archiver's result
            // completeness check leaves the card writable for the next pass.
            if (activeEventId !== undefined) {
              try {
                const outgoingState = await loadEspnEventState(activeEventId, {
                  scheduleSource,
                });
                if (outgoingState !== undefined) {
                  await persistDashboardState(getDb(), outgoingState);
                  const repaired = reconcileEspnEventResults(
                    getDb(),
                    outgoingState,
                  );
                  if (repaired.updatedBoutIds.length > 0) {
                    console.log(
                      `Reconciled ESPN results for ${activeEventId}: ${repaired.updatedBoutIds.join(", ")}`,
                    );
                  }
                }
              } catch (error) {
                console.warn(
                  `Unable to refresh outgoing ESPN event ${activeEventId} before archive: ${String(error)}`,
                );
              }
            }
            // The outgoing card is now superseded by a verified new ESPN
            // event. Archive it even if its last persisted bout labels went
            // stale before ESPN moved on.
            await eventArchiver.sweepOnce({
              excludeEventId: eventId,
              supersededBefore: nextState.event.startsAt,
              immediate: true,
            });
            await collector.close();
            try {
              const nextPort = await nextCollector.start();
              collector = nextCollector;
              activeEventId = eventId;
              console.log(
                `Collector rotated to ${eventId} on http://127.0.0.1:${nextPort}`,
              );
            } catch (error) {
              await nextCollector.close().catch(() => undefined);
              throw error;
            }
          },
          onError: (error) => {
            console.error(
              "Event rotation check failed:",
              error instanceof Error ? error.message : error,
            );
          },
        })
      : undefined;
  await rotation?.start();

  const pastEvents = config.dataMode === "live"
    ? new PastEventWorker({
        db: getDb(),
        scheduleSource,
        directory: config.persistencePath,
        currentEvent: () => collector.getBootstrap().state?.event,
      })
    : undefined;
  pastEvents?.start();

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    eventArchiver.stop();
    await pastEvents?.stop();
    await streamJanitor.stop();
    await rotation?.close();
    await collector.close();
    closeDb();
  };

  return { stop };
}

async function main(): Promise<void> {
  const app = await startApp();

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down…`);
    app
      .stop()
      .then(() => {
        console.log("Shutdown complete.");
        process.exit(0);
      })
      .catch((error: unknown) => {
        console.error("Error during shutdown:", error);
        process.exit(1);
      });
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  main().catch((error: unknown) => {
    console.error(
      error instanceof Error ? error.message : "App failed to start",
    );
    process.exitCode = 1;
  });
}
