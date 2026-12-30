/**
 * DS-5_inspect — the target-safety table, the PURE half of the preview
 * (`domain/data-directory/target-safety.ts`): every unsafe family the plan's
 * DS-5 line names — self-copy, nesting in either direction, in-use roots,
 * application payload/rollback directories, link escapes — decided over
 * already-normalized facts, so the whole table runs on any OS (the
 * case-insensitivity is an INPUT, exactly as the location policy takes its
 * platform — no fixture may depend on the host's real casing rules).
 *
 * The composition's tests (`data-directory-target-inspection.test.ts`) pin
 * the SAME verdicts through the real filesystem walk — aliases, junctions
 * and real roots; this file pins the comparison semantics table-fashion,
 * including the rows a real Windows root cannot produce (the case-fold
 * OFF rows, a POSIX-spelled program directory).
 */

// hygiene:allow-abs-path-inputs — the table's absolute paths are SYNTHETIC
// comparison data for a pure function (C:\… spellings and their folded
// variants); no file is ever read or written at them.
import { describe, expect, it } from "bun:test";
import { dirname, join, resolve } from "node:path";
import {
	decideTargetSafety,
	isSanctionedAdjacentDataRoot,
	type TargetSafetyFacts,
} from "../src/domain/data-directory/target-safety.js";
import { sameTargetPreview, type InspectedTargetFacts } from "../src/domain/data-directory/target-inspection.js";

const ACTIVE = "C:\\library\\active";
const PROGRAM = "C:\\program";
const STAGED = "C:\\library\\staged";
const USB = "E:\\vt-data";

function facts(overrides: Partial<TargetSafetyFacts> = {}): TargetSafetyFacts {
	return {
		caseInsensitive: true,
		target: join("C:\\", "somewhere", "new"),
		linkMediated: false,
		activeRoot: ACTIVE,
		inUseRoots: [],
		programDir: PROGRAM,
		...overrides,
	};
}

function refusalOf(input: TargetSafetyFacts): { reason: string; detail: string } {
	const verdict = decideTargetSafety(input);
	if (verdict.safe) throw new Error("expected the target to be refused; it answered safe");
	return { reason: verdict.reason, detail: verdict.detail };
}

