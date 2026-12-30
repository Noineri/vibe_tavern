/**
 * DS-12's composition tail — the wiring pins for the busy answer and the
 * update accessor (the composition root's obligations, pinned at the
 * source the way data-directory-facts-carrier.test.ts pins the carrier):
 *
 *  - the server's busy answer is composed ONCE (server-busy.ts's ONE
 *    inventory) and BOTH consumers receive the same answer — the backup
 *    adapter's merge gate and the public `serverBusy` field the
 *    data-directory operations' deps read through server-runtime; a second
 *    composition would be the copy #2 defect;
 *  - the update orchestrator's `isRunning()` accessor reads the SAME flag
 *    the trigger gate guards — the copy operation's `update_in_flight`
 *    coordination rides it (copy-operation.ts refuses
 *    `update_in_progress` on it) — and a fresh orchestrator answers false;
 *  - the start attempt's app config is the ONE mapping
 *    (server-runtime-config.ts `runtimeAppConfigOf`) and the mapping
 *    carries the resolution's facts carrier — DS-15.1: the attempt's
 *    hand-built literal dropped `dataDirectory`, so every managed launch
 *    (the compiled ZIP, npm prod) composed the channel-unavailable
 *    surface, whose loud check refused the boot into the recovery app.
 */
import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { UpdateOrchestrator } from "../src/domain/update/update-orchestrator.js";

const SOURCE_ROOT = join(import.meta.dir, "..", "src");

/** The source-pin idiom (boot-resolution.test.ts's): comments stripped, so a
 *  pin names the CODE, never a comment's phrasing. */
async function readSource(...segments: string[]): Promise<string> {
	const source = await readFile(join(...segments), "utf8");
	return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

describe("the composition's busy answer and update accessor (DS-12)", () => {
	it("the busy answer is composed once and handed to both consumers", async () => {
		const source = await readSource(SOURCE_ROOT, "api", "adapters", "runtime-api-adapter.ts");
		expect(source).toContain("const serverBusy = createServerBusyAnswer(");
		expect(source).toContain("this.serverBusy = serverBusy;");
		expect(source).toContain("isBusy: serverBusy,");
		// Exactly ONE composition in the adapter — a second inventory call
		// beside this one would be the copy #2 defect.
		expect(source.split("createServerBusyAnswer(").length - 1).toBe(1);
	});

	it("the update accessor reads the trigger gate's own flag, and a fresh orchestrator is not running", async () => {
		const source = await readSource(SOURCE_ROOT, "domain", "update", "update-orchestrator.ts");
		expect(source).toContain("isRunning(): boolean");
		expect(source).toContain("return this.running;");
		expect(new UpdateOrchestrator(() => "dev").isRunning()).toBe(false);
	});

	it("the attempt's app config is the ONE mapping, and the mapping carries the facts carrier", async () => {
		const config = await readSource(SOURCE_ROOT, "server", "server-runtime-config.ts");
		const runtime = await readSource(SOURCE_ROOT, "server", "server-runtime.ts");
		// The mapping is the one place the attempt's fields ride through;
		// the facts carrier is among them — an omitted `dataDirectory`
		// composes the channel-unavailable surface, whose loud check
		// refuses a managed launch (runtime-surface.ts's createChannelUnavailableSurface).
		expect(config).toContain("export function runtimeAppConfigOf(");
		expect(config).toContain("dataDirectory: config.dataDirectory,");
		// The production attempt calls the ONE mapping — no hand-built
		// literal beside it.
		expect(runtime).toContain("createRuntimeApp(runtimeAppConfigOf(attemptConfig,");
	});
});
