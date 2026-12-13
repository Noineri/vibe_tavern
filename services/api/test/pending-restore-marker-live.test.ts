/**
 * RV-3_recovery_boot — the live pending-restore marker's reader
 * (`readLiveRestoreMarker`, pending-restore-marker-live.ts): the ONE answer
 * to "does a live marker remain on disk" that the boot refusal (the wrapper
 * in startup-maintenance.ts), the staging sweep (upload-staging.ts) and the
 * restore-point retention (restore-point-retention.ts) all consume — never a
 * second hand-written reading of the marker file.
 *
 * Liveness is the DISK's truth, not the hook outcome's: a marker is live
 * when the file exists and does not carry exactly one finished-outcome
 * record (`swapCompleted: true` or `swapRolledBack: true` — either alone is
 * resolved, the hook's next start moves nothing and re-attempts the
 * best-effort cleanup). A marker claiming BOTH records is the contradiction
 * the gate calls corrupt — live here too, so a boot refuses on it exactly
 * as the hook refuses. A file this reader cannot parse at all is LIVE with
 * no usable facts: the consumers' conservative answer (spare everything,
 * refuse the start) stands because the need is unknown, never proven
 * absent.
 *
 * Every test writes the marker file directly (raw JSON at
 * `<dataDir>/backups/pending-restore.json`) — the reader must trust nothing
 * beyond the shape, exactly as the hook's gate reads back its marker as
 * data. RV-4 widens the echoed facts with the marker's `sourceArchive`
 * (the archive a listed staging was staged from; null when absent or
 * wrongly typed). mkdtemp `vt-marker-live-` roots; no manual rm (the
 * test:file wrapper's private TEMP root is swept on exit).
 */
import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pendingRestoreMarkerPath, readLiveRestoreMarker } from "../src/domain/backup/pending-restore-marker-live.js";

const EXTRACTION_DIR = "backups/staging/11111111-2222-3333-4444-555555555555/extracted";
const RESTORE_POINT = "pre-restore-2026-12-04T12-00-00-000Z.vtbackup";

async function makeDataDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "vt-marker-live-"));
	await mkdir(join(dir, "backups"), { recursive: true });
	return dir;
}

/** Write the marker file directly — the reader reads data, never a typed
 *  writer's promise; the tests lean on that. */
async function writeMarkerFile(dataDir: string, content: string): Promise<void> {
	await writeFile(pendingRestoreMarkerPath(dataDir), content, "utf-8");
}

/** The marker a fresh staging commit writes — no finished-outcome record. */
const FRESH_MARKER = {
	markerVersion: 1,
	mode: "replace",
	uploadId: "11111111-2222-3333-4444-555555555555",
	extractionDir: EXTRACTION_DIR,
	rootPrefix: "",
	restorePoint: RESTORE_POINT,
	nonce: "nonce-live-1",
	stagedAt: "2026-12-04T12:00:00.000Z",
};

