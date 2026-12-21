---
name: live-data-bug
description: Fixes wrong, missing or stale live data from ESPN, Kalshi, Polymarket, Odds-API.io, The Odds API or Sherdog. Use when odds, rounds, clocks, results, stats or scorecards look wrong or stop updating.
---
Most live-data bugs here came from a fixture that did not match what the source
really sends. Get the real evidence before changing code.

1. State what was shown, what was expected, and for which bout and round.
2. Find the first place it goes wrong, in this order: source payload, parser in
   `src/sources/`, matching in `src/lib/boutMatch.ts`, collector or round job,
   stored stream in `data/`, SSE event, `src/store/collectorClient.ts`, UI.
3. Use a captured payload. Check `data/` and `src/fixtures/` first. Ask before
   making a live call, because it spends quota.
4. Remove credentials and personal data from the payload, then save the smallest
   useful part as a fixture. Never invent a shape. If you have no real payload,
   say the cause is unconfirmed.
5. Write a test that fails because of the bug. Show the failure.
6. Fix it where it first goes wrong, not in the UI.
7. Consider a restart mid-fight, an out-of-order update, and the source failing.
8. Run `npm run check`.
9. Report the cause, the evidence, the fix, and what only a real card can prove.
