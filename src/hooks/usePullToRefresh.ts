import { useEffect, useRef } from "react";
import { createPullTracker, PULL_THRESHOLD_PX } from "../lib/pullToRefresh.ts";

/**
 * Pulling `ref`'s scrollable element down past its top and letting go calls
 * `onRefresh`, which resolves false when it could not refresh; the icon then
 * goes away and pulling works again. The bounce at the bottom is left alone. `indicatorRef` names
 * the icon that follows the pull; it is styled directly, not through React
 * state, so a pull does not re-render the whole app on every frame.
 *
 * `ready` must flip from false to true once the elements have mounted. A ref
 * object's identity never changes, so without it an effect that first ran
 * during the loading screen would never attach its listeners.
 */
export function usePullToRefresh(
  ref: React.RefObject<HTMLElement | null>,
  indicatorRef: React.RefObject<HTMLElement | null>,
  ready: boolean,
  onRefresh: () => Promise<boolean>,
): void {
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  useEffect(() => {
    const el = ref.current;
    const indicator = indicatorRef.current;
    if (!el || !indicator || !ready) return;

    const tracker = createPullTracker();
    let refreshing = false;

    const show = (pull: number) => {
      indicator.style.setProperty("--pull", `${pull}px`);
      indicator.style.setProperty("--pull-progress", String(Math.min(pull / PULL_THRESHOLD_PX, 1)));
      indicator.dataset.state = pull === 0
        ? "idle"
        : pull >= PULL_THRESHOLD_PX
          ? "armed"
          : "pulling";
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
      show(pull);
    };
    const handleTouchEnd = () => {
      if (refreshing) return;
      if (!tracker.end()) {
        show(0);
        return;
      }
      refreshing = true;
      show(PULL_THRESHOLD_PX);
      indicator.dataset.state = "refreshing";
      void onRefreshRef.current().catch(() => false).then((refreshed) => {
        if (refreshed) return;
        refreshing = false;
        show(0);
      });
    };
    const handleTouchCancel = () => {
      if (refreshing) return;
      tracker.cancel();
      show(0);
    };

    el.addEventListener("touchstart", handleTouchStart, { passive: true });
    el.addEventListener("touchmove", handleTouchMove, { passive: false });
    el.addEventListener("touchend", handleTouchEnd, { passive: true });
    el.addEventListener("touchcancel", handleTouchCancel, { passive: true });
    return () => {
      el.removeEventListener("touchstart", handleTouchStart);
      el.removeEventListener("touchmove", handleTouchMove);
      el.removeEventListener("touchend", handleTouchEnd);
      el.removeEventListener("touchcancel", handleTouchCancel);
    };
  }, [ref, indicatorRef, ready]);
}
