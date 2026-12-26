/**
 * DS-7 — the booted store paths (standalone-paths.ts's process-scoped
 * memo) and the update orchestrator's snapshot target decision
 * (`resolveUpdateSnapshotTarget`): the corrections' line — "hand the
 * process the root it booted with, never a re-derivation". The memo's
 * write/read/reset contract, the decision's two answers (the booted root,
 * or a named refusal when the process never booted through the entry
 * points), and the fact that the decision reads the LIVE memo — a
 * changed record on disk has no path into it. The entry points' write is
 * pinned for real by the CLI fixture (standalone-server-cli.test.ts runs
 * the actual entry point with the paths seam stubbed and asserts the
 * marker the stub's remember logs).
 */
import { describe, expect, it, beforeEach, afterEach, afterAll } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	__resetBootedStorePathsForTests,
	bootedStorePaths,
	rememberBootedStorePaths,
	type BootedStorePaths,
} from "../src/server/standalone-paths.js";
import { resolveUpdateSnapshotTarget } from "../src/domain/update/update-orchestrator.js";

beforeEach(() => {
	__resetBootedStorePathsForTests();
});
afterEach(() => {
	__resetBootedStorePathsForTests();
});
afterAll(() => {
	__resetBootedStorePathsForTests();
});

describe("the booted store paths memo", () => {
	it("answers null until the boot writes it, and the boot's values after", async () => {
		expect(bootedStorePaths()).toBeNull();
		const booted: BootedStorePaths = {
			dataDir: join(await mkdtemp(join(tmpdir(), "vt-ds7-boot-")), "data"),
			dbPath: "data/vibe-tavern.db",
		};
		rememberBootedStorePaths(booted);
		expect(bootedStorePaths()).toEqual(booted);
	});

	it("is process-scoped and resettable — a test file never reads a stale boot", () => {
		rememberBootedStorePaths({ dataDir: join("N:", "somewhere"), dbPath: join("N:", "somewhere", "vibe-tavern.db") });
		__resetBootedStorePathsForTests();
		expect(bootedStorePaths()).toBeNull();
	});
});

describe("resolveUpdateSnapshotTarget — the snapshot's target is the BOOTED root", () => {
	it("refuses by name when this process never recorded a boot", () => {
		const answer = resolveUpdateSnapshotTarget();
		if (answer.ok) throw new Error(`expected the named refusal; got ${JSON.stringify(answer)}`);
		expect(answer.refusal).toContain("did not record");
	});

	it("answers the memo's exact paths — the decision reads the LIVE memo, never a cached or re-derived root", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-ds7-boot-"));
		const booted: BootedStorePaths = { dataDir: join(root, "data"), dbPath: join(root, "data", "vibe-tavern.db") };
		rememberBootedStorePaths(booted);
		expect(resolveUpdateSnapshotTarget()).toEqual({ ok: true, ...booted });

		// A second boot's write is the memo's new truth — no snapshot target
		// outlives the process that recorded it.
		const reBooted: BootedStorePaths = { dataDir: join(root, "moved"), dbPath: join(root, "moved", "vibe-tavern.db") };
		rememberBootedStorePaths(reBooted);
		expect(resolveUpdateSnapshotTarget()).toEqual({ ok: true, ...reBooted });
	});
});
