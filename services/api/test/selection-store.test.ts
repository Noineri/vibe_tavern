/**
 * DS-2_selection_store — the location selection record's store
 * (`server/data-directory/selection-store.ts`): the ONE file that says which
 * library an install works in, kept outside the movable tree at the location
 * policy's `settingsFile` path (never derived here — every test hands the
 * store its own disposable root, never a real settings location).
 *
 * The unit's self-check is the plan's row for DS-2: interrupt writes (a crash
 * mid-write never leaves a half record — the last good record survives, an
 * orphaned temp is invisible, a torn file at the target is rejected) and
 * reject malformed or stale records (a future version, an unsupported
 * version, shape violations, and the state contradiction no transition
 * writes). The read contract follows the pending-restore marker reader's
 * discipline (pending-restore-marker-live.test.ts): the disk's truth, never
 * a throw for any file content or read error, with "exists but unreadable"
 * separated from "absent" (RV-3b's class).
 *
 * mkdtemp `vt-selection-store-` roots; no manual rm (the test:file wrapper's
 * private TEMP root is swept on exit). The store is stateless — every API
 * takes the settings path — so this file needs no registry resets or env
 * restores. The POSIX permission pins skip on win32 exactly as the atomic
 * write's own Windows-only pins do the mirror image
 * (packages/db/test/file-store-atomic-write.test.ts): each platform asserts
 * what only that platform can observe.
 */
import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	LOCATION_SELECTION_FORMAT_VERSION,
	applyPendingChoice,
	cancelPendingChoice,
	confirmInitialSelection,
	mintLibraryIdentity,
	newSelectionRecord,
	parseLocationSelection,
	readLocationSelection,
	reconfirmActiveIdentity,
	returnToPreviousLocation,
	selectionTempPath,
	stagePendingChoice,
	writeLocationSelection,
	type LocationSelectionRecord,
	type LocationSelectionRead,
} from "../src/server/data-directory/selection-store.js";
import { resolveLocationPolicy } from "../src/server/data-directory/location-policy.js";
import { DomainError, type DomainErrorKind } from "../src/shared/errors.js";

const IS_WINDOWS = process.platform === "win32";

const TOKEN_A = "11111111-2222-3333-4444-555555555555";
const TOKEN_B = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const OPERATION_1 = "99999999-8888-7777-6666-555555555555";
const OPERATION_2 = "12345678-abcd-4ef0-1234-6789abcdef01";
const CONFIRMED_AT = "2026-12-25T12:00:00.000Z";

/** A fresh disposable settings location — the store's callers hand it the
 *  policy's `settingsFile`; a test hands it its own root, never a real one. */
async function freshSettings(subpath = join("settings", "location.json")): Promise<{
	root: string;
	settingsFile: string;
}> {
	const root = await mkdtemp(join(tmpdir(), "vt-selection-store-"));
	return { root, settingsFile: join(root, subpath) };
}

/** Write the file DIRECTLY, raw bytes — the reader must trust nothing
 *  beyond the shape, exactly as the marker-live tests lean on that. */
async function writeRawSettings(settingsFile: string, content: string): Promise<void> {
	await mkdir(dirname(settingsFile), { recursive: true });
	await Bun.write(settingsFile, content);
}

/** Run the action and capture its refusal — never a resolved call mistaken
 *  for a pass, and never a second invocation of a side-effecting action. */
async function refusalOf(action: () => Promise<unknown>): Promise<unknown> {
	try {
		await action();
	} catch (error) {
		return error;
	}
	throw new Error("expected the call to refuse; it resolved instead");
}

function expectRefusal(error: unknown, kind: DomainErrorKind, reason: string): void {
	expect(error).toBeInstanceOf(DomainError);
	if (!(error instanceof DomainError)) throw new Error("the refusal is not a DomainError");
	expect(error.kind).toBe(kind);
	expect(error.details?.["reason"]).toBe(reason);
}

/** Narrow a read to its record — a row that expected a readable record and
 *  got a rejection fails HERE, naming the rejection's reason. */
