import { describe, expect, it } from "vitest";
import { createPullTracker, PULL_THRESHOLD_PX } from "./pullToRefresh.ts";

const at = (y: number, x = 200) => ({ x, y });

describe("createPullTracker", () => {
  it("refreshes after a long pull that starts at the top", () => {
    const tracker = createPullTracker();
    tracker.start(at(100), 1, 0);
    expect(tracker.move(at(100 + PULL_THRESHOLD_PX * 2), 1, 0)).toEqual({
      pull: PULL_THRESHOLD_PX,
      block: true,
    });
    expect(tracker.end()).toBe(true);
  });

  it("blocks the browser from the very first move of a pull", () => {
    const tracker = createPullTracker();
    tracker.start(at(100), 1, 0);
    expect(tracker.move(at(103), 1, 0).block).toBe(true);
  });

  it("does not refresh after a short pull, or one pushed back up", () => {
    const tracker = createPullTracker();
    tracker.start(at(100), 1, 0);
    tracker.move(at(160), 1, 0);
    expect(tracker.end()).toBe(false);

    tracker.start(at(100), 1, 0);
    tracker.move(at(300), 1, 0);
    expect(tracker.move(at(100), 1, 0).pull).toBe(0);
    expect(tracker.end()).toBe(false);
  });

  it("follows the iOS bounce when a scroll up from further down reaches the top", () => {
    const tracker = createPullTracker();
    tracker.start(at(100), 1, 240);
    expect(tracker.move(at(300), 1, 40)).toEqual({ pull: 0, block: false });
    tracker.move(at(350), 1, -10);
    expect(tracker.move(at(500), 1, -PULL_THRESHOLD_PX).pull).toBe(PULL_THRESHOLD_PX);
    expect(tracker.end()).toBe(true);
  });

  it("measures only the part of the drag past the top", () => {
    const tracker = createPullTracker();
    tracker.start(at(100), 1, 240);
    tracker.move(at(400), 1, 10);
    expect(tracker.move(at(420), 1, 0).pull).toBe(0);
    expect(tracker.end()).toBe(false);
  });

  it("leaves scrolling, sideways swipes and pinches alone", () => {
    const tracker = createPullTracker();
    tracker.start(at(300), 1, 0);
    expect(tracker.move(at(200), 1, 0)).toEqual({ pull: 0, block: false });

    tracker.start(at(100, 5), 1, 0);
    tracker.move(at(102, 40), 1, 0);
    expect(tracker.move(at(400, 60), 1, 0)).toEqual({ pull: 0, block: false });

    tracker.start(at(100), 1, 0);
    tracker.move(at(300), 2, 0);
    expect(tracker.end()).toBe(false);
  });

  it("does not refresh when iOS cancels the touch", () => {
    const tracker = createPullTracker();
    tracker.start(at(100), 1, 0);
    tracker.move(at(400), 1, 0);
    tracker.cancel();
    expect(tracker.end()).toBe(false);
  });
});
