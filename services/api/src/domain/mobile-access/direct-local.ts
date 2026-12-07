/**
 * ONE predicate for "this request reaches the server directly from the machine
 * the server runs on" (SU-11/B2, owner decision of 2026-12-07): a loopback
 * socket, a loopback host name in the URL, and no forwarding header. It was
 * THREE hand-written derivations of the same three conditions —
 * provider-oauth's `isPrivateAdmin`, mobile-auth's `directLocal`, and the
 * recovery app's new local gate — each with its own copy of the loopback
 * addresses. Three copies of a security predicate drift: a fix landing in one
 * and not the others is how a guard silently opens. Both former callers
 * delegate here (provider-oauth keeps its Origin condition on top), and the
 * recovery app's restore gate is the third consumer.
 *
 * Deliberately NOT mobile-auth's trusted-client rule: trusting a private
 * subnet or honoring the `VIBE_TAVERN_TRUST_PRIVATE` escape hatch would let a
 * remote browser that merely reaches a local URL operate credentials — and in
 * recovery mode there is no token to present at all.
 *
 * This module is the loopback vocabulary's home and imports nothing: the SIWC
 * helper runtime (which imports mobile-auth) uses {@link hasForwardedHeaders}
 * from here, so an import in the other direction would close a cycle.
 */

/** The loopback addresses a direct local request's socket may carry — the ONE set. */
export const LOOPBACK_ADDRESSES: ReadonlySet<string> = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** The host names a direct local request's URL may carry. */
export const LOCAL_HOST_NAMES: readonly string[] = ["127.0.0.1", "[::1]", "localhost"];

/** True when the request's socket comes from one of the loopback addresses. */
export function isLoopbackAddress(remoteIp: unknown): boolean {
	return typeof remoteIp === "string" && LOOPBACK_ADDRESSES.has(remoteIp);
}

/** True when the request carries a `Forwarded` or any `X-Forwarded-*` header —
 *  evidence it did not arrive directly from the peer its socket claims. */
export function hasForwardedHeaders(headers: Headers): boolean {
	for (const name of headers.keys()) if (name === "forwarded" || name.startsWith("x-forwarded-")) return true;
	return false;
}

/** True when a request reaches the server directly from the machine it runs on: a loopback socket, a loopback host name, and no forwarding header. */
export function isDirectLocalRequest(input: { readonly remoteIp: unknown; readonly url: URL; readonly headers: Headers }): boolean {
	return isLoopbackAddress(input.remoteIp) && LOCAL_HOST_NAMES.includes(input.url.hostname) && !hasForwardedHeaders(input.headers);
}
