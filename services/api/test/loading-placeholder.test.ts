import { describe, expect, test } from "bun:test";

import { createLoadingHandler } from "../src/server/loading-placeholder.js";

// Characterization of the loading placeholder handler (the bind-first
// bootstrap's first face), plus the SU-11/A pin: the poll script must reload
// when a non-ok /health body carries a `recovery` object — in recovery mode
// /health answers 503 forever, so a page that only reloads on HTTP 200 would
// spin forever and the recovery screen (a later unit) would never be reached.

const NO_SERVER = {} as Bun.Server<undefined>;

function get(path: string): Promise<Response> {
	return Promise.resolve(createLoadingHandler()(new Request(`http://localhost${path}`), NO_SERVER));
}

describe("loading placeholder", () => {
	test("/ answers 200 HTML containing the poll script", async () => {
		const res = await get("/");
		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toContain("text/html");
		const html = await res.text();
		expect(html).toContain("/health");
		expect(html).toContain("<!DOCTYPE html>");
	});

	test("/health and /api/x answer 503 with Retry-After: 2", async () => {
		for (const path of ["/health", "/api/x"]) {
			const res = await get(path);
			expect(res.status, path).toBe(503);
			expect(res.headers.get("Retry-After"), path).toBe("2");
			expect(await res.json()).toEqual({ ok: false, service: "vibe-tavern-api", error: "Server is still starting up" });
		}
	});

	test("the poll script reads the JSON body of a non-ok response and reloads on a recovery object", async () => {
		const res = await get("/");
		const html = await res.text();
		// The poll reads the JSON body of a non-ok /health answer...
		expect(html).toContain(".json()");
		// ...and reloads when that body carries the recovery object.
		expect(html).toContain("body.recovery");
	});
});
