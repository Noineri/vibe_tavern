/**
 * DS-7 — the copy operation's journal and reservation
 * (`domain/data-directory/copy-journal.ts`) over disposable roots: the
 * target-keyed operation directory, the claim that refuses another
 * operation and re-claims its own, the phase record's holder check, the
 * release that removes only positively identified operation-owned files,
 * and the marker-reader discipline of the read (missing / rejected / ok,
 * never a throw). Every world is a plain directory under its own
 * `vt-ds7-journal-` mkdtemp root; no env mutations, no sleeps, no
 * registries.
 */
import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import {
	claimCopyOperation,
	copyOperationDir,
	copyOperationPaths,
	COPY_OPERATION_DIR_PREFIX,
	isPublishedCopyPhase,
	parseCopyJournal,
	readCopyJournal,
	recordCopyPhase,
	releaseCopyOperation,
	type CopyClaim,
	type CopyJournal,
	type CopyJournalRead,
} from "../src/domain/data-directory/copy-journal.js";

const OPERATION_A = "11111111-1111-4111-8111-111111111111";
const OPERATION_B = "22222222-2222-4222-8222-222222222222";

async function freshRoot(): Promise<{ root: string; target: string }> {
	const root = await mkdtemp(join(tmpdir(), "vt-ds7-journal-"));
	return { root, target: join(root, "library") };
}

function claimedOf(answer: CopyClaim): Extract<CopyClaim, { status: "claimed" }> {
	if (answer.status !== "claimed") throw new Error(`expected a fresh claim; got ${JSON.stringify(answer)}`);
	return answer;
}

function reservedOf(answer: CopyClaim): Extract<CopyClaim, { status: "reserved" }> {
	if (answer.status !== "reserved") throw new Error(`expected a reserved answer; got ${JSON.stringify(answer)}`);
	return answer;
}

function journalOf(read: CopyJournalRead): CopyJournal {
	if (read.status !== "ok") throw new Error(`expected an ok journal read; got ${JSON.stringify(read)}`);
	return read.journal;
}

describe("the operation directory is target-keyed", () => {
	it("names the directory after the target's parent and basename", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-ds7-journal-naming-"));
		const target = join(root, "parent", "VibeTavern");
		const dir = copyOperationDir(target);
		expect(dirname(dir)).toBe(join(root, "parent"));
		expect(basename(dir)).toBe(`${COPY_OPERATION_DIR_PREFIX}VibeTavern`);
	});

	it("answers the same directory for the same target and a different one for a different parent", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-ds7-journal-naming-"));
		const target = join(root, "a", "VibeTavern");
		// resolve() normalizes the `..` away — the same spelling of the same target.
		expect(copyOperationDir(join(root, "a", "other", "..", "VibeTavern"))).toBe(copyOperationDir(target));
		expect(copyOperationDir(join(root, "b", "VibeTavern"))).not.toBe(copyOperationDir(target));
	});

	it("refuses a relative target loudly", () => {
		expect(() => copyOperationDir("relative/target")).toThrow(/absolute/);
	});
});

