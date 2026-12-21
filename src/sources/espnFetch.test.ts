import { describe, expect, it, vi } from "vitest";

import scoreboard from "../fixtures/espnScheduleScoreboard.json" with { type: "json" };
import { createLiveEspnLifecycleFetcher } from "./espn.ts";
import { withEspnHostFallback } from "./espnFetch.ts";
import { createEspnScheduleSource } from "./espnSchedule.ts";

const PRIMARY = "https://site.api.espn.com/apis/site/v2/sports/mma/ufc/scoreboard?limit=1";

/** The first host refuses; the second answers with `body`. */
function refusingFetch(body: unknown = {}) {
  return vi.fn(async (input: string | URL | Request) =>
    new URL(String(input)).hostname === "site.api.espn.com"
      ? new Response("Access Denied", { status: 403 })
      : Response.json(body));
}
const hosts = (mock: ReturnType<typeof refusingFetch>) =>
  mock.mock.calls.map(([url]) => new URL(String(url)).hostname.split(".")[1]);

describe("withEspnHostFallback", () => {
  it("asks the second host after a refusal and stays there for an hour", async () => {
    let time = 0;
    const mock = refusingFetch();
    const get = withEspnHostFallback(mock as typeof fetch, () => time);
    expect((await get(PRIMARY)).status).toBe(200);
    await get(PRIMARY);
    expect(hosts(mock)).toEqual(["api", "web", "web"]);
    expect(String(mock.mock.calls[1]![0])).toBe(PRIMARY.replace("site.api", "site.web.api"));
    time = 59 * 60_000;
    await get(PRIMARY);
    mock.mockClear();
    time = 60 * 60_000;
    await get(PRIMARY);
    expect(hosts(mock)).toEqual(["api", "web"]);
  });

  it("leaves normal answers, other errors and other hosts alone", async () => {
    for (const [url, status] of [[PRIMARY, 200], [PRIMARY, 500], ["https://example.com/a", 403]] as const) {
      const mock = vi.fn(async () => new Response("", { status }));
      expect((await withEspnHostFallback(mock as typeof fetch)(url)).status).toBe(status);
      expect(mock).toHaveBeenCalledTimes(1);
    }
  });

  it("reports the refusal when both hosts refuse", async () => {
    const mock = vi.fn(async () => new Response("", { status: 403 }));
    const get = withEspnHostFallback(mock as typeof fetch);
    expect((await get(PRIMARY)).status).toBe(403);
    await get(PRIMARY);
    expect(mock).toHaveBeenCalledTimes(4);
  });
});

describe("ESPN sources while the first host refuses", () => {
  it("still loads the schedule", async () => {
    const source = createEspnScheduleSource({ fetchImpl: refusingFetch(scoreboard) as typeof fetch });
    expect((await source.listUpcomingEvents()).length).toBeGreaterThan(0);
  });

  it("still polls live fights, asking the refusing host only once", async () => {
    const mock = refusingFetch(scoreboard);
    const fetcher = createLiveEspnLifecycleFetcher({ mode: "live" } as never, mock as typeof fetch);
    const eventId = scoreboard.events[0]!.id;
    await fetcher.fetchLifecycle(eventId).catch((error: Error) => {
      expect(error.message).not.toContain("403");
    });
    await fetcher.fetchLifecycle(eventId).catch(() => undefined);
    expect(hosts(mock).filter((host) => host === "api")).toHaveLength(1);
    expect(hosts(mock)).toContain("web");
  });
});
