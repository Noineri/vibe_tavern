/**
 * CF-2_sweep_leftovers — the startup sweep of the restore-extraction
 * leftovers (DATA_BACKUP_RESTORE_PLAN wave 9, CF-2).
 *
 * A process death during a restore-point extraction — the swap rollback's
 * restore-point fallback or the old-marker reconcile's byte comparison —
 * used to leave a permanent invisible copy of the whole install directly in
 * `backups/`: the extraction temp root (`.tmp-restore-item-<uuid>/` or
 * `.tmp-reconcile-<uuid>/`, both holding the unpacked restore point) and,
 * for a death mid-marker-write, the marker's temporary file
 * (`.tmp-pending-restore.json`). No pass removed them — the staging sweep
 * reaches `backups/staging/` children only, the retention and the archive
 * list match their own name patterns — and the ONE inventory exclusion list
 * hides every `.tmp-` name from every listing. The archive they were
 * extracted from always remains, so a leftover is never the only copy of
 * anything; the sweep removes the leftovers and NOTHING else.
 *
 * The tests run the real sweep over real folders in temp data roots (the
 * upload sweep suite's fixture discipline): every leftover shape is removed;
 * every neighbour — a restore point, a `replaced-<stamp>` prior install, the
 * automatic and pre-update snapshots, the OTHER temp snapshot
 * (`.tmp-vtbackup-*.db`, a different flow's), the live or set-aside marker,
 * the recorded outcome, and the referenced staging extraction the next
 * start's swap consumes — survives byte-identical; a name that only looks
 * like a leftover (the prefix without a UUID suffix, marker-name lookalikes)
 * is never removed; a link planted at a leftover name is removed WITHOUT
 * being followed. The marker gate refuses any restorePoint that is not a
 * `pre-restore-*` name, so a live marker can never reference a leftover-
 * shaped name — the sweep needs no marker spare logic of its own. The source
 * pins for the single derivation and the boot placement live in
 * pending-restore-wiring.test.ts's placement describe.
 */
import { describe, it, expect } from "bun:test";
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
	RECONCILE_EVIDENCE_TEMP_PREFIX,
	RESTORE_ITEM_TEMP_PREFIX,
	reconcileEvidenceTempRoot,
	restoreItemTempRoot,
	sweepRestoreExtractionLeftovers,
	type SweptRestoreLeftovers,
} from "../src/domain/backup/upload-staging.js";
import { TEMP_PENDING_RESTORE_MARKER_NAME } from "../src/domain/backup/pending-restore-marker-live.js";
import { scheduleRestoreLeftoverSweep } from "../src/server/startup-maintenance.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A small extracted-install stand-in: the shape a restore-point extraction
 *  carries — the DB file at the root and content folders below it. */
async function seedExtractedInstall(root: string): Promise<void> {
	await mkdir(join(root, "characters"), { recursive: true });
	await writeFile(join(root, "vibe-tavern.db"), "extracted-install-db-bytes", "utf-8");
	await writeFile(join(root, "characters", "mira.json"), '{"name":"mira (leftover copy)"}', "utf-8");
}

async function makeDataDir(): Promise<string> {
	return await mkdtemp(join(tmpdir(), "vt-restore-leftovers-"));
}

/** The neighbour classes the sweep must NEVER touch — every audit target:
 *  a restore point, a prior install (`replaced-<stamp>`), the automatic and
 *  pre-update snapshots, the OTHER flow's temp snapshot, the live marker,
 *  the RV-3b set-aside damaged marker, the recorded outcome, and a
 *  referenced staging extraction the next start's swap consumes. Returns the
 *  exact bytes each file carries, keyed by its data-dir-relative path. */
