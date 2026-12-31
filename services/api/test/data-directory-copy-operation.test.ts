/**
 * DS-7 — the copy operation (`domain/data-directory/copy-operation.ts`)
 * over disposable synthetic roots: the whole journey a settled library
 * takes into a verified target — the coordination (one copy at a time, the
 * restore hold, an in-flight update, the writers drain), the reservation
 * and its refusals, the snapshot with its integrity and relationship
 * checks, the bounded stream, the verification, the same-volume
 * publication that never replaces foreign contents, and the staged
 * pending choice through the ONE selection-store transition. Every world
 * is its own `vt-ds7-op-` mkdtemp root: a real template-backed VT database
 * (createDb), synthetic content files, a synthetic vault, a package seed
 * that never travels and a junction that is recorded, never followed.
 *
 * The volume-failure injections (disk full, a removed drive) and the
 * mid-copy interference class (late writes, staged corruption, the
 * collision) are pinned in data-directory-copy-failures.test.ts, the row's
 * own self-check file. The coordinator's process-global state is reset
 * around every test (the restore hold's discipline); the open databases
 * close in `afterAll` (the DB suite's own rule).
 */
import { describe, expect, it, beforeEach, afterEach, afterAll } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import { createDb, type AppDb } from "@vibe-tavern/db";
import {
	COPY_IN_PROGRESS,
	__resetCopyOperationForTests,
	getActiveCopyOperation,
	requestCopyCancellation,
	runCopyOperation,
	type CopyOperationInput,
	type CopyOperationResult,
} from "../src/domain/data-directory/copy-operation.js";
import { copyOperationPaths, claimCopyOperation, readCopyJournal, recordCopyPhase, type CopyClaim } from "../src/domain/data-directory/copy-journal.js";
import { beginPortableCompositionMovement, endPortableCompositionMovement } from "../src/domain/data-directory/portable-composition-guard.js";
import { inspectTarget, type TargetInspection, type TargetInspectionInput } from "../src/domain/data-directory/target-inspection.js";
import { confirmInitialSelection, identityForLibraryToken, mintLibraryIdentity, newSelectionRecord, readLocationSelection, writeLocationSelection } from "../src/server/data-directory/selection-store.js";
import { LIBRARY_STAMP_FILENAME, readLibraryStamp, writeLibraryStamp } from "../src/server/data-directory/library-stamp.js";
import { getCurrentVersion } from "../src/server/updater.js";
import { __resetRestoreHoldForTests, beginRestoreApply, beginRestorePreparation, completeRestoreStaging, type RestoreHoldState } from "../src/domain/backup/restore-hold.js";
import { runUnderRestoreHold } from "../src/domain/backup/restore-service.js";
import { createRestoreHoldMiddleware } from "../src/server/restore-hold-middleware.js";
import { UpdateOrchestrator } from "../src/domain/update/update-orchestrator.js";
import { domainErrorToJson, httpStatusForDomainError, isDomainError } from "../src/shared/errors.js";

const SOURCE_TOKEN = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const OPERATION = "99999999-9999-4999-8999-999999999999";
const OTHER_OPERATION = "88888888-8888-4888-8888-888888888888";

const readJournal = async () => ({ lastCreatedAt: 1, appliedMigrationCount: 1 });

const openDbs: AppDb[] = [];
afterAll(async () => {
	for (const db of openDbs.splice(0)) db.$client.close();
});

/** The synthetic source library: a real VT database with one character, a
 *  stamped identity, content in three categories, a synthetic vault, a
 *  package seed that never travels, and a junction that is recorded. */
