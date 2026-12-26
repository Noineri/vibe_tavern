/**
 * DS-8_activate — the switch's boot apply (`server/data-directory/
 * switch-activation.ts`): the plan's row is "Switch on restart or recover
 * without losing either library". The pending choice a copy staged (DS-7)
 * becomes the active location ONLY through this operation-scoped apply at
 * the next boot — the old selection is never lost (it moves into the
 * previous working location WITH its identity), a restart retries the same
 * operation without copying twice (the target's journal is the tie), and an
 * unverified target never activates (the pending stays for a later restart;
 * the partially migrated target is never discarded).
 *
 * Every root is a disposable mkdtemp `vt-swact-` tree: synthetic libraries,
 * synthetic journals, synthetic records — never a real profile directory,
 * never the owner's settings location.
 */
import { describe, expect, it } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	claimCopyOperation,
	copyOperationPaths,
	recordCopyPhase,
	readCopyJournal,
	type CopyOperationPhase,
} from "../src/domain/data-directory/copy-journal.js";
import { readLibraryStamp, writeLibraryStamp } from "../src/server/data-directory/library-stamp.js";
import {
	mintLibraryIdentity,
	newSelectionRecord,
	readLocationSelection,
	stagePendingChoice,
	writeLocationSelection,
	type LibraryIdentity,
	type LocationSelectionRecord,
} from "../src/server/data-directory/selection-store.js";
import {
	anchorRecordToBootedRoot,
	applyPendingBootSwitch,
	cancelPendingSwitch,
	returnToPreviousWorkingLocation,
	type PendingSwitchApply,
} from "../src/server/data-directory/switch-activation.js";

const pathExists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

const OPERATION = crypto.randomUUID();
const OTHER_OPERATION = crypto.randomUUID();

/** A record's read-back helper — every fixture plants valid records. */
async function recordOf(settingsFile: string): Promise<LocationSelectionRecord> {
	const read = await readLocationSelection(settingsFile);
	if (read.status !== "ok") throw new Error(`the planted record must read back ok, got '${read.status}'`);
	return read.record;
}

interface PlantedSwitch {
	readonly settingsFile: string;
	readonly record: LocationSelectionRecord;
}

/** An established install with a staged pending choice pointing at target. */
async function plantedRecordWithPending(target: string): Promise<PlantedSwitch> {
	const root = await mkdtemp(join(tmpdir(), "vt-swact-record-"));
	const settingsFile = join(root, "selection.json");
	const active = await mkdtemp(join(tmpdir(), "vt-swact-active-"));
	const identity = mintLibraryIdentity();
	await writeLocationSelection(settingsFile, {
		...newSelectionRecord({ activeLocation: active, activeIdentity: identity, completedInitialization: true }),
		pendingChoice: { location: target, operationId: OPERATION, chosenAt: new Date().toISOString() },
	});
	return { settingsFile, record: await recordOf(settingsFile) };
}

/** A published copy journal at the target — through the journal's own API,
 *  never hand-written JSON (the phases and the merge are the leaf's). */
async function plantedJournal(target: string, phase: CopyOperationPhase, libraryToken: string): Promise<void> {
	const claim = await claimCopyOperation(target, { operationId: OPERATION });
	if (claim.status !== "claimed" && claim.status !== "reclaimed") {
		throw new Error(`the planted journal must claim, got '${claim.status}'`);
	}
	await recordCopyPhase(target, OPERATION, { phase, libraryToken });
}

