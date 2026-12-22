---
name: live-data-bug
description: Fixes wrong, missing or stale live data from ESPN, Kalshi, Polymarket, Odds-API.io, The Odds API or Sherdog. Use when odds, rounds, clocks, results, stats or scorecards look wrong or stop updating.
---
Most live-data bugs here came from a fixture that did not match what the source
really sends. Get the real evidence before changing code.

1. State what was shown, what was expected, and for which bout and round.
2. If it happened on the live site, check the server before the code. Read
   `fly logs -a ufc-live-dashboard --no-tail` and the source times in
   `/api/health`, which returns 200 even when sources are stale. A source can
   refuse the server and still work from this Mac: ESPN did, with HTTP 403. Do
   not get around a refusal by disguising requests. Report it.
3. Find the first place it goes wrong, in this order: source payload, parser in
   `src/sources/`, matching in `src/lib/boutMatch.ts`, collector or round job,
   stored stream in `data/`, SSE event, `src/store/collectorClient.ts`, UI.
4. Use a captured payload. Check `data/` and `src/fixtures/` first. Ask before
   making a live call, because it spends quota.
5. Remove credentials and personal data from the payload, then save the smallest
   useful part as a fixture. Never invent a shape. If you have no real payload,
   say the cause is unconfirmed.
6. Write a test that fails because of the bug. Show the failure.
7. Fix it where it first goes wrong, not in the UI.
8. Consider a restart mid-fight, an out-of-order update, and the source failing.
9. Run `npm run check`.
10. Report the cause, the evidence, the fix, and what only a real card can prove.