describe("the claim", () => {
	it("writes the initial journal and creates the target's parent chain", async () => {
		const { root, target } = await freshRoot();
		const answer = claimedOf(await claimCopyOperation(target, { operationId: OPERATION_A }));
		expect(answer.journal.operationId).toBe(OPERATION_A);
		expect(answer.journal.phase).toBe("claimed");
		expect(answer.journal.target).toBe(target);
		expect(answer.journal.pid).toBe(process.pid);

		const paths = copyOperationPaths(target);
		const onDisk = journalOf(await readCopyJournal(target));
		expect(onDisk).toEqual(answer.journal);
		// The parent chain the preview may have found missing is created by the
		// claim — the operation directory sits in the target's own parent, so
		// the staging is on the destination volume from here on.
		expect((await readdir(dirname(paths.dir))).join(",")).toContain(basename(paths.dir));
		expect(paths.staging.startsWith(paths.dir + sep)).toBe(true);
	});

	it("re-claims its own journal without touching it — a resume keeps the recorded phase", async () => {
		const { target } = await freshRoot();
		await claimCopyOperation(target, { operationId: OPERATION_A });
		const recorded = await recordCopyPhase(target, OPERATION_A, { phase: "published", publishedAt: "2026-12-26T12:00:00.000Z" });
		expect(recorded.phase).toBe("published");

		const reclaimed = await claimCopyOperation(target, { operationId: OPERATION_A });
		if (reclaimed.status !== "reclaimed") throw new Error(`expected a reclaim; got ${JSON.stringify(reclaimed)}`);
		// The recovery's most valuable fact — the publication already happened —
		// must survive a re-claim with the same operation ID.
		expect(reclaimed.journal.phase).toBe("published");
		expect(reclaimed.journal.publishedAt).toBe("2026-12-26T12:00:00.000Z");
	});

	it("refuses a second operation with the holder's facts, and the holder's journal stands", async () => {
		const { target } = await freshRoot();
		await claimCopyOperation(target, { operationId: OPERATION_A });
		const refused = reservedOf(await claimCopyOperation(target, { operationId: OPERATION_B }));
		expect(refused.reason).toBe("held_by_other_operation");
		expect(refused.holderOperationId).toBe(OPERATION_A);
		expect(refused.holderPid).toBe(process.pid);
		expect(typeof refused.holderClaimedAt).toBe("string");
		// The first operation's journal is untouched by the refusal.
		expect(journalOf(await readCopyJournal(target)).operationId).toBe(OPERATION_A);
	});

	it("refuses an unidentifiable journal and never overwrites it", async () => {
		const { target } = await freshRoot();
		const paths = copyOperationPaths(target);
		await mkdir(paths.dir, { recursive: true });
		await writeFile(paths.journal, "not json at all");
		const refused = reservedOf(await claimCopyOperation(target, { operationId: OPERATION_A }));
		expect(refused.reason).toBe("unidentifiable_journal");
		// Positively identified operation-owned files only: the unidentifiable
		// journal is left exactly as it was found.
		expect(await Bun.file(paths.journal).text()).toBe("not json at all");
	});
});

describe("the phase record", () => {
	it("merges the boundary facts into the journal atomically", async () => {
		const { target } = await freshRoot();
		await claimCopyOperation(target, { operationId: OPERATION_A });
		const recorded = await recordCopyPhase(target, OPERATION_A, {
			phase: "snapshotted",
			filesWalked: 7,
			walkedBytes: 4096,
			snapshotSha256: "ab".repeat(32),
		});
		expect(recorded.phase).toBe("snapshotted");
		expect(recorded.filesWalked).toBe(7);
		const onDisk = journalOf(await readCopyJournal(target));
		expect(onDisk.phase).toBe("snapshotted");
		expect(onDisk.snapshotSha256).toBe("ab".repeat(32));
		// The identity facts of the claim survive every later phase.
		expect(onDisk.operationId).toBe(OPERATION_A);
		expect(onDisk.claimedAt).toBe(recorded.claimedAt);
	});

	it("refuses to record over another operation's journal", async () => {
		const { target } = await freshRoot();
		await claimCopyOperation(target, { operationId: OPERATION_A });
		await expect(recordCopyPhase(target, OPERATION_B, { phase: "streamed" })).rejects.toThrow(/another operation/);
		expect(journalOf(await readCopyJournal(target)).phase).toBe("claimed");
	});

	it("refuses to record over a missing journal", async () => {
		const { target } = await freshRoot();
		await expect(recordCopyPhase(target, OPERATION_A, { phase: "streamed" })).rejects.toThrow(/own journal/);
	});
});

