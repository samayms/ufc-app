/**
 * Client-side Web Push plumbing: subscribing this device, and arming /
 * disarming a specific fight on the server so it knows who to notify when
 * that fight's walkouts happen (the collector's FIGHT_STARTED event).
 *
 * iOS only supports Web Push for a PWA added to the Home Screen — a plain
 * Safari tab has no PushManager. Every entry point here degrades to a
 * typed failure reason instead of throwing, so the UI can explain what's
 * missing rather than silently doing nothing.
 */

import { collectorBaseUrl } from "../store/collectorClient.ts";

export type ArmResult =
  | { ok: true }
  | {
      ok: false;
      reason: "unsupported" | "needs-install" | "permission-denied" | "unavailable";
    };

export const ARM_FAILURE_MESSAGE: Record<
  Extract<ArmResult, { ok: false }>["reason"],
  string
> = {
  unsupported: "Notifications aren't supported in this browser.",
  "needs-install": "Add this app to your Home Screen first to get notified.",
  "permission-denied": "Notifications are blocked for this app.",
  unavailable: "Notifications aren't set up on the server yet.",
};

function isIosNonStandalone(): boolean {
  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
  if (!isIos) return false;
  const standalone =
    window.matchMedia?.("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return !standalone;
}

export function isPushSupported(): boolean {
  return (
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    typeof Notification !== "undefined"
  );
}

function urlBase64ToUint8Array(base64Url: string): Uint8Array {
  const padding = "=".repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = window.atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

async function getPushPublicKey(): Promise<string | null> {
  const response = await fetch(`${collectorBaseUrl()}/api/push/public-key`);
  if (!response.ok) return null;
  const data = (await response.json()) as { publicKey: string | null };
  return data.publicKey;
}

async function getExistingSubscription(): Promise<PushSubscription | null> {
  if (!isPushSupported()) return null;
  const registration = await navigator.serviceWorker.getRegistration();
  if (!registration) return null;
  return registration.pushManager.getSubscription();
}

async function ensureSubscription(): Promise<
  | { ok: true; subscription: PushSubscription }
  | Extract<ArmResult, { ok: false }>
> {
  if (!isPushSupported()) return { ok: false, reason: "unsupported" };
  if (isIosNonStandalone()) return { ok: false, reason: "needs-install" };

  const existing = await getExistingSubscription();
  if (existing) return { ok: true, subscription: existing };

  if (Notification.permission === "denied") {
    return { ok: false, reason: "permission-denied" };
  }

  const publicKey = await getPushPublicKey();
  if (!publicKey) return { ok: false, reason: "unavailable" };

  const permission = await Notification.requestPermission();
  if (permission !== "granted") return { ok: false, reason: "permission-denied" };

  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(publicKey) as BufferSource,
  });

  await fetch(`${collectorBaseUrl()}/api/push/subscribe`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ subscription: subscription.toJSON() }),
  });

  return { ok: true, subscription };
}

export async function armFight(boutId: string): Promise<ArmResult> {
  const result = await ensureSubscription();
  if (!result.ok) return result;

  const response = await fetch(`${collectorBaseUrl()}/api/push/arm`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ endpoint: result.subscription.endpoint, boutId }),
  });
  if (!response.ok) return { ok: false, reason: "unavailable" };
  return { ok: true };
}

export async function disarmFight(boutId: string): Promise<void> {
  const subscription = await getExistingSubscription();
  if (!subscription) return;
  await fetch(`${collectorBaseUrl()}/api/push/disarm`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ endpoint: subscription.endpoint, boutId }),
  });
}

export async function fetchArmedBoutIds(): Promise<string[]> {
  const subscription = await getExistingSubscription();
  if (!subscription) return [];
  const response = await fetch(
    `${collectorBaseUrl()}/api/push/armed?endpoint=${encodeURIComponent(subscription.endpoint)}`,
  );
  if (!response.ok) return [];
  const data = (await response.json()) as { boutIds: string[] };
  return data.boutIds ?? [];
}

export function registerServiceWorker(): void {
  if (!("serviceWorker" in navigator)) return;
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js");
  });
}
