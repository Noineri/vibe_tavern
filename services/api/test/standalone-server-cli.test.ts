import { afterEach, expect, test } from "bun:test";
import { createServerCliFixture, removeServerCliFixtureRoots, runServerCli } from "./server-cli-fixture.js";

afterEach(async () => {
	await removeServerCliFixtureRoots();
});

test("version flags exit before path resolution or runtime creation", async () => {
	// Given
	const fixture = await createServerCliFixture("standalone-server");

	// When
	const [longResult, aliasResult, separatedResult] = await Promise.all([
		runServerCli(["bun", fixture.script, "--version"], fixture.root),
		runServerCli(["bun", fixture.script, "-v"], fixture.root),
		runServerCli(["bun", fixture.script, "--", "--version"], fixture.root),
	]);

	// Then
	for (const result of [longResult, aliasResult, separatedResult]) {
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("stub:version");
		expect(result.stdout).not.toContain("stub:resolve-paths");
		expect(result.stdout).not.toContain("stub:runtime");
		expect(result.stderr).toBe("");
	}
});

test("version takes precedence over a subcommand", async () => {
	// Given
	const fixture = await createServerCliFixture("standalone-server");

	// When
	const result = await runServerCli(["bun", fixture.script, "check-update", "--version"], fixture.root);

	// Then
	expect(result.exitCode).toBe(0);
	expect(result.stdout).toContain("stub:version");
	expect(result.stdout).not.toContain("stub:check-update");
	expect(result.stdout).not.toContain("stub:runtime");
});

test("check-update and update consume only their documented subcommand arguments", async () => {
	// Given
	const fixture = await createServerCliFixture("standalone-server");

	// When
	const [checkResult, longYesResult, aliasYesResult, unknownResult] = await Promise.all([
		runServerCli(["bun", fixture.script, "check-update", "--ignored"], fixture.root),
		runServerCli(["bun", fixture.script, "update", "--yes"], fixture.root),
		runServerCli(["bun", fixture.script, "update", "-y"], fixture.root),
		runServerCli(["bun", fixture.script, "update", "--ignored"], fixture.root),
	]);

	// Then
	expect(checkResult.stdout).toContain("stub:check-update");
	expect(checkResult.stdout).not.toContain("stub:runtime");
	expect(longYesResult.stdout).toContain("stub:update yes=true");
	expect(aliasYesResult.stdout).toContain("stub:update yes=true");
	expect(unknownResult.stdout).toContain("stub:update yes=false");
});

test("rollback dispatches without resolving paths or starting the runtime", async () => {
	// Given
	const fixture = await createServerCliFixture("standalone-server");

	// When
	const result = await runServerCli(["bun", fixture.script, "rollback"], fixture.root);

	// Then
	expect(result.exitCode).toBe(0);
	expect(result.stdout).toContain("stub:rollback");
	expect(result.stdout).not.toContain("stub:runtime");
	expect(result.stdout).not.toContain("stub:resolve-paths");
});

test("default, help, and unknown arguments all start the standalone runtime", async () => {
	// Given
	const fixture = await createServerCliFixture("standalone-server");

	// When
	const [defaultResult, helpResult, unknownResult] = await Promise.all([
		runServerCli(["bun", fixture.script], fixture.root),
		runServerCli(["bun", fixture.script, "--help"], fixture.root),
		runServerCli(["bun", fixture.script, "not-a-subcommand"], fixture.root),
	]);

	// Then: observed behavior differs from conventional CLIs; these are not early exits.
	for (const result of [defaultResult, helpResult, unknownResult]) {
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("stub:resolve-paths");
		expect(result.stdout).toContain("stub:runtime standalone 0.0.0.0:9999");
		// Update backups from a previous self-update are swept on every boot.
		expect(result.stdout).toContain("stub:cleanup-old-install");
		// DS-7: the boot records its resolved root ONCE — the process keeps
		// it until exit, and the update orchestrator's snapshot reads the
		// memo, never a re-derivation from disk.
		expect(result.stdout).toContain("stub:remember-booted data/data/vibe-tavern.db");
	}
});

test("a refused data root exits with the refusal line before the runtime starts", async () => {
	// DS-4: an unresolved first-use choice or a rejected location record
	// never starts the runtime — no directory is created, no store opens on a
	// guessed root; the console carries the fact line and the process exits.
	// Given
	const fixture = await createServerCliFixture("standalone-server");

	// When
	const result = await runServerCli(["bun", fixture.script], fixture.root, { STUB_REFUSE_DATA_ROOT: "1" });

	// Then
	expect(result.exitCode).toBe(1);
	expect(result.stderr).toContain("Start refused:");
	expect(result.stderr).toContain("stub:refused-root");
	expect(result.stdout).not.toContain("stub:resolve-paths");
	expect(result.stdout).not.toContain("stub:runtime");
	// A refused boot records NO root — the memo is the boot's one write,
	// and a boot that never happened never wrote one.
	expect(result.stdout).not.toContain("stub:remember-booted");
});

test("a refused location binds its port through the recovery boot and the retry re-resolves", async () => {
	// DS-8: a typed location refusal (the library missing, a write-locked or
	// unwritable location) never opens the resolved root — the refused boot
	// still binds its port through the runtime (the recovery app is what the
	// browser reaches), serves the refusal's own paths, and the recovery
	// retry re-resolves through the SAME seam the entry point threaded. The
	// reuse of the recovery-mode machinery is pinned against server-runtime.ts
	// (recovery-wiring.test.ts); this row pins the ENTRY POINT's catch path
	// (standalone-server.ts) end-to-end, where startup-failure.test.ts's rows
	// pin it textually.
	// Given
	const fixture = await createServerCliFixture("standalone-server");

	// When
	const result = await runServerCli(["bun", fixture.script], fixture.root, { STUB_REFUSE_LOCATION: "1" });

	// Then
	expect(result.exitCode).toBe(0);
	expect(result.stderr).toContain("Start refused:");
	expect(result.stderr).toContain("stub:refused-location");
	// The refused boot still binds its port — the recovery app is what the
	// browser reaches.
	expect(result.stdout).toContain("stub:runtime standalone 0.0.0.0:9999");
	// The runtime receives the refusal's own paths, never a guessed resolved
	// root — and no web bundle is claimed for a boot that never resolved one.
	expect(result.stdout).toContain("stub:runtime-data refused-data static=false");
	// The retry re-resolves through the threaded seam — the memo write rides
	// the successful attempt (DS-7: the process keeps the root it booted
	// with; here that is the retry's root).
	expect(result.stdout).toContain("stub:retry-boot data");
	expect(result.stdout).toContain("stub:remember-booted data/data/vibe-tavern.db");
	// No healthy-boot side effects ran: the refusal returned before the
	// version banner and the update-backup sweep.
	expect(result.stdout).not.toContain("Vibe Tavern v");
	expect(result.stdout).not.toContain("stub:cleanup-old-install");
});
