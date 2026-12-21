/**
 * Chooses what the server shows at startup. ESPN sometimes refuses requests
 * (HTTP 403) or is down; exiting then made Fly give up after ten restarts and
 * left the app unreachable, even with a perfectly good card saved on disk.
 */
import type { DashboardState } from "../src/schema.ts";
import { compactCollectorStateStream } from "./collector.ts";
import type { Storage } from "./storage.ts";

export async function loadStateOrSaved(options: {
  load: () => Promise<DashboardState>;
  storage: Storage;
}): Promise<{ state: DashboardState; saved: boolean }> {
  try {
    return { state: await options.load(), saved: false };
  } catch (error) {
    const state = await compactCollectorStateStream(options.storage);
    if (state === undefined) throw error;
    console.warn(
      `Starting from the saved card for ${state.event.name}; will keep retrying. ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return { state, saved: true };
  }
}