describe("readLiveRestoreMarker — the disk's truth about a pending swap", () => {
	it("no marker file — nothing is live", async () => {
		const dataDir = await makeDataDir();
		expect(await readLiveRestoreMarker(dataDir)).toBeNull();
	});

	it("a fresh marker is live and its referenced material is echoed", async () => {
		const dataDir = await makeDataDir();
		await writeMarkerFile(dataDir, `${JSON.stringify(FRESH_MARKER)}\n`);
		expect(await readLiveRestoreMarker(dataDir)).toEqual({
			extractionDir: EXTRACTION_DIR,
			restorePoint: RESTORE_POINT,
			sourceArchive: null,
		});
	});

	it("a marker naming its source archive echoes it — the archive this pending restore was staged from (RV-4)", async () => {
		const dataDir = await makeDataDir();
		const sourceArchive = "auto-2026-12-01T00-00-00-000Z.vtbackup";
		await writeMarkerFile(dataDir, `${JSON.stringify({ ...FRESH_MARKER, sourceArchive })}\n`);
		expect(await readLiveRestoreMarker(dataDir)).toEqual({
			extractionDir: EXTRACTION_DIR,
			restorePoint: RESTORE_POINT,
			sourceArchive,
		});
	});

	it("a recovery marker (null restore point) is live with a null restore point", async () => {
		const dataDir = await makeDataDir();
		await writeMarkerFile(dataDir, `${JSON.stringify({ ...FRESH_MARKER, origin: "recovery", restorePoint: null })}\n`);
		expect(await readLiveRestoreMarker(dataDir)).toEqual({
			extractionDir: EXTRACTION_DIR,
			restorePoint: null,
			sourceArchive: null,
		});
	});

	it("a completed swap's marker is resolved — the next start moves nothing, so nothing is live", async () => {
		const dataDir = await makeDataDir();
		await writeMarkerFile(dataDir, `${JSON.stringify({ ...FRESH_MARKER, swapCompleted: true })}\n`);
		expect(await readLiveRestoreMarker(dataDir)).toBeNull();
	});

	it("a cleanly rolled-back swap's marker is resolved the same way", async () => {
		const dataDir = await makeDataDir();
		await writeMarkerFile(dataDir, `${JSON.stringify({ ...FRESH_MARKER, swapRolledBack: true })}\n`);
		expect(await readLiveRestoreMarker(dataDir)).toBeNull();
	});

	it("a marker claiming BOTH records is live — the contradiction the gate calls corrupt is never read as resolved", async () => {
		const dataDir = await makeDataDir();
		await writeMarkerFile(dataDir, `${JSON.stringify({ ...FRESH_MARKER, swapCompleted: true, swapRolledBack: true })}\n`);
		expect(await readLiveRestoreMarker(dataDir)).toEqual({
			extractionDir: EXTRACTION_DIR,
			restorePoint: RESTORE_POINT,
			sourceArchive: null,
		});
	});

	it("a non-boolean record value is live — a marker this build cannot interpret is never resolved", async () => {
		const dataDir = await makeDataDir();
		await writeMarkerFile(dataDir, `${JSON.stringify({ ...FRESH_MARKER, swapCompleted: "yes" })}\n`);
		expect(await readLiveRestoreMarker(dataDir)).toEqual({
			extractionDir: EXTRACTION_DIR,
			restorePoint: RESTORE_POINT,
			sourceArchive: null,
		});
	});

	it("an unparseable marker file is live with no usable facts — the need is unknown, never proven absent", async () => {
		const dataDir = await makeDataDir();
		await writeMarkerFile(dataDir, "{ this is not json");
		expect(await readLiveRestoreMarker(dataDir)).toEqual({ extractionDir: null, restorePoint: null, sourceArchive: null });
	});

	it("a marker that exists but cannot be read at all (a directory at the path) is live with no usable facts — never read as absent (RV-3b)", async () => {
		const dataDir = await makeDataDir();
		await mkdir(pendingRestoreMarkerPath(dataDir), { recursive: true });
		expect(await readLiveRestoreMarker(dataDir)).toEqual({ extractionDir: null, restorePoint: null, sourceArchive: null });
	});

	it("a parsed non-object (array, string, number) is live with no usable facts", async () => {
		const dataDir = await makeDataDir();
		await writeMarkerFile(dataDir, "[1,2,3]");
		expect(await readLiveRestoreMarker(dataDir)).toEqual({ extractionDir: null, restorePoint: null, sourceArchive: null });
	});

	it("wrongly-typed reference fields degrade to null, the rest still travels", async () => {
		const dataDir = await makeDataDir();
		await writeMarkerFile(dataDir, `${JSON.stringify({ ...FRESH_MARKER, extractionDir: 42 })}\n`);
		expect(await readLiveRestoreMarker(dataDir)).toEqual({ extractionDir: null, restorePoint: RESTORE_POINT, sourceArchive: null });
	});

	it("a wrongly-typed sourceArchive degrades to null, the rest still travels (RV-4)", async () => {
		const dataDir = await makeDataDir();
		await writeMarkerFile(dataDir, `${JSON.stringify({ ...FRESH_MARKER, sourceArchive: 42 })}\n`);
		expect(await readLiveRestoreMarker(dataDir)).toEqual({ extractionDir: EXTRACTION_DIR, restorePoint: RESTORE_POINT, sourceArchive: null });
	});
});
