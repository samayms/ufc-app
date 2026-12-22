const CHECK_TIMEOUT_MS = 8_000;

/**
 * Reloads the page, but only once the server has answered. Without that check
 * a refresh with no signal would replace a working screen with the browser's
 * error page, and the home-screen app has no address bar to recover with.
 */
export async function refreshPage(options: {
  beforeReload: () => void;
  fetchImpl?: typeof fetch;
  reload?: () => void;
}): Promise<boolean> {
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  try {
    // A plain GET: the server answers HEAD requests with a 404.
    const response = await fetchImpl("/", {
      cache: "no-store",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (!response.ok) return false;
  } catch {
    return false;
  }
  options.beforeReload();
  (options.reload ?? (() => window.location.reload()))();
  return true;
}
