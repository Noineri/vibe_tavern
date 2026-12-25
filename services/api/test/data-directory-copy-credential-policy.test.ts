/**
 * DS-6_inventory — the portable credential policy
 * (`domain/data-directory/copy-credential-policy.ts`) over a real
 * template-backed VT database: the row's self-check items "synthetic keys" —
 * a planted provider API key must SURVIVE the portable scrub (the plan's
 * "Preserve VT API keys ... explicitly") while the OAuth helper pairings are
 * disconnected (registrations and links cleared, the provider profile's
 * pairing columns nulled) and ordinary content rows stay byte-untouched.
 *
 * The scrub's input is a real `VACUUM INTO` snapshot of a LIVE database whose
 * committed rows sit in the WAL (the connection stays open) — the same core
 * the copy operation will compose — pinning that the disconnect applies to the
 * committed state, never to the live DB itself. No env mutations, no sleeps;
 * one `vt-ds6-scrub-` mkdtemp root.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { createDb, type AppDb } from "@vibe-tavern/db";
import { disconnectPortableSnapshotBindings } from "../src/domain/data-directory/copy-credential-policy.js";
import { vacuumIntoWithRetry } from "../src/domain/update/update-db-snapshot.js";
import { DomainError } from "../src/shared/errors.js";

const openDbs: AppDb[] = [];

afterAll(async () => {
	for (const db of openDbs) db.$client.close();
});

/** One disposable root (the test:file wrapper sweeps `vt-`-prefixed TEMP roots
 *  on exit — no manual rm here, the DBs close in afterAll). */
async function freshRoot(): Promise<string> {
	return mkdtemp(join(tmpdir(), "vt-ds6-scrub-"));
}

/** The synthetic world: a live WAL database with one character, one provider
 *  profile carrying a synthetic API key and both pairing columns, one OAuth
 *  registration and one helper link — all committed while the connection
 *  stays open. */
async function plantLiveLibrary(dir: string): Promise<AppDb> {
	const db = await createDb(join(dir, "vibe-tavern.db"));
	openDbs.push(db);
	const client = db.$client;
	client.run("INSERT INTO characters (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)", [
		"char-fixture",
		"Fixture Character",
		"2026-12-01T00:00:00.000Z",
		"2026-12-01T00:00:00.000Z",
	]);
	client.run(
		"INSERT INTO provider_profiles (id, name, provider_preset, endpoint, api_key, oauth_account_id, oauth_link_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
		[
			"prov-fixture",
			"Fixture Provider",
			"openrouter",
			"https://example.invalid",
			"sk-fixture-key",
			"reg-fixture",
			"link-fixture",
			"2026-12-02T00:00:00.000Z",
			"2026-12-02T00:00:00.000Z",
		],
	);
	client.run(
		"INSERT INTO provider_oauth_registrations (id, issuer, subject, client_id, display_label, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
		[
			"reg-fixture",
			"https://issuer.invalid",
			"subject-fixture",
			"client-fixture",
			"Fixture account",
			"2026-12-02T00:00:00.000Z",
			"2026-12-02T00:00:00.000Z",
		],
	);
	client.run(
		"INSERT INTO provider_oauth_links (id, alias, remote_instance_id, local_account_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
		[
			"link-fixture",
			"phone",
			"remote-instance-fixture",
			"reg-fixture",
			"2026-12-02T00:00:00.000Z",
			"2026-12-02T00:00:00.000Z",
		],
	);
	return db;
}

describe("disconnectPortableSnapshotBindings — the portable clone's database policy", () => {
	it("disconnects the OAuth pairings and keeps the API keys and content intact", async () => {
		const root = await freshRoot();
		const db = await plantLiveLibrary(root);
		const snapshotPath = join(root, "snapshot-copy.db");
		await vacuumIntoWithRetry(join(root, "vibe-tavern.db"), snapshotPath);

		// The snapshot folds the committed WAL: the planted rows are all there
		// before the scrub touches anything.
		const pre = new Database(snapshotPath);
		try {
			expect((pre.query("SELECT count(*) AS n FROM provider_oauth_registrations").get() as { n: number }).n).toBe(1);
			expect((pre.query("SELECT count(*) AS n FROM characters").get() as { n: number }).n).toBe(1);
		} finally {
			pre.close();
		}

		const counts = await disconnectPortableSnapshotBindings(snapshotPath);
		expect(counts.clearedRegistrations).toBe(1);
		expect(counts.clearedLinks).toBe(1);
		expect(counts.nulledProfileBindings).toBe(1);

		const post = new Database(snapshotPath);
		try {
			expect((post.query("SELECT count(*) AS n FROM provider_oauth_registrations").get() as { n: number }).n).toBe(0);
			expect((post.query("SELECT count(*) AS n FROM provider_oauth_links").get() as { n: number }).n).toBe(0);
			const profile = post
				.query("SELECT api_key, oauth_account_id, oauth_link_id FROM provider_profiles WHERE id = ?")
				.get("prov-fixture") as { api_key: string | null; oauth_account_id: string | null; oauth_link_id: string | null };
			// The synthetic key rides the portable clone untouched.
			expect(profile.api_key).toBe("sk-fixture-key");
			expect(profile.oauth_account_id).toBe(null);
			expect(profile.oauth_link_id).toBe(null);
			// Ordinary content stays exactly as it was.
			expect((post.query("SELECT count(*) AS n FROM characters").get() as { n: number }).n).toBe(1);
			// The scrub leaves the snapshot a self-contained single file.
			expect((post.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("delete");
			expect((post.query("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check).toBe("ok");
		} finally {
			post.close();
		}

		// The LIVE database is never touched by its clone's policy.
		const client = db.$client;
		expect((client.query("SELECT count(*) AS n FROM provider_oauth_registrations").get() as { n: number }).n).toBe(1);
		const liveProfile = client
			.query("SELECT oauth_account_id, oauth_link_id FROM provider_profiles WHERE id = ?")
			.get("prov-fixture") as { oauth_account_id: string | null; oauth_link_id: string | null };
		expect(liveProfile.oauth_account_id).toBe("reg-fixture");
		expect(liveProfile.oauth_link_id).toBe("link-fixture");
	});

	it("refuses a missing snapshot loudly instead of creating an empty database", async () => {
		const root = await freshRoot();
		await mkdir(join(root, "empty-dir"), { recursive: true });
		const missing = join(root, "empty-dir", "no-such-snapshot.db");
		let caught: unknown;
		try {
			await disconnectPortableSnapshotBindings(missing);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(DomainError);
		// bun:sqlite would have CREATED the file — the guard must leave none.
		await expect(stat(missing)).rejects.toMatchObject({ code: "ENOENT" });
	});
});