describe("applyPendingBootSwitch — the verified copy target", () => {
	it("applies a published target whose stamp matches the journal's token: the active becomes the target, the old active moves into the previous working location with its identity, and the operation directory is released", async () => {
		const target = await mkdtemp(join(tmpdir(), "vt-swact-target-"));
		const stampToken = crypto.randomUUID();
		await writeLibraryStamp(target, stampToken);
		await plantedJournal(target, "published", stampToken);
		const planted = await plantedRecordWithPending(target);

		const outcome = await applyPendingBootSwitch(planted.settingsFile, planted.record);

		const applied = outcome.apply;
		if (applied === null || applied.state !== "applied") {
			throw new Error(`expected an applied switch, got '${JSON.stringify(applied)}'`);
		}
		expect(applied.operationId).toBe(OPERATION);
		expect(applied.target).toBe(target);
		const record = await recordOf(planted.settingsFile);
		expect(record.activeLocation).toBe(target);
		expect(record.activeIdentity.libraryToken).toBe(stampToken);
		expect(record.pendingChoice).toBeNull();
		expect(record.previousWorkingLocation?.location).toBe(planted.record.activeLocation);
		expect(record.previousWorkingLocation?.identity.libraryToken).toBe(planted.record.activeIdentity.libraryToken);
		// The resume's sweep: the applied switch's operation directory is gone.
		expect(await pathExists(copyOperationPaths(target).dir)).toBe(false);
	});

	it("a choice-staged journal is the same published tie — the copy's staging tail answered, the tree stands", async () => {
		const target = await mkdtemp(join(tmpdir(), "vt-swact-target-"));
		const stampToken = crypto.randomUUID();
		await writeLibraryStamp(target, stampToken);
		await plantedJournal(target, "choice-staged", stampToken);
		const planted = await plantedRecordWithPending(target);

		const outcome = await applyPendingBootSwitch(planted.settingsFile, planted.record);

		expect(outcome.apply?.state).toBe("applied");
	});

	it("a target whose stamp differs from the journal's published token is not the library this operation verified — not applied, the record and the journal untouched", async () => {
		const target = await mkdtemp(join(tmpdir(), "vt-swact-target-"));
		await writeLibraryStamp(target, crypto.randomUUID());
		await plantedJournal(target, "published", crypto.randomUUID());
		const planted = await plantedRecordWithPending(target);

		const outcome = await applyPendingBootSwitch(planted.settingsFile, planted.record);

		expect(outcome.apply?.state).toBe("not-applied");
		if (outcome.apply?.state === "not-applied") expect(outcome.apply.refusalReason).toBe("target_stamp_mismatch");
		expect(await recordOf(planted.settingsFile)).toEqual(planted.record);
		expect((await readCopyJournal(target)).status).toBe("ok");
	});

	it("a target with no readable stamp is not applied — never an activation over a folder that is not a stamped library", async () => {
		const target = await mkdtemp(join(tmpdir(), "vt-swact-target-"));
		await plantedJournal(target, "published", crypto.randomUUID());
		const planted = await plantedRecordWithPending(target);

		const outcome = await applyPendingBootSwitch(planted.settingsFile, planted.record);

		expect(outcome.apply?.state).toBe("not-applied");
		if (outcome.apply?.state === "not-applied") expect(outcome.apply.refusalReason).toBe("target_stamp_missing");
		expect(await recordOf(planted.settingsFile)).toEqual(planted.record);
	});

	it("a journal held by another operation is never followed — not applied with the foreign fact", async () => {
		const target = await mkdtemp(join(tmpdir(), "vt-swact-target-"));
		const stampToken = crypto.randomUUID();
		await writeLibraryStamp(target, stampToken);
		const claim = await claimCopyOperation(target, { operationId: OTHER_OPERATION });
		if (claim.status !== "claimed") throw new Error(`the planted journal must claim, got '${claim.status}'`);
		await recordCopyPhase(target, OTHER_OPERATION, { phase: "published", libraryToken: stampToken });
		const planted = await plantedRecordWithPending(target);

		const outcome = await applyPendingBootSwitch(planted.settingsFile, planted.record);

		expect(outcome.apply?.state).toBe("not-applied");
		if (outcome.apply?.state === "not-applied") expect(outcome.apply.refusalReason).toBe("journal_foreign_operation");
		expect(await recordOf(planted.settingsFile)).toEqual(planted.record);
	});

	it("a journal still before the publication boundary is an interrupted copy, not a switch to apply — not applied, the target never re-copied over", async () => {
		const target = await mkdtemp(join(tmpdir(), "vt-swact-target-"));
		const stampToken = crypto.randomUUID();
		await writeLibraryStamp(target, stampToken);
		await plantedJournal(target, "verified", stampToken);
		const planted = await plantedRecordWithPending(target);

		const outcome = await applyPendingBootSwitch(planted.settingsFile, planted.record);

		expect(outcome.apply?.state).toBe("not-applied");
		if (outcome.apply?.state === "not-applied") expect(outcome.apply.refusalReason).toBe("journal_unpublished");
		expect(await recordOf(planted.settingsFile)).toEqual(planted.record);
	});

	it("a journal that exists but cannot be identified is never overwritten or followed — not applied", async () => {
		const target = await mkdtemp(join(tmpdir(), "vt-swact-target-"));
		const stampToken = crypto.randomUUID();
		await writeLibraryStamp(target, stampToken);
		const { journal: journalPath } = copyOperationPaths(target);
		await Bun.write(journalPath, "not a journal this build reads");
		const planted = await plantedRecordWithPending(target);

		const outcome = await applyPendingBootSwitch(planted.settingsFile, planted.record);

		expect(outcome.apply?.state).toBe("not-applied");
		if (outcome.apply?.state === "not-applied") expect(outcome.apply.refusalReason).toBe("journal_unreadable");
		expect(await recordOf(planted.settingsFile)).toEqual(planted.record);
		expect(await pathExists(journalPath)).toBe(true);
	});
});