async function plantSource(root: string): Promise<{ dataDir: string; liveDbPath: string; db: AppDb }> {
	const dataDir = join(root, "source-data");
	await mkdir(join(dataDir, "assets"), { recursive: true });
	await mkdir(join(dataDir, "logs"), { recursive: true });
	await mkdir(join(dataDir, "models/cache"), { recursive: true });
	await mkdir(join(dataDir, "local-provider-auth"), { recursive: true });
	const db = await createDb(join(dataDir, "vibe-tavern.db"));
	openDbs.push(db);
	db.$client.run("INSERT INTO characters (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)", [
		"char-fixture",
		"Fixture Character",
		"2026-12-01T00:00:00.000Z",
		"2026-12-01T00:00:00.000Z",
	]);
	// One helper pairing with its profile binding — the portable
	// disconnect's real cargo (copy-credential-policy.test.ts's rows).
	db.$client.run(
		"INSERT INTO provider_profiles (id, name, provider_preset, endpoint, api_key, oauth_account_id, oauth_link_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
		["prov-fixture", "Fixture Provider", "openrouter", "https://example.invalid", "sk-fixture-key", "reg-fixture", "link-fixture", "2026-12-02T00:00:00.000Z", "2026-12-02T00:00:00.000Z"],
	);
	db.$client.run(
		"INSERT INTO provider_oauth_registrations (id, issuer, subject, client_id, display_label, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
		["reg-fixture", "https://issuer.invalid", "subject-fixture", "client-fixture", "Fixture account", "2026-12-02T00:00:00.000Z", "2026-12-02T00:00:00.000Z"],
	);
	db.$client.run(
		"INSERT INTO provider_oauth_links (id, alias, remote_instance_id, local_account_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
		["link-fixture", "phone", "remote-instance-fixture", "reg-fixture", "2026-12-02T00:00:00.000Z", "2026-12-02T00:00:00.000Z"],
	);
	await writeFile(join(dataDir, "assets", "portrait.png"), "portrait-bytes");
	await writeFile(join(dataDir, "logs", "app.log"), "log-line\n");
	await writeFile(join(dataDir, "models", "cache", "model.bin"), "cache-bytes");
	await writeFile(join(dataDir, "local-provider-auth", "vault.json"), "{\"synthetic\":true}");
	// The seed is a package marker — never library content, never copied.
	await writeFile(join(dataDir, ".vibe-tavern-fresh-install.json"), "{\"seed\":true}");
	await mkdir(join(dataDir, "themes-target"));
	await symlink(join(dataDir, "themes-target"), join(dataDir, "themes-link"), process.platform === "win32" ? "junction" : "dir");
	await writeLibraryStamp(dataDir, SOURCE_TOKEN);
	return { dataDir, liveDbPath: join(dataDir, "vibe-tavern.db"), db };
}

interface World {
	readonly root: string;
	readonly dataDir: string;
	readonly liveDbPath: string;
	readonly db: AppDb;
	readonly settingsFile: string;
	readonly target: string;
	/** The preview's NARROWED empty answer — the runtime guard in freshWorld
	 *  throws on any other kind, so the type carries the narrowing every
	 *  `preview.target` read needs (the union member owns the facts). */
	readonly preview: Extract<TargetInspection, { kind: "empty" }>;
	readonly inspection: TargetInspectionInput;
}

async function freshWorld(options: { stamped?: boolean; targetExists?: boolean } = {}): Promise<World> {
	const root = await mkdtemp(join(tmpdir(), "vt-ds7-op-"));
	const source = await plantSource(root);
	if (options.stamped === false) {
		// An unstamped library: the operation mints and stamps the copy's own.
		await rm(join(source.dataDir, LIBRARY_STAMP_FILENAME), { force: true });
	}
	const target = join(root, "destination", "VibeTavern");
	if (options.targetExists === true) {
		// The folder dialog answered an existing EMPTY folder: the preview
		// itself sees it, and the publication clears it for the rename.
		await mkdir(target, { recursive: true });
	}
	const inspection: TargetInspectionInput = {
		target,
		activeRoot: source.dataDir,
		inspectionScratchDir: join(root, "scratch"),
		readRunningMigrationJournal: readJournal,
	};
	const preview = await inspectTarget(inspection);
	if (preview.kind !== "empty") throw new Error(`the fresh world's target must preview as empty; got ${preview.kind}`);
	return { root, ...source, settingsFile: join(root, "settings", "location.json"), target, preview, inspection };
}

function inputFor(world: World, overrides: Partial<CopyOperationInput> = {}): CopyOperationInput {
	return {
		mode: "same-pc",
		sourceDataDir: world.dataDir,
		liveDbPath: world.liveDbPath,
		target: world.target,
		preview: world.preview.target,
		inspection: world.inspection,
		operationId: OPERATION,
		settingsFile: world.settingsFile,
		...overrides,
	};
}

/** Confirm the record the same-PC staging requires — the install works in
 *  the source library, its identity the source's own token. */
