/**
 * The damaged marker's choice tests (OF-6 — the owner's decision of
 * 2026-12-13, with the explicit confirmation): the recovery status's
 * `startAnyway` fact and the POST /api/recovery/start-anyway route, through
 * the REAL app and the REAL damaged-marker module over temporary data roots.
 *
 * The audit's defect class is the one the owner keeps an auditor for: a
 * wrong action moves or deletes a user's file, or starts the app on a state
 * it must not. The scenarios below prove the opposite pins:
 *   - the choice is offered ONLY over a damaged marker (one the hook cannot
 *     read, parse or gate) with unexplained swap material AND the live
 *     database standing — never over a well-formed begun swap's journal,
 *     never without the database, never when the material is explained;
 *   - the confirmed action moves EXACTLY ONE thing — the damaged marker,
 *     set aside by a rename through the ONE set-aside the boot's own rule
 *     uses; the replaced folder (the only copy the old install may have),
 *     the staged extraction and every control file stay byte-identical;
 *   - the action re-verifies the disk at action time (a stale screen's press
 *     answers the named 409), never starts the app on a state it must not
 *     (the exit window, an opened store, a rerun already running), and a
 *     failed set-aside leaves the marker at its path with nothing recorded;
 *   - the record the Data section reads carries the new reason code
 *     `damaged_marker_start_anyway` with the unexplained fact and the
 *     set-aside name in its technical detail.
 *
 * Characterization of the refusal itself (the damaged marker with
 * unexplained material refuses the start and the screen has no such button
 * until this unit) lives in pending-restore.test.ts's RV-3b suite ("a second
 * replaced folder the recorded outcome does not name is unexplained swap
 * material — refused and kept") and in the screen tests' "renders no button"
 * pin; this file owns the choice that follows it.
 *
 * Harness: the recovery-app.test.ts idiom (app.request with an injected
 * peerAddress — a test never plays a real socket; test factories are inline
 * per file — testing.md — so fakeActions here is a FORK of that fixture with
 * the dbPath seam this unit adds).
 */

import { afterEach, afterAll, beforeEach, describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDb } from "@vibe-tavern/db";

import { createRecoveryApp, RECOVERY_RESTORE_PATH, RECOVERY_RETRY_PATH, RECOVERY_START_ANYWAY_PATH, RECOVERY_STATUS_PATH, type RecoveryActions } from "../src/server/recovery-app.js";
import { applyPendingRestore } from "../src/server/pending-restore.js";
import { swapPendingRestoreBeforeStore } from "../src/server/startup-maintenance.js";
import { readLiveRestoreMarker } from "../src/domain/backup/pending-restore-marker-live.js";
import { StartupRefusedError, type StartupFailure, type StartupProgressEvent } from "../src/server/startup-failure.js";
import { readJournalFromFile } from "../src/server/migration-journal-file.js";
import { pendingRestoreResultPath } from "../src/server/pending-restore.js";
import { pendingRestoreMarkerPath } from "../src/domain/backup/restore-service.js";
import { __resetRestoreHoldForTests } from "../src/domain/backup/restore-hold.js";
import { createVtBackup } from "../src/domain/backup/backup-service.js";
import { writeArchiveToFile } from "../src/domain/backup/auto-backup-service.js";
import { RECOVERY_TOKEN_HEADER } from "@vibe-tavern/api-contracts";

// The restore hold (RV-6) is process-global: a completed staging leaves it
// `staged` for the exit grace plus the lift margin (the recovery route's own
// `exit_scheduled` gate answers first, but a staging that completed in this
// file must not refuse a later file's staging in the shared suite process).
beforeEach(() => {
	__resetRestoreHoldForTests();
});
afterAll(() => {
	__resetRestoreHoldForTests();
});

const TOKEN = "of6-recovery-test-token";
const LOCAL_PEER = "127.0.0.1";
const REMOTE_PEER = "203.0.113.9";

const localHeaders = (): Record<string, string> => ({ "x-test-peer": LOCAL_PEER });
const remoteHeaders = (): Record<string, string> => ({ "x-test-peer": REMOTE_PEER });

const bootDeps = { appVersion: "1.5.2-test" as string | null, bootStartedAt: "2026-12-13T09:00:00.000Z" };

// The same failure recovery-app.test.ts pins as retryable: the boot refused
// before the store opened (a live marker refuses INSIDE the wrapper) — the
// state the choice is computed for.
const failure: StartupFailure = {
	stage: "restore-point",
	storageUpdate: "refused",
	storeOpened: false,
	storeReady: false,
	restoreAtThisStart: { status: "failed", reason: "corrupt_marker" },
	restorePointPath: null,
	reason: "the pending restore swap is unresolved (failed: corrupt_marker): the install stands between two whole states of a restore",
	errorName: "StartupRefusedError",
	cause: "restore_unresolved",
};

// fork of recovery-app.test.ts's fakeActions fixture (test factories are
// inline per file — testing.md): the same seams with the dbPath seam this
// unit adds and the rename seam injectable for the set-aside failure.
function fakeActions(dataDir: string, dbPath: string, overrides: Partial<RecoveryActions> = {}): RecoveryActions {
	return {
		dataDir,
		dbPath,
		readRunningMigrationJournal: async () => ({ lastCreatedAt: 1_000, appliedMigrationCount: 42 }),
		readApplicationMigrationJournal: async () => ({ lastCreatedAt: 900, appliedMigrationCount: 40 }),
		stopServer: () => true,
		exit: () => {},
		log: () => {},
		peerAddress: (request) => request.headers.get("x-test-peer") ?? REMOTE_PEER,
		createToken: () => TOKEN,
		retry: async () => {},
		...overrides,
	};
}

// ── Fixtures ─────────────────────────────────────────────────────────────────