describe("applyPendingBootSwitch — the connect-existing target (no copy journal)", () => {
	it("a pending choice over a standing stamped library applies without a journal — the connect flow's boot side", async () => {
		const target = await mkdtemp(join(tmpdir(), "vt-swact-connect-"));
		const stampToken = crypto.randomUUID();
		await writeLibraryStamp(target, stampToken);
		const planted = await plantedRecordWithPending(target);

		const outcome = await applyPendingBootSwitch(planted.settingsFile, planted.record);

		expect(outcome.apply?.state).toBe("applied");
		const record = await recordOf(planted.settingsFile);
		expect(record.activeLocation).toBe(target);
		expect(record.activeIdentity.libraryToken).toBe(stampToken);
		expect(record.previousWorkingLocation?.location).toBe(planted.record.activeLocation);
	});

	it("a journal-less target with no stamp is not a library — not applied", async () => {
		const target = await mkdtemp(join(tmpdir(), "vt-swact-empty-"));
		const planted = await plantedRecordWithPending(target);

		const outcome = await applyPendingBootSwitch(planted.settingsFile, planted.record);

		expect(outcome.apply?.state).toBe("not-applied");
		if (outcome.apply?.state === "not-applied") expect(outcome.apply.refusalReason).toBe("target_stamp_missing");
	});
});

describe("applyPendingBootSwitch — no pending, nothing to do", () => {
	it("a record without a pending choice answers null and touches nothing", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-swact-record-"));
		const settingsFile = join(root, "selection.json");
		const active = await mkdtemp(join(tmpdir(), "vt-swact-active-"));
		const identity: LibraryIdentity = mintLibraryIdentity();
		await writeLocationSelection(
			settingsFile,
			newSelectionRecord({ activeLocation: active, activeIdentity: identity, completedInitialization: true }),
		);
		const record = await recordOf(settingsFile);

		const outcome = await applyPendingBootSwitch(settingsFile, record);

		expect(outcome.apply).toBeNull();
		expect(outcome.record).toEqual(record);
		expect(await recordOf(settingsFile)).toEqual(record);
	});
});

