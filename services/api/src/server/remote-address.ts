/**
 * The ONE remote-address middleware (SU-11/B2): every app that needs the
 * request's peer address sets the `remoteIp` context variable through this
 * factory instead of a private inline middleware. The real app and the
 * recovery app share it; the lookup itself is injectable so a test can play a
 * LAN peer and a local peer without a real socket.
 */

import type { MiddlewareHandler } from "hono";

/**
 * Resolves the request's peer address. Default: the Bun server's `requestIP`,
 * and `"unknown"` when there is no server (an `app.request(...)` call, a
 * test harness) — which is never local.
 */
export type PeerAddressResolver = (request: Request, server: Bun.Server<undefined> | undefined) => string | undefined;

/** The default lookup: the Bun server's `requestIP`; `"unknown"` without a server. */
export function bunServerPeerAddress(request: Request, server: Bun.Server<undefined> | undefined): string | undefined {
	const candidate = server as { requestIP?: (req: Request) => { address: string } | null } | undefined;
	return candidate?.requestIP?.(request)?.address ?? "unknown";
}

/** Sets `remoteIp` on the context from the injected (or default) lookup; a
 *  lookup without an answer reads as `"unknown"` — never local. */
export function createRemoteAddressMiddleware(resolvePeerAddress: PeerAddressResolver = bunServerPeerAddress): MiddlewareHandler {
	return async (c, next) => {
		c.set("remoteIp", resolvePeerAddress(c.req.raw, c.env as Bun.Server<undefined> | undefined) ?? "unknown");
		await next();
	};
}