async function confirmSourceRecord(world: World): Promise<void> {
	await confirmInitialSelection(world.settingsFile, {
		activeLocation: world.dataDir,
		activeIdentity: identityForLibraryToken(SOURCE_TOKEN),
	});
}

function publishedOf(result: CopyOperationResult): Extract<CopyOperationResult, { status: "published" }> {
	if (result.status !== "published") throw new Error(`expected a published copy; got ${JSON.stringify(result)}`);
	return result;
}

function refusedOf(result: CopyOperationResult): Extract<CopyOperationResult, { status: "refused" }> {
	if (result.status !== "refused") throw new Error(`expected a refusal; got ${JSON.stringify(result)}`);
	return result;
}

beforeEach(() => {
	__resetCopyOperationForTests();
	__resetRestoreHoldForTests();
});
afterEach(() => {
	__resetCopyOperationForTests();
	__resetRestoreHoldForTests();
});
afterAll(() => {
	__resetCopyOperationForTests();
	__resetRestoreHoldForTests();
});

describe("the same-PC journey — a verified target is published, the source stays", () => {
	it("publishes the snapshot, the content and the identity, and stages the pending choice", async () => {
		const world = await freshWorld();
		await confirmSourceRecord(world);
		const result = publishedOf(await runCopyOperation(inputFor(world)));

		// The target holds the library: the DB (the snapshot, not the raw
		// trio), the content categories, the vault — and never the seed.
		const db = new Database(join(world.target, "vibe-tavern.db"));
		try {
			expect((db.query("PRAGMA integrity_check").get() as Record<string, unknown>)["integrity_check"]).toBe("ok");
			expect((db.query("SELECT COUNT(*) AS count FROM characters").get() as { count: number }).count).toBe(1);
		} finally {
			db.close();
		}
		expect(await Bun.file(join(world.target, "assets", "portrait.png")).text()).toBe("portrait-bytes");
		expect(await Bun.file(join(world.target, "logs", "app.log")).text()).toBe("log-line\n");
		expect(await Bun.file(join(world.target, "models", "cache", "model.bin")).text()).toBe("cache-bytes");
		expect(await Bun.file(join(world.target, "local-provider-auth", "vault.json")).text()).toBe("{\"synthetic\":true}");
		expect(await Bun.file(join(world.target, ".vibe-tavern-fresh-install.json")).exists()).toBe(false);
		expect(await Bun.file(join(world.target, "vibe-tavern.db-wal")).exists()).toBe(false);

		// The identity rode: the published library's own stamp carries the
		// source's token, and the result's confirmed identity is the copied
		// library's (the corrections' line — read from the copy, not the source).
		// The publication is the copy's own write (DS-3b): the published stamp
		// names THIS build's version, and the source's own stamp stays as it
		// was (a pre-DS-3b write — the version fact null there).
		const targetStamp = await readLibraryStamp(world.target);
		expect(targetStamp?.libraryToken).toBe(SOURCE_TOKEN);
		expect(targetStamp?.appVersion).toBe(getCurrentVersion());
		expect((await readLibraryStamp(world.dataDir))?.appVersion).toBeNull();
		expect(result.confirmedIdentity.libraryToken).toBe(SOURCE_TOKEN);
		expect(result.target).toBe(world.preview.target.real);

		// The switch is staged, not applied: the record carries the pending
		// choice scoped to this operation, the active location untouched.
		const record = await readLocationSelection(world.settingsFile);
		if (record.status !== "ok") throw new Error(`expected an ok record; got ${JSON.stringify(record)}`);
		expect(record.record.pendingChoice).toEqual({ location: world.preview.target.real, operationId: OPERATION, chosenAt: expect.any(String) });
		expect(record.record.activeLocation).toBe(world.dataDir);
		expect(result.pendingChoice).toEqual({ staged: true });

		// The skipped ride as facts; the counts are the walk's own.
		expect(result.skipped.map((entry) => entry.path)).toContain("themes-link");
		expect(result.filesCopied).toBe(5);
		expect(result.bytesCopied).toBeGreaterThan(0);

		// The operation's own material is gone; the source keeps its tree.
		expect(await Bun.file(copyOperationPaths(world.preview.target.real).journal).exists()).toBe(false);
		expect(await Bun.file(join(world.dataDir, "assets", "portrait.png")).text()).toBe("portrait-bytes");
	});

	it("publishes over an existing EMPTY target directory — the preview's ordinary answer", async () => {
		const world = await freshWorld({ targetExists: true });
		await confirmSourceRecord(world);
		const result = publishedOf(await runCopyOperation(inputFor(world)));
		expect(await Bun.file(join(world.target, "assets", "portrait.png")).exists()).toBe(true);
		expect(result.pendingChoice).toEqual({ staged: true });
	});

	// The aliased-machine class (PR72_WINDOWS_PATHS): the preview ran on the
	// on-disk spelling while the inspection inputs re-run a CASE-ALIASED
	// spelling of the same folder — one folder, two spellings, exactly what
	// an 8.3 short name, a SUBST drive or a case alias hands the wiring. The
	// guard compares IDENTITY (both sides' real paths, case-folded per the
	// platform), so the operation runs and completes; the spelled comparison
	// threw target_inspection_mismatch here and refused every operation on
	// such a machine. On a case-sensitive host the aliased spelling IS a
	// different (missing) folder, and the guard must keep its teeth there.
	it("compares a case-aliased target by filesystem identity", async () => {
		const world = await freshWorld({ targetExists: true });
		await confirmSourceRecord(world);
		const destination = dirname(world.target);
		const aliasedSpelling = join(
			join(dirname(destination), basename(destination).toUpperCase()),
			basename(world.target).toUpperCase(),
		);
		const input = inputFor(world, { inspection: { ...world.inspection, target: aliasedSpelling } });
		if (process.platform !== "win32") {
			await expect(runCopyOperation(input)).rejects.toMatchObject({ details: { reason: "target_inspection_mismatch" } });
			return;
		}
		const result = publishedOf(await runCopyOperation(input));
		expect(result.status).toBe("published");
		expect(result.target).toBe(world.preview.target.real);
		expect(result.pendingChoice).toEqual({ staged: true });
	});

	it("rejects distinct target and inspection locations", async () => {
		const world = await freshWorld({ targetExists: true });
		await expect(runCopyOperation(inputFor(world, {
			inspection: { ...world.inspection, target: join(world.root, "other") },
		}))).rejects.toMatchObject({ details: { reason: "target_inspection_mismatch" } });
		expect(getActiveCopyOperation()).toBeNull();
	});

	it("stages over a MISSING record by anchoring it to the booted root first (DS-8, the owner's agreement of 2026-12-25) — removing the override later opens the same library", async () => {
		// A boot that ran under VIBE_TAVERN_DATA_DIR: no record was ever
		// written. The copy publishes, and the tail ANCHORS the record to the
		// booted root before staging — the staging-refused path for a missing
		// record is gone, replaced by the re-anchor.
		const world = await freshWorld();
		const result = publishedOf(await runCopyOperation(inputFor(world)));

		expect(result.pendingChoice).toEqual({ staged: true });
		const record = await readLocationSelection(world.settingsFile);
		if (record.status !== "ok") throw new Error(`expected an ok record; got ${JSON.stringify(record)}`);
		expect(record.record.activeLocation).toBe(world.dataDir);
		expect(record.record.activeIdentity.libraryToken).toBe(SOURCE_TOKEN);
		expect(record.record.completedInitialization).toBe(true);
		expect(record.record.previousWorkingLocation).toBeNull();
		expect(record.record.pendingChoice?.operationId).toBe(OPERATION);
	});

	it("re-anchors an established record that names another location — the displaced location keeps its identity as the previous working location", async () => {
		// The override case: the record names a previously confirmed location,
		// but THIS boot opened the override's root (the copy's source). The
		// tail anchors the record to the booted root before staging, so
		// removing the variable later never changes the library by surprise —
		// and the displaced location survives, identity-checked, as the
		// previous working location.
		const world = await freshWorld();
		const displaced = await mkdtemp(join(tmpdir(), "vt-ds7-op-displaced-"));
		const displacedIdentity = mintLibraryIdentity();
		await writeLocationSelection(world.settingsFile, {
			...newSelectionRecord({
				activeLocation: displaced,
				activeIdentity: displacedIdentity,
				completedInitialization: true,
			}),
		});

		const result = publishedOf(await runCopyOperation(inputFor(world)));

		expect(result.pendingChoice).toEqual({ staged: true });
		const record = await readLocationSelection(world.settingsFile);
		if (record.status !== "ok") throw new Error(`expected an ok record; got ${JSON.stringify(record)}`);
		expect(record.record.activeLocation).toBe(world.dataDir);
		expect(record.record.activeIdentity.libraryToken).toBe(SOURCE_TOKEN);
		expect(record.record.previousWorkingLocation?.location).toBe(displaced);
		expect(record.record.previousWorkingLocation?.identity.libraryToken).toBe(displacedIdentity.libraryToken);
		expect(record.record.pendingChoice?.location).toBe(world.preview.target.real);
	});

	it("stamps the copy's OWN identity where the source library had none", async () => {
		const world = await freshWorld({ stamped: false });
		await confirmSourceRecord(world);
		const result = publishedOf(await runCopyOperation(inputFor(world)));
		const targetStamp = await readLibraryStamp(world.target);
		if (targetStamp === null) throw new Error("the minted stamp did not land in the published copy");
		// The minted token is the published library's own — the source keeps
		// nothing (it had nothing), and the confirmed identity names it. The
		// mint carries the running version (DS-3b).
		expect(targetStamp.libraryToken).toBe(result.confirmedIdentity.libraryToken);
		expect(targetStamp.libraryToken).not.toBe(SOURCE_TOKEN);
		expect(targetStamp.appVersion).toBe(getCurrentVersion());
	});

	it("portable copy: the access material never rides, the pairings disconnect, no choice is staged", async () => {
		const world = await freshWorld();
		const result = publishedOf(await runCopyOperation(inputFor(world, { mode: "portable", settingsFile: undefined })));
		expect(await Bun.file(join(world.target, "local-provider-auth", "vault.json")).exists()).toBe(false);
		expect(await Bun.file(join(world.target, "assets", "portrait.png")).exists()).toBe(true);
		// The clone's LIVE database carries the deliberate disconnect: the
		// seeded pairing, its link and the profile's binding are gone.
		expect(result.disconnectedPairings).toEqual({ clearedRegistrations: 1, clearedLinks: 1, nulledProfileBindings: 1 });
		const db = new Database(join(world.target, "vibe-tavern.db"));
		try {
			expect((db.query("SELECT COUNT(*) AS count FROM provider_oauth_registrations").get() as { count: number }).count).toBe(0);
			expect((db.query("SELECT COUNT(*) AS count FROM characters").get() as { count: number }).count).toBe(1);
		} finally {
			db.close();
		}
		expect(result.pendingChoice).toBe(null);
	});
});