describe("anchorRecordToBootedRoot — the staging-side re-anchor (the owner's agreement of 2026-12-25)", () => {
	it("a record already anchored to the booted root is untouched — the ordinary same-PC boot", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-swact-root-"));
		const settingsFile = join(root, "selection.json");
		const active = await mkdtemp(join(tmpdir(), "vt-swact-active-"));
		const identity = mintLibraryIdentity();
		await writeLocationSelection(
			settingsFile,
			newSelectionRecord({ activeLocation: active, activeIdentity: identity, completedInitialization: true }),
		);

		const anchor = await anchorRecordToBootedRoot(settingsFile, {
			dataDir: active,
			identity,
			mintedToken: null,
		});

		expect(anchor.state).toBe("anchored");
		if (anchor.state === "anchored") expect(anchor.record).toEqual(await recordOf(settingsFile));
	});

	it("a MISSING record (a boot that ran under an override) is created anchored to the booted root — so removing the variable later opens the same library", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-swact-root-"));
		const settingsFile = join(root, "selection.json");
		const bootedRoot = await mkdtemp(join(tmpdir(), "vt-swact-booted-"));
		const identity = mintLibraryIdentity();

		const anchor = await anchorRecordToBootedRoot(settingsFile, {
			dataDir: bootedRoot,
			identity,
			mintedToken: null,
		});

		expect(anchor.state).toBe("anchored");
		const record = await recordOf(settingsFile);
		expect(record.activeLocation).toBe(bootedRoot);
		expect(record.activeIdentity.libraryToken).toBe(identity.libraryToken);
		expect(record.completedInitialization).toBe(true);
		expect(record.previousWorkingLocation).toBeNull();
	});

	it("an established record naming ANOTHER location is re-anchored, and the displaced location moves into the previous working location WITH its identity", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-swact-root-"));
		const settingsFile = join(root, "selection.json");
		const oldActive = await mkdtemp(join(tmpdir(), "vt-swact-old-"));
		const oldIdentity = mintLibraryIdentity();
		await writeLocationSelection(
			settingsFile,
			newSelectionRecord({ activeLocation: oldActive, activeIdentity: oldIdentity, completedInitialization: true }),
		);
		const bootedRoot = await mkdtemp(join(tmpdir(), "vt-swact-booted-"));
		const bootedIdentity = mintLibraryIdentity();

		const anchor = await anchorRecordToBootedRoot(settingsFile, {
			dataDir: bootedRoot,
			identity: bootedIdentity,
			mintedToken: null,
		});

		expect(anchor.state).toBe("anchored");
		const record = await recordOf(settingsFile);
		expect(record.activeLocation).toBe(bootedRoot);
		expect(record.activeIdentity.libraryToken).toBe(bootedIdentity.libraryToken);
		expect(record.previousWorkingLocation?.location).toBe(oldActive);
		expect(record.previousWorkingLocation?.identity.libraryToken).toBe(oldIdentity.libraryToken);
	});

	it("the mint case stamps the booted root with the operation's own token — the anchored identity verifies at every later check", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-swact-root-"));
		const settingsFile = join(root, "selection.json");
		// The booted root has NO stamp (a library never confirmed): the copy
		// minted a token for its own tree; the re-anchor stamps the source
		// with the SAME token.
		const bootedRoot = await mkdtemp(join(tmpdir(), "vt-swact-booted-"));
		const minted = mintLibraryIdentity();

		await anchorRecordToBootedRoot(settingsFile, {
			dataDir: bootedRoot,
			identity: minted,
			mintedToken: minted.libraryToken,
		});

		const stamp = await readLibraryStamp(bootedRoot);
		expect(stamp?.libraryToken).toBe(minted.libraryToken);
		const record = await recordOf(settingsFile);
		expect(record.activeIdentity.libraryToken).toBe(minted.libraryToken);
	});

	it("a rejected record is never overwritten, and an in-flight one stays the first-use transaction's", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-swact-root-"));
		const rejectedFile = join(root, "rejected.json");
		await Bun.write(rejectedFile, "{ corrupt");
		const bootedRoot = await mkdtemp(join(tmpdir(), "vt-swact-booted-"));
		const identity = mintLibraryIdentity();

		const rejectedAnchor = await anchorRecordToBootedRoot(rejectedFile, { dataDir: bootedRoot, identity, mintedToken: null });
		expect(rejectedAnchor.state).toBe("untouched");
		if (rejectedAnchor.state === "untouched") expect(rejectedAnchor.reason).toBe("record_rejected");
		expect(await Bun.file(rejectedFile).text()).toBe("{ corrupt");

		const inFlightFile = join(root, "in-flight.json");
		await writeLocationSelection(
			inFlightFile,
			newSelectionRecord({
				activeLocation: join(root, "initializing"),
				activeIdentity: mintLibraryIdentity(),
				completedInitialization: false,
			}),
		);
		const before = await Bun.file(inFlightFile).text();
		const inFlightAnchor = await anchorRecordToBootedRoot(inFlightFile, { dataDir: bootedRoot, identity, mintedToken: null });
		expect(inFlightAnchor.state).toBe("untouched");
		if (inFlightAnchor.state === "untouched") expect(inFlightAnchor.reason).toBe("record_in_flight");
		expect(await Bun.file(inFlightFile).text()).toBe(before);
	});
});

