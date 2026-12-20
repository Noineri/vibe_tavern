/**
 * BR-2 guard tests: the backup inventory must cover the LIVE schema exactly.
 *
 * The green path builds a freshly migrated DB (template-backed, per the
 * testing skill's «Test databases»), reads sqlite_master + PRAGMA facts
 * read-only, and asserts zero violations — a schema change without an
 * inventory update turns this red.
 *
 * Each red path feeds SYNTHETIC facts (a fake table, a fake column, a moved
 * secret) and asserts the specific rule fires — proving the guard is armed,
 * not vacuously green. The fixtures never touch the owner's data dir.
 */
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { createStoreContainer } from "@vibe-tavern/db";
import {
	DATA_DIR_EXCLUSIONS,
	SECRET_COLUMNS,
	BACKUP_TABLE_CLASSES,
	ROOT_ENTITIES,
	type DataDirExclusion,
} from "../src/domain/backup/backup-inventory.js";
import { IMAGE_GEN_TARGET_TYPE, REGEX_TARGET_TYPE, TTS_TARGET_TYPE } from "@vibe-tavern/domain";
import {
	findBackupInventoryViolations,
	findDataDirExclusionViolations,
	type SchemaTableFacts,
} from "../src/domain/backup/backup-inventory-guard.js";
import { matchingDataDirExclusion, walkDataDir } from "../src/domain/backup/backup-service.js";

let dataRoot = "";
let dbPath = "";
let facts: readonly SchemaTableFacts[] = [];

/** Read-only schema facts from the freshly migrated DB. */
async function readSchemaFacts(path: string): Promise<SchemaTableFacts[]> {
	const sqlite = new Database(path, { readonly: true });
	try {
		const tables = (sqlite
			.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
			.all()) as { name: string }[];
		return tables.map((t) => {
			const columns = (sqlite.query(`PRAGMA table_info('${t.name}')`).all()) as { name: string }[];
			const foreignKeys = (sqlite.query(`PRAGMA foreign_key_list('${t.name}')`).all()) as {
				from: string;
				table: string;
			}[];
			return {
				table: t.name,
				columns: columns.map((c) => c.name),
				foreignKeys: foreignKeys.map((fk) => ({ column: fk.from, targetTable: fk.table })),
			};
		});
	} finally {
		sqlite.close();
	}
}

beforeAll(async () => {
	dataRoot = await mkdtemp(join(tmpdir(), "vt-backup-inventory-"));
	dbPath = join(dataRoot, "vibe-tavern.db");
	await createStoreContainer(dbPath, dataRoot);
	facts = await readSchemaFacts(dbPath);
});

afterAll(async () => {
	// No manual rm here: the template-backed store connection holds the file
	// open on Windows (EBUSY), and the test:file wrapper's private TEMP root is
	// swept on exit; the preload's closeAllDbs sweep owns `vt-`-prefixed roots.
});

describe("backup inventory guard — live schema", () => {
	it("covers every table, id column, and secret with zero violations", () => {
		expect(facts.length).toBeGreaterThanOrEqual(90);
		const violations = findBackupInventoryViolations(facts);
		// Message first (the update-preflight lesson): a bare count hides which
		// table/column drifted. Format all of them into the assertion output.
		expect(
			violations.map((v) => `${v.rule}: ${v.detail}`).join("\n"),
		).toBe("");
		expect(violations).toHaveLength(0);
	});

	it("classifies the whole schema — no unknown table slips past the map", () => {
		const classified = new Set(Object.keys(BACKUP_TABLE_CLASSES));
		const unclassified = facts.map((f) => f.table).filter((t) => !classified.has(t));
		expect(unclassified.join(", ")).toBe("");
		// And the reverse: the map names no table the schema dropped.
		const schemaTables = new Set(facts.map((f) => f.table));
		const dropped = [...classified].filter((t) => !schemaTables.has(t));
		expect(dropped.join(", ")).toBe("");
	});

	// The implicit-cache report's step 3: the observation tables are anonymous
	// per-pool statistics, the branch-keyed latest observations, and the
	// fingerprint secret — all install-local telemetry state that transfers
	// whole by Replace and never enters merge.
	it("classes the implicit-cache observation tables install-local", () => {
		expect(BACKUP_TABLE_CLASSES.openrouter_cache_pair_observations).toBe("local");
		expect(BACKUP_TABLE_CLASSES.openrouter_cache_latest_observations).toBe("local");
		expect(BACKUP_TABLE_CLASSES.openrouter_cache_fingerprint_keys).toBe("local");
	});

	it("declares exactly the five known secret columns, all present", () => {
		expect(SECRET_COLUMNS).toHaveLength(5);
		const found = SECRET_COLUMNS.map((s) => {
			const table = facts.find((f) => f.table === s.table);
			return table?.columns.includes(s.column) ?? false;
		});
		expect(found.every(Boolean)).toBe(true);
	});

	it("keeps every exclusion entry a single relative data-dir segment", () => {
		expect(DATA_DIR_EXCLUSIONS.length).toBeGreaterThanOrEqual(10);
		for (const exclusion of DATA_DIR_EXCLUSIONS) {
			expect(exclusion.entry).not.toMatch(/[\\/]/);
			expect(exclusion.entry).not.toContain("..");
			expect(exclusion.reason.length).toBeGreaterThan(0);
		}
	});

	// SU-10/B: the character identity file `.vt-storage-id` is a regular file
	// inside character folders and must ride every backup — the exclusion list
	// is inclusion-by-default, so this pin arms against a future exclusion
	// that would leave every backed-up folder unowned after a restore.
	it("carries the character identity file — .vt-storage-id is not excluded from backups", async () => {
		const idRoot = await mkdtemp(join(tmpdir(), "vt-backup-idfile-"));
		await Bun.write(join(idRoot, "characters", "andrea", ".vt-storage-id"), "char_1\n");
		const walked = await walkDataDir(idRoot);
		expect(walked.files).toContain("characters/andrea/.vt-storage-id");
		expect(matchingDataDirExclusion("characters/andrea/.vt-storage-id")).toBeNull();
	});
});

