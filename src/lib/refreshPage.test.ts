import { describe, expect, it, vi } from "vitest";
import { refreshPage } from "./refreshPage.ts";

describe("refreshPage", () => {
  it("records the screen, then reloads, once the server answers", async () => {
    const calls: string[] = [];
    const refreshed = await refreshPage({
      beforeReload: () => calls.push("save"),
      reload: () => calls.push("reload"),
      // Like the server, which only answers GET.
      fetchImpl: async (_url, init) =>
        new Response(null, { status: (init?.method ?? "GET") === "GET" ? 200 : 404 }),
    });
    expect(refreshed).toBe(true);
    expect(calls).toEqual(["save", "reload"]);
  });

  it.each([
    ["the phone is offline", () => Promise.reject(new TypeError("offline"))],
    ["the server is failing", async () => new Response(null, { status: 503 })],
  ])("keeps the current screen when %s", async (_name, fetchImpl) => {
    const beforeReload = vi.fn();
    const reload = vi.fn();
    expect(await refreshPage({ beforeReload, reload, fetchImpl })).toBe(false);
    expect(beforeReload).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });
});
