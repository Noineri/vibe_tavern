import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { canonicalJsonString, characterVersionDocumentFromSql, characterVersionSqlColumns } from "@vibe-tavern/db";
import { BACKUP_SCHEMA, collectRootEntitySets, type MergeSchemaFacts } from "./backup-merge-analysis.js";
import { ROOT_ENTITIES } from "./backup-inventory.js";
import { decodeKey } from "./merge-apply-statements.js";

type VersionRow = { id: string; title: string; is_active: number; content_json: string | null; created_at: string };
type VersionPlan = { characterId: string; base: string | null; createdAt: string; incoming: VersionRow[] };
const characterRule = ROOT_ENTITIES.find((rule) => rule.root === "characters")!;

function versionDocument(text: string | null): string | null {
	return text === null ? null : canonicalJsonString(JSON.parse(text));
}

function versionKey(title: string, document: string | null): string {
	return JSON.stringify([title, document]);
}

function bindingsMatch(db: Database, id: string): boolean {
	return characterRule.sites.every((site) => {
		if (site.kind !== "polymorphic") return true;
		const select = (schema: string) => `SELECT * FROM ${schema}.${site.table} WHERE ${site.column} = ? AND ${site.discriminator} = ?`;
		return site.targetTypes?.every((kind) => {
			const main = select("main");
			const backup = select(BACKUP_SCHEMA);
			return db.query(`SELECT 1 FROM (${main} EXCEPT ${backup}) UNION ALL SELECT 1 FROM (${backup} EXCEPT ${main}) LIMIT 1`)
				.get(id, kind, id, kind, id, kind, id, kind) === null;
		}) === true;
	});
}

/** Eligible conflicts retain their original root and are never promoted to a family copy. */
export function planCharacterVersions(db: Database, byTable: ReadonlyMap<string, MergeSchemaFacts>, conflicts: readonly string[], mediaEqual: ReadonlySet<string>): Map<string, VersionPlan> {
	const plans = new Map<string, VersionPlan>();
	if (conflicts.length === 0 || mediaEqual.size === 0) return plans;
	const unsafe = collectRootEntitySets(db, characterRule, byTable, true, {
		rootColumns: [...characterVersionSqlColumns, "updated_at"], ownedTable: "character_versions",
	}).flaggedIds;
	const readCharacter = (schema: string, id: string) => db.query<Record<string, unknown>, [string]>(`SELECT * FROM ${schema}.characters WHERE id = ?`).get(id);
	const readVersions = (schema: string, id: string) => db.query<VersionRow, [string]>(`SELECT id, title, is_active, content_json, created_at FROM ${schema}.character_versions WHERE character_id = ? ORDER BY created_at, id`).all(id);
	for (const key of conflicts) {
		const [id] = decodeKey(key);
		if (typeof id !== "string" || unsafe.has(key) || !mediaEqual.has(id) || !bindingsMatch(db, id)) continue;
		const currentRow = readCharacter("main", id);
		const backupRow = readCharacter(BACKUP_SCHEMA, id);
		if (currentRow === null || backupRow === null) continue;
		const current = readVersions("main", id);
		const backup = readVersions(BACKUP_SCHEMA, id);
		if ([current, backup].some((side) => side.length > 0 && side.filter((version) => version.is_active === 1).length !== 1)) continue;
		try {
			const active = characterVersionDocumentFromSql(currentRow);
			const backupActive = characterVersionDocumentFromSql(backupRow);
			const keys = new Set(current.map((version) => versionKey(version.title, version.is_active ? active : versionDocument(version.content_json))));
			if (current.length === 0) keys.add(versionKey("Base", active));
			const candidates = backup.length > 0 ? backup : [{ id: randomUUID(), title: "Base", is_active: 1, content_json: null, created_at: String(backupRow.created_at) }];
			const incoming = candidates.flatMap((version) => {
				const document = version.is_active ? backupActive : versionDocument(version.content_json);
				const key = versionKey(version.title, document);
				if (keys.has(key)) return [];
				keys.add(key);
				return [{ ...version, content_json: document }];
			});
			plans.set(key, { characterId: id, base: current.length === 0 ? active : null, createdAt: String(currentRow.created_at), incoming });
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
			// Corrupt historical documents cannot prove equivalence; use the normal family copy.
		}
	}
	return plans;
}

export function applyCharacterVersions(db: Database, plans: ReadonlyMap<string, VersionPlan>): number {
	const insert = db.query("INSERT INTO character_versions (id, character_id, title, is_active, content_json, created_at) VALUES (?, ?, ?, ?, ?, ?)");
	const exists = db.query("SELECT 1 FROM character_versions WHERE id = ?");
	let changed = 0;
	for (const { characterId, base, createdAt, incoming } of plans.values()) {
		if (incoming.length === 0) continue;
		if (base !== null) insert.run(randomUUID(), characterId, "Base", 1, base, createdAt);
		for (const version of incoming) {
			insert.run(exists.get(version.id) === null ? version.id : randomUUID(), characterId, version.title, 0, version.content_json, version.created_at);
		}
		changed += 1;
	}
	return changed;
}