const NEIGHBOUR_FILES = [
	"backups/pre-restore-2026-12-12T21-26-03-369Z.vtbackup",
	"backups/replaced-2026-12-12T21-26-03-369Z/vibe-tavern.db",
	"backups/replaced-2026-12-12T21-26-03-369Z/characters/mira.json",
	"backups/auto-2026-12-12T04-00-00-000Z.vtbackup",
	"backups/pre-update-1.5.1.db",
	"backups/.tmp-vtbackup-2026-12-12T04-00-00-000Z-abc12345.db",
	"backups/pending-restore.json",
	"backups/pending-restore.json.set-aside-2026-12-13T08-00-00-000Z",
	"backups/restore-result.json",
	"backups/staging/11111111-2222-3333-4444-555555555555/archive.vtbackup",
	"backups/staging/11111111-2222-3333-4444-555555555555/extracted/characters/mira.json",
	"backups/loose-file.txt",
	"vibe-tavern.db",
	"characters/test-character.txt",
] as const;

async function seedNeighbours(dataDir: string): Promise<Map<string, string>> {
	const bytes = new Map<string, string>();
	for (const [index, relative] of NEIGHBOUR_FILES.entries()) {
		const absolute = join(dataDir, ...relative.split("/"));
		await mkdir(dirname(absolute), { recursive: true });
		const content = `neighbour-${index} ${relative}`;
		await writeFile(absolute, content, "utf-8");
		bytes.set(relative, content);
	}
	return bytes;
}

/** The three leftovers exactly as the producers leave them, seeded through
 *  the SAME exported builders the rollback, the reconcile and the marker
 *  writer import — the shapes cannot drift. Returns the leftover BASE names
 *  (the dirents the sweep must report). */
async function seedLeftovers(dataDir: string): Promise<readonly string[]> {
	const rollbackRoot = restoreItemTempRoot(dataDir);
	await seedExtractedInstall(rollbackRoot);
	const reconcileRoot = reconcileEvidenceTempRoot(dataDir);
	await seedExtractedInstall(reconcileRoot);
	const tempMarkerPath = join(dataDir, "backups", TEMP_PENDING_RESTORE_MARKER_NAME);
	await writeFile(tempMarkerPath, '{"markerVersion":1,"halfWritten":true}', "utf-8");
	return [basename(rollbackRoot), basename(reconcileRoot), basename(tempMarkerPath)];
}

