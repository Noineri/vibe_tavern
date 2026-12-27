// hygiene:allow-abs-path-inputs — the target paths in these fixtures are carried
// DATA (the binding stores the path facts an inspection returned), never read
// from disk; the strings ride the map like a mocked dialog stdout would.
import { beforeEach, describe, expect, afterAll, it } from "bun:test";
import {
	__resetPreviewBindingsForTests,
	consumePreviewBinding,
	mintPreviewBinding,
} from "../src/api/adapters/data-directory-preview-binding.js";
import type { InspectedTargetFacts } from "../src/domain/data-directory/target-inspection.js";

/**
 * The preview binding's contract pins (DS-12 part 2 — the wiring's side of
 * the plan-line-122 rule): the id is opaque and unguessable, the binding
 * carries the action and the baseline facts COPIED AT MINT, the confirm's
 * consumption is one-shot (a second request with the same id is unknown —
 * the wiring's `preview_unknown`), and the store is process-scoped (an id
 * from another process is unknown the same way).
 */

function facts(overrides: Partial<InspectedTargetFacts> = {}): InspectedTargetFacts {
	return {
		spelled: "D:\\candidate",
		real: "D:\\candidate",
		exists: true,
		topLevelEntryCount: 3,
		dbStamp: { dbSize: 100, dbModifiedMs: 1, walSize: 4, walModifiedMs: 2 },
		...overrides,
	};
}

beforeEach(() => {
	__resetPreviewBindingsForTests();
});

afterAll(() => {
	__resetPreviewBindingsForTests();
});

describe("data-directory preview binding", () => {
	it("mints an opaque id and the consume returns the carried action and facts", () => {
		const baseline = facts();
		const previewId = mintPreviewBinding("move", baseline);
		expect(previewId).toMatch(/^[0-9a-f-]{36}$/);
		const consumed = consumePreviewBinding(previewId);
		expect(consumed.status).toBe("consumed");
		if (consumed.status !== "consumed") return;
		expect(consumed.binding.action).toBe("move");
		expect(consumed.binding.facts).toEqual(baseline);
	});

	it("the binding keeps what was inspected — later mutations of the caller's object change nothing", () => {
		// A fresh MUTABLE literal (the readonly InspectedTargetFacts type is the
		// inspection's own contract; the mutation here is the hostile caller the
		// binding must be immune to).
		const baseline = {
			spelled: "D:\\candidate",
			real: "D:\\candidate",
			exists: true,
			topLevelEntryCount: 3,
			dbStamp: { dbSize: 100, dbModifiedMs: 1, walSize: 4, walModifiedMs: 2 },
		};
		const previewId = mintPreviewBinding("connect", baseline);
		baseline.topLevelEntryCount = 99;
		baseline.dbStamp.dbSize = 999;
		const consumed = consumePreviewBinding(previewId);
		if (consumed.status !== "consumed") throw new Error("expected consumed");
		expect(consumed.binding.facts.topLevelEntryCount).toBe(3);
		expect(consumed.binding.facts.dbStamp!.dbSize).toBe(100);
	});

	it("a null dbStamp stays null through the binding", () => {
		const previewId = mintPreviewBinding("portable", facts({ dbStamp: null }));
		const consumed = consumePreviewBinding(previewId);
		if (consumed.status !== "consumed") throw new Error("expected consumed");
		expect(consumed.binding.facts.dbStamp).toBeNull();
	});

	it("consumption is one-shot — the second confirm with the same id is unknown", () => {
		const previewId = mintPreviewBinding("move", facts());
		expect(consumePreviewBinding(previewId).status).toBe("consumed");
		expect(consumePreviewBinding(previewId).status).toBe("unknown");
	});

	it("an id that binds nothing is unknown — the wiring's preview_unknown cause", () => {
		expect(consumePreviewBinding("never-minted").status).toBe("unknown");
	});

	it("the payload rides the binding copied — the confirmed rows and byte halves, immune to later mutations", () => {
		const rows = [{ path: "backups/broken.vtbackup", reason: "unverifiable_backup_archive" as const }];
		const previewId = mintPreviewBinding("portable", facts(), {
			leftBehindBackups: rows,
			programBytes: 1_000,
			dataBytes: 70,
		});
		rows.length = 0;
		const consumed = consumePreviewBinding(previewId);
		if (consumed.status !== "consumed") throw new Error("expected consumed");
		expect(consumed.binding.payload.leftBehindBackups).toEqual([{ path: "backups/broken.vtbackup", reason: "unverifiable_backup_archive" }]);
		expect(consumed.binding.payload.programBytes).toBe(1_000);
		expect(consumed.binding.payload.dataBytes).toBe(70);
		// A preview without an answer payload binds the empty one — the
		// move and connect previews carry none.
		const plain = consumePreviewBinding(mintPreviewBinding("move", facts()));
		if (plain.status !== "consumed") throw new Error("expected consumed");
		expect(plain.binding.payload.leftBehindBackups).toBeUndefined();
	});

	it("two candidates' previews coexist and each confirm resolves through its own id", () => {
		const moveId = mintPreviewBinding("move", facts({ real: "D:\\one", topLevelEntryCount: 1 }));
		const portableId = mintPreviewBinding("portable", facts({ real: "E:\\two", topLevelEntryCount: 2 }));
		const moveConsumed = consumePreviewBinding(moveId);
		const portableConsumed = consumePreviewBinding(portableId);
		if (moveConsumed.status !== "consumed" || portableConsumed.status !== "consumed") {
			throw new Error("expected both consumed");
		}
		expect(moveConsumed.binding.action).toBe("move");
		expect(moveConsumed.binding.facts.real).toBe("D:\\one");
		expect(portableConsumed.binding.action).toBe("portable");
		expect(portableConsumed.binding.facts.real).toBe("E:\\two");
	});
});
