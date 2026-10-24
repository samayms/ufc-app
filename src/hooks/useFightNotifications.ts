import { useCallback, useEffect, useState } from "react";
import {
  type ArmResult,
  armFight,
  disarmFight,
  fetchArmedBoutIds,
} from "../lib/push.ts";

/**
 * Tracks which upcoming fights this device is armed to get a walkout
 * notification for, and exposes the toggle. Backed by the server (so the
 * armed set survives a reload/restart), seeded once on mount.
 */
export function useFightNotifications() {
  const [armedBoutIds, setArmedBoutIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  useEffect(() => {
    let cancelled = false;
    void fetchArmedBoutIds().then((ids) => {
      if (!cancelled) setArmedBoutIds(new Set(ids));
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const arm = useCallback(async (boutId: string): Promise<ArmResult> => {
    const result = await armFight(boutId);
    if (result.ok) {
      setArmedBoutIds((prev) => new Set(prev).add(boutId));
    }
    return result;
  }, []);

  const disarm = useCallback(async (boutId: string): Promise<void> => {
    await disarmFight(boutId);
    setArmedBoutIds((prev) => {
      const next = new Set(prev);
      next.delete(boutId);
      return next;
    });
  }, []);

  /** Flips a fight's armed state — `armed` is the caller's current read of
   *  it, since this hook's own state can lag a render by a tick. */
  const toggle = useCallback(
    async (boutId: string, armed: boolean): Promise<ArmResult> => {
      if (armed) {
        await disarm(boutId);
        return { ok: true };
      }
      return arm(boutId);
    },
    [arm, disarm],
  );

  return { armedBoutIds, arm, disarm, toggle };
}
