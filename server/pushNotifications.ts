/**
 * Web Push delivery for fight-arm notifications. The dashboard lets the
 * owner "arm" a specific upcoming bout; when the collector's event bus
 * raises FIGHT_STARTED for that bout, this module pushes a Web Push
 * message to every device armed for it.
 *
 * Safe to call with no VAPID keys configured — configureVapid() no-ops
 * with a single console warning, the same "optional, degrade gracefully"
 * shape server/config.ts uses for GEMINI_API_KEY — and safe to call with
 * zero armed subscriptions for a bout.
 */
import { eq } from "drizzle-orm";
import webpush from "web-push";

import type { CollectorConfig } from "./config.ts";
import type { AppDatabase } from "./db/client.ts";
import {
  fightNotificationArms,
  fighters,
  people,
  pushSubscriptions,
} from "./db/schema.ts";

export interface FightStartPushPayload {
  boutId: string;
  title: string;
  body: string;
}

let vapidConfigured = false;
let warnedMissingKeys = false;

/**
 * Configures the shared web-push VAPID identity. No-ops (with a one-time
 * console warning) when either key is absent — a valid, supported state
 * for a server that hasn't generated keys yet (scripts/generatePushKeys.mjs)
 * or isn't using this feature.
 */
export function configureVapid(config: Pick<CollectorConfig, "push">): void {
  const { publicKey, privateKey, subject } = config.push;
  if (!publicKey || !privateKey) {
    if (!warnedMissingKeys) {
      console.warn(
        "[push] VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY not configured — fight-arm notifications are disabled.",
      );
      warnedMissingKeys = true;
    }
    vapidConfigured = false;
    return;
  }
  webpush.setVapidDetails(subject, publicKey, privateKey);
  vapidConfigured = true;
}

/** Only exported for tests that need to reset module-level state between cases. */
export function _resetVapidStateForTests(): void {
  vapidConfigured = false;
  warnedMissingKeys = false;
}

function boutDisplayName(db: AppDatabase, boutId: string): string | undefined {
  const fighterRows = db
    .select()
    .from(fighters)
    .where(eq(fighters.boutId, boutId))
    .all();
  const redRow = fighterRows.find((row) => row.corner === "red");
  const blueRow = fighterRows.find((row) => row.corner === "blue");
  if (!redRow || !blueRow) return undefined;

  const redPerson = db
    .select({ name: people.name })
    .from(people)
    .where(eq(people.id, redRow.personId))
    .get();
  const bluePerson = db
    .select({ name: people.name })
    .from(people)
    .where(eq(people.id, blueRow.personId))
    .get();

  return `${redPerson?.name ?? redRow.personId} vs ${bluePerson?.name ?? blueRow.personId}`;
}

/**
 * Looks up every subscription armed for `boutId` and sends each a Web Push
 * message. A 404/410 from the push service means the subscription has
 * expired or been revoked on the client, so that row (and its arms, via
 * cascade) is deleted rather than retried.
 */
export async function sendFightStartNotification(
  db: AppDatabase,
  boutId: string,
  detectedAt: string,
): Promise<void> {
  if (!vapidConfigured) return;

  const armedSubscriptions = db
    .select({
      id: pushSubscriptions.id,
      endpoint: pushSubscriptions.endpoint,
      p256dh: pushSubscriptions.p256dh,
      auth: pushSubscriptions.auth,
    })
    .from(fightNotificationArms)
    .innerJoin(
      pushSubscriptions,
      eq(fightNotificationArms.subscriptionId, pushSubscriptions.id),
    )
    .where(eq(fightNotificationArms.boutId, boutId))
    .all();

  if (armedSubscriptions.length === 0) return;

  const payload: FightStartPushPayload = {
    boutId,
    title: "Walkouts starting",
    body: boutDisplayName(db, boutId) ?? "Fight is starting",
  };
  const serializedPayload = JSON.stringify(payload);

  console.log(
    `[push] FIGHT_STARTED for ${boutId} detected at ${detectedAt}; notifying ${armedSubscriptions.length} subscription(s).`,
  );

  await Promise.all(
    armedSubscriptions.map(async (subscription) => {
      try {
        await webpush.sendNotification(
          {
            endpoint: subscription.endpoint,
            keys: { p256dh: subscription.p256dh, auth: subscription.auth },
          },
          serializedPayload,
        );
      } catch (error) {
        const statusCode = (error as { statusCode?: number } | undefined)
          ?.statusCode;
        if (statusCode === 404 || statusCode === 410) {
          db.delete(pushSubscriptions)
            .where(eq(pushSubscriptions.id, subscription.id))
            .run();
          return;
        }
        console.warn(
          `[push] Failed to deliver fight-start notification to subscription ${subscription.id}:`,
          error,
        );
      }
    }),
  );
}
