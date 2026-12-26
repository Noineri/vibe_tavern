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
import { writeLibraryStamp } from "../src/server/data-directory/library-stamp.js";
import {
	mintLibraryIdentity,
	newSelectionRecord,
	readLocationSelection,
	writeLocationSelection,
	type LibraryIdentity,
	type LocationSelectionRecord,
} from "../src/server/data-directory/selection-store.js";
import {
	applyPendingBootSwitch,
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
