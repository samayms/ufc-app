import { describe, expect, it } from "vitest";
import type { CollectorSnapshot } from "./collectorClient.ts";
import { assembleDashboard, keepCardWhileRefreshing } from "./useDashboard.ts";

describe("keepCardWhileRefreshing", () => {
  it("keeps the card on screen and only updates the connection", async () => {
    const data = await assembleDashboard();
    const loaded = {
      connection: "connected",
      dashboard: data,
      health: {},
    } as unknown as CollectorSnapshot;
    const next = keepCardWhileRefreshing(
      { status: "ready", data, stale: false, collector: loaded },
      { ...loaded, connection: "unavailable", dashboard: null },
    );
    expect(next.status).toBe("ready");
    expect(next.data).toBe(data);
    expect(next.collector?.dashboard).toBe(data);
    expect(next.collector?.connection).toBe("unavailable");
  });
});