function recordOf(read: LocationSelectionRead): LocationSelectionRecord {
	if (read.status !== "ok") {
		throw new Error(`expected a readable record, got '${read.status}'`);
	}
	return read.record;
}

/** An established record for `root` — the shape every transition starts from. */
function anInitializedRecord(root: string): LocationSelectionRecord {
	return newSelectionRecord({
		activeLocation: join(root, "library"),
		activeIdentity: { libraryToken: TOKEN_A, confirmedAt: CONFIRMED_AT },
		completedInitialization: true,
	});
}

/** A raw hand-built record's JSON — rejection fixtures write it directly. */
function rawRecordJson(root: string, overrides: Record<string, unknown> = {}): string {
	const record: Record<string, unknown> = {
		formatVersion: LOCATION_SELECTION_FORMAT_VERSION,
		activeLocation: join(root, "library"),
		activeIdentity: { libraryToken: TOKEN_A, confirmedAt: CONFIRMED_AT },
		pendingChoice: null,
		previousWorkingLocation: null,
		completedInitialization: true,
		...overrides,
	};
	return `${JSON.stringify(record, null, 2)}\n`;
}

describe("readLocationSelection — the disk's truth, never a throw", () => {
	it("no file — a first launch, not an error", async () => {
		const { settingsFile } = await freshSettings();
		expect(await readLocationSelection(settingsFile)).toEqual({ status: "missing" });
	});

	it("a relative settings path is a wiring bug, refused loudly — never a CWD-anchored 'missing'", async () => {
		const error = await refusalOf(() => readLocationSelection("settings/location.json"));
		expectRefusal(error, "Validation", "settings_file_not_absolute");
	});

	it("a directory at the path exists but cannot be read — rejected as unreadable, never 'missing'", async () => {
		const { settingsFile } = await freshSettings();
		await mkdir(settingsFile, { recursive: true });
		const read = await readLocationSelection(settingsFile);
		expect(read.status).toBe("rejected");
		if (read.status !== "rejected") throw new Error("unreachable");
		expect(read.reason).toBe("unreadable");
	});

	it("unparseable bytes — rejected as malformed, never a plausible record", async () => {
		const { settingsFile } = await freshSettings();
		await writeRawSettings(settingsFile, "{ this is not json");
		const read = await readLocationSelection(settingsFile);
		expect(read.status).toBe("rejected");
		if (read.status !== "rejected") throw new Error("unreachable");
		expect(read.reason).toBe("malformed");
	});

	it("a TORN file at the target — the interrupt class a non-atomic writer could leave — is rejected, never read", async () => {
		const { root, settingsFile } = await freshSettings();
		await writeRawSettings(settingsFile, rawRecordJson(root).slice(0, 24));
		const read = await readLocationSelection(settingsFile);
		expect(read.status).toBe("rejected");
		if (read.status !== "rejected") throw new Error("unreachable");
		expect(read.reason).toBe("malformed");
	});

	it("a parsed non-object (array, string, number) is malformed", async () => {
		for (const content of ["[1,2,3]", '"a string"', "42"]) {
			const { settingsFile } = await freshSettings();
			await writeRawSettings(settingsFile, content);
			const read = await readLocationSelection(settingsFile);
			expect(read.status).toBe("rejected");
			if (read.status !== "rejected") throw new Error("unreachable");
			expect(read.reason).toBe("malformed");
		}
	});
});

