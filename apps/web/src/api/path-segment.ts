/** Encode one opaque identifier for a single route segment.
 * Hono's client substitutes params raw; the router decodes the segment once.
 * A slash must be encoded to avoid missing the single-segment route and
 * receiving the SPA fallback. Empty and dot-only segments cannot survive URL
 * normalization as distinct identifiers.
 */
export function opaquePathSegment(identifier: string): string {
  if (identifier === "" || identifier === "." || identifier === "..") {
    throw new Error("An empty or dot-only identifier cannot be used in a request path.");
  }
  return encodeURIComponent(identifier);
}
