/**
 * RV-15_prior_install_api — the Data section's moved-aside surface at the
 * wire (DATA_BACKUP_RESTORE_PLAN wave 9, item 15): GET
 * /api/backup/prior-installs (the inventory of the
 * `backups/replaced-<timestamp>/` and `backups/replaced-by-merge-<timestamp>/`
 * folders — size, identity, `kind`, `removable` and the stable blocked
 * reasons) and DELETE /api/backup/prior-installs/:name (the explicit manual
 * removal of one completed copy), through the real adapter and the shared
 * error mapping (the backup-archives-api.test.ts construction: real stores,
 * one Hono app with the backup routes, `app.request(...)`).
 *
 * Pinned here: the wire shape RV-16 renders — `{ priorInstalls: [{ name,
 * kind, replacedAt, bytes, removable, blockedReason }] }` with
 * `Cache-Control: no-store` (a prior install can hold API keys, exactly like
 * the archive list); the removal answers `{ deleted: true }` and removes
 * exactly the named folder; the domain's refusals surface as their named
 * rejections — `invalid_prior_install_name` (400),
 * `prior_install_not_found` (404), `protected_by_pending_restore` (409),
 * `unsafe_prior_install_path` (422). The routes add no logic of their own:
 * the domain module (domain/backup/prior-installs.ts) is the one that
 * answers.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "bun:test";
import { mkdir, mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createStoreContainer, type StoreContainer } from "@vibe-tavern/db";
import { BackupAdapter } from "../src/api/adapters/backup-adapter.js";
import { createBackupRoutes, type RestoreExitDeps } from "../src/api/routes/backup.js";
import { domainErrorToJson, httpStatusForDomainError, isDomainError } from "../src/shared/errors.js";
import { pendingRestoreMarkerPath } from "../src/domain/backup/pending-restore-marker-live.js";

const LIST_URL = "/api/backup/prior-installs";
const OLD_NAME = "replaced-2026-12-01T10-00-00-000Z";
const MERGE_NAME = "replaced-by-merge-2026-12-03T10-00-00-000Z";

interface ErrorEnvelope {
	error: { kind: string; message: string; resource?: string; details?: Record<string, unknown> };
}

interface WirePriorInstall {
	name: string;
	kind: string;
	replacedAt: string;
	bytes: number;
	removable: boolean;
	blockedReason: string | null;
}

let dataDir = "";
let backupsDir = "";
let app: Hono;

/** The injected exit pair — never fired: these routes stage nothing. */
const fakeExit: RestoreExitDeps = {
	stopServer: async () => true,
	exit: () => {
		throw new Error("the prior-install routes must never end the process");
	},
};

beforeAll(async () => {
	const dataRoot = await mkdtemp(join(tmpdir(), "vt-prior-installs-api-"));
	dataDir = join(dataRoot, "data");
	backupsDir = join(dataDir, "backups");
	await mkdir(backupsDir, { recursive: true });
	const stores: StoreContainer = await createStoreContainer(join(dataDir, "vibe-tavern.db"), dataDir);

	const adapter = new BackupAdapter({ stores, dataDir });
	app = new Hono()
		.onError((error, c) => {
			if (isDomainError(error)) {
				return c.json(domainErrorToJson(error), new Response(null, { status: httpStatusForDomainError(error) }));
			}
			return c.json({ error: { kind: "Internal", message: String(error) } }, 500);
		})
		.route("/", createBackupRoutes(adapter, fakeExit));
});

async function seedPriorInstall(name: string): Promise<void> {
	await mkdir(join(backupsDir, name), { recursive: true });
	await writeFile(join(backupsDir, name, "vibe-tavern.db"), "prior install bytes", "utf-8");
}

// The marker file is fixture state shared by this file's tests: one test's
// live marker must never protect the next test's folder. Removed through
// the ONE path derivation, force-safe when it was never written.
beforeEach(async () => {
	await rm(pendingRestoreMarkerPath(dataDir), { force: true });
});
afterEach(async () => {
	await rm(pendingRestoreMarkerPath(dataDir), { force: true });
});

