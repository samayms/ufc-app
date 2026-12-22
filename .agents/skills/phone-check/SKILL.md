---
name: phone-check
description: Checks layout, scrolling and touch gestures as they behave on a real iPhone. Use after changing the bottom bar, headers, page height or padding, scrolling, swipe-back, long-press, tab navigation or screen transitions.
---
The owner uses this as an iPhone home-screen app. Desktop Chrome at phone width
has no notch, no home bar and no Safari scrolling, so it misses the bugs that
keep coming back here. Use it for a first look, never as proof.

## Before editing

- Read the comments in `src/index.css`, `src/ui/dashboard.css` and the hook you
  are changing. They record fixes that were tried and undone. Do not lock `html`
  or `body` height or overflow: that clipped the bottom bar.
- `.app-content` and `.app-content-underlay` must share every padding rule, or
  the screen jumps when a swipe ends. `src/ui/contentPadding.test.ts` checks it.
- Call hooks above every early return in `src/App.tsx`. Breaking this has
  crashed the app before.

## Check in the iOS Simulator

Run `npm run dev` and open `http://localhost:5173/` in Safari on an iPhone with a
home bar. Then use Share, View More, Add to Home Screen, and check the app from
its icon. In a Safari tab, Safari's own toolbar covers the bottom bar, which is
not a bug. The icon always opens `/`, so use the tab for `?demo=live`.

Wait for the app to finish loading before any gesture. With no simulator tool,
use `xcrun simctl` to open the page and take screenshots, and list the gestures
you could not try.

1. Bottom bar: fully visible, above the home bar, on a short and a long screen.
2. Top: nothing under the notch or Dynamic Island.
3. Scroll to both ends. Pulling past the top and letting go shows a spinner,
   then slides back to the same screen with no loading screen; a short pull does
   nothing. The bottom may bounce.
4. Swipe back from the left edge, let go early, then complete it. The screen
   underneath is the right one, and nothing jumps when it finishes. Only touches
   starting within 24px of the edge count (`src/lib/swipeGesture.ts`).
5. Open a fight, tap each section tab, then each bottom tab, then go back. The
   chosen fight and round stay chosen.
6. Hold a fight row. The notify menu opens and no text is selected.
7. Longest fighter names and weight classes fit without clipping.

Check only what the change could affect, plus items 1 and 4, which break most.
When you fix a bug, add a test for the part that can be tested in code.

## Report

Say what you saw in the simulator, with a screenshot, and what still needs the
owner's phone. Push notifications always do.