describe("stale and future records are refused, never guessed", () => {
	it("a record from a NEWER Vibe Tavern (formatVersion 2) — rejected as newer, the made-by-a-newer-build fact", async () => {
		const { root, settingsFile } = await freshSettings();
		await writeRawSettings(settingsFile, rawRecordJson(root, { formatVersion: 2 }));
		const read = await readLocationSelection(settingsFile);
		expect(read.status).toBe("rejected");
		if (read.status !== "rejected") throw new Error("unreachable");
		expect(read.reason).toBe("newer_version");
	});

	it("an unsupported older version (formatVersion 0) — rejected, never migrated by guess", async () => {
		const { root, settingsFile } = await freshSettings();
		await writeRawSettings(settingsFile, rawRecordJson(root, { formatVersion: 0 }));
		const read = await readLocationSelection(settingsFile);
		expect(read.status).toBe("rejected");
		if (read.status !== "rejected") throw new Error("unreachable");
		expect(read.reason).toBe("unsupported_version");
	});

	it("a non-integer version is malformed shape, not a version verdict", async () => {
		const { root, settingsFile } = await freshSettings();
		await writeRawSettings(settingsFile, rawRecordJson(root, { formatVersion: "1" }));
		const read = await readLocationSelection(settingsFile);
		expect(read.status).toBe("rejected");
		if (read.status !== "rejected") throw new Error("unreachable");
		expect(read.reason).toBe("malformed");
	});

	it("a pending choice on an install that never completed initialization — the contradiction no transition writes — is stale and rejected", async () => {
		const { root, settingsFile } = await freshSettings();
		await writeRawSettings(settingsFile, rawRecordJson(root, {
			completedInitialization: false,
			pendingChoice: { location: join(root, "elsewhere"), operationId: OPERATION_1, chosenAt: CONFIRMED_AT },
		}));
		const read = await readLocationSelection(settingsFile);
		expect(read.status).toBe("rejected");
		if (read.status !== "rejected") throw new Error("unreachable");
		expect(read.reason).toBe("malformed");
	});
});

describe("the record's shape contract", () => {
	it("a complete record round-trips through write → read with equality", async () => {
		const { root, settingsFile } = await freshSettings();
		const record = {
			...anInitializedRecord(root),
			pendingChoice: { location: join(root, "elsewhere"), operationId: OPERATION_1, chosenAt: CONFIRMED_AT },
			previousWorkingLocation: {
				location: join(root, "older-library"),
				identity: { libraryToken: TOKEN_B, confirmedAt: CONFIRMED_AT },
			},
		};
		await writeLocationSelection(settingsFile, record);
		expect(await readLocationSelection(settingsFile)).toEqual({ status: "ok", record });
	});

	it("write NORMALIZES locations — the policy honors the selection only when absolute, so the store persists it absolute and canonical", async () => {
		const { root, settingsFile } = await freshSettings();
		const record = { ...anInitializedRecord(root), activeLocation: join(root, "pick", "..", "library") };
		await writeLocationSelection(settingsFile, record);
		const read = await readLocationSelection(settingsFile);
		expect(recordOf(read).activeLocation).toBe(join(root, "library"));
	});

	it("write refuses a RELATIVE active location — never CWD-anchored into the record — and writes nothing", async () => {
		const { settingsFile } = await freshSettings();
		const error = await refusalOf(() =>
			writeLocationSelection(settingsFile, anInitializedRecord("somewhere/library")),
		);
		expectRefusal(error, "Validation", "location_not_absolute");
		expect(await Bun.file(settingsFile).exists()).toBe(false);
	});

	it("write refuses a record the parser would reject (a non-UUID library token) — the writer never writes what the reader refuses", async () => {
		const { root, settingsFile } = await freshSettings();
		const record = anInitializedRecord(root);
		const badToken = { ...record, activeIdentity: { libraryToken: "not-a-uuid", confirmedAt: CONFIRMED_AT } };
		const error = await refusalOf(() => writeLocationSelection(settingsFile, badToken));
		expectRefusal(error, "Validation", "record_not_writable");
		expect(await Bun.file(settingsFile).exists()).toBe(false);
	});

	it("the stored active location feeds the policy's selectedLocation and wins over the channel default — the DS-1 ↔ DS-2 contract", async () => {
		const { root, settingsFile } = await freshSettings();
		await writeLocationSelection(settingsFile, anInitializedRecord(root));
		const record = recordOf(await readLocationSelection(settingsFile));
		const policy = resolveLocationPolicy({
			platform: process.platform,
			installKind: "inno-setup",
			workingDir: join(root, "shell-cwd"),
			rootDir: join(root, "root-dir"),
			programDir: join(root, "program"),
			osDefaultDataDir: join(root, "os-default"),
			selectedLocation: record.activeLocation,
		});
		expect(policy).toMatchObject({
			managed: true,
			decision: "selected-location",
			dataDir: join(root, "library"),
		});
	});

	it("mintLibraryIdentity mints the identity's shape — a UUID token and a parseable confirmation instant", () => {
		const identity = mintLibraryIdentity();
		expect(identity.libraryToken).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
		expect(Number.isNaN(Date.parse(identity.confirmedAt))).toBe(false);
	});

	it("parseLocationSelection is pure — the same raw object answers the same way twice", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-selection-store-"));
		const raw = JSON.parse(rawRecordJson(root));
		expect(parseLocationSelection(raw)).toEqual(parseLocationSelection(raw));
		expect(parseLocationSelection(raw).status).toBe("ok");
	});
});

