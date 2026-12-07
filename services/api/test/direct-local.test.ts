import { describe, expect, test } from "bun:test";

import {
	hasForwardedHeaders,
	isDirectLocalRequest,
	isLoopbackAddress,
} from "../src/domain/mobile-access/direct-local.js";

// SU-11/B2 step 1: ONE predicate for "this request reaches the server directly
// from the machine it runs on" — a loopback socket, a loopback host name in
// the URL, and no forwarding header. It replaces three hand-written
// derivations (provider-oauth's isPrivateAdmin, mobile-auth's directLocal, and
// the recovery app's new local gate); each condition is pinned here so the
// unified predicate cannot loosen any former copy's behavior.

const LOOPBACK_SOCKETS = ["127.0.0.1", "::1", "::ffff:127.0.0.1"] as const;
const LOCAL_HOSTS = ["127.0.0.1", "[::1]", "localhost"] as const;

function localInput(
	remoteIp: unknown,
	host: string,
	headers: Record<string, string> = {},
): { readonly remoteIp: unknown; readonly url: URL; readonly headers: Headers } {
	return {
		remoteIp,
		url: new URL(`http://${host}:8788/api/recovery/status`),
		headers: new Headers(headers),
	};
}

describe("isDirectLocalRequest — the one local-peer predicate (SU-11/B2)", () => {
	test("all three conditions admit — every loopback socket spelling against every local host spelling", () => {
		for (const remoteIp of LOOPBACK_SOCKETS) {
			for (const host of LOCAL_HOSTS) {
				expect(isDirectLocalRequest(localInput(remoteIp, host)), `${remoteIp} / ${host}`).toBe(true);
			}
		}
	});

	test("a loopback socket alone is not enough: a non-local host name refuses", () => {
		expect(isDirectLocalRequest(localInput("127.0.0.1", "example.com"))).toBe(false);
		// A lookalike host is not the loopback address either.
		expect(isDirectLocalRequest(localInput("127.0.0.1", "127.0.0.1.evil.example"))).toBe(false);
	});

	test("a loopback host name alone is not enough: a non-loopback socket refuses", () => {
		expect(isDirectLocalRequest(localInput("192.168.1.50", "127.0.0.1"))).toBe(false);
		expect(isDirectLocalRequest(localInput("::ffff:192.168.1.50", "localhost"))).toBe(false);
		expect(isDirectLocalRequest(localInput("127.0.0.2", "127.0.0.1"))).toBe(false);
	});

	test("a forwarding header is enough to refuse: Forwarded and each X-Forwarded-*", () => {
		const cases: Array<Record<string, string>> = [
			{ Forwarded: "for=203.0.113.9;host=example.com" },
			{ "X-Forwarded-For": "203.0.113.9" },
			{ "X-Forwarded-Proto": "https" },
			{ "X-Forwarded-Host": "evil.example" },
			{ "X-Forwarded-Port": "8443" },
		];
		for (const headers of cases) {
			expect(isDirectLocalRequest(localInput("127.0.0.1", "127.0.0.1", headers)), Object.keys(headers)[0]).toBe(false);
		}
	});

	test("an unknown peer address refuses — never local", () => {
		expect(isDirectLocalRequest(localInput(undefined, "127.0.0.1"))).toBe(false);
		expect(isDirectLocalRequest(localInput("", "127.0.0.1"))).toBe(false);
		expect(isDirectLocalRequest(localInput(42, "127.0.0.1"))).toBe(false);
	});
});

describe("isLoopbackAddress — the one loopback set", () => {
	test("the three loopback spellings admit", () => {
		for (const remoteIp of LOOPBACK_SOCKETS) {
			expect(isLoopbackAddress(remoteIp), remoteIp).toBe(true);
		}
	});

	test("anything else refuses", () => {
		expect(isLoopbackAddress("192.168.1.50")).toBe(false);
		expect(isLoopbackAddress("127.0.0.2")).toBe(false);
		expect(isLoopbackAddress("::1/128")).toBe(false);
		expect(isLoopbackAddress(undefined)).toBe(false);
		expect(isLoopbackAddress(null)).toBe(false);
	});
});

describe("hasForwardedHeaders — the one forwarding-header check", () => {
	test("Forwarded and any X-Forwarded-* header is a forwarding header", () => {
		expect(hasForwardedHeaders(new Headers({ Forwarded: "for=1.2.3.4" }))).toBe(true);
		expect(hasForwardedHeaders(new Headers({ "X-Forwarded-For": "1.2.3.4" }))).toBe(true);
		expect(hasForwardedHeaders(new Headers({ "x-forwarded-proto": "https" }))).toBe(true);
	});

	test("ordinary headers are not forwarding headers", () => {
		expect(hasForwardedHeaders(new Headers())).toBe(false);
		expect(hasForwardedHeaders(new Headers({ Authorization: "Bearer x" }))).toBe(false);
		expect(hasForwardedHeaders(new Headers({ "X-Custom-Forwarded-By": "nope" }))).toBe(false);
	});
});
