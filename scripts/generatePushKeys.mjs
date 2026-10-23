/**
 * Generates a VAPID key pair for Web Push and prints it to stdout. It never
 * writes to .env itself — copy the printed assignments in by hand (or let
 * whoever is wiring up push do it).
 *
 *   node scripts/generatePushKeys.mjs
 */

import webpush from "web-push";

const { publicKey, privateKey } = webpush.generateVAPIDKeys();

console.log(`VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${privateKey}`);
console.log("VAPID_SUBJECT=mailto:push@localhost");
