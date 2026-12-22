import { useEffect, useRef } from "react";
import { createPullTracker, PULL_THRESHOLD_PX } from "../lib/pullToRefresh.ts";

/** The gap kept open for the spinner while refreshing. */
const HOLD_PX = 56;
const SETTLE_MS = 200;
/** Long enough to read as a refresh when the data comes back at once. */
const MIN_SPIN_MS = 600;
/** Lets go of the screen when a source is slow; its data still arrives. */
const MAX_SPIN_MS = 10_000;

const wait = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Pulling `ref`'s scrollable element down past its top opens a gap with a
 * spinner in it. Letting go far enough down calls `onRefresh`, holds the gap
 * until that settles, then slides the same screen back up. The bounce at the
 * bottom is left alone. Both elements are styled directly, not through React
 * state, so a pull does not re-render the whole app on every frame.
 *
 * The screen is moved with `translate`, not `transform`, because useSwipeBack
 * owns this element's `transform` and clears it when any touch ends.
 *
 * `ready` must flip from false to true once the elements have mounted. A ref
 * object's identity never changes, so without it an effect that first ran
 * during the loading screen would never attach its listeners.
 */
export function usePullToRefresh(
  ref: React.RefObject<HTMLElement | null>,
  indicatorRef: React.RefObject<HTMLElement | null>,
  ready: boolean,
  onRefresh: () => Promise<unknown>,
): void {
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  useEffect(() => {
    const el = ref.current;
    const indicator = indicatorRef.current;
    if (!el || !indicator || !ready) return;

    const tracker = createPullTracker();
    let refreshing = false;
    let closed = false;
    let shiftedBy = 0;

    const showIndicator = (gap: number, state: string) => {
      indicator.style.setProperty("--pull", `${gap}px`);
      indicator.style.setProperty(
        "--pull-progress",
        String(Math.min(gap / PULL_THRESHOLD_PX, 1)),
      );
      indicator.dataset.state = state;
    };
    const moveScreen = (px: number, animate: boolean) => {
      el.style.setProperty("translate", px === 0 ? "none" : `0 ${px}px`);
      // Not a CSS transition: useSwipeBack writes `transition` on this element.
      if (animate) {
        el.animate(
          [{ translate: `0 ${shiftedBy}px` }, { translate: `0 ${px}px` }],
          { duration: SETTLE_MS, easing: "ease-out" },
        );
      }
      shiftedBy = px;
    };

    const settle = () => {
      if (shiftedBy !== 0) moveScreen(0, true);
      showIndicator(0, "idle");
    };

    const refresh = async () => {
      refreshing = true;
      moveScreen(HOLD_PX, true);
      showIndicator(HOLD_PX, "refreshing");
      await Promise.all([
        wait(MIN_SPIN_MS),
        Promise.race([
          onRefreshRef.current().catch(() => undefined),
          wait(MAX_SPIN_MS),
        ]),
      ]);
      refreshing = false;
      if (!closed) settle();
    };

    const handleTouchStart = (e: TouchEvent) => {
      const touch = e.touches[0];
      if (refreshing || !touch) return;
      tracker.start(
        { x: touch.clientX, y: touch.clientY },
        e.touches.length,
        el.scrollTop,
      );
    };
    const handleTouchMove = (e: TouchEvent) => {
      const touch = e.touches[0];
      if (refreshing || !touch) return;
      const { pull, block } = tracker.move(
        { x: touch.clientX, y: touch.clientY },
        e.touches.length,
        el.scrollTop,
      );
      if (block && e.cancelable) e.preventDefault();
      // A negative scrollTop is iOS already moving the screen by itself.
      const shift = el.scrollTop < 0 ? 0 : pull;
      if (shift !== shiftedBy) moveScreen(shift, false);
      showIndicator(
        pull,
        pull === 0 ? "idle" : pull >= PULL_THRESHOLD_PX ? "armed" : "pulling",
      );
    };
    const handleTouchEnd = () => {
      if (refreshing) return;
      if (tracker.end()) void refresh();
      else settle();
    };
    const handleTouchCancel = () => {
      if (refreshing) return;
      tracker.cancel();
      settle();
    };

    el.addEventListener("touchstart", handleTouchStart, { passive: true });
    el.addEventListener("touchmove", handleTouchMove, { passive: false });
    el.addEventListener("touchend", handleTouchEnd, { passive: true });
    el.addEventListener("touchcancel", handleTouchCancel, { passive: true });
    return () => {
      closed = true;
      moveScreen(0, false);
      showIndicator(0, "idle");
      el.removeEventListener("touchstart", handleTouchStart);
      el.removeEventListener("touchmove", handleTouchMove);
      el.removeEventListener("touchend", handleTouchEnd);
      el.removeEventListener("touchcancel", handleTouchCancel);
    };
  }, [ref, indicatorRef, ready]);
}
