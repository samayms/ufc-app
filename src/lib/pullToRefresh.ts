import { isHorizontalDragCommit, type SwipePoint } from "./swipeGesture.ts";

/** How far the pull must reach, in px on screen, for letting go to refresh. */
export const PULL_THRESHOLD_PX = 64;
const MAX_PULL_PX = 88;
/** The pull moves half as far as the finger, like iOS's own bounce. */
const DRAG_RATIO = 0.5;

export interface PullMove {
  /** How far the page is pulled past its top, in px. 0 = not pulling. */
  pull: number;
  /** Whether this drag starts at the top, so the browser must not also act. */
  block: boolean;
}

const NOT_PULLING: PullMove = { pull: 0, block: false };

export interface PullTracker {
  start(point: SwipePoint, touches: number, scrollTop: number): void;
  move(point: SwipePoint, touches: number, scrollTop: number): PullMove;
  /** Ends the gesture; true when it went far enough to refresh. */
  end(): boolean;
  cancel(): void;
}

/**
 * Follows one touch and works out how far it pulls past the top. Two cases:
 *
 * - The drag starts at the top. Nothing has scrolled yet, so the browser can
 *   still be stopped and the pull is measured from the finger.
 * - The drag scrolls up from further down and reaches the top. iOS owns that
 *   scroll and cannot be stopped, but it reports its bounce as a negative
 *   scrollTop, so that is the pull.
 *
 * A quick flick to the top is not a pull: the finger has already left.
 */
export function createPullTracker(): PullTracker {
  let start: SwipePoint | null = null;
  let topY: number | null = null;
  let pull = 0;

  const cancel = () => {
    start = null;
    topY = null;
    pull = 0;
  };

  return {
    start(point, touches, scrollTop) {
      cancel();
      if (touches !== 1) return;
      start = point;
      // Measured from the touch itself: the very first move has to be blocked
      // or iOS takes the scroll over.
      if (scrollTop <= 0) topY = point.y;
    },
    move(point, touches, scrollTop) {
      if (start === null) return NOT_PULLING;
      if (
        touches !== 1 ||
        (pull === 0 &&
          isHorizontalDragCommit(point.x - start.x, point.y - start.y))
      ) {
        // A pinch or a sideways swipe stays one until the finger lifts.
        cancel();
        return NOT_PULLING;
      }
      if (scrollTop > 0) {
        topY = null;
        pull = 0;
        return NOT_PULLING;
      }
      topY ??= point.y;
      const dragged = point.y - topY;
      pull = scrollTop < 0
        ? Math.min(-scrollTop, MAX_PULL_PX)
        : Math.min(Math.max(dragged * DRAG_RATIO, 0), MAX_PULL_PX);
      return { pull, block: dragged > 0 };
    },
    end() {
      const refresh = pull >= PULL_THRESHOLD_PX;
      cancel();
      return refresh;
    },
    cancel,
  };
}