describe("the coordination — nothing starts beside the exclusive boundary", () => {
	it("refuses while the restore hold is active, whatever its state", async () => {
		// The loop's label is the hold state's OWN type — the refusal's
		// `holdState` fact is that union (an optional property), and the
		// comparison must read like-with-like.
		const states: readonly [RestoreHoldState, () => void][] = [
			["preparing", beginRestorePreparation],
			["staged", () => {
				beginRestorePreparation();
				completeRestoreStaging();
			}],
			["applying", () => {
				beginRestorePreparation();
				beginRestoreApply();
			}],
		];
		for (const [state, begin] of states) {
			const world = await freshWorld();
			await confirmSourceRecord(world);
			begin();
			const refused = refusedOf(await runCopyOperation(inputFor(world)));
			expect(refused.reason, state).toBe("restore_hold_active");
			expect(refused.holdState, state).toBe(state);
			__resetRestoreHoldForTests();
		}
	});

	it("refuses while a self-update is in flight", async () => {
		const world = await freshWorld();
		await confirmSourceRecord(world);
		const refused = refusedOf(await runCopyOperation(inputFor(world, { updateInFlight: () => true })));
		expect(refused.reason).toBe("update_in_progress");
	});

	it("refuses when the writers never settle, with the waited fact", async () => {
		const world = await freshWorld();
		await confirmSourceRecord(world);
		const refused = refusedOf(await runCopyOperation(inputFor(world, {
			serverBusy: () => true,
			drainTimeoutMs: 120,
		})));
		expect(refused.reason).toBe("writers_active");
		expect((refused.waitedMs ?? 0)).toBeGreaterThanOrEqual(120);
	});

	it("drains a busy moment and proceeds", async () => {
		const world = await freshWorld();
		await confirmSourceRecord(world);
		let busy = true;
		const result = publishedOf(await runCopyOperation(inputFor(world, {
			serverBusy: () => {
				const was = busy;
				busy = false;
				return was;
			},
		})));
		expect(result.status).toBe("published");
	});

	it("refuses a second copy while the first runs — deterministically, from the same tick", async () => {
		const world = await freshWorld();
		await confirmSourceRecord(world);
		let busy = true;
		const first = runCopyOperation(inputFor(world, { serverBusy: () => busy }));
		// The admission and the active-set are one synchronous block: the
		// first operation is already the process's copy before its first
		// await, with no sleep needed to observe it.
		expect(getActiveCopyOperation()?.operationId).toBe(OPERATION);
		const second = refusedOf(await runCopyOperation(inputFor(world)));
		expect(second.reason).toBe(COPY_IN_PROGRESS);
		expect(getActiveCopyOperation()).not.toBeNull();

		busy = false;
		const firstResult = await first;
		expect(firstResult.status).toBe("published");
		expect(getActiveCopyOperation()).toBeNull();
	});

	it("refuses while a portable composition movement runs — the reverse direction, the composition's half", async () => {
		const world = await freshWorld();
		await confirmSourceRecord(world);
		// The composition's process slot, held the way its own movements hold
		// it (the exported pair every movement claims through, same-tick):
		// the copy never starts beside an active composition — the frame's
		// other direction, the composition's movements refusing beside a
		// running copy being their own family's pins.
		beginPortableCompositionMovement(OPERATION, join(world.root, "AnotherPackage"));
		try {
			const refused = refusedOf(await runCopyOperation(inputFor(world)));
			expect(refused.reason).toBe(COPY_IN_PROGRESS);
			expect(refused.detail).toContain("portable composition");
		} finally {
			endPortableCompositionMovement();
		}
		// The boundary is the slot alone: with it clear the same copy
		// proceeds, nothing durable was touched by the refusal.
		const result = publishedOf(await runCopyOperation(inputFor(world)));
		expect(result.status).toBe("published");
	});

	it("the restore staging gate refuses while a copy runs — the same boundary, the restore's half", async () => {
		const world = await freshWorld();
		await confirmSourceRecord(world);
		let busy = true;
		const first = runCopyOperation(inputFor(world, { serverBusy: () => busy }));
		let gateError: unknown;
		try {
			await runUnderRestoreHold(async () => "staged a restore");
		} catch (error) {
			gateError = error;
		} finally {
			busy = false;
			await first;
		}
		if (!(gateError instanceof Error)) throw new Error(`expected the restore gate to refuse; got ${JSON.stringify(gateError)}`);
		expect(isDomainError(gateError)).toBe(true);
		expect((gateError as { details?: { reason?: string } }).details?.reason).toBe(COPY_IN_PROGRESS);
	});

	it("the update trigger refuses while a copy runs", async () => {
		const world = await freshWorld();
		await confirmSourceRecord(world);
		let busy = true;
		const first = runCopyOperation(inputFor(world, { serverBusy: () => busy }));
		const trigger = new UpdateOrchestrator(() => "npm").triggerUpdate();
		busy = false;
		await first;
		expect(trigger).toEqual({ accepted: false, reason: COPY_IN_PROGRESS });
	});

	it("the write-refusing middleware holds writes while a copy runs and passes reads", async () => {
		const world = await freshWorld();
		await confirmSourceRecord(world);
		let busy = true;
		const first = runCopyOperation(inputFor(world, { serverBusy: () => busy }));
		const app = new Hono()
			.onError((error, c) => {
				if (isDomainError(error)) {
					return c.json(domainErrorToJson(error), new Response(null, { status: httpStatusForDomainError(error) }));
				}
				return c.json({ error: { kind: "Internal", message: String(error) } }, 500);
			})
			.use("*", createRestoreHoldMiddleware())
			.get("/probe", (c) => c.json({ reached: "get" }))
			.post("/probe", (c) => c.json({ reached: "post" }))
			.post("/api/backup/upload", (c) => c.json({ reached: "upload" }))
			.post("/api/data-directory/operations/status", (c) => c.json({ reached: "progress poll" }))
			.post("/api/data-directory/operations/cancel", (c) => c.json({ reached: "cancel" }));
		try {
			const read = await app.request("/probe");
			expect(read.status).toBe(200);
			const write = await app.request("/probe", { method: "POST" });
			expect(write.status).toBe(503);
			const envelope = (await write.json()) as { error: { details?: { reason?: string } } };
			expect(envelope.error.details?.reason).toBe(COPY_IN_PROGRESS);
			// The owner's repair path passes, exactly as under the restore hold.
			const upload = await app.request("/api/backup/upload", { method: "POST" });
			expect(upload.status).toBe(200);
			// The copy's OWN lifecycle routes pass — the progress poll and the
			// cancel request reach their handlers while the copy runs (held,
			// the progress bar froze for the whole move and the stop button
			// answered failure; found by the built-artifact matrix smoke).
			const progress = await app.request("/api/data-directory/operations/status", { method: "POST" });
			expect(progress.status).toBe(200);
			const stop = await app.request("/api/data-directory/operations/cancel", { method: "POST" });
			expect(stop.status).toBe(200);
		} finally {
			busy = false;
			await first;
		}
		expect(getActiveCopyOperation()).toBeNull();
	});
});

