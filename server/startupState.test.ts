import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import fightcenter from "../src/fixtures/espnFightcenter.json" with { type: "json" };
import scoreboard from "../src/fixtures/espnScheduleScoreboard.json" with { type: "json" };
import { COLLECTOR_STATE_STREAM, loadFixtureState } from "./collector.ts";
import { LIVE_REQUIRED_CREDENTIALS } from "./config.ts";
import { EVENT_ROTATION_STORAGE_STREAM } from "./eventRotationSupervisor.ts";
import { loadStateOrSaved } from "./startupState.ts";
import { JsonlStorage, MemoryStorage } from "./storage.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const refused = () => Promise.reject(new Error("request failed with HTTP 403"));

describe("loadStateOrSaved", () => {
  it("uses the live state when the source answers", async () => {
    const live = await loadFixtureState();
    const result = await loadStateOrSaved({ load: async () => live, storage: new MemoryStorage() });
    expect(result).toEqual({ state: live, saved: false });
  });

  it("falls back to the newest saved card when the source refuses", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const storage = new MemoryStorage();
    const older = await loadFixtureState();
    older.event.id = "older";
    const newer = await loadFixtureState();
    await storage.append(COLLECTOR_STATE_STREAM, { version: 1, state: older });
    await storage.append(COLLECTOR_STATE_STREAM, { version: 1, state: newer });
    const result = await loadStateOrSaved({ load: refused, storage });
    expect(result.saved).toBe(true);
    expect(result.state.event.id).toBe(newer.event.id);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("HTTP 403"));
  });

  it("still fails when there is nothing saved to show", async () => {
    await expect(loadStateOrSaved({ load: refused, storage: new MemoryStorage() })).rejects.toThrow("HTTP 403");
  });
});

describe("startApp while ESPN refuses the server", () => {
  it.each([
    ["serves the saved card while the refusal lasts", Infinity],
    ["replaces the saved card once ESPN answers", 2],
  ])("%s", async (_name, refusals) => {
    const directory = await mkdtemp(join(tmpdir(), "ufc-refused-"));
    try {
      for (const name of LIVE_REQUIRED_CREDENTIALS) vi.stubEnv(name, `test-${name}`);
      vi.stubEnv("KALSHI_PRIVATE_KEY", "");
      vi.stubEnv("DATA_MODE", "live");
      vi.stubEnv("COLLECTOR_PORT", "0");
      vi.stubEnv("HOST", "127.0.0.1");
      vi.stubEnv("DB_PATH", join(directory, "ufc.db"));
      vi.stubEnv("PERSISTENCE_PATH", directory);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      // No outside request leaves this test; ESPN and every provider refuse.
      const realFetch = globalThis.fetch;
      let requests = 0;
      vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("http://127.0.0.1:")) return realFetch(input, init);
        requests += 1;
        if (requests > refusals && url.includes("fightcenter")) return Response.json(fightcenter["600059185"]);
        if (requests > refusals && url.includes("/ufc/scoreboard")) {
          // The fixture's own date has passed, and events that began over 24
          // hours ago are never picked as the next one.
          const date = new Date(Date.now() + 7 * 24 * 60 * 60_000).toISOString();
          return Response.json({
            ...scoreboard,
            events: scoreboard.events
              .filter(({ id }) => id === "600059185")
              .map((event) => ({ ...event, date })),
          });
        }
        return new Response("denied", { status: 403 });
      });
      vi.stubGlobal("WebSocket", class { constructor() { throw new Error("blocked in test"); } });

      const storage = new JsonlStorage(directory);
      const saved = await loadFixtureState();
      for (const bout of saved.event.bouts) bout.status = "final";
      await storage.append(COLLECTOR_STATE_STREAM, { version: 1, state: saved });
      await storage.append(EVENT_ROTATION_STORAGE_STREAM, {
        version: 1, eventId: saved.event.id, rotatedAt: "2026-12-20T00:00:00.000Z",
      });

      const { startApp } = await import("./main.ts");
      const app = await startApp();
      try {
        const base = log.mock.calls.flat().join(" ").match(/http:\/\/127\.0\.0\.1:\d+/g)?.at(-1);
        expect((await realFetch(`${base}/api/health`)).status).toBe(200);
        const bootstrap = await (await realFetch(`${base}/api/bootstrap`)).json() as { state: { event: { id: string } } };
        if (refusals === 2) {
          expect(bootstrap.state.event.id).toBe("600059185");
          expect(await storage.read(EVENT_ROTATION_STORAGE_STREAM)).toEqual([
            expect.objectContaining({ eventId: bootstrap.state.event.id }),
          ]);
          return;
        }
        expect(bootstrap.state.event.id).toBe(saved.event.id);
        // Nothing marks this event as already loaded, so the first successful
        // check replaces the saved card even when the event is the same.
        expect(await storage.read(EVENT_ROTATION_STORAGE_STREAM)).toEqual([]);
      } finally {
        await app.stop();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);
});
