/**
 * Resolve the intended destination preserved by RequireAuth (router state
 * `from`, a location object), safely (F3.6).
 *
 * Internal-only by construction: the value comes from React Router state, not
 * from a user-controllable query string, and it is accepted only when it is a
 * plain object whose pathname is an app-internal absolute path. Anything else
 * (missing, malformed, protocol-relative, external) falls back to the
 * authenticated app entry — an open redirect is not possible.
 */
export function getSafeRedirectLocation(locationState) {
  const from = locationState?.from;
  if (!from || typeof from !== "object") return null;

  const { pathname, search, hash } = from;
  if (
    typeof pathname !== "string" ||
    !pathname.startsWith("/") ||
    pathname.startsWith("//")
  ) {
    return null;
  }

  return {
    pathname,
    search: typeof search === "string" ? search : "",
    hash: typeof hash === "string" ? hash : "",
  };
}