describe("returnToPreviousWorkingLocation — check identity before returning", () => {
	it("returns to the previous location when its stamp carries the recorded identity; the location being left becomes the new previous", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-swact-root-"));
		const settingsFile = join(root, "selection.json");
		const active = await mkdtemp(join(tmpdir(), "vt-swact-active-"));
		const previous = await mkdtemp(join(tmpdir(), "vt-swact-previous-"));
		const activeIdentity = mintLibraryIdentity();
		const previousIdentity = mintLibraryIdentity();
		await writeLibraryStamp(previous, previousIdentity.libraryToken);
		await writeLocationSelection(settingsFile, {
			...newSelectionRecord({ activeLocation: active, activeIdentity: activeIdentity, completedInitialization: true }),
			previousWorkingLocation: { location: previous, identity: previousIdentity },
		});

		const outcome = await returnToPreviousWorkingLocation(settingsFile);

		if (outcome.status !== "returned") throw new Error(`expected a return, got '${JSON.stringify(outcome)}'`);
		expect(outcome.location).toBe(previous);
		const record = await recordOf(settingsFile);
		expect(record.activeLocation).toBe(previous);
		expect(record.activeIdentity.libraryToken).toBe(previousIdentity.libraryToken);
		expect(record.previousWorkingLocation?.location).toBe(active);
		expect(record.previousWorkingLocation?.identity.libraryToken).toBe(activeIdentity.libraryToken);
	});

	it("a previous library whose stamp carries ANOTHER token — a different volume under the same path — refuses, never a silent return", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-swact-root-"));
		const settingsFile = join(root, "selection.json");
		const active = await mkdtemp(join(tmpdir(), "vt-swact-active-"));
		const previous = await mkdtemp(join(tmpdir(), "vt-swact-previous-"));
		await writeLibraryStamp(previous, crypto.randomUUID());
		const previousIdentity = mintLibraryIdentity();
		await writeLocationSelection(settingsFile, {
			...newSelectionRecord({ activeLocation: active, activeIdentity: mintLibraryIdentity(), completedInitialization: true }),
			previousWorkingLocation: { location: previous, identity: previousIdentity },
		});

		const outcome = await returnToPreviousWorkingLocation(settingsFile);

		expect(outcome.status).toBe("refused");
		if (outcome.status === "refused") expect(outcome.reason).toBe("previous_identity_mismatch");
		expect((await recordOf(settingsFile)).activeLocation).toBe(active);
	});

	it("a previous location with no readable stamp, and a record with no previous slot, both refuse by name", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-swact-root-"));
		const settingsFile = join(root, "selection.json");
		const active = await mkdtemp(join(tmpdir(), "vt-swact-active-"));
		const missingPrevious = join(root, "nowhere");
		await writeLocationSelection(settingsFile, {
			...newSelectionRecord({ activeLocation: active, activeIdentity: mintLibraryIdentity(), completedInitialization: true }),
			previousWorkingLocation: { location: missingPrevious, identity: mintLibraryIdentity() },
		});

		const missingOutcome = await returnToPreviousWorkingLocation(settingsFile);
		expect(missingOutcome.status).toBe("refused");
		if (missingOutcome.status === "refused") expect(missingOutcome.reason).toBe("previous_library_missing");

		const noPreviousFile = join(root, "no-previous.json");
		await writeLocationSelection(
			noPreviousFile,
			newSelectionRecord({ activeLocation: active, activeIdentity: mintLibraryIdentity(), completedInitialization: true }),
		);
		const noneOutcome = await returnToPreviousWorkingLocation(noPreviousFile);
		expect(noneOutcome.status).toBe("refused");
		if (noneOutcome.status === "refused") expect(noneOutcome.reason).toBe("no_previous_location");
	});
});

