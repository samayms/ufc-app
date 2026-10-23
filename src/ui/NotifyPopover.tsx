import { useEffect, useRef } from "react";
import { Bell, BellOff } from "lucide-react";
import type { ArmResult } from "../lib/push.ts";
import "./notifyPopover.css";

const FAILURE_MESSAGE: Record<
  Exclude<ArmResult, { ok: true }>["reason"],
  string
> = {
  unsupported: "Notifications aren't supported in this browser.",
  "needs-install": "Add this app to your Home Screen first to get notified.",
  "permission-denied": "Notifications are blocked for this app.",
  unavailable: "Notifications aren't set up on the server yet.",
};

export interface NotifyPopoverProps {
  anchor: { x: number; y: number };
  armed: boolean;
  pending: boolean;
  error?: Exclude<ArmResult, { ok: true }>["reason"];
  onToggle: () => void;
  onDismiss: () => void;
}

/**
 * The single-action menu a long-press on a fight row opens: "Notify me" /
 * "Remove notification", anchored right where the thumb was. Dismisses
 * itself on an outside tap or Escape, same as a native context menu.
 */
export function NotifyPopover({
  anchor,
  armed,
  pending,
  error,
  onToggle,
  onDismiss,
}: NotifyPopoverProps) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) {
        onDismiss();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onDismiss();
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [onDismiss]);

  const margin = 76;
  const left = Math.min(
    Math.max(anchor.x, margin),
    window.innerWidth - margin,
  );
  const top = Math.max(anchor.y - 16, 56);

  return (
    <div
      ref={ref}
      role="menu"
      className="notify-popover"
      style={{ left: `${left}px`, top: `${top}px` }}
    >
      {error ? (
        <span className="notify-popover-message">{FAILURE_MESSAGE[error]}</span>
      ) : (
        <button
          type="button"
          role="menuitem"
          className="notify-popover-action"
          onClick={onToggle}
          disabled={pending}
        >
          {armed ? <BellOff size={14} /> : <Bell size={14} />}
          {armed ? "Remove notification" : "Notify me"}
        </button>
      )}
    </div>
  );
}
