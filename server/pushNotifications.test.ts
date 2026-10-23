import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import webpush from "web-push";

import * as schema from "./db/schema.ts";
import {
  _resetVapidStateForTests,
  configureVapid,
  sendFightStartNotification,
} from "./pushNotifications.ts";

vi.mock("web-push", () => ({
  default: {
    setVapidDetails: vi.fn(),
    sendNotification: vi.fn(),
  },
}));

const MIGRATIONS_FOLDER = new URL("./db/migrations", import.meta.url)
  .pathname;

function freshDbPath(): string {
  return join(
    tmpdir(),
    `ufc-push-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`,
  );
}

describe("pushNotifications", () => {
  let dbPath: string;
  let connection: Database.Database;
  let db: ReturnType<typeof drizzle<typeof schema>>;

  beforeEach(() => {
    _resetVapidStateForTests();
    vi.mocked(webpush.sendNotification).mockReset();
    vi.mocked(webpush.setVapidDetails).mockReset();

    dbPath = freshDbPath();
    connection = new Database(dbPath);
    db = drizzle(connection, { schema });
    migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });

    db.insert(schema.people)
      .values([
        { id: "red-person", name: "Red Fighter" },
        { id: "blue-person", name: "Blue Fighter" },
      ])
      .run();
    db.insert(schema.events).values({ id: "event-1", name: "Event One" }).run();
    db.insert(schema.bouts)
      .values({ id: "bout-1", eventId: "event-1" })
      .run();
    db.insert(schema.fighters)
      .values([
        { boutId: "bout-1", personId: "red-person", corner: "red" },
        { boutId: "bout-1", personId: "blue-person", corner: "blue" },
      ])
      .run();
  });

  afterEach(() => {
    connection.close();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
  });

  function armSubscription(endpoint: string): number {
    const subscription = db
      .insert(schema.pushSubscriptions)
      .values({ endpoint, p256dh: "p256dh-value", auth: "auth-value" })
      .run();
    const subscriptionId = Number(subscription.lastInsertRowid);
    db.insert(schema.fightNotificationArms)
      .values({ boutId: "bout-1", subscriptionId })
      .run();
    return subscriptionId;
  }

  it("no-ops when VAPID keys are not configured", async () => {
    configureVapid({ push: { subject: "mailto:push@localhost" } });
    armSubscription("https://push.example/a");

    await sendFightStartNotification(db, "bout-1", "2026-10-23T00:00:00Z");

    expect(webpush.sendNotification).not.toHaveBeenCalled();
  });

  it("no-ops when no subscription is armed for the bout", async () => {
    configureVapid({
      push: {
        publicKey: "public",
        privateKey: "private",
        subject: "mailto:push@localhost",
      },
    });

    await sendFightStartNotification(db, "bout-1", "2026-10-23T00:00:00Z");

    expect(webpush.sendNotification).not.toHaveBeenCalled();
  });

  it("sends a Web Push message with the bout's fighter names to every armed subscription", async () => {
    configureVapid({
      push: {
        publicKey: "public",
        privateKey: "private",
        subject: "mailto:push@localhost",
      },
    });
    armSubscription("https://push.example/a");
    armSubscription("https://push.example/b");

    await sendFightStartNotification(db, "bout-1", "2026-10-23T00:00:00Z");

    expect(webpush.sendNotification).toHaveBeenCalledTimes(2);
    const [subscription, payload] = vi.mocked(webpush.sendNotification).mock
      .calls[0]!;
    expect(subscription).toMatchObject({
      keys: { p256dh: "p256dh-value", auth: "auth-value" },
    });
    expect(JSON.parse(payload as string)).toEqual({
      boutId: "bout-1",
      title: "Walkouts starting",
      body: "Red Fighter vs Blue Fighter",
    });
  });

  it("deletes the subscription on a 410 Gone response, cascading its arm", async () => {
    configureVapid({
      push: {
        publicKey: "public",
        privateKey: "private",
        subject: "mailto:push@localhost",
      },
    });
    const subscriptionId = armSubscription("https://push.example/expired");
    vi.mocked(webpush.sendNotification).mockRejectedValueOnce({
      statusCode: 410,
    });

    await sendFightStartNotification(db, "bout-1", "2026-10-23T00:00:00Z");

    const remaining = db
      .select()
      .from(schema.pushSubscriptions)
      .where(eq(schema.pushSubscriptions.id, subscriptionId))
      .all();
    expect(remaining).toHaveLength(0);
    const remainingArms = db.select().from(schema.fightNotificationArms).all();
    expect(remainingArms).toHaveLength(0);
  });

  it("deletes the subscription on a 404 response as well", async () => {
    configureVapid({
      push: {
        publicKey: "public",
        privateKey: "private",
        subject: "mailto:push@localhost",
      },
    });
    const subscriptionId = armSubscription("https://push.example/missing");
    vi.mocked(webpush.sendNotification).mockRejectedValueOnce({
      statusCode: 404,
    });

    await sendFightStartNotification(db, "bout-1", "2026-10-23T00:00:00Z");

    const remaining = db
      .select()
      .from(schema.pushSubscriptions)
      .where(eq(schema.pushSubscriptions.id, subscriptionId))
      .all();
    expect(remaining).toHaveLength(0);
  });

  it("does not delete the subscription on a non-expiry error", async () => {
    configureVapid({
      push: {
        publicKey: "public",
        privateKey: "private",
        subject: "mailto:push@localhost",
      },
    });
    const subscriptionId = armSubscription("https://push.example/transient");
    vi.mocked(webpush.sendNotification).mockRejectedValueOnce({
      statusCode: 500,
    });

    await expect(
      sendFightStartNotification(db, "bout-1", "2026-10-23T00:00:00Z"),
    ).resolves.toBeUndefined();

    const remaining = db
      .select()
      .from(schema.pushSubscriptions)
      .where(eq(schema.pushSubscriptions.id, subscriptionId))
      .all();
    expect(remaining).toHaveLength(1);
  });
});