const GARBLED_MARKER = "{ this is not json";
const REPLACED_DIR_NAME = "replaced-2026-12-13T00-00-00-000Z";
const REPLACED_DB_BYTES = "the old install's database bytes";
const ARCHIVE_NAME = "auto-2026-12-13T00-00-00-000Z.vtbackup";

interface DamagedInstall {
	readonly dataDir: string;
	readonly dbPath: string;
	readonly backupsDir: string;
	readonly markerPath: string;
	readonly replacedDirAbs: string;
}

/** A data root carrying the exact state the choice stands over: a damaged
 *  marker (garbled — the boot cannot parse it), unexplained swap material
 *  (a replaced folder no recorded applied outcome names) and the live
 *  database file, plus a control file nothing may move. */
async function makeDamagedInstall(): Promise<DamagedInstall> {
	const root = await mkdtemp(join(tmpdir(), "vt-recovery-of6-"));
	const dataDir = join(root, "data");
	const dbPath = join(dataDir, "vibe-tavern.db");
	const backupsDir = join(dataDir, "backups");
	await mkdir(backupsDir, { recursive: true });
	// The live database file stands — the choice's owner-approved gate.
	await Bun.write(dbPath, "a database file");
	// Unexplained swap material: the disk-truth scan's own fact.
	const replacedDirAbs = join(backupsDir, REPLACED_DIR_NAME);
	await mkdir(replacedDirAbs, { recursive: true });
	await Bun.write(join(replacedDirAbs, "vibe-tavern.db"), REPLACED_DB_BYTES);
	// The damaged marker itself, at the boot's path (inside backups/).
	await Bun.write(pendingRestoreMarkerPath(dataDir), GARBLED_MARKER);
	// A control file outside the whole affair — nothing may move it.
	await Bun.write(join(backupsDir, "notes.txt"), "the user's own file");
	return { dataDir, dbPath, backupsDir, markerPath: pendingRestoreMarkerPath(dataDir), replacedDirAbs };
}

/** A well-formed marker the hook CAN act on — the shape the gate accepts
 *  (a begun swap's journal, or a staged fresh one): the choice must never
 *  fire over it. */
async function writeWellFormedMarker(dataDir: string): Promise<void> {
	const marker = {
		markerVersion: 1,
		mode: "replace",
		uploadId: "upload-1",
		extractionDir: "backups/staging/upload-1",
		rootPrefix: "",
		restorePoint: "pre-restore-2026-12-01T00-00-00-000Z.vtbackup",
		nonce: "nonce-1",
		stagedAt: "2026-12-13T00:00:00.000Z",
	};
	await Bun.write(pendingRestoreMarkerPath(dataDir), JSON.stringify(marker, null, 2));
}

/** A template-backed install with ONE real archive of itself in backups/,
 *  built with the restore suites' own pipeline (the exit-window pins stage
 *  the SAME real archive recovery-app.test.ts's do). */
async function installWithArchive(): Promise<{ dataDir: string; dbPath: string }> {
	const root = await mkdtemp(join(tmpdir(), "vt-recovery-of6-"));
	const dataDir = join(root, "data");
	const dbPath = join(dataDir, "vibe-tavern.db");
	const db = await createDb(dbPath);
	db.$client.close();
	const backupsDir = join(dataDir, "backups");
	await mkdir(backupsDir, { recursive: true });
	const created = await createVtBackup({ dataDir, dbPath, vtVersion: "1.5.2-test", secretsIncluded: true, tracesIncluded: true });
	await writeArchiveToFile(created.archive, join(backupsDir, ARCHIVE_NAME));
	return { dataDir, dbPath };
}

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);
const isFile = (path: string): Promise<boolean> =>
	stat(path).then((entry) => entry.isFile(), () => false);

/** The set-aside files' names for this install — sorted, for the count and
 *  the byte-preservation pins. */
async function setAsideNames(backupsDir: string): Promise<string[]> {
	return (await readdir(backupsDir)).filter((name) => name.startsWith("pending-restore.json.set-aside-")).sort();
}

const startAnywayInit = (): RequestInit => ({
	method: "POST",
	headers: { ...localHeaders(), [RECOVERY_TOKEN_HEADER]: TOKEN },
});

const restoreInit = (body: RequestInit["body"] = JSON.stringify({ name: ARCHIVE_NAME })): RequestInit => ({
	...startAnywayInit(),
	body,
});

async function damagedInstallWithArchive() {
	const install = await makeDamagedInstall();
	const source = await installWithArchive();
	await copyFile(join(source.dataDir, "backups", ARCHIVE_NAME), join(install.backupsDir, ARCHIVE_NAME));
	return { ...install, readJournal: readJournalFromFile(source.dbPath) };
}

interface StartAnywayBody {
	readonly error?: { readonly kind: string; readonly message: string; readonly details?: { readonly reason?: string } };
}

async function refusalReasonOf(response: Response): Promise<{ kind: string; reason: string | undefined; message: string }> {
	const body = (await response.json()) as StartAnywayBody;
	return { kind: body.error?.kind ?? "", reason: body.error?.details?.reason, message: body.error?.message ?? "" };
}

/** Every file's bytes under the data dir, keyed by its path BELOW dataDir —
 *  the "exactly one thing moved" pin's baseline (explicit walks, no
 *  recursion surprises: the fixture owns the two subfolders). */
async function dataDirSnapshot(dataDir: string): Promise<Map<string, string>> {
	const snapshot = new Map<string, string>();
	const walk = async (abs: string, rel: string): Promise<void> => {
		for (const entry of await readdir(abs, { withFileTypes: true })) {
			const childAbs = join(abs, entry.name);
			const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
			if (entry.isDirectory()) await walk(childAbs, childRel);
			else snapshot.set(childRel, await readFile(childAbs, "base64"));
		}
	};
	await walk(dataDir, "");
	return snapshot;
}