function sortedNames(names: readonly string[]): readonly string[] {
	return [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

describe("sweepRestoreExtractionLeftovers", () => {
	it("removes the rollback fallback's extraction, the reconcile's evidence extraction and the marker temp in one pass", async () => {
		const dataDir = await makeDataDir();
		const leftoverNames = await seedLeftovers(dataDir);

		const swept: SweptRestoreLeftovers = await sweepRestoreExtractionLeftovers(dataDir);
		expect(swept.removedNames).toEqual(sortedNames(leftoverNames));
		const remaining = await readdir(join(dataDir, "backups"));
		for (const name of leftoverNames) expect(remaining).not.toContain(name);
	});

	it("removes the marker temp planted exactly where writeFileAtomic writes it", async () => {
		const dataDir = await makeDataDir();
		await mkdir(join(dataDir, "backups"), { recursive: true });
		const tempMarkerPath = join(dataDir, "backups", TEMP_PENDING_RESTORE_MARKER_NAME);
		await writeFile(tempMarkerPath, '{"markerVersion":1}', "utf-8");
		// The name is the marker write's own `.tmp-` source name — the constant
		// pins it against silent drift with restore-service.ts's writeMarker.
		expect(TEMP_PENDING_RESTORE_MARKER_NAME).toBe(".tmp-pending-restore.json");

		const swept = await sweepRestoreExtractionLeftovers(dataDir);
		expect(swept.removedNames).toEqual([TEMP_PENDING_RESTORE_MARKER_NAME]);
		expect(await stat(tempMarkerPath).then(() => true, () => false)).toBe(false);
	});

	it("every neighbour survives byte-identical — a prior install, a restore point, the referenced staging, the set-aside marker", async () => {
		const dataDir = await makeDataDir();
		const neighbourBytes = await seedNeighbours(dataDir);
		const leftoverNames = await seedLeftovers(dataDir);
		const backupsListingBefore = sortedNames(await readdir(join(dataDir, "backups")));

		await sweepRestoreExtractionLeftovers(dataDir);

		for (const [relative, content] of neighbourBytes) {
			expect(await readFile(join(dataDir, ...relative.split("/")), "utf-8")).toBe(content);
		}
		expect(sortedNames(await readdir(join(dataDir, "backups")))).toEqual(
			backupsListingBefore.filter((name) => !leftoverNames.includes(name)),
		);
	});

	it("a lookalike is never removed — the prefix without a UUID suffix and marker-name lookalikes are spared", async () => {
		const dataDir = await makeDataDir();
		await mkdir(join(dataDir, "backups"), { recursive: true });
		const sparedNames = [
			`${RESTORE_ITEM_TEMP_PREFIX}not-a-uuid`,
			RESTORE_ITEM_TEMP_PREFIX, // the bare prefix, empty suffix
			`${RECONCILE_EVIDENCE_TEMP_PREFIX}11111111-2222-3333-4444-555555555555-extras`,
			`${RECONCILE_EVIDENCE_TEMP_PREFIX}UPPERCASE-NOT-A-UUID`,
			`${TEMP_PENDING_RESTORE_MARKER_NAME}.bak`,
			`${TEMP_PENDING_RESTORE_MARKER_NAME}-previous`,
			TEMP_PENDING_RESTORE_MARKER_NAME.slice(1), // no leading dot
		];
		for (const [index, name] of sparedNames.entries()) {
			await writeFile(join(dataDir, "backups", name), `user-or-lookalike ${index}`, "utf-8");
		}

		const swept = await sweepRestoreExtractionLeftovers(dataDir);
		expect(swept.removedNames).toEqual([]);
		for (const name of sparedNames) {
			expect(await readdir(join(dataDir, "backups"))).toContain(name);
		}
	});

	it("a leftover-shaped plain FILE (not a folder) at a prefix+UUID name is removed too", async () => {
		const dataDir = await makeDataDir();
		await mkdir(join(dataDir, "backups"), { recursive: true });
		const fileName = `${RESTORE_ITEM_TEMP_PREFIX}${crypto.randomUUID()}`;
		await writeFile(join(dataDir, "backups", fileName), "stray temp file", "utf-8");

		const swept = await sweepRestoreExtractionLeftovers(dataDir);
		expect(swept.removedNames).toEqual([fileName]);
	});

	it("a link planted at a leftover name is removed without being followed — its target survives byte-identical", async () => {
		const dataDir = await makeDataDir();
		await seedNeighbours(dataDir);
		// The link's target is a REAL neighbour tree: a sweep that followed the
		// link would strip the prior-install stand-in the audit watches.
		const targetDir = join(dataDir, "backups", "replaced-2026-12-12T21-26-03-369Z");
		const targetDbBytes = await readFile(join(targetDir, "vibe-tavern.db"), "utf-8");
		const targetCharacterBytes = await readFile(join(targetDir, "characters", "mira.json"), "utf-8");
		const linkPath = restoreItemTempRoot(dataDir);
		let linkCreated = false;
		try {
			// A junction on Windows needs no privilege; other platforms ignore
			// the type and create a plain directory symlink.
			await symlink(targetDir, linkPath, "junction");
			linkCreated = true;
		} catch {
			linkCreated = false;
		}
		// The symlink fixture idiom's guard: the scenario asserts nothing where
		// the platform refused to create the link at all.
		if (!linkCreated) {
			await rm(linkPath, { force: true }).catch(() => {});
			return;
		}

		const swept = await sweepRestoreExtractionLeftovers(dataDir);
		expect(swept.removedNames).toEqual([basename(linkPath)]);
		expect(await stat(linkPath).then(() => true, () => false)).toBe(false);
		// The link was never followed: the target tree is whole.
		expect(await readFile(join(targetDir, "vibe-tavern.db"), "utf-8")).toBe(targetDbBytes);
		expect(await readFile(join(targetDir, "characters", "mira.json"), "utf-8")).toBe(targetCharacterBytes);
	});

	it("is a no-op that creates nothing when backups/ does not exist", async () => {
		const dataDir = await makeDataDir();
		const swept = await sweepRestoreExtractionLeftovers(dataDir);
		expect(swept.removedNames).toEqual([]);
		expect(await stat(join(dataDir, "backups")).then(() => true, () => false)).toBe(false);
	});

	it("the builders produce exactly the names the sweep matches — the ONE derivation, producer and sweep cannot drift", async () => {
		const dataDir = await makeDataDir();
		await mkdir(join(dataDir, "backups"), { recursive: true });
		for (const [prefix, buildRoot] of [
			[RESTORE_ITEM_TEMP_PREFIX, restoreItemTempRoot],
			[RECONCILE_EVIDENCE_TEMP_PREFIX, reconcileEvidenceTempRoot],
		] as const) {
			const root = buildRoot(dataDir);
			expect(root.startsWith(join(dataDir, "backups"))).toBe(true);
			const base = basename(root);
			expect(base.startsWith(prefix)).toBe(true);
			expect(UUID_PATTERN.test(base.slice(prefix.length))).toBe(true);
			// And the sweep the producers' leftovers feed: seed, sweep, gone.
			await seedExtractedInstall(root);
			const swept = await sweepRestoreExtractionLeftovers(dataDir);
			expect(swept.removedNames).toContain(base);
		}
	});
});

/** The schedule wrapper's structural-deps shape (the backup-upload-sweep.test.ts
 *  discipline): the real caller passes the domain function, the wiring test
 *  passes fakes. */
type LeftoverSweepDeps = Parameters<typeof scheduleRestoreLeftoverSweep>[0];

/** One macrotask turn — the wrapper's fire-and-forget promise settles before
 *  it; the boot-pass wiring test idiom. */
async function tick(): Promise<void> {
	await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("scheduleRestoreLeftoverSweep — the boot wiring (CF-2)", () => {
	it("returns synchronously and hands the data dir to the sweep", async () => {
		const calls: string[] = [];
		const deps: LeftoverSweepDeps = {
			dataDir: join("vt-leftover-sweep-fake", "data"),
			sweepRestoreExtractionLeftovers: async (dataDir) => {
				calls.push(dataDir);
				return { removedNames: [] };
			},
		};
		const returned = scheduleRestoreLeftoverSweep(deps);

		expect(returned).toBeUndefined(); // synchronous, fire-and-forget
		await tick();
		expect(calls).toEqual([join("vt-leftover-sweep-fake", "data")]);
	});

	it("a rejection is caught and logged with the stable prefix — never into startup", async () => {
		const errors: unknown[] = [];
		const originalError = console.error;
		console.error = (...args: unknown[]) => {
			errors.push(args);
		};
		try {
			scheduleRestoreLeftoverSweep({
				dataDir: join("vt-leftover-sweep-fake", "data"),
				sweepRestoreExtractionLeftovers: async () => Promise.reject(new Error("boom")),
			});
			await tick();
			expect(errors).toHaveLength(1);
			expect(String((errors[0] as unknown[])[0])).toContain("[backup] startup restore-leftover sweep crashed");
			expect((errors[0] as unknown[])[1]).toBeInstanceOf(Error);
		} finally {
			console.error = originalError;
		}
	});

	it("the real sweep through the wiring empties the leftovers and spares the neighbour", async () => {
		const dataDir = await makeDataDir();
		const leftoverNames = await seedLeftovers(dataDir);
		const neighbourPath = join(dataDir, "backups", "pre-restore-2026-12-12T21-26-03-369Z.vtbackup");
		await writeFile(neighbourPath, "restore-point-bytes", "utf-8");
		const neighbourBytes = await readFile(neighbourPath, "utf-8");

		// The wrapper stays fire-and-forget; observe completion at the existing
		// injection seam without racing real FS work against event-loop ticks.
		const finished = Promise.withResolvers<ReturnType<typeof sweepRestoreExtractionLeftovers>>();
		scheduleRestoreLeftoverSweep({
			dataDir,
			sweepRestoreExtractionLeftovers(dir) {
				const sweep = sweepRestoreExtractionLeftovers(dir);
				finished.resolve(sweep);
				return sweep;
			},
		});
		const swept = await finished.promise;
		expect(sortedNames(swept.removedNames)).toEqual(sortedNames(leftoverNames));
		const remaining = await readdir(join(dataDir, "backups"));
		for (const name of leftoverNames) expect(remaining).not.toContain(name);
		// The restore point — the neighbour the audit watches — survives.
		expect(await readFile(neighbourPath, "utf-8")).toBe(neighbourBytes);
	});
});