describe("per-user permissions — a file only the user may rewrite", () => {
	it.skipIf(IS_WINDOWS)(
		"POSIX: every write leaves the record 0o600 and the settings directory it created 0o700",
		async () => {
			const { root, settingsFile } = await freshSettings();
			await writeLocationSelection(settingsFile, anInitializedRecord(root));
			// A second write proves the REPLACE keeps the mode: the rename lands a
			// fresh inode and the store re-applies the mode every time.
			await stagePendingChoice(settingsFile, { location: join(root, "next"), operationId: OPERATION_1 });
			expect((await stat(settingsFile)).mode & 0o777).toBe(0o600);
			expect((await stat(dirname(settingsFile))).mode & 0o777).toBe(0o700);
		},
	);
});

describe("interrupt writes — a crash never leaves a half record", () => {
	it("a completed write leaves a whole parseable record and no temp file behind", async () => {
		const { root, settingsFile } = await freshSettings();
		await writeLocationSelection(settingsFile, anInitializedRecord(root));
		expect((await recordOf(await readLocationSelection(settingsFile))).activeLocation).toBe(join(root, "library"));
		expect(await Bun.file(selectionTempPath(settingsFile)).exists()).toBe(false);
	});

	it("a crashed NEXT write's orphaned temp is invisible — the last good record survives", async () => {
		const { root, settingsFile } = await freshSettings();
		await writeLocationSelection(settingsFile, anInitializedRecord(root));
		// Simulate the crash between the temp write and the rename: the temp
		// holds the NEXT record's bytes; the rename never ran.
		const orphan = selectionTempPath(settingsFile);
		await Bun.write(orphan, rawRecordJson(root, { activeLocation: join(root, "elsewhere") }));
		const read = await readLocationSelection(settingsFile);
		expect(recordOf(read).activeLocation).toBe(join(root, "library"));
		// The next write still succeeds over the orphan's presence.
		await stagePendingChoice(settingsFile, { location: join(root, "next"), operationId: OPERATION_1 });
		expect(recordOf(await readLocationSelection(settingsFile)).pendingChoice?.operationId).toBe(OPERATION_1);
	});

	it("the FIRST write's crash (no target yet, only the temp) reads as MISSING — a first launch, never a half record", async () => {
		const { root, settingsFile } = await freshSettings(".vibe-tavern-location.json");
		await Bun.write(selectionTempPath(settingsFile), rawRecordJson(root));
		expect(await readLocationSelection(settingsFile)).toEqual({ status: "missing" });
	});

	it("repeated replacements stay complete — every read sees a whole record", async () => {
		const { root, settingsFile } = await freshSettings();
		for (let i = 0; i < 5; i++) {
			await writeLocationSelection(settingsFile, { ...anInitializedRecord(root), activeLocation: join(root, `lib-${i}`) });
			expect(recordOf(await readLocationSelection(settingsFile)).activeLocation).toBe(join(root, `lib-${i}`));
		}
	});
});