/** The boot's own gate (swapPendingRestoreBeforeStore) over the REAL hook and
 *  the REAL liveness reader — the pending-restore.test.ts idiom, forked with
 *  this file's plain install shape: it resolves when the next start is
 *  ordinary (no marker, nothing recorded) and rejects with the typed refusal
 *  when the disk still holds a live marker. Console captured and restored
 *  (R9). */
async function runBootWrapper(dataDir: string, dbPath: string): Promise<{ readonly error: unknown; readonly events: StartupProgressEvent[] }> {
	const events: StartupProgressEvent[] = [];
	const originalLog = console.log;
	const originalError = console.error;
	console.log = () => {};
	console.error = () => {};
	try {
		const error = await swapPendingRestoreBeforeStore({
			dataDir,
			dbPath,
			applyPendingRestore: (input) => applyPendingRestore(input),
			readLiveRestoreMarker,
			reportProgress: (event) => events.push(event),
		}).then(
			() => null,
			(caught: unknown) => caught,
		);
		return { error, events };
	} finally {
		console.log = originalLog;
		console.error = originalError;
	}
}

// ── The status's startAnyway fact ────────────────────────────────────────────

describe("the recovery status's startAnyway fact (OF-6)", () => {
	test("a damaged marker over unexplained swap material with the database standing: offered, with the disk's own evidence", async () => {
		const install = await makeDamagedInstall();
		const app = await createRecoveryApp({ ...bootDeps, failure, actions: fakeActions(install.dataDir, install.dbPath) });
		const res = await app.request(RECOVERY_STATUS_PATH, { headers: localHeaders() });
		expect(res.status).toBe(200);
		const body = (await res.json()) as { recovery: { startAnyway: { available: boolean; evidence: string | null } } };
		expect(body.recovery.startAnyway.available).toBe(true);
		// The evidence is the disk-truth scan's own fact: the replaced folder
		// no recorded applied outcome names.
		expect(body.recovery.startAnyway.evidence).toContain(REPLACED_DIR_NAME);
		expect(body.recovery.startAnyway.evidence).toContain("no recorded applied restore naming it");
	});

	test("the same install with the live database GONE: never offered (a start would open an empty install)", async () => {
		const install = await makeDamagedInstall();
		await rm(install.dbPath, { force: true });
		const app = await createRecoveryApp({ ...bootDeps, failure, actions: fakeActions(install.dataDir, install.dbPath) });
		const res = await app.request(RECOVERY_STATUS_PATH, { headers: localHeaders() });
		const body = (await res.json()) as { recovery: { startAnyway: { available: boolean; evidence: string | null } } };
		expect(body.recovery.startAnyway.available).toBe(false);
		expect(body.recovery.startAnyway.evidence).toBeNull();
	});

	test("a marker the hook CAN act on (well-formed) beside the same material: never offered — the hook's own reconcile decides", async () => {
		const install = await makeDamagedInstall();
		await writeWellFormedMarker(install.dataDir);
		const app = await createRecoveryApp({ ...bootDeps, failure, actions: fakeActions(install.dataDir, install.dbPath) });
		const res = await app.request(RECOVERY_STATUS_PATH, { headers: localHeaders() });
		const body = (await res.json()) as { recovery: { startAnyway: { available: boolean; evidence: string | null } } };
		expect(body.recovery.startAnyway.available).toBe(false);
		expect(body.recovery.startAnyway.evidence).toBeNull();
	});

	test("a damaged marker with NO unexplained material: never offered — there is nothing to decide", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-recovery-of6-"));
		const dataDir = join(root, "data");
		const dbPath = join(dataDir, "vibe-tavern.db");
		await mkdir(join(dataDir, "backups"), { recursive: true });
		await Bun.write(dbPath, "a database file");
		await Bun.write(pendingRestoreMarkerPath(dataDir), GARBLED_MARKER);
		const app = await createRecoveryApp({ ...bootDeps, failure, actions: fakeActions(dataDir, dbPath) });
		const res = await app.request(RECOVERY_STATUS_PATH, { headers: localHeaders() });
		const body = (await res.json()) as { recovery: { startAnyway: { available: boolean; evidence: string | null } } };
		expect(body.recovery.startAnyway.available).toBe(false);
		expect(body.recovery.startAnyway.evidence).toBeNull();
	});

	test("no marker at all: never offered", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-recovery-of6-"));
		const dataDir = join(root, "data");
		const dbPath = join(dataDir, "vibe-tavern.db");
		await mkdir(join(dataDir, "backups"), { recursive: true });
		await Bun.write(dbPath, "a database file");
		const app = await createRecoveryApp({ ...bootDeps, failure, actions: fakeActions(dataDir, dbPath) });
		const res = await app.request(RECOVERY_STATUS_PATH, { headers: localHeaders() });
		const body = (await res.json()) as { recovery: { startAnyway: { available: boolean; evidence: string | null } } };
		expect(body.recovery.startAnyway.available).toBe(false);
		expect(body.recovery.startAnyway.evidence).toBeNull();
	});

	test("a failure whose attempt opened the store: never offered, whatever the disk shows", async () => {
		const install = await makeDamagedInstall();
		const openedFailure: StartupFailure = { ...failure, storeOpened: true, storeReady: false };
		const app = await createRecoveryApp({ ...bootDeps, failure: openedFailure, actions: fakeActions(install.dataDir, install.dbPath) });
		const res = await app.request(RECOVERY_STATUS_PATH, { headers: localHeaders() });
		const body = (await res.json()) as { recovery: { startAnyway: { available: boolean; evidence: string | null } } };
		expect(body.recovery.startAnyway.available).toBe(false);
		expect(body.recovery.startAnyway.evidence).toBeNull();
	});

	test("in the exit window the offer folds shut — the same damaged disk that offers before the staging", async () => {
		const { dataDir, dbPath } = await installWithArchive();
		const app = await createRecoveryApp({
			...bootDeps,
			failure,
			actions: fakeActions(dataDir, dbPath, { readRunningMigrationJournal: readJournalFromFile(dbPath) }),
		});
		// The status before any staging: no marker, not offered.
		const before = (await (await app.request(RECOVERY_STATUS_PATH, { headers: localHeaders() })).json()) as {
			recovery: { startAnyway: { available: boolean } };
		};
		expect(before.recovery.startAnyway.available).toBe(false);

		// A completed staging schedules the exit; the marker it wrote is
		// WELL-FORMED — damage it and add unexplained material, so only the
		// exit window can be what keeps the offer shut.
		const staged = await app.request(RECOVERY_RESTORE_PATH, {
			method: "POST",
			headers: { ...localHeaders(), [RECOVERY_TOKEN_HEADER]: TOKEN, "Content-Type": "application/json" },
			body: JSON.stringify({ name: ARCHIVE_NAME }),
		});
		expect(staged.status).toBe(200);
		await Bun.write(pendingRestoreMarkerPath(dataDir), GARBLED_MARKER);
		await mkdir(join(dataDir, "backups", REPLACED_DIR_NAME), { recursive: true });

		const after = (await (await app.request(RECOVERY_STATUS_PATH, { headers: localHeaders() })).json()) as {
			recovery: { startAnyway: { available: boolean } };
		};
		expect(after.recovery.startAnyway.available).toBe(false);
	});

	test("without actions the read-only status carries the choice as not offered — one contract shape", async () => {
		const app = await createRecoveryApp({ ...bootDeps, failure });
		const res = await app.request(RECOVERY_STATUS_PATH, { headers: localHeaders() });
		expect(res.status).toBe(200);
		const body = (await res.json()) as { recovery: { startAnyway: { available: boolean; evidence: string | null } } };
		expect(body.recovery.startAnyway).toEqual({ available: false, evidence: null });
	});
});

