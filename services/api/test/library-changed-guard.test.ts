/**
 * BR-13d — the library-changed guard, both ways, STATIC (file reads only —
 * no subscription state, so no dependence on which test ran first in the
 * process):
 *
 * 1. every holder on `LIBRARY_CHANGED_HOLDERS` names an existing module,
 *    and that module's source carries the holder's `onLibraryChanged(`
 *    subscription — with the holder's own name as the literal (a stronger
 *    form than a bare call check: the wiring cannot drop one holder's
 *    subscription and keep the list);
 * 2. every non-test source under `services/api/src` that calls
 *    `onLibraryChanged(` is one of the listed modules — a subscription
 *    outside the list (and so outside the guard) is a failure, because the
 *    list is the durable memory of WHAT drops when a merge lands.
 *
 * The inventory of the run-scoped state that is deliberately NOT on the
 * list (in-flight generations, agent runs, provider mirrors, learned
 * endpoint facts — a merge cannot make any of it stale) lives in the unit's
 * report, the supervisor's to carry into docs/architecture/backend.md.
 */
import { describe, it, expect } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { LIBRARY_CHANGED_HOLDERS } from "../src/domain/library-changed.js";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const API_SRC_ROOT = join(REPO_ROOT, "services", "api", "src");
/** The signal module itself: its `onLibraryChanged(` is the API's own
 *  declaration (the function's signature), never a subscription — exempt
 *  from the second walk, which hunts subscribing modules. */
const SIGNAL_MODULE = "services/api/src/domain/library-changed.ts";

/** Every non-test .ts source under `dir`, recursively. */
function walkSources(dir: string): string[] {
	const found: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			found.push(...walkSources(full));
		} else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".d.ts")) {
			found.push(full);
		}
	}
	return found;
}

describe("the library-changed guard (BR-13d)", () => {
	it("every listed holder names an existing module that subscribes to it by name", () => {
		const holders = Object.entries(LIBRARY_CHANGED_HOLDERS);
		expect(holders.length).toBeGreaterThan(0);
		for (const [holder, modulePath] of holders) {
			const absolute = join(REPO_ROOT, ...modulePath.split("/"));
			expect(existsSync(absolute)).toBe(true);
			const source = readFileSync(absolute, "utf8");
			expect(source.includes("onLibraryChanged(")).toBe(true);
			expect(source.includes(`"${holder}"`)).toBe(true);
		}
	});

	it("no module outside the list subscribes", () => {
		const listed = new Set<string>(Object.values(LIBRARY_CHANGED_HOLDERS));
		const offenders = walkSources(API_SRC_ROOT)
			.filter((file) => readFileSync(file, "utf8").includes("onLibraryChanged("))
			.map((file) => relative(REPO_ROOT, file).split(sep).join("/"))
			.filter((repoPath) => !listed.has(repoPath) && repoPath !== SIGNAL_MODULE);
		expect(offenders).toEqual([]);
	});
});