describe("the reservation — a second operation never lands on the same target", () => {
	it("refuses with the holder's facts and leaves the holder's journal standing", async () => {
		const world = await freshWorld();
		await confirmSourceRecord(world);
		const claim: CopyClaim = await claimCopyOperation(world.preview.target.real, { operationId: OTHER_OPERATION });
		expect(claim.status).toBe("claimed");
		const refused = refusedOf(await runCopyOperation(inputFor(world)));
		expect(refused.reason).toBe("target_reserved");
		expect(refused.holderOperationId).toBe(OTHER_OPERATION);
		// The other operation's material is untouched — never cleaned by us.
		const paths = copyOperationPaths(world.preview.target.real);
		expect(await Bun.file(paths.journal).exists()).toBe(true);
	});

	it("refuses its OWN resumed operation when the journal says the target is already published", async () => {
		const world = await freshWorld();
		await confirmSourceRecord(world);
		await claimCopyOperation(world.preview.target.real, { operationId: OPERATION });
		await recordCopyPhase(world.preview.target.real, OPERATION, { phase: "published", publishedAt: "2026-12-26T12:00:00.000Z" });
		const refused = refusedOf(await runCopyOperation(inputFor(world)));
		expect(refused.reason).toBe("target_reserved");
		expect(refused.detail).toContain("published");
	});

	it("refuses a target that changed after the preview — never publishes onto it", async () => {
		const world = await freshWorld();
		await confirmSourceRecord(world);
		// The destination came to EXIST between the preview and the
		// operation — an empty directory where the preview saw none: the
		// recheck answers a different world. (An OCCUPIED target answers
		// DS-7b's own earlier refusal, pinned below.)
		await mkdir(world.target, { recursive: true });
		const refused = refusedOf(await runCopyOperation(inputFor(world)));
		expect(refused.reason).toBe("target_changed_after_preview");
		// Nothing was touched: the directory stands exactly as planted.
		expect((await readdir(world.target)).length).toBe(0);
	});

	it("refuses a previewed directory replaced by a file without touching it", async () => {
		const world = await freshWorld({ targetExists: true });
		await rm(world.target, { recursive: true });
		await writeFile(world.target, "foreign file");
		const refused = refusedOf(await runCopyOperation(inputFor(world)));
		expect(refused.reason).toBe("target_changed_after_preview");
		expect(await Bun.file(world.target).text()).toBe("foreign file");
	});

	it("keeps the typed recheck refusal when the same target disappears", async () => {
		const world = await freshWorld({ targetExists: true });
		await rm(world.target, { recursive: true });
		const refused = refusedOf(await runCopyOperation(inputFor(world)));
		expect(refused.reason).toBe("target_changed_after_preview");
		expect(await Bun.file(join(world.target, "vibe-tavern.db")).exists()).toBe(false);
	});

	it("refuses an OCCUPIED target with target_occupied at once — before any byte is staged (DS-7b)", async () => {
		const world = await freshWorld();
		await confirmSourceRecord(world);
		// A foreign file lands in the destination between the preview and
		// the operation: the target is occupied, not merely changed.
		await mkdir(world.target, { recursive: true });
		await writeFile(join(world.target, "foreign.txt"), "not ours");
		const streamed: string[] = [];
		const refused = refusedOf(await runCopyOperation(inputFor(world, {
			onFileStreamed: async (relativePath) => {
				streamed.push(relativePath);
			},
		})));
		expect(refused.reason).toBe("target_occupied");
		// Not one file streamed: the refusal answered before the staging
		// began, with the publication's own wording (one spelling).
		expect(streamed).toEqual([]);
		expect(refused.detail).toBe("the target holds 1 entry that are not this operation's — never replaced");
		// The foreign contents stand exactly as planted; the fresh claim
		// released — nothing durable beside them.
		expect(await Bun.file(join(world.target, "foreign.txt")).text()).toBe("not ours");
		expect(await readCopyJournal(world.target)).toMatchObject({ status: "missing" });
	});

	it("refuses a source whose stamp a newer Vibe Tavern wrote and cannot be read", async () => {
		const world = await freshWorld();
		await confirmSourceRecord(world);
		await writeFile(join(world.dataDir, LIBRARY_STAMP_FILENAME), JSON.stringify({ formatVersion: 99, libraryToken: "not-a-uuid" }));
		const refused = refusedOf(await runCopyOperation(inputFor(world)));
		expect(refused.reason).toBe("newer_stamp_unreadable");
	});
});