// ── The status's damaged-note refusal fact (OF-9) ────────────────────────────
// The screen cannot tell a damaged-marker refusal from a begun swap's refusal
// by itself — the reason codes are the server's ONE list
// (DAMAGED_MARKER_REFUSAL_REASONS), and a second derivation in the web would
// be copy #2. The status carries the derivation as the wire fact
// `refusedOverDamagedMarker`; these pins walk its cases through the real
// route, over the real damaged install.

describe("the recovery status's refusedOverDamagedMarker fact (OF-9)", () => {
	type RefusalFactBody = { recovery: { refusedOverDamagedMarker: boolean } };

	test("over a damaged marker whose swap material stands unexplained: true — beside the standing offer", async () => {
		const install = await makeDamagedInstall();
		const app = await createRecoveryApp({ ...bootDeps, failure, actions: fakeActions(install.dataDir, install.dbPath) });
		const res = await app.request(RECOVERY_STATUS_PATH, { headers: localHeaders() });
		expect(res.status).toBe(200);
		const body = (await res.json()) as RefusalFactBody & { recovery: { startAnyway: { available: boolean } } };
		expect(body.recovery.refusedOverDamagedMarker).toBe(true);
		expect(body.recovery.startAnyway.available).toBe(true);
	});

	test("a begun swap's refusal (swap_failed) over the same disk: false — the retry can finish or undo that swap", async () => {
		const install = await makeDamagedInstall();
		const swapFailedFailure: StartupFailure = { ...failure, restoreAtThisStart: { status: "failed", reason: "swap_failed" } };
		const app = await createRecoveryApp({ ...bootDeps, failure: swapFailedFailure, actions: fakeActions(install.dataDir, install.dbPath) });
		const body = (await (await app.request(RECOVERY_STATUS_PATH, { headers: localHeaders() })).json()) as RefusalFactBody;
		expect(body.recovery.refusedOverDamagedMarker).toBe(false);
	});

	test("a start that never answered over a marker (restoreAtThisStart null): false", async () => {
		const install = await makeDamagedInstall();
		const noOutcomeFailure: StartupFailure = { ...failure, restoreAtThisStart: null };
		const app = await createRecoveryApp({ ...bootDeps, failure: noOutcomeFailure, actions: fakeActions(install.dataDir, install.dbPath) });
		const body = (await (await app.request(RECOVERY_STATUS_PATH, { headers: localHeaders() })).json()) as RefusalFactBody;
		expect(body.recovery.refusedOverDamagedMarker).toBe(false);
	});

	test("an applied outcome of this start is never the damaged-note refusal", async () => {
		const install = await makeDamagedInstall();
		const appliedFailure: StartupFailure = { ...failure, restoreAtThisStart: { status: "applied", reason: null } };
		const app = await createRecoveryApp({ ...bootDeps, failure: appliedFailure, actions: fakeActions(install.dataDir, install.dbPath) });
		const body = (await (await app.request(RECOVERY_STATUS_PATH, { headers: localHeaders() })).json()) as RefusalFactBody;
		expect(body.recovery.refusedOverDamagedMarker).toBe(false);
	});

	test("the read-only app derives the same fact from the failure alone — one contract shape in both branches", async () => {
		const damagedApp = await createRecoveryApp({ ...bootDeps, failure });
		const damagedBody = (await (await damagedApp.request(RECOVERY_STATUS_PATH, { headers: localHeaders() })).json()) as RefusalFactBody;
		expect(damagedBody.recovery.refusedOverDamagedMarker).toBe(true);

		const otherFailure: StartupFailure = { ...failure, restoreAtThisStart: { status: "failed", reason: "swap_failed" } };
		const otherApp = await createRecoveryApp({ ...bootDeps, failure: otherFailure });
		const otherBody = (await (await otherApp.request(RECOVERY_STATUS_PATH, { headers: localHeaders() })).json()) as RefusalFactBody;
		expect(otherBody.recovery.refusedOverDamagedMarker).toBe(false);
	});
});