describe("the release", () => {
	it("removes the whole operation directory when the journal names the operation", async () => {
		const { root, target } = await freshRoot();
		await claimCopyOperation(target, { operationId: OPERATION_A });
		const paths = copyOperationPaths(target);
		await mkdir(paths.staging, { recursive: true });
		await Bun.write(join(paths.staging, "vibe-tavern.db"), "staged bytes");

		const released = await releaseCopyOperation(target, OPERATION_A);
		expect(released.status).toBe("released");
		expect(await Bun.file(paths.journal).exists()).toBe(false);
		expect(await Bun.file(join(paths.staging, "vibe-tavern.db")).exists()).toBe(false);
		// The target's parent was never the operation's to remove — only the
		// operation directory went.
		expect((await stat(root)).isDirectory()).toBe(true);
	});

	it("never removes another operation's directory", async () => {
		const { target } = await freshRoot();
		await claimCopyOperation(target, { operationId: OPERATION_A });
		const refused = await releaseCopyOperation(target, OPERATION_B);
		if (refused.status !== "foreign") throw new Error(`expected a foreign refusal; got ${JSON.stringify(refused)}`);
		expect(refused.holderOperationId).toBe(OPERATION_A);
		expect(journalOf(await readCopyJournal(target)).operationId).toBe(OPERATION_A);
	});

	it("never removes an unidentifiable journal's directory", async () => {
		const { target } = await freshRoot();
		const paths = copyOperationPaths(target);
		await mkdir(paths.dir, { recursive: true });
		await writeFile(paths.journal, "{\"formatVersion\":9}");
		const refused = await releaseCopyOperation(target, OPERATION_A);
		expect(refused.status).toBe("foreign");
		expect(await Bun.file(paths.journal).exists()).toBe(true);
	});

	it("answers absent when there is nothing to release", async () => {
		const { target } = await freshRoot();
		expect((await releaseCopyOperation(target, OPERATION_A)).status).toBe("absent");
	});
});

describe("the read's discipline — the disk's truth, never a throw", () => {
	it("answers missing when no journal stands", async () => {
		const { target } = await freshRoot();
		expect((await readCopyJournal(target)).status).toBe("missing");
	});

	it("rejects a newer version's journal as such, before interpreting any field", async () => {
		const { target } = await freshRoot();
		const paths = copyOperationPaths(target);
		await mkdir(paths.dir, { recursive: true });
		await writeFile(paths.journal, JSON.stringify({ formatVersion: 2, operationId: OPERATION_A }));
		const read = await readCopyJournal(target);
		if (read.status !== "rejected") throw new Error(`expected a rejection; got ${JSON.stringify(read)}`);
		expect(read.reason).toBe("newer_version");
	});

	it("rejects a malformed journal with the field that failed", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-ds7-journal-malformed-"));
		const absolute = join(root, "library");
		for (const [name, raw] of [
			["not an object", JSON.stringify([1, 2])],
			["a non-UUID operationId", JSON.stringify({ formatVersion: 1, operationId: "nope", target: absolute, claimedAt: "2026-12-26T00:00:00Z", pid: 1, phase: "claimed" })],
			["a relative target", JSON.stringify({ formatVersion: 1, operationId: OPERATION_A, target: "rel", claimedAt: "2026-12-26T00:00:00Z", pid: 1, phase: "claimed" })],
			["an unknown phase", JSON.stringify({ formatVersion: 1, operationId: OPERATION_A, target: absolute, claimedAt: "2026-12-26T00:00:00Z", pid: 1, phase: "levitated" })],
		] as const) {
			const parsed = parseCopyJournal(JSON.parse(raw));
			if (parsed.ok) throw new Error(`${name}: expected a rejection`);
			expect(parsed.reason, name).toBe("malformed");
		}
	});

	it("parses the portable composition's own phase — and it is not a published one", () => {
		// `program-staged` is DS-10 part 1's boundary (portable-package.ts
		// records it after the staged program verifies); the parse list owns
		// every phase this build can read, and the publication boundary
		// does not move for it.
		const parsed = parseCopyJournal({
			formatVersion: 1,
			operationId: OPERATION_A,
			target: join(tmpdir(), "vt-ds7-journal-phase-anchor"),
			claimedAt: "2026-12-26T00:00:00Z",
			pid: 1,
			phase: "program-staged",
		});
		if (!parsed.ok) throw new Error(`expected a parse; got ${JSON.stringify(parsed)}`);
		expect(parsed.journal.phase).toBe("program-staged");
		expect(isPublishedCopyPhase("program-staged")).toBe(false);
	});

	it("reads back every optional boundary fact it wrote", async () => {
		const { target } = await freshRoot();
		await claimCopyOperation(target, { operationId: OPERATION_A });
		await recordCopyPhase(target, OPERATION_A, {
			phase: "choice-staged",
			libraryToken: "33333333-3333-4333-8333-333333333333",
		});
		const onDisk = journalOf(await readCopyJournal(target));
		expect(onDisk.phase).toBe("choice-staged");
		expect(onDisk.libraryToken).toBe("33333333-3333-4333-8333-333333333333");
	});
});
