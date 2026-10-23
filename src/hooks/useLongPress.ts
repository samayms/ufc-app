import { useRef } from "react";

const LONG_PRESS_MS = 450;
/** A finger that drifts more than this many px before the timer fires reads
 *  as a scroll, not a hold — cancel instead of arming the popover. */
const MOVE_CANCEL_PX = 10;

export interface LongPressPoint {
  x: number;
  y: number;
}

export interface LongPressHandlers {
  onPointerDown: (event: React.PointerEvent) => void;
  onPointerMove: (event: React.PointerEvent) => void;
  onPointerUp: (event: React.PointerEvent) => void;
  onPointerCancel: (event: React.PointerEvent) => void;
  onContextMenu: (event: React.MouseEvent) => void;
  onClick: (event: React.MouseEvent) => void;
}

/**
 * Layers a long-press gesture onto an element that already has a normal tap
 * action. Holding past `LONG_PRESS_MS` without drifting fires `onLongPress`
 * and swallows the click that follows on release, so the tap handler never
 * also runs for the same gesture. A plain, quick tap runs `onClick` as
 * usual. Passing `onLongPress` as `undefined` makes this a pass-through —
 * no timers, just the click.
 */
export function useLongPress(
  onLongPress: ((point: LongPressPoint) => void) | undefined,
  onClick: () => void,
): LongPressHandlers {
  const timerRef = useRef<number | undefined>(undefined);
  const startRef = useRef<LongPressPoint | null>(null);
  const firedRef = useRef(false);

  const clearTimer = () => {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
  };

  const onPointerDown = (event: React.PointerEvent) => {
    if (!onLongPress) return;
    startRef.current = { x: event.clientX, y: event.clientY };
    firedRef.current = false;
    clearTimer();
    timerRef.current = window.setTimeout(() => {
      firedRef.current = true;
      const point = startRef.current;
      if (point) onLongPress(point);
    }, LONG_PRESS_MS);
  };

  const onPointerMove = (event: React.PointerEvent) => {
    const start = startRef.current;
    if (!start || firedRef.current) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (Math.hypot(dx, dy) > MOVE_CANCEL_PX) clearTimer();
  };

  const onPointerUp = () => clearTimer();
  const onPointerCancel = () => clearTimer();

  const onContextMenu = (event: React.MouseEvent) => {
    // iOS/Android's own "copy" callout would otherwise fight the gesture.
    if (onLongPress) event.preventDefault();
  };

  const onClickHandler = (event: React.MouseEvent) => {
    if (firedRef.current) {
      event.preventDefault();
      event.stopPropagation();
      firedRef.current = false;
      return;
    }
    onClick();
  };

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onContextMenu,
    onClick: onClickHandler,
  };
}