// ── The start-anyway route ───────────────────────────────────────────────────

describe("the start-anyway route (OF-6)", () => {
	test("restore cannot replace the marker during set-aside or during the resulting rerun", async () => {
		const install = await damagedInstallWithArchive();
		const moving = Promise.withResolvers<void>();
		const move = Promise.withResolvers<void>();
		const retry = Promise.withResolvers<void>();
		const retryFailed = Promise.withResolvers<void>();
		let scheduled = 0;
		const app = await createRecoveryApp({
			...bootDeps, failure,
			actions: fakeActions(install.dataDir, install.dbPath, {
				readRunningMigrationJournal: install.readJournal,
				rename: async (from, to) => { moving.resolve(); await move.promise; await rename(from, to); },
				retry: () => retry.promise,
				log: (message) => { if (message.includes("retried start failed")) retryFailed.resolve(); },
				scheduleShutdown: () => { scheduled += 1; },
			}),
		});
		const starting = app.request(RECOVERY_START_ANYWAY_PATH, startAnywayInit());
		await moving.promise;
		let duringMove: Response;
		try {
			duringMove = await app.request(RECOVERY_RESTORE_PATH, restoreInit());
		} finally {
			move.resolve();
		}
		expect((await starting).status).toBe(202);
		const [setAside] = await setAsideNames(install.backupsDir);
		try {
			expect(await readFile(join(install.backupsDir, setAside ?? ""), "utf-8")).toBe(GARBLED_MARKER);
			expect(duringMove.status).toBe(409);
			expect((await refusalReasonOf(duringMove)).reason).toBe("retry_in_progress");
			const duringRerun = await app.request(RECOVERY_RESTORE_PATH, restoreInit());
			expect(duringRerun.status).toBe(409);
			expect((await refusalReasonOf(duringRerun)).reason).toBe("retry_in_progress");
			expect(await exists(install.markerPath)).toBe(false);
			expect(scheduled).toBe(0);
		} finally {
			retry.reject(new Error("injected rerun failure"));
			await retryFailed.promise;
		}
		const staged = await app.request(RECOVERY_RESTORE_PATH, restoreInit());
		expect(staged.status).toBe(200);
		expect(JSON.parse(await readFile(install.markerPath, "utf-8"))).toMatchObject({ origin: "recovery", sourceArchive: ARCHIVE_NAME });
		expect(scheduled).toBe(1);
	});

	test("restore owns the marker from staging through shutdown grace", async () => {
		const install = await damagedInstallWithArchive();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let scheduled = 0;
		let reruns = 0;
		const app = await createRecoveryApp({
			...bootDeps, failure,
			actions: fakeActions(install.dataDir, install.dbPath, {
				readRunningMigrationJournal: async () => {
					entered.resolve();
					await release.promise;
					return install.readJournal();
				},
				retry: async () => { reruns += 1; },
				scheduleShutdown: () => { scheduled += 1; },
			}),
		});
		const restoring = app.request(RECOVERY_RESTORE_PATH, restoreInit());
		await entered.promise;
		try {
			for (const path of [RECOVERY_START_ANYWAY_PATH, RECOVERY_RETRY_PATH]) {
				const refused = await app.request(path, startAnywayInit());
				expect(refused.status).toBe(409);
				expect((await refusalReasonOf(refused)).reason).toBe("staging_in_progress");
			}
			expect(await readFile(install.markerPath, "utf-8")).toBe(GARBLED_MARKER);
		} finally {
			release.resolve();
			await restoring;
		}
		expect((await restoring).status).toBe(200);
		const markerBytes = await readFile(install.markerPath, "utf-8");
		expect(JSON.parse(markerBytes)).toMatchObject({ origin: "recovery", sourceArchive: ARCHIVE_NAME });
		for (const path of [RECOVERY_START_ANYWAY_PATH, RECOVERY_RETRY_PATH, RECOVERY_RESTORE_PATH]) {
			const refused = await app.request(path, startAnywayInit());
			expect(refused.status).toBe(409);
			expect((await refusalReasonOf(refused)).reason).toBe("exit_scheduled");
		}
		expect(await readFile(install.markerPath, "utf-8")).toBe(markerBytes);
		expect(await setAsideNames(install.backupsDir)).toEqual([]);
		expect(reruns).toBe(0);
		expect(scheduled).toBe(1);
	});

	test.each([
		[RECOVERY_RETRY_PATH, 202, "retry_in_progress"],
		[RECOVERY_RESTORE_PATH, 200, "exit_scheduled"],
	] as const)("a parked restore body does not block %s or stage after it", async (path, status, reason) => {
		const install = await damagedInstallWithArchive();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let scheduled = 0;
		const app = await createRecoveryApp({
			...bootDeps, failure,
			actions: fakeActions(install.dataDir, install.dbPath, {
				readRunningMigrationJournal: install.readJournal,
				scheduleShutdown: () => { scheduled += 1; },
			}),
		});
		const body = new ReadableStream<Uint8Array>({
			async pull(controller) {
				entered.resolve();
				await release.promise;
				controller.enqueue(new TextEncoder().encode(JSON.stringify({ name: ARCHIVE_NAME })));
				controller.close();
			},
		}, { highWaterMark: 0 });
		const restoring = app.request(RECOVERY_RESTORE_PATH, restoreInit(body));
		await entered.promise;
		let markerBeforeRelease: string;
		try {
			expect((await app.request(path, restoreInit())).status).toBe(status);
			markerBeforeRelease = await readFile(install.markerPath, "utf-8");
		} finally {
			release.resolve();
			await restoring;
		}
		const refused = await restoring;
		expect(refused.status).toBe(409);
		expect((await refusalReasonOf(refused)).reason).toBe(reason);
		expect(await readFile(install.markerPath, "utf-8")).toBe(markerBeforeRelease);
		expect(scheduled).toBe(status === 200 ? 1 : 0);
	});

	test("the confirmed press: 202 before the rerun, exactly one thing moved, the record carries the warning — the audit's happy path", async () => {
		const install = await makeDamagedInstall();
		const before = await dataDirSnapshot(install.dataDir);
		let retryCalls = 0;
		// A holder, not a bare `let`: the assignment happens inside the promise
		// executor, which TS's control flow cannot see (the recovery-app idiom).
		const retryGate: { release: () => void } = { release: () => {} };
		const parkedRetry = new Promise<void>((resolve) => {
			retryGate.release = resolve;
		});
		const app = await createRecoveryApp({
			...bootDeps,
			failure,
			actions: fakeActions(install.dataDir, install.dbPath, {
				retry: () => {
					retryCalls += 1;
					return parkedRetry;
				},
			}),
		});

		const res = await app.request(RECOVERY_START_ANYWAY_PATH, startAnywayInit());
		expect(res.status).toBe(202);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.json()).toEqual({ accepted: true });
		// The rerun runs exactly once, in the background (the answer did not
		// wait on it — the parked promise proves that).
		expect(retryCalls).toBe(1);

		// The marker is GONE from the path the boot reads…
		expect(await exists(install.markerPath)).toBe(false);
		// …and stands aside, byte for byte — never deleted.
		const setAsides = await setAsideNames(install.backupsDir);
		expect(setAsides).toHaveLength(1);
		const setAsideName = setAsides[0] ?? "";
		expect(await readFile(join(install.backupsDir, setAsideName), "utf-8")).toBe(GARBLED_MARKER);

		// EXACTLY ONE thing moved: the only file REMOVED is the marker, the
		// only files ADDED are its byte-identical set-aside and the action's
		// own record write — the replaced folder (the only copy the old
		// install may have) and the user's control file are byte-identical.
		const after = await dataDirSnapshot(install.dataDir);
		const addedOrChanged = [...after.keys()].filter((key) => before.get(key) !== after.get(key)).sort();
		const removed = [...before.keys()].filter((key) => !after.has(key)).sort();
		expect(removed).toEqual(["backups/pending-restore.json"]);
		expect(addedOrChanged).toEqual([`backups/${setAsideName}`, "backups/restore-result.json"].sort());
		expect(before.has(`backups/${setAsideName}`)).toBe(false);

		// The record the Data section reads: the forced start's own shape.
		const record = JSON.parse(await readFile(pendingRestoreResultPath(install.dataDir), "utf-8")) as Record<string, unknown>;
		expect(record["status"]).toBe("failed");
		expect(record["reason"]).toBe("damaged_marker_start_anyway");
		expect(record["mode"]).toBeNull();
		expect(record["nonce"]).toBeNull();
		expect(record["restorePoint"]).toBeNull();
		expect(record["movedAsideDir"]).toBeNull();
		expect(record["appliedCount"]).toBe(0);
		expect(typeof record["finishedAt"]).toBe("string");
		// The technical detail names the unexplained material AND where the
		// damaged marker went.
		const detail = String(record["detail"]);
		expect(detail).toContain(REPLACED_DIR_NAME);
		expect(detail).toContain(setAsideName);

		retryGate.release();
	});

	test("a non-local peer gets the bare 403 and nothing moves", async () => {
		const install = await makeDamagedInstall();
		const app = await createRecoveryApp({ ...bootDeps, failure, actions: fakeActions(install.dataDir, install.dbPath) });
		const res = await app.request(RECOVERY_START_ANYWAY_PATH, {
			method: "POST",
			headers: { ...remoteHeaders(), [RECOVERY_TOKEN_HEADER]: TOKEN },
		});
		expect(res.status).toBe(403);
		const body = await refusalReasonOf(res);
		expect(body.kind).toBe("Forbidden");
		expect(body.reason).toBeUndefined();
		expect(body.message).not.toContain(TOKEN);
		expect(await exists(install.markerPath)).toBe(true);
		expect(await setAsideNames(install.backupsDir)).toEqual([]);
	});

	test("a wrong or missing token is the named 403 and nothing moves", async () => {
		const install = await makeDamagedInstall();
		const app = await createRecoveryApp({ ...bootDeps, failure, actions: fakeActions(install.dataDir, install.dbPath) });
		for (const token of [undefined, "wrong-token"]) {
			const headers: Record<string, string> = { ...localHeaders() };
			if (token !== undefined) headers[RECOVERY_TOKEN_HEADER] = token;
			const res = await app.request(RECOVERY_START_ANYWAY_PATH, { method: "POST", headers });
			expect(res.status, token ?? "missing token").toBe(403);
			const body = await refusalReasonOf(res);
			expect(body.reason).toBe("token_mismatch");
		}
		expect(await exists(install.markerPath)).toBe(true);
		expect(await setAsideNames(install.backupsDir)).toEqual([]);
	});

	test("the choice re-verified at action time: a stale screen's press answers the named 409 — the marker removed between status and press", async () => {
		const install = await makeDamagedInstall();
		let retryCalls = 0;
		const app = await createRecoveryApp({
			...bootDeps,
			failure,
			actions: fakeActions(install.dataDir, install.dbPath, {
				retry: () => {
					retryCalls += 1;
					return Promise.resolve();
				},
			}),
		});
		// The status says the choice stands…
		const status = (await (await app.request(RECOVERY_STATUS_PATH, { headers: localHeaders() })).json()) as {
			recovery: { startAnyway: { available: boolean } };
		};
		expect(status.recovery.startAnyway.available).toBe(true);
		// …then the disk changes under the stale screen.
		await rm(install.markerPath, { force: true });
		const res = await app.request(RECOVERY_START_ANYWAY_PATH, startAnywayInit());
		expect(res.status).toBe(409);
		const body = await refusalReasonOf(res);
		expect(body.reason).toBe("start_anyway_unavailable");
		expect(retryCalls).toBe(0);
	});

	test("never offered over a marker the hook CAN act on — the press refuses and the journal stays", async () => {
		const install = await makeDamagedInstall();
		await writeWellFormedMarker(install.dataDir);
		let retryCalls = 0;
		const app = await createRecoveryApp({
			...bootDeps,
			failure,
			actions: fakeActions(install.dataDir, install.dbPath, {
				retry: () => {
					retryCalls += 1;
					return Promise.resolve();
				},
			}),
		});
		const res = await app.request(RECOVERY_START_ANYWAY_PATH, startAnywayInit());
		expect(res.status).toBe(409);
		const body = await refusalReasonOf(res);
		expect(body.reason).toBe("start_anyway_unavailable");
		expect(retryCalls).toBe(0);
		// The begun swap's journal is untouched — the hook's own reconcile
		// decides, never a forced start.
		expect(await isFile(install.markerPath)).toBe(true);
		expect(await setAsideNames(install.backupsDir)).toEqual([]);
	});

	test("never offered without the live database — the press refuses and nothing moves", async () => {
		const install = await makeDamagedInstall();
		await rm(install.dbPath, { force: true });
		let retryCalls = 0;
		const app = await createRecoveryApp({
			...bootDeps,
			failure,
			actions: fakeActions(install.dataDir, install.dbPath, {
				retry: () => {
					retryCalls += 1;
					return Promise.resolve();
				},
			}),
		});
		const res = await app.request(RECOVERY_START_ANYWAY_PATH, startAnywayInit());
		expect(res.status).toBe(409);
		const body = await refusalReasonOf(res);
		expect(body.reason).toBe("start_anyway_unavailable");
		expect(retryCalls).toBe(0);
		expect(await exists(install.markerPath)).toBe(true);
		expect(await setAsideNames(install.backupsDir)).toEqual([]);
	});

	test("a failure whose attempt opened the store answers the retry route's own named 409 — never a forced start past the open", async () => {
		const install = await makeDamagedInstall();
		const openedFailure: StartupFailure = { ...failure, storeOpened: true, storeReady: false };
		let retryCalls = 0;
		const app = await createRecoveryApp({
			...bootDeps,
			failure: openedFailure,
			actions: fakeActions(install.dataDir, install.dbPath, {
				retry: () => {
					retryCalls += 1;
					return Promise.resolve();
				},
			}),
		});
		const res = await app.request(RECOVERY_START_ANYWAY_PATH, startAnywayInit());
		expect(res.status).toBe(409);
		const body = await refusalReasonOf(res);
		expect(body.reason).toBe("retry_not_safe");
		expect(retryCalls).toBe(0);
		expect(await exists(install.markerPath)).toBe(true);
		expect(await setAsideNames(install.backupsDir)).toEqual([]);
	});

	test("in the exit window the press answers the named 409 — the staging completed, the process is leaving", async () => {
		const { dataDir, dbPath } = await installWithArchive();
		let retryCalls = 0;
		const app = await createRecoveryApp({
			...bootDeps,
			failure,
			actions: fakeActions(dataDir, dbPath, {
				readRunningMigrationJournal: readJournalFromFile(dbPath),
				retry: () => {
					retryCalls += 1;
					return Promise.resolve();
				},
			}),
		});
		const staged = await app.request(RECOVERY_RESTORE_PATH, {
			method: "POST",
			headers: { ...localHeaders(), [RECOVERY_TOKEN_HEADER]: TOKEN, "Content-Type": "application/json" },
			body: JSON.stringify({ name: ARCHIVE_NAME }),
		});
		expect(staged.status).toBe(200);
		const res = await app.request(RECOVERY_START_ANYWAY_PATH, startAnywayInit());
		expect(res.status).toBe(409);
		const body = await refusalReasonOf(res);
		expect(body.reason).toBe("exit_scheduled");
		expect(retryCalls).toBe(0);
	});

	test("a failed set-aside rename answers the named 422 — the marker stays at its path, nothing recorded, the flag cleared", async () => {
		const install = await makeDamagedInstall();
		const app = await createRecoveryApp({
			...bootDeps,
			failure,
			actions: fakeActions(install.dataDir, install.dbPath, {
				rename: async () => {
					throw new Error("injected set-aside rename failure");
				},
			}),
		});
		const res = await app.request(RECOVERY_START_ANYWAY_PATH, startAnywayInit());
		expect(res.status).toBe(422);
		const body = await refusalReasonOf(res);
		expect(body.kind).toBe("Unprocessable");
		expect(body.reason).toBe("set_aside_failed");
		// The marker stays — the boot refuses over it exactly as before.
		expect(await readFile(install.markerPath, "utf-8")).toBe(GARBLED_MARKER);
		expect(await setAsideNames(install.backupsDir)).toEqual([]);
		expect(await exists(pendingRestoreResultPath(install.dataDir))).toBe(false);
		// The in-flight flag did not stick: the next press is refused on the
		// ACTION's grounds (the rename fails again), never as already running.
		const second = await app.request(RECOVERY_START_ANYWAY_PATH, startAnywayInit());
		expect(second.status).toBe(422);
		expect((await refusalReasonOf(second)).reason).toBe("set_aside_failed");
	});

	test("one rerun at a time, across BOTH doors: a start-anyway in flight refuses the retry route with the same flag", async () => {
		const install = await makeDamagedInstall();
		let retryCalls = 0;
		// The same holder idiom: the executor writes what a bare `let` cannot.
		const retryGate: { release: () => void } = { release: () => {} };
		const parkedRetry = new Promise<void>((resolve) => {
			retryGate.release = resolve;
		});
		const app = await createRecoveryApp({
			...bootDeps,
			failure,
			actions: fakeActions(install.dataDir, install.dbPath, {
				retry: () => {
					retryCalls += 1;
					return parkedRetry;
				},
			}),
		});
		const first = await app.request(RECOVERY_START_ANYWAY_PATH, startAnywayInit());
		expect(first.status).toBe(202);
		expect(retryCalls).toBe(1);
		// The retry route answers with the SAME shared flag…
		const viaRetry = await app.request(RECOVERY_RETRY_PATH, startAnywayInit());
		expect(viaRetry.status).toBe(409);
		expect((await refusalReasonOf(viaRetry)).reason).toBe("retry_in_progress");
		// …and so does a second start-anyway.
		const second = await app.request(RECOVERY_START_ANYWAY_PATH, startAnywayInit());
		expect(second.status).toBe(409);
		expect((await refusalReasonOf(second)).reason).toBe("retry_in_progress");
		expect(retryCalls).toBe(1);
		// The rerun settled: both doors admit again.
		retryGate.release();
		let admitted = await app.request(RECOVERY_RETRY_PATH, startAnywayInit());
		for (let spins = 0; admitted.status !== 202 && spins < 100; spins += 1) {
			admitted = await app.request(RECOVERY_RETRY_PATH, startAnywayInit());
		}
		expect(admitted.status).toBe(202);
		expect(retryCalls).toBe(2);
	});

	test("the choice stands only over THIS start's own damaged-marker refusal — a begun swap's refusal or a start that never answered never offers it", async () => {
		const install = await makeDamagedInstall();
		// The disk shows the full choice, but THIS start's recorded outcome is
		// a begun swap's refusal — the offer stays shut and the press refuses
		// before anything moves.
		const swapFailedFailure: StartupFailure = {
			...failure,
			restoreAtThisStart: { status: "failed", reason: "swap_failed" },
		};
		const app = await createRecoveryApp({ ...bootDeps, failure: swapFailedFailure, actions: fakeActions(install.dataDir, install.dbPath) });
		const status = (await (await app.request(RECOVERY_STATUS_PATH, { headers: localHeaders() })).json()) as {
			recovery: { startAnyway: { available: boolean; evidence: string | null } };
		};
		expect(status.recovery.startAnyway.available).toBe(false);
		expect(status.recovery.startAnyway.evidence).toBeNull();
		const res = await app.request(RECOVERY_START_ANYWAY_PATH, startAnywayInit());
		expect(res.status).toBe(409);
		expect((await refusalReasonOf(res)).reason).toBe("start_anyway_unavailable");
		// Nothing moved, nothing recorded.
		expect(await readFile(install.markerPath, "utf-8")).toBe(GARBLED_MARKER);
		expect(await setAsideNames(install.backupsDir)).toEqual([]);

		// A start that never answered over a marker (no restore outcome of
		// this start) — the same refusal, whatever the disk shows.
		const noOutcomeFailure: StartupFailure = { ...failure, restoreAtThisStart: null };
		const app2 = await createRecoveryApp({ ...bootDeps, failure: noOutcomeFailure, actions: fakeActions(install.dataDir, install.dbPath) });
		const status2 = (await (await app2.request(RECOVERY_STATUS_PATH, { headers: localHeaders() })).json()) as {
			recovery: { startAnyway: { available: boolean } };
		};
		expect(status2.recovery.startAnyway.available).toBe(false);
		const res2 = await app2.request(RECOVERY_START_ANYWAY_PATH, startAnywayInit());
		expect(res2.status).toBe(409);
		expect((await refusalReasonOf(res2)).reason).toBe("start_anyway_unavailable");
		expect(await readFile(install.markerPath, "utf-8")).toBe(GARBLED_MARKER);
		expect(await setAsideNames(install.backupsDir)).toEqual([]);
	});

	test("after the confirmed press the REAL boot over the same disk is ordinary — the hook finds no marker and the boot's gate proceeds", async () => {
		const install = await makeDamagedInstall();
		const retryGate: { release: () => void } = { release: () => {} };
		const parkedRetry = new Promise<void>((resolve) => {
			retryGate.release = resolve;
		});
		const app = await createRecoveryApp({
			...bootDeps,
			failure,
			actions: fakeActions(install.dataDir, install.dbPath, {
				retry: () => parkedRetry,
			}),
		});
		const res = await app.request(RECOVERY_START_ANYWAY_PATH, startAnywayInit());
		expect(res.status).toBe(202);
		expect(await exists(install.markerPath)).toBe(false);

		// The next start runs the REAL hook and the REAL liveness reader
		// through the boot's own gate: no marker at the path, nothing
		// recorded, no refusal — the boot proceeds to the store open. The
		// marker path is clear, so nothing reports a restore of that start.
		const { error, events } = await runBootWrapper(install.dataDir, install.dbPath);
		expect(error).toBeNull();
		expect(events).toEqual([]);
		expect(await readLiveRestoreMarker(install.dataDir)).toBeNull();

		// The record survives the start: the Data section still reads the
		// approved warning beside the ordinary app.
		const record = JSON.parse(await readFile(pendingRestoreResultPath(install.dataDir), "utf-8")) as Record<string, unknown>;
		expect(record["status"]).toBe("failed");
		expect(record["reason"]).toBe("damaged_marker_start_anyway");

		// A belt-proof in the same breath: a boot over a still-live marker
		// (this disk before the action would have been one) refuses with the
		// typed refusal — the ordinary-start pin above is meaningful exactly
		// because of that contrast.
		const liveInstall = await makeDamagedInstall();
		const live = await runBootWrapper(liveInstall.dataDir, liveInstall.dbPath);
		expect(live.error).toBeInstanceOf(StartupRefusedError);
		expect(live.events).toEqual([{ type: "pending-restore", status: "failed", reason: "corrupt_marker" }]);
		retryGate.release();
	});
});