describe("confirmInitialSelection — the first-use transaction's completion write", () => {
	it("no record — writes the install's first confirmed library with initialization completed", async () => {
		const { root, settingsFile } = await freshSettings();
		const written = await confirmInitialSelection(settingsFile, {
			activeLocation: join(root, "library"),
			activeIdentity: { libraryToken: TOKEN_A, confirmedAt: CONFIRMED_AT },
		});
		expect(written.completedInitialization).toBe(true);
		expect(written.pendingChoice).toBe(null);
		expect(recordOf(await readLocationSelection(settingsFile))).toEqual(written);
	});

	it("a re-run over the SAME location is allowed — the first-use transaction's crash recovery re-confirms idempotently", async () => {
		const { root, settingsFile } = await freshSettings();
		await confirmInitialSelection(settingsFile, {
			activeLocation: join(root, "library"),
			activeIdentity: { libraryToken: TOKEN_A, confirmedAt: CONFIRMED_AT },
		});
		const rewritten = await confirmInitialSelection(settingsFile, {
			activeLocation: join(root, "library"),
			activeIdentity: { libraryToken: TOKEN_B, confirmedAt: CONFIRMED_AT },
		});
		expect(rewritten.activeIdentity.libraryToken).toBe(TOKEN_B);
	});

	it("a DIFFERENT location over an initialized record is refused — a change goes through the switch flow, never a silent replacement", async () => {
		const { root, settingsFile } = await freshSettings();
		await confirmInitialSelection(settingsFile, {
			activeLocation: join(root, "library"),
			activeIdentity: { libraryToken: TOKEN_A, confirmedAt: CONFIRMED_AT },
		});
		const before = await Bun.file(settingsFile).text();
		const error = await refusalOf(() =>
			confirmInitialSelection(settingsFile, {
				activeLocation: join(root, "elsewhere"),
				activeIdentity: { libraryToken: TOKEN_B, confirmedAt: CONFIRMED_AT },
			}),
		);
		expectRefusal(error, "Conflict", "already_initialized");
		expect(await Bun.file(settingsFile).text()).toBe(before);
	});

	it("a REJECTED record is never silently replaced — corrupt settings block the completion write", async () => {
		const { root, settingsFile } = await freshSettings();
		await writeRawSettings(settingsFile, "{ corrupt");
		const error = await refusalOf(() =>
			confirmInitialSelection(settingsFile, {
				activeLocation: join(root, "library"),
				activeIdentity: { libraryToken: TOKEN_A, confirmedAt: CONFIRMED_AT },
			}),
		);
		expectRefusal(error, "Conflict", "record_rejected");
		expect(await Bun.file(settingsFile).text()).toBe("{ corrupt");
	});

	it("an UNINITIALIZED record is replaced — the crashed first-use transaction's re-run owns it", async () => {
		const { root, settingsFile } = await freshSettings();
		const inFlight = newSelectionRecord({
			activeLocation: join(root, "half-done"),
			activeIdentity: { libraryToken: TOKEN_A, confirmedAt: CONFIRMED_AT },
			completedInitialization: false,
		});
		await writeLocationSelection(settingsFile, inFlight);
		const written = await confirmInitialSelection(settingsFile, {
			activeLocation: join(root, "library"),
			activeIdentity: { libraryToken: TOKEN_B, confirmedAt: CONFIRMED_AT },
		});
		expect(written.activeLocation).toBe(join(root, "library"));
		expect(written.completedInitialization).toBe(true);
	});
});

