/**
 * ESPN serves the same public scoreboard from two hosts. Since late 2026
 * `site.api.espn.com` answers some servers with HTTP 403 while
 * `site.web.api.espn.com`, which this app already uses for fight cards, keeps
 * working. When the first host refuses, ask the second and stay on it for a
 * while, so a one-second poll does not send two requests every time.
 */
const PRIMARY_HOST = "site.api.espn.com";
const SECOND_HOST = "site.web.api.espn.com";
const STAY_ON_SECOND_HOST_MS = 60 * 60_000;

export function withEspnHostFallback(
  fetchImpl: typeof fetch,
  now: () => number = Date.now,
): typeof fetch {
  let useSecondHostUntil = 0;

  return async (input, init) => {
    if (typeof input !== "string") return fetchImpl(input, init);
    const url = new URL(input);
    if (url.hostname !== PRIMARY_HOST) return fetchImpl(input, init);

    if (now() >= useSecondHostUntil) {
      const response = await fetchImpl(input, init);
      if (response.status !== 403) return response;
      await response.body?.cancel().catch(() => undefined);
      useSecondHostUntil = now() + STAY_ON_SECOND_HOST_MS;
    }

    url.hostname = SECOND_HOST;
    const response = await fetchImpl(url.toString(), init);
    if (!response.ok) useSecondHostUntil = 0;
    return response;
  };
}