describe("cancellation — honoured before publication, refused after it", () => {
	it("cancels mid-stream, cleans the operation's own material, touches nothing else", async () => {
		const world = await freshWorld();
		await confirmSourceRecord(world);
		const result = await runCopyOperation(inputFor(world, {
			onFileStreamed: (relativePath) => {
				if (relativePath === "assets/portrait.png") requestCopyCancellation(OPERATION);
			},
		}));
		expect(result).toEqual({ status: "cancelled" });
		// Only positively identified operation-owned files were cleaned.
		expect(await Bun.file(copyOperationPaths(world.preview.target.real).journal).exists()).toBe(false);
		const targetStat = await stat(world.target).then(() => true, () => false);
		expect(targetStat).toBe(false);
		// The record carries no pending choice — the switch was never staged.
		const record = await readLocationSelection(world.settingsFile);
		if (record.status !== "ok") throw new Error(`expected an ok record; got ${JSON.stringify(record)}`);
		expect(record.record.pendingChoice).toBeNull();
		// The source is untouched.
		expect(await Bun.file(join(world.dataDir, "assets", "portrait.png")).text()).toBe("portrait-bytes");
	});

	it("refuses the cancellation of an operation that is not running, and past the publication", async () => {
		expect(requestCopyCancellation(OPERATION)).toBe(false);
		const world = await freshWorld();
		await confirmSourceRecord(world);
		const result = await runCopyOperation(inputFor(world));
		expect(result.status).toBe("published");
		// The operation is done: a cancellation request finds nothing running
		// — a published library is never un-published.
		expect(requestCopyCancellation(OPERATION)).toBe(false);
		expect(getActiveCopyOperation()).toBeNull();
	});

	it("an unknown operation's cancellation request is refused", () => {
		expect(requestCopyCancellation(OTHER_OPERATION)).toBe(false);
	});
});

describe("the staged database's checks — only a healthy VT snapshot publishes", () => {
	it("refuses when the staged snapshot fails a named check", async () => {
		const world = await freshWorld();
		await confirmSourceRecord(world);
		// A source database whose snapshot cannot pass the VT identity
		// check: plant a plain SQLite file with no migration journal as
		// the "live database" — the operation must refuse before staging
		// any content beyond the snapshot.
		const brokenDb = join(world.root, "broken.db");
		const plain = new Database(brokenDb);
		plain.run("CREATE TABLE stray (id INTEGER)");
		plain.close();
		const refused = refusedOf(await runCopyOperation(inputFor(world, { liveDbPath: brokenDb })));
		expect(refused.reason).toBe("db_check_failed");
		expect(refused.detail).toContain("migration journal");
		// The operation's own material is cleaned; the source's real
		// database was never touched.
		expect(await Bun.file(copyOperationPaths(world.preview.target.real).journal).exists()).toBe(false);
	});
});