describe("stagePendingChoice — the ONE way a pending choice enters the record", () => {
	it("stages on an initialized record: pending set with a normalized location, the active location untouched", async () => {
		const { root, settingsFile } = await freshSettings();
		await writeLocationSelection(settingsFile, anInitializedRecord(root));
		const staged = await stagePendingChoice(settingsFile, {
			location: join(root, "next", "..", "elsewhere"),
			operationId: OPERATION_1,
		});
		expect(staged.activeLocation).toBe(join(root, "library"));
		expect(staged.pendingChoice?.location).toBe(join(root, "elsewhere"));
		expect(staged.pendingChoice?.operationId).toBe(OPERATION_1);
		expect(Number.isNaN(Date.parse(staged.pendingChoice?.chosenAt ?? "not a date"))).toBe(false);
	});

	it("requires a readable initialized record: missing, uninitialized and rejected all refuse", async () => {
		const uninitialized = await freshSettings();
		await writeLocationSelection(uninitialized.settingsFile, newSelectionRecord({
			activeLocation: join(uninitialized.root, "library"),
			activeIdentity: { libraryToken: TOKEN_A, confirmedAt: CONFIRMED_AT },
			completedInitialization: false,
		}));
		const missing = await freshSettings();
		const rejected = await freshSettings();
		await writeRawSettings(rejected.settingsFile, "{ corrupt");

		expectRefusal(
			await refusalOf(() => stagePendingChoice(missing.settingsFile, { location: join(missing.root, "x"), operationId: OPERATION_1 })),
			"Conflict",
			"missing_record",
		);
		expectRefusal(
			await refusalOf(() => stagePendingChoice(uninitialized.settingsFile, { location: join(uninitialized.root, "x"), operationId: OPERATION_1 })),
			"Conflict",
			"not_initialized",
		);
		expectRefusal(
			await refusalOf(() => stagePendingChoice(rejected.settingsFile, { location: join(rejected.root, "x"), operationId: OPERATION_1 })),
			"Conflict",
			"record_rejected",
		);
	});

	it("an operationId that is not a UUID is refused as an argument bug — never staged", async () => {
		const { root, settingsFile } = await freshSettings();
		await writeLocationSelection(settingsFile, anInitializedRecord(root));
		const error = await refusalOf(() =>
			stagePendingChoice(settingsFile, { location: join(root, "elsewhere"), operationId: "not-a-uuid" }),
		);
		expectRefusal(error, "Validation", "invalid_operation_id");
	});

	it("a relative staging location is refused — never CWD-anchored — and the record keeps its bytes", async () => {
		const { root, settingsFile } = await freshSettings();
		await writeLocationSelection(settingsFile, anInitializedRecord(root));
		const before = await Bun.file(settingsFile).text();
		const error = await refusalOf(() =>
			stagePendingChoice(settingsFile, { location: "somewhere/library", operationId: OPERATION_1 }),
		);
		expectRefusal(error, "Validation", "location_not_absolute");
		expect(await Bun.file(settingsFile).text()).toBe(before);
	});

	it("restaging REPLACES the previous pending — the coordinator owns operation lifecycles; the store keeps one slot", async () => {
		const { root, settingsFile } = await freshSettings();
		await writeLocationSelection(settingsFile, anInitializedRecord(root));
		await stagePendingChoice(settingsFile, { location: join(root, "first"), operationId: OPERATION_1 });
		const restaged = await stagePendingChoice(settingsFile, { location: join(root, "second"), operationId: OPERATION_2 });
		expect(restaged.pendingChoice?.location).toBe(join(root, "second"));
		expect(restaged.pendingChoice?.operationId).toBe(OPERATION_2);
	});
});

