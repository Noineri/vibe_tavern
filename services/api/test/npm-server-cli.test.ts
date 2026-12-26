import { afterEach, expect, test } from "bun:test";
import { createServerCliFixture, removeServerCliFixtureRoots, runServerCli } from "./server-cli-fixture.js";

afterEach(async () => {
	await removeServerCliFixtureRoots();
});

test("a refused location binds its port through the recovery boot and the retry re-resolves", async () => {
	// DS-8: npm-server.ts's catch path is the twin of standalone-server.ts's
	// (its own header: "the same refusal contract") — the typed location
	// refusal never opens the resolved root; the refused boot still binds its
	// port, serves the refusal's own paths anchored on the package root, and
	// the recovery retry re-resolves through the seam the entry point
	// threaded. boot-resolution.test.ts pins the anchoring textually; this
	// row drives the catch path end-to-end.
	// Given
	const fixture = await createServerCliFixture("npm-server");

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
	// root; the npm channel serves its web bundle from the package root only
	// when one exists — in this fixture none does.
	expect(result.stdout).toContain("stub:runtime-data refused-data static=false");
	// The retry re-resolves through the threaded seam — the memo write rides
	// the successful attempt.
	expect(result.stdout).toContain("stub:retry-boot data");
	expect(result.stdout).toContain("stub:remember-booted data/data/vibe-tavern.db");
	// No healthy-boot banner ran: the refusal returned before it.
	expect(result.stdout).not.toContain("Vibe Tavern v");
});