describe("decideTargetSafety", () => {
	it("answers safe for an unrelated fresh target", () => {
		expect(decideTargetSafety(facts())).toEqual({ safe: true });
	});

	it("refuses the active root itself as self_copy", () => {
		expect(refusalOf(facts({ target: ACTIVE })).reason).toBe("self_copy");
	});

	it("folds case on a case-insensitive host, and only there", () => {
		// The alias the plan names: one location, two spellings. The fold is
		// the INPUT's verdict (FILESYSTEM_IS_CASE_INSENSITIVE in the
		// composition), so the same spelling is safe where the filesystem
		// is case-sensitive.
		expect(refusalOf(facts({ target: "C:\\LIBRARY\\ACTIVE" })).reason).toBe("self_copy");
		const sensitive = decideTargetSafety(facts({ caseInsensitive: false, target: "C:\\LIBRARY\\ACTIVE" }));
		expect(sensitive).toEqual({ safe: true });
	});

	it("refuses nesting in either direction with the direction as a fact", () => {
		const inside = decideTargetSafety(facts({ target: join(ACTIVE, "child") }));
		expect(inside.safe).toBe(false);
		if (!inside.safe) expect(inside.direction).toBe("target-inside-root");
		// The parent that CONTAINS the active root — the active root's own
		// real ancestor under the RUNNING platform's resolve, because the
		// pure table normalizes every input through resolve() and a Windows
		// literal is an ancestor of nothing on POSIX. The nesting family
		// answers before the application family (which fires only for a
		// target at or inside the program directory) — on POSIX the derived
		// parent even contains the program dir's spelling too, and nesting
		// still wins.
		const outside = decideTargetSafety(facts({ target: dirname(resolve(ACTIVE)) }));
		expect(outside.safe).toBe(false);
		if (!outside.safe) {
			expect(outside.reason).toBe("nested");
			expect(outside.direction).toBe("root-inside-target");
		}
	});

	it("refuses another known in-use root, by equality only", () => {
		expect(refusalOf(facts({ target: STAGED, inUseRoots: [STAGED] })).reason).toBe("in_use");
		// A child of a staged root is not the staged root: the record's
		// locations are libraries, and the nesting rule is the copy source's.
		const child = decideTargetSafety(facts({ target: join(STAGED, "sub"), inUseRoots: [STAGED] }));
		expect(child).toEqual({ safe: true });
	});

	it("refuses the program directory and its non-adjacent children as application payload", () => {
		expect(refusalOf(facts({ target: PROGRAM })).reason).toBe("application_directory");
		expect(refusalOf(facts({ target: join(PROGRAM, "web") })).reason).toBe("application_directory");
		// Deeper than the sanctioned adjacent root is still payload — the
		// one sanctioned adjacent root is exactly data/, never below it.
		expect(refusalOf(facts({ target: join(PROGRAM, "data", "sub") })).reason).toBe("application_directory");
	});

	it("sanctions exactly the distribution's own data/ child", () => {
		expect(decideTargetSafety(facts({ target: join(PROGRAM, "data") }))).toEqual({ safe: true });
		expect(decideTargetSafety(facts({ target: join(PROGRAM, "DATA") }))).toEqual({ safe: true });
		const sensitive = decideTargetSafety(facts({ caseInsensitive: false, target: join(PROGRAM, "DATA") }));
		expect(sensitive.safe).toBe(false);
	});

	it("refuses the updater's rollback directories, at any depth inside them", () => {
		for (const target of [
			join(PROGRAM, ".old"),
			join(PROGRAM, ".next"),
			join(PROGRAM, ".update-pending"),
			join(PROGRAM, ".old-1770000000000"),
			join(PROGRAM, ".old-1770000000000", "data"),
		]) {
			expect(refusalOf(facts({ target })).reason).toBe("application_rollback_directory");
		}
		// A folder that merely shares a rollback NAME outside the program
		// directory is not the updater's and stays usable.
		expect(decideTargetSafety(facts({ target: join(USB, ".old-5") }))).toEqual({ safe: true });
	});

	it("answers the family verdict before the link verdict when a link disguises an unsafe root", () => {
		// A junction spelled under the USB drive but really the active
		// library: the honest primary fact is WHICH library it is, so the
		// family comparisons run first and the link is how it got there.
		expect(refusalOf(facts({ target: ACTIVE, linkMediated: true })).reason).toBe("self_copy");
	});

	it("refuses a link-mediated target that is otherwise safe as link_escape", () => {
		const verdict = decideTargetSafety(facts({ target: USB, linkMediated: true }));
		expect(verdict.safe).toBe(false);
		if (!verdict.safe) expect(verdict.reason).toBe("link_escape");
	});

	it("skips the application families when the caller knows no program directory", () => {
		const verdict = decideTargetSafety(facts({ target: join(PROGRAM, "data"), programDir: undefined }));
		expect(verdict).toEqual({ safe: true });
	});
});

describe("isSanctionedAdjacentDataRoot", () => {
	it("answers true for exactly the program directory's data child", () => {
		expect(isSanctionedAdjacentDataRoot(join(PROGRAM, "data"), PROGRAM, true)).toBe(true);
		expect(isSanctionedAdjacentDataRoot(join(PROGRAM, "DATA"), PROGRAM, true)).toBe(true);
		expect(isSanctionedAdjacentDataRoot(join(PROGRAM, "data", "sub"), PROGRAM, true)).toBe(false);
		expect(isSanctionedAdjacentDataRoot(PROGRAM, PROGRAM, true)).toBe(false);
		expect(isSanctionedAdjacentDataRoot(join(PROGRAM, "DATA"), PROGRAM, false)).toBe(false);
	});
});

describe("sameTargetPreview", () => {
	const base: InspectedTargetFacts = {
		spelled: join("C:\\", "vt-copy"),
		real: join("C:\\", "vt-copy"),
		exists: false,
		topLevelEntryCount: 0,
		dbStamp: null,
	};

	it("answers equal for identical facts", () => {
		expect(sameTargetPreview(base, { ...base })).toBe(true);
	});

	it("answers changed when any fact moved", () => {
		expect(sameTargetPreview(base, { ...base, exists: true })).toBe(false);
		expect(sameTargetPreview(base, { ...base, topLevelEntryCount: 2 })).toBe(false);
		expect(
			sameTargetPreview(
				{ ...base, dbStamp: { dbSize: 1, dbModifiedMs: 2, walSize: 3, walModifiedMs: 4 } },
				{ ...base, dbStamp: { dbSize: 1, dbModifiedMs: 9, walSize: 3, walModifiedMs: 4 } },
			),
		).toBe(false);
		expect(sameTargetPreview({ ...base, dbStamp: null }, { ...base, dbStamp: { dbSize: 1, dbModifiedMs: 2, walSize: 3, walModifiedMs: 4 } })).toBe(false);
	});
});