describe("applyPendingChoice — pending becomes active only through its own operation", () => {
	it("the confirmed apply: pending → active, the old active and its identity → previousWorkingLocation, pending cleared", async () => {
		const { root, settingsFile } = await freshSettings();
		await writeLocationSelection(settingsFile, anInitializedRecord(root));
		await stagePendingChoice(settingsFile, { location: join(root, "elsewhere"), operationId: OPERATION_1 });
		const applied = await applyPendingChoice(settingsFile, {
			operationId: OPERATION_1,
			confirmedIdentity: { libraryToken: TOKEN_B, confirmedAt: CONFIRMED_AT },
		});
		expect(applied.activeLocation).toBe(join(root, "elsewhere"));
		expect(applied.activeIdentity.libraryToken).toBe(TOKEN_B);
		expect(applied.previousWorkingLocation).toEqual({
			location: join(root, "library"),
			identity: { libraryToken: TOKEN_A, confirmedAt: CONFIRMED_AT },
		});
		expect(applied.pendingChoice).toBe(null);
		expect(recordOf(await readLocationSelection(settingsFile))).toEqual(applied);
	});

	it("a stale or FOREIGN operationId is refused — another install's pending operation is never followed — and the record keeps its bytes", async () => {
		const { root, settingsFile } = await freshSettings();
		await writeLocationSelection(settingsFile, anInitializedRecord(root));
		await stagePendingChoice(settingsFile, { location: join(root, "elsewhere"), operationId: OPERATION_1 });
		const before = await Bun.file(settingsFile).text();
		const error = await refusalOf(() =>
			applyPendingChoice(settingsFile, {
				operationId: OPERATION_2,
				confirmedIdentity: { libraryToken: TOKEN_B, confirmedAt: CONFIRMED_AT },
			}),
		);
		expectRefusal(error, "Conflict", "operation_id_mismatch");
		expect(await Bun.file(settingsFile).text()).toBe(before);
	});

	it("no pending to apply, or no record at all — named refusals", async () => {
		const { root, settingsFile } = await freshSettings();
		await writeLocationSelection(settingsFile, anInitializedRecord(root));
		expectRefusal(
			await refusalOf(() =>
				applyPendingChoice(settingsFile, {
					operationId: OPERATION_1,
					confirmedIdentity: { libraryToken: TOKEN_B, confirmedAt: CONFIRMED_AT },
				}),
			),
			"Conflict",
			"no_pending_choice",
		);
		const missing = await freshSettings();
		expectRefusal(
			await refusalOf(() =>
				applyPendingChoice(missing.settingsFile, {
					operationId: OPERATION_1,
					confirmedIdentity: { libraryToken: TOKEN_B, confirmedAt: CONFIRMED_AT },
				}),
			),
			"Conflict",
			"missing_record",
		);
	});

	it("a pending choice is INERT on read — nothing auto-promotes it into the active location", async () => {
		const { root, settingsFile } = await freshSettings();
		await writeLocationSelection(settingsFile, anInitializedRecord(root));
		await stagePendingChoice(settingsFile, { location: join(root, "elsewhere"), operationId: OPERATION_1 });
		const read = recordOf(await readLocationSelection(settingsFile));
		expect(read.activeLocation).toBe(join(root, "library"));
		expect(read.pendingChoice?.location).toBe(join(root, "elsewhere"));
	});
});

describe("cancelPendingChoice — removing a pending is also operation-scoped", () => {
	it("the staging operation cancels its own pending: removed, everything else untouched", async () => {
		const { root, settingsFile } = await freshSettings();
		await writeLocationSelection(settingsFile, anInitializedRecord(root));
		await stagePendingChoice(settingsFile, { location: join(root, "elsewhere"), operationId: OPERATION_1 });
		const cancelled = await cancelPendingChoice(settingsFile, OPERATION_1);
		expect(cancelled.pendingChoice).toBe(null);
		expect(cancelled.activeLocation).toBe(join(root, "library"));
		expect(cancelled.previousWorkingLocation).toBe(null);
	});

	it("a mismatched operationId never cancels another operation's pending — the record keeps its bytes", async () => {
		const { root, settingsFile } = await freshSettings();
		await writeLocationSelection(settingsFile, anInitializedRecord(root));
		await stagePendingChoice(settingsFile, { location: join(root, "elsewhere"), operationId: OPERATION_1 });
		const before = await Bun.file(settingsFile).text();
		const error = await refusalOf(() => cancelPendingChoice(settingsFile, OPERATION_2));
		expectRefusal(error, "Conflict", "operation_id_mismatch");
		expect(await Bun.file(settingsFile).text()).toBe(before);
	});

	it("no pending to cancel — a named refusal", async () => {
		const { root, settingsFile } = await freshSettings();
		await writeLocationSelection(settingsFile, anInitializedRecord(root));
		expectRefusal(await refusalOf(() => cancelPendingChoice(settingsFile, OPERATION_1)), "Conflict", "no_pending_choice");
	});
});