describe("cancelPendingSwitch — operation-scoped, releasing only the operation's own material", () => {
	it("the staging operation cancels its own pending: removed, and the operation directory beside the target released — the target itself stands", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-swact-root-"));
		const settingsFile = join(root, "selection.json");
		const active = await mkdtemp(join(tmpdir(), "vt-swact-active-"));
		await writeLocationSelection(
			settingsFile,
			newSelectionRecord({ activeLocation: active, activeIdentity: mintLibraryIdentity(), completedInitialization: true }),
		);
		const target = await mkdtemp(join(tmpdir(), "vt-swact-target-"));
		await writeLibraryStamp(target, crypto.randomUUID());
		await plantedJournal(target, "published", crypto.randomUUID());
		await stagePendingChoice(settingsFile, { location: target, operationId: OPERATION });

		const outcome = await cancelPendingSwitch(settingsFile, OPERATION);

		if (outcome.status !== "cancelled") throw new Error(`expected a cancellation, got '${JSON.stringify(outcome)}'`);
		expect(outcome.target).toBe(target);
		const record = await recordOf(settingsFile);
		expect(record.pendingChoice).toBeNull();
		expect(record.activeLocation).toBe(active);
		// The operation directory is released; the published target stands.
		expect(await pathExists(copyOperationPaths(target).dir)).toBe(false);
		expect(await pathExists(target)).toBe(true);
	});

	it("another operation's pending is never cancelled, and no pending refuses by name", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-swact-root-"));
		const settingsFile = join(root, "selection.json");
		const active = await mkdtemp(join(tmpdir(), "vt-swact-active-"));
		await writeLocationSelection(
			settingsFile,
			newSelectionRecord({ activeLocation: active, activeIdentity: mintLibraryIdentity(), completedInitialization: true }),
		);
		const target = await mkdtemp(join(tmpdir(), "vt-swact-target-"));
		await stagePendingChoice(settingsFile, { location: target, operationId: OPERATION });

		const foreign = await cancelPendingSwitch(settingsFile, OTHER_OPERATION);
		expect(foreign.status).toBe("refused");
		if (foreign.status === "refused") expect(foreign.reason).toBe("operation_id_mismatch");
		expect((await recordOf(settingsFile)).pendingChoice?.operationId).toBe(OPERATION);

		const noPendingFile = join(root, "no-pending.json");
		await writeLocationSelection(
			noPendingFile,
			newSelectionRecord({ activeLocation: active, activeIdentity: mintLibraryIdentity(), completedInitialization: true }),
		);
		const none = await cancelPendingSwitch(noPendingFile, OPERATION);
		expect(none.status).toBe("refused");
		if (none.status === "refused") expect(none.reason).toBe("no_pending_choice");
	});
});
