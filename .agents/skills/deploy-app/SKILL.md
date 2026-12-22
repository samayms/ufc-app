---
name: deploy-app
description: Deploys this app to Fly.io, checks it really works afterwards, and rolls back if it does not. Runs only when the owner types it.
disable-model-invocation: true
---
There is one server, `ufc-live-dashboard`. Every deploy restarts it, so viewers
drop off and a bad build is an outage. Stop at the first failed check and report.
If the owner did not ask for a deploy in this task, do not deploy.

## Before

1. `git status --porcelain` is empty. Fly uploads the working folder, not the
   last commit, so an unfinished edit would ship. Say which commit and branch
   you are deploying, and list the commits since the last deploy if known.
2. `fly auth whoami` works. If the session expired, ask the owner to run
   `fly auth login`.
3. No card is live or about to start. Compare `state.event` and
   `state.boutViews` in `https://ufc-live-dashboard.fly.dev/api/bootstrap` with
   the time now. The app can be stuck on an old event, so if that event is in
   the past, look up the UFC schedule instead. If a card starts within 3 hours
   or is under way, or you cannot tell, stop and ask.
4. `npm run check` and `npm run build` pass. If the change touches the tick
   store, market transports, storage or SSE push, `npm run loadtest -- --throttle`
   passes too.
5. Record the way back: `fly releases -a ufc-live-dashboard --image | head -4`.
   Keep the current image reference.
6. If the change touches `server/db/`, `server/retention.ts`, storage or the
   Docker, Litestream or Fly files, take a snapshot. Get the volume id from
   `fly volumes list -a ufc-live-dashboard`, run
   `fly volumes snapshots create <id>`, and wait until
   `fly volumes snapshots list <id>` shows it as created. Litestream backs up
   only SQLite, not the JSONL history.

## Deploy

`fly deploy -a ufc-live-dashboard`, with output saved to a log outside the repo.
Check the command's own exit code. Piping it through `tail` hides a failure.

## After

`/api/health` returning 200 proves only that the server answers. It stays 200
while sources are stale, and the app has crashed minutes after passing it.

1. `fly status -a ufc-live-dashboard`: started, checks passing, new version.
2. `/`, `/api/health` and `/api/bootstrap` return 200 with real content.
3. Wait 3 minutes, then read `fly logs -a ufc-live-dashboard --no-tail`. Look
   for repeated restarts, `max restart count`, out of memory, `ENOSPC`, `HTTP 403`
   and `Event rotation check failed`.
4. Compare source times in `/api/health` with the time now. Old times are
   normal between events, but not during one.
5. Check the thing that changed, on the live site.

## If it is broken

- Restarting, or not serving: tell the owner and recommend rolling back with
  `fly deploy -a ufc-live-dashboard --image <recorded image>`. Get a yes first.
- If a migration ran, say so before rolling back. The old code will meet the new
  database.
- Never delete the volume, restore over the database or change secrets to fix a
  deploy.

Report the commit, version, what you checked, what you could not check and the
rollback image. Update `PROGRESS.md` if it listed this deploy as waiting.