describe("reconfirmActiveIdentity — the restore path's re-confirmation (DS-8)", () => {
	it("re-confirms the record's OWN active location with the caller's verified identity — everything else in the record untouched", async () => {
		const { root, settingsFile } = await freshSettings();
		await writeLocationSelection(settingsFile, anInitializedRecord(root));
		await stagePendingChoice(settingsFile, { location: join(root, "elsewhere"), operationId: OPERATION_1 });
		const before = recordOf(await readLocationSelection(settingsFile));

		const reconfirmed = await reconfirmActiveIdentity(settingsFile, {
			activeLocation: join(root, "library"),
			activeIdentity: { libraryToken: TOKEN_B, confirmedAt: CONFIRMED_AT },
		});

		expect(reconfirmed.activeLocation).toBe(join(root, "library"));
		expect(reconfirmed.activeIdentity.libraryToken).toBe(TOKEN_B);
		expect(reconfirmed.pendingChoice?.operationId).toBe(OPERATION_1);
		expect(reconfirmed.previousWorkingLocation).toBe(before.previousWorkingLocation);
		expect(reconfirmed.completedInitialization).toBe(true);
	});

	it("the location must be the record's own active one — a mismatch is a named refusal, the record keeps its bytes", async () => {
		const { root, settingsFile } = await freshSettings();
		await writeLocationSelection(settingsFile, anInitializedRecord(root));
		const before = await Bun.file(settingsFile).text();

		const error = await refusalOf(() =>
			reconfirmActiveIdentity(settingsFile, {
				activeLocation: join(root, "another-library"),
				activeIdentity: { libraryToken: TOKEN_B, confirmedAt: CONFIRMED_AT },
			}),
		);

		expectRefusal(error, "Conflict", "active_location_mismatch");
		expect(await Bun.file(settingsFile).text()).toBe(before);
	});

	it("requires a readable record — missing and rejected both refuse, never overwritten", async () => {
		const missing = await freshSettings();
		expectRefusal(
			await refusalOf(() =>
				reconfirmActiveIdentity(missing.settingsFile, {
					activeLocation: join(missing.root, "library"),
					activeIdentity: { libraryToken: TOKEN_A, confirmedAt: CONFIRMED_AT },
				}),
			),
			"Conflict",
			"missing_record",
		);

		const rejected = await freshSettings();
		await writeRawSettings(rejected.settingsFile, "{ corrupt");
		expectRefusal(
			await refusalOf(() =>
				reconfirmActiveIdentity(rejected.settingsFile, {
					activeLocation: join(rejected.root, "library"),
					activeIdentity: { libraryToken: TOKEN_A, confirmedAt: CONFIRMED_AT },
				}),
			),
			"Conflict",
			"record_rejected",
		);
	});
});

describe("returnToPreviousLocation — the record's own move (DS-8's return)", () => {
	it("the previous slot becomes the active with its recorded identity, and the location being left becomes the new previous", async () => {
		const { root, settingsFile } = await freshSettings();
		const record = anInitializedRecord(root);
		const withPrevious: LocationSelectionRecord = {
			...record,
			previousWorkingLocation: { location: join(root, "the-old-library"), identity: { libraryToken: TOKEN_B, confirmedAt: CONFIRMED_AT } },
		};
		await writeLocationSelection(settingsFile, withPrevious);

		const returned = await returnToPreviousLocation(settingsFile);

		expect(returned.activeLocation).toBe(join(root, "the-old-library"));
		expect(returned.activeIdentity.libraryToken).toBe(TOKEN_B);
		expect(returned.previousWorkingLocation?.location).toBe(join(root, "library"));
		expect(returned.previousWorkingLocation?.identity.libraryToken).toBe(TOKEN_A);
		// Everything else in the record stands as it was.
		expect(returned.pendingChoice).toBe(withPrevious.pendingChoice);
		expect(returned.completedInitialization).toBe(true);
	});

	it("no previous working location — a named refusal; the record keeps its bytes", async () => {
		const { root, settingsFile } = await freshSettings();
		await writeLocationSelection(settingsFile, anInitializedRecord(root));
		const before = await Bun.file(settingsFile).text();

		expectRefusal(await refusalOf(() => returnToPreviousLocation(settingsFile)), "Conflict", "no_previous_location");

		expect(await Bun.file(settingsFile).text()).toBe(before);
	});
});
