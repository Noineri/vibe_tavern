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

// ─── SU-12/A2 (Item 7): the poll's DECISION, executed ──────────────────────
//
// The page is a string, so the test extracts the poll script from it and runs
// it with a stubbed fetch, window and setTimeout — the decision under test
// must fail for every breakage the old substring assertions could not see.
// It reloads on a 200, on a 500 of ANY content type (the recovery app's
// static error page and the dev server's fallback both answer that shape
// when the recovery app itself failed to build), and on a non-OK answer
// whose JSON body carries `recovery`; any other non-OK answer keeps polling.

interface PollRun {
	readonly reloadCount: number;
	readonly scheduledPolls: number;
}

function extractPollScript(html: string): string {
	const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1] ?? "");
	const poll = scripts.find((body) => body.includes("/health"));
	if (poll === undefined) throw new Error("the page carries no /health poll script");
	return poll;
}

async function runPollScript(fetchImpl: () => Promise<Response>): Promise<PollRun> {
	const res = await get("/");
	const script = extractPollScript(await res.text());
	let reloadCount = 0;
	let scheduledPolls = 0;
	const windowStub = { location: { reload: (): void => { reloadCount += 1; } } };
	const setTimeoutStub = (): void => { scheduledPolls += 1; };
	new Function("fetch", "window", "setTimeout", script)(fetchImpl, windowStub, setTimeoutStub);
	// The promise chain settles in microtasks; one macrotask tick drains it.
	await new Promise<void>((resolve) => setImmediate(resolve));
	return { reloadCount, scheduledPolls };
}

describe("the health poll's decision (SU-12/A2)", () => {
	test("a 200 reloads into the real app", async () => {
		const run = await runPollScript(() => Promise.resolve(new Response("{}", { status: 200 })));
		expect(run.reloadCount).toBe(1);
	});

	test("a 503 whose body carries recovery reloads into the recovery screen", async () => {
		const run = await runPollScript(() =>
			Promise.resolve(new Response(JSON.stringify({ ok: false, recovery: { stage: "boot" } }), { status: 503 })));
		expect(run.reloadCount).toBe(1);
	});

	test("a 503 without recovery keeps polling — the still-starting shape", async () => {
		const run = await runPollScript(() =>
			Promise.resolve(new Response(JSON.stringify({ ok: false, error: "Server is still starting up" }), { status: 503 })));
		expect(run.reloadCount).toBe(0);
		expect(run.scheduledPolls).toBe(1);
	});

	test("a 500 of ANY content type reloads — the recovery app's static error page tells the person what to do", async () => {
		const run = await runPollScript(() =>
			Promise.resolve(new Response("<html>startup failed</html>", { status: 500, headers: { "Content-Type": "text/html; charset=utf-8" } })));
		expect(run.reloadCount).toBe(1);
	});

	test("a network error keeps polling without reloading", async () => {
		const run = await runPollScript(() => Promise.reject(new TypeError("connection refused")));
		expect(run.reloadCount).toBe(0);
		expect(run.scheduledPolls).toBe(1);
	});
});