describe("backup inventory guard — synthetic facts prove each rule fires", () => {
	const greenBase = () => facts.map((f) => ({ ...f, columns: [...f.columns], foreignKeys: [...f.foreignKeys] }));

	it("flags a table without a classification", () => {
		const synthetic = [...greenBase(), { table: "brand_new_widget", columns: ["id"], foreignKeys: [] }];
		const violations = findBackupInventoryViolations(synthetic);
		expect(violations.some((v) => v.rule === "unclassified-table" && v.detail.includes("brand_new_widget"))).toBe(true);
	});

	it("flags an id column that is neither a site nor non-entity", () => {
		const synthetic = greenBase();
		const target = synthetic.find((f) => f.table === "characters");
		if (!target) throw new Error("characters table missing from schema facts");
		target.columns = [...target.columns, "mystery_id"];
		const violations = findBackupInventoryViolations(synthetic);
		expect(
			violations.some((v) => v.rule === "id-column-unresolved" && v.detail.includes("characters.mystery_id")),
		).toBe(true);
	});

	// CF-1: the key-like sweep — a reference-shaped column WITHOUT the `_id`
	// suffix (the `tts_profiles.provider_ref` precedent, once found only by a
	// manual sweep) turns the guard red on the day it appears on an
	// already-classified table, until it carries a site or a non-entity
	// verdict.
	it("flags a key-like column that is neither a site nor non-entity", () => {
		const synthetic = greenBase();
		const target = synthetic.find((f) => f.table === "personas");
		if (!target) throw new Error("personas table missing from schema facts");
		target.columns = [...target.columns, "owner_ref"];
		const violations = findBackupInventoryViolations(synthetic);
		expect(
			violations.some((v) => v.rule === "key-like-column-unresolved" && v.detail.includes("personas.owner_ref")),
		).toBe(true);
		// And it is NOT the plain id-column rule — the suffix set is what fired.
		expect(
			violations.some((v) => v.rule === "id-column-unresolved" && v.detail.includes("personas.owner_ref")),
		).toBe(false);
	});

	it("sees every key-like suffix shape as key-like", () => {
		for (const suffix of ["_ref", "_key", "_uuid", "_guid", "_uid"]) {
			const synthetic = greenBase();
			const target = synthetic.find((f) => f.table === "personas");
			if (!target) throw new Error("personas table missing from schema facts");
			const column = `mystery${suffix}`;
			target.columns = [...target.columns, column];
			const violations = findBackupInventoryViolations(synthetic);
			expect(
				violations.some((v) => v.rule === "key-like-column-unresolved" && v.detail.includes(`personas.${column}`)),
			).toBe(true);
		}
	});

	// CF-1 audit: the secret names are the second key-like shape — the names
	// the five declared secret columns share (`api_key`, `password`). A
	// credential-shaped column outside SECRET_COLUMNS must turn red, or the
	// API-keys checkbox silently stops covering it.
	it("flags a password column that is neither a site, nor a verdict, nor a declared secret", () => {
		const synthetic = greenBase();
		const target = synthetic.find((f) => f.table === "personas");
		if (!target) throw new Error("personas table missing from schema facts");
		target.columns = [...target.columns, "password"];
		const violations = findBackupInventoryViolations(synthetic);
		expect(
			violations.some((v) => v.rule === "key-like-column-unresolved" && v.detail.includes("personas.password")),
		).toBe(true);
	});

	it("accepts a secret-named column only where SECRET_COLUMNS declares it", () => {
		// The declared entry itself (proxy_profiles.password) is green in the
		// live-schema path above; the same NAME on an undeclared table is red —
		// including api_key, which also matches the _key suffix.
		for (const column of ["password", "api_key"]) {
			const synthetic = greenBase();
			const target = synthetic.find((f) => f.table === "personas");
			if (!target) throw new Error("personas table missing from schema facts");
			target.columns = [...target.columns, column];
			const violations = findBackupInventoryViolations(synthetic);
			expect(
				violations.some((v) => v.rule === "key-like-column-unresolved" && v.detail.includes(`personas.${column}`)),
			).toBe(true);
		}
	});

	it("declares each junction's discriminators from the domain constants the stores write", () => {
		// CF-1 audit (the critical finding's class): a hand-spelled literal the
		// junction rows never carry cannot pass — the declared targetTypes must
		// BE the constants (regex-store writes REGEX_TARGET_TYPE, tts-store
		// TTS_TARGET_TYPE, image-gen-store IMAGE_GEN_TARGET_TYPE).
		const polymorphicSites = (table: string): { root: string; types: string[] }[] =>
			ROOT_ENTITIES.flatMap((r) =>
				r.sites
					.filter((s) => s.table === table && s.kind === "polymorphic")
					.map((s) => ({ root: r.root, types: [...(s.targetTypes ?? [])] })),
			);
		expect(polymorphicSites("regex_links")).toEqual([
			{ root: "characters", types: [REGEX_TARGET_TYPE.Character] },
			{ root: "prompt_presets", types: [REGEX_TARGET_TYPE.Preset] },
		]);
		expect(polymorphicSites("regex_profile_links")).toEqual([
			{ root: "characters", types: [REGEX_TARGET_TYPE.Character] },
			{ root: "prompt_presets", types: [REGEX_TARGET_TYPE.Preset] },
		]);
		expect(polymorphicSites("tts_profile_links")).toEqual([
			{ root: "characters", types: [TTS_TARGET_TYPE.Character] },
			{ root: "personas", types: [TTS_TARGET_TYPE.Persona] },
		]);
		expect(polymorphicSites("image_gen_links")).toEqual([
			{ root: "characters", types: [IMAGE_GEN_TARGET_TYPE.Character] },
		]);
	});

	it("stays green on the declared non-id reference site and the declared key-like verdicts", () => {
		// `tts_profiles.provider_ref` is a declared pointer site (the TTS soft
		// provider link) and the api_key / stable_key / row_key columns carry
		// non-entity verdicts — the live-schema zero-violation path above
		// already proves the union; this pin names the shape explicitly so a
		// suffix-set regression cannot pass silently.
		const synthetic = greenBase();
		const violations = findBackupInventoryViolations(synthetic);
		expect(
			violations.filter((v) => v.rule === "key-like-column-unresolved").map((v) => v.detail).join("\n"),
		).toBe("");
	});

	it("flags a cross-family FK without a site", () => {
		const synthetic = greenBase();
		const target = synthetic.find((f) => f.table === "personas");
		if (!target) throw new Error("personas table missing from schema facts");
		// personas has no FKs today; add a fake one pointing at the chats family.
		target.foreignKeys = [...target.foreignKeys, { column: "active_chat_id", targetTable: "chats" }];
		target.columns = [...target.columns, "active_chat_id"];
		const violations = findBackupInventoryViolations(synthetic);
		expect(
			violations.some(
				(v) => v.rule === "cross-family-fk-without-site" && v.detail.includes("personas.active_chat_id"),
			),
		).toBe(true);
	});

	it("flags a moved secret column", () => {
		const synthetic = greenBase();
		const target = synthetic.find((f) => f.table === "proxy_profiles");
		if (!target) throw new Error("proxy_profiles table missing from schema facts");
		target.columns = target.columns.filter((c) => c !== "password");
		const violations = findBackupInventoryViolations(synthetic);
		expect(violations.some((v) => v.rule === "secret-column-missing" && v.detail.includes("proxy_profiles.password"))).toBe(true);
	});

	it("flags a content table that is classified but owned by no root", () => {
		const synthetic = greenBase();
		const target = synthetic.find((f) => f.table === "message_story_cards");
		if (!target) throw new Error("message_story_cards table missing from schema facts");
		// Simulate the real drift: a new table that the next agent classified as
		// content but forgot to attach to a root rule (via the override seam —
		// production never passes overrides).
		const renamed = { ...target, table: "message_story_cards_v2" };
		const idx = synthetic.indexOf(target);
		synthetic[idx] = renamed;
		const violations = findBackupInventoryViolations(synthetic, {
			extraTableClasses: { message_story_cards_v2: "content" },
		});
		expect(
			violations.some(
				(v) => v.rule === "content-table-without-root" && v.detail.includes("message_story_cards_v2"),
			),
		).toBe(true);
		// And it is NOT an unclassified-table violation — the class was added.
		expect(
			violations.some(
				(v) => v.rule === "unclassified-table" && v.detail.includes("message_story_cards_v2"),
			),
		).toBe(false);
	});

	it("flags an unsafe exclusion entry", () => {
		const bad: DataDirExclusion[] = [
			{ entry: "../outside", kind: "exact", reason: "escape attempt" },
		];
		const violations = findDataDirExclusionViolations(bad);
		expect(violations).toHaveLength(1);
		expect(violations[0]?.rule).toBe("exclusion-entry-unsafe");
		expect(violations[0]?.detail).toContain("../outside");
		// The real list stays clean.
		expect(findDataDirExclusionViolations(DATA_DIR_EXCLUSIONS)).toHaveLength(0);
	});

	// BR-8b: every JSON column of a content/traces table needs a verdict in
	// backup-json-columns.ts — a new JSON column without one turns red here.
	it("flags a JSON column that carries neither a site nor a non-entity verdict", () => {
		const synthetic = greenBase();
		const target = synthetic.find((f) => f.table === "lore_entries");
		if (!target) throw new Error("lore_entries table missing from schema facts");
		target.columns = [...target.columns, "brand_new_json"];
		const violations = findBackupInventoryViolations(synthetic);
		expect(
			violations.some((v) => v.rule === "json-column-unresolved" && v.detail.includes("lore_entries.brand_new_json")),
		).toBe(true);
	});

	it("sees a JSON column only on a traces table, too", () => {
		const synthetic = greenBase();
		const target = synthetic.find((f) => f.table === "prompt_traces");
		if (!target) throw new Error("prompt_traces table missing from schema facts");
		target.columns = [...target.columns, "future_trace_json"];
		const violations = findBackupInventoryViolations(synthetic);
		expect(
			violations.some((v) => v.rule === "json-column-unresolved" && v.detail.includes("prompt_traces.future_trace_json")),
		).toBe(true);
	});

	it("does not flag a non-JSON-named column without the declared exception", () => {
		// The recognition contract is the `*_json` convention plus the declared
		// non-suffix exceptions (backup-json-columns.ts): a plain column named
		// `notes` is not seen by the JSON rule — it must either follow the
		// convention or join the exception list to be guarded.
		const synthetic = greenBase();
		const target = synthetic.find((f) => f.table === "lore_entries");
		if (!target) throw new Error("lore_entries table missing from schema facts");
		target.columns = [...target.columns, "notes"];
		const violations = findBackupInventoryViolations(synthetic);
		expect(violations.some((v) => v.rule === "json-column-unresolved")).toBe(false);
	});

	it("flags a declared JSON reference site whose column the schema dropped", () => {
		const synthetic = greenBase();
		const target = synthetic.find((f) => f.table === "chats");
		if (!target) throw new Error("chats table missing from schema facts");
		target.columns = target.columns.filter((c) => c !== "coauthor_lorebook_ids_json");
		const violations = findBackupInventoryViolations(synthetic);
		expect(
			violations.some((v) => v.rule === "json-site-column-missing" && v.detail.includes("chats.coauthor_lorebook_ids_json")),
		).toBe(true);
	});

	it("flags a JSON non-entity verdict naming a column that does not exist", () => {
		const synthetic = greenBase();
		const target = synthetic.find((f) => f.table === "prompt_traces");
		if (!target) throw new Error("prompt_traces table missing from schema facts");
		target.columns = target.columns.filter((c) => c !== "sent_config_json");
		const violations = findBackupInventoryViolations(synthetic);
		expect(
			violations.some((v) => v.rule === "json-verdict-column-missing" && v.detail.includes("prompt_traces.sent_config_json")),
		).toBe(true);
	});

	it("flags a JSON-name exception whose column disappeared", () => {
		const synthetic = greenBase();
		const target = synthetic.find((f) => f.table === "service_prompt_profiles");
		if (!target) throw new Error("service_prompt_profiles table missing from schema facts");
		target.columns = target.columns.filter((c) => c !== "overrides");
		const violations = findBackupInventoryViolations(synthetic);
		expect(
			violations.some((v) => v.rule === "json-exception-column-missing" && v.detail.includes("service_prompt_profiles.overrides")),
		).toBe(true);
	});
});