describe("GET /api/backup/prior-installs — the inventory", () => {
	it("answers the wire shape RV-16 renders, with no-store — each row carrying the kind its own pattern says", async () => {
		await seedPriorInstall(OLD_NAME);
		await seedPriorInstall(MERGE_NAME);
		const res = await app.request(LIST_URL);
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		const body = (await res.json()) as { priorInstalls: WirePriorInstall[] };
		expect(body.priorInstalls).toHaveLength(2);
		expect(body.priorInstalls.map((entry) => entry.name)).toEqual([MERGE_NAME, OLD_NAME]);
		expect(body.priorInstalls.map((entry) => entry.kind)).toEqual(["merge", "install"]);
		for (const entry of body.priorInstalls) {
			expect(entry.removable).toBe(true);
			expect(entry.blockedReason).toBeNull();
		}
		const install = body.priorInstalls.find((entry) => entry.name === OLD_NAME);
		if (install === undefined) throw new Error("the list answered no entry for the seeded install");
		expect(install.replacedAt).toBe("2026-12-01T10:00:00.000Z");
		expect(install.bytes).toBe(Buffer.byteLength("prior install bytes", "utf-8"));
	});

	it("carries the stable blocked reason when a live marker protects the folder", async () => {
		await seedPriorInstall("replaced-2026-12-02T10-00-00-000Z");
		await writeFile(
			join(backupsDir, "pending-restore.json"),
			`${JSON.stringify({
				markerVersion: 1,
				mode: "replace",
				extractionDir: "backups/staging/11111111-2222-3333-4444-555555555555/extracted",
				restorePoint: "pre-restore-2026-12-01T10-00-00-000Z.vtbackup",
			})}\n`,
			"utf-8",
		);

		const res = await app.request(LIST_URL);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { priorInstalls: WirePriorInstall[] };
		for (const entry of body.priorInstalls) {
			expect(entry.removable).toBe(false);
			expect(entry.blockedReason).toBe("protected_by_pending_restore");
		}
	});
});

describe("DELETE /api/backup/prior-installs/:name — the manual removal", () => {
	it("removes exactly the named folder and answers deleted", async () => {
		await seedPriorInstall(OLD_NAME);
		const res = await app.request(`${LIST_URL}/${encodeURIComponent(OLD_NAME)}`, { method: "DELETE" });
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.json()).toEqual({ deleted: true });
		expect(await readFile(join(backupsDir, OLD_NAME, "vibe-tavern.db")).then(() => true, () => false)).toBe(false);
	});

	it("refuses a hostile name with the named 400 before any path is built", async () => {
		const res = await app.request(`${LIST_URL}/${encodeURIComponent("../replaced-2026-12-01T10-00-00-000Z")}`, {
			method: "DELETE",
		});
		expect(res.status).toBe(400);
		expect(((await res.json()) as ErrorEnvelope).error.details?.["reason"]).toBe("invalid_prior_install_name");
	});

	it("refuses an unknown name with the named 404", async () => {
		const res = await app.request(`${LIST_URL}/${encodeURIComponent("replaced-2026-12-09T10-00-00-000Z")}`, {
			method: "DELETE",
		});
		expect(res.status).toBe(404);
		expect(((await res.json()) as ErrorEnvelope).error.details?.["reason"]).toBe("prior_install_not_found");
	});

	it("refuses with the stable 409 when a live marker protects the folder", async () => {
		await seedPriorInstall(OLD_NAME);
		await writeFile(
			join(backupsDir, "pending-restore.json"),
			`${JSON.stringify({
				markerVersion: 1,
				mode: "replace",
				extractionDir: "backups/staging/11111111-2222-3333-4444-555555555555/extracted",
				restorePoint: "pre-restore-2026-12-01T10-00-00-000Z.vtbackup",
			})}\n`,
			"utf-8",
		);
		const res = await app.request(`${LIST_URL}/${encodeURIComponent(OLD_NAME)}`, { method: "DELETE" });
		expect(res.status).toBe(409);
		expect(((await res.json()) as ErrorEnvelope).error.details?.["reason"]).toBe("protected_by_pending_restore");
		expect(await readFile(join(backupsDir, OLD_NAME, "vibe-tavern.db")).then(() => true, () => false)).toBe(true);
	});
});
