const KEY = "place-before-refresh";

type PlaceStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function sessionPlaceStorage(): PlaceStorage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.sessionStorage;
  } catch {
    return undefined; // Storage can be blocked; a refresh still works.
  }
}

/** Records the open screen so a pull-to-refresh can come back to it. */
export function savePlace(
  place: unknown,
  storage = sessionPlaceStorage(),
): void {
  try {
    storage?.setItem(KEY, JSON.stringify(place));
  } catch {
    // Full or blocked storage only means the app opens on its first screen.
  }
}

/** Reads the recorded screen once, so later launches start fresh. */
export function takePlace<T>(storage = sessionPlaceStorage()): T | null {
  try {
    const saved = storage?.getItem(KEY) ?? null;
    storage?.removeItem(KEY);
    return saved === null ? null : (JSON.parse(saved) as T);
  } catch {
    return null;
  }
}
