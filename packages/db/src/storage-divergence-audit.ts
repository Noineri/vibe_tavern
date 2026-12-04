/**
 * Storage divergence audit (SU-1) — a READ-ONLY census of where the database
 * and the data-dir files disagree, per entity and per class.
 *
 * WHY: today character / persona / lorebook / script / preset / summary text
 * is written to BOTH the DB and the data dir (the storage-unification plan
 * ends that double write). Before anything moves, this audit answers «where
 * do the two copies disagree right now» over a COPY of an install's data —
 * the numbers the owner decides on, and the baseline Waves 2–4 reconcile
 * against. It adds no product behaviour and never writes a byte.
 *
 * Classes (uniform across entities):
 *   `equal`        — the two copies agree (for versions: the folder parses to
 *                    non-degenerate content; there is no DB copy to compare).
 *                    For characters, null and the empty string are the same
 *                    content: the row stores '' where the reader answers null.
 *   `differs`      — both sides present, content disagrees.
 *   `file-missing` — the row exists, the file copy does not.
 *   `malformed`    — the file copy is present but the app's own reader fails
 *                    on it (or returns null for a present folder).
 *   `degenerate`   — the lenient VTF reader never throws, so a present folder
 *                    can parse to content whose name AND first message are
 *                    both empty after trim — reported apart because the
 *                    reconcile rule for that class is the owner's.
 *
 * Comparison goes through the app's own readers, never a second parser:
 * characters via `CharacterDirectoryRegistry` + `CharacterFolder.readVtfOverride`
 * + `mergeVtfContent`/`mapCharacterRow` (the store's exact read path), version
 * folders via `CharacterFolder.readEntriesAt` + `parseCharacterFolder`,
 * summaries via `ContentStore.readText`, mirrors via `readEntity`/`readEntityFile`
 * against the row's stamped `content_hash` (written by the app's own dual-write,
 * read here for the first time — information only, the DB wins for mirrors).
 *
 * Read-only, strictly: the DB is opened through a raw `bun:sqlite` READ-ONLY
 * connection wrapped in drizzle for typed selects — NEVER through `createDb`
 * or `createStoreContainer` (they run migrations and would change what is
 * audited), and the function performs no FS writes anywhere.
 *
 * Output carries counts and data-dir-relative forward-slash paths ONLY —
 * never a file's text or a column's value: the report is shown to the owner
 * and partly written into the plan.
 */

import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { eq } from "drizzle-orm";
import { resolve } from "node:path";

import * as schema from "./db-schema.js";
import {
	characters,
	characterVersions,
	chatSummaries,
	personas,
	lorebooks,
	scripts,
	promptPresets,
} from "./db-schema.js";
import type { AppDb } from "./db-connection.js";
import { ContentStore } from "./content-store.js";
import {
	createFileStore,
	hashCanonicalJson,
	canonicalJsonString,
	STORAGE_FOLDERS,
	type FileStore,
	type StorageFolder,
} from "./file-store.js";
import { CharacterFolder } from "./stores/character-folder.js";
import { CharacterDirectoryRegistry } from "./stores/character-directory-registry.js";
import {
	mapCharacterRow,
	mergeVtfContent,
	VTF_CONTENT_OVERRIDE_FIELDS,
} from "./stores/character-projection.js";
import type { Character } from "./stores/character-store.js";
import { parseCharacterFolder, type VtfCharacterContent } from "./vtf/index.js";

// ─── Public types ─────────────────────────────────────────────────────────────

export type DivergenceClass = 'equal' | 'differs' | 'file-missing' | 'malformed' | 'degenerate';

export interface DivergenceClassCounts {
	equal: number;
	differs: number;
	'file-missing': number;
	malformed: number;
	degenerate: number;
}

export interface EntityDivergence {
	/** Rows (or version folders) examined for this entity. */
	total: number;
	counts: DivergenceClassCounts;
	/** At most {@link StorageDivergenceAuditInput.maxSamplesPerClass} data-dir-relative forward-slash paths per class, sorted ascending. */
	samples: Record<DivergenceClass, string[]>;
}

export interface StorageDivergenceReport {
	entities: {
		characters: EntityDivergence;
		/** Inactive named versions (`character_versions` rows with their own `versions/<vid>/` folder). */
		versions: EntityDivergence;
		/** `chat_summaries` rows against their `summaries/<id>.md` text file. */
		summaries: EntityDivergence;
		personas: EntityDivergence;
		lorebooks: EntityDivergence;
		scripts: EntityDivergence;
		presets: EntityDivergence;
	};
}

export interface StorageDivergenceAuditInput {
	/** The data dir whose DB + files are audited. Never written to — audit a COPY. */
	dataDir: string;
	/** Path of the SQLite database inside the data dir; opened READ-ONLY. */
	dbPath: string;
	/** Sample bound per class (default 20). */
	maxSamplesPerClass?: number;
}

// ─── Internals ────────────────────────────────────────────────────────────────

/** Per-class counter + bounded sample list for one entity. */
class EntityRecorder {
	private readonly counts: DivergenceClassCounts = { equal: 0, differs: 0, 'file-missing': 0, malformed: 0, degenerate: 0 };
	private readonly samples: Record<DivergenceClass, string[]> = { equal: [], differs: [], 'file-missing': [], malformed: [], degenerate: [] };

	record(cls: DivergenceClass, path: string): void {
		this.counts[cls] += 1;
		if (this.samples[cls].length < this.maxSamples) this.samples[cls].push(path);
	}

	finish(total: number): EntityDivergence {
		const sorted = (paths: string[]) => [...paths].sort();
		return {
			total,
			counts: { ...this.counts },
			samples: {
				equal: sorted(this.samples.equal),
				differs: sorted(this.samples.differs),
				'file-missing': sorted(this.samples['file-missing']),
				malformed: sorted(this.samples.malformed),
				degenerate: sorted(this.samples.degenerate),
			},
		};
	}

	constructor(private readonly maxSamples: number) {}
}

/** `degenerate` per the plan: the reader returned content whose name AND first message are both empty after trim. */
function isDegenerateContent(content: Pick<VtfCharacterContent, 'name' | 'firstMessage'>): boolean {
	return content.name.trim() === '' && content.firstMessage.trim() === '';
}

/**
 * `equal` on a field means the same content. The app's own write paths leave '' in a
 * row for an unused text field, while the VTF reader answers null for an absent
 * section or key — both are «nothing here», not a divergence (on the owner's data,
 * 2026-12-04, 30 of 71 characters differed on that alone). Nothing else is
 * normalized: an empty side against text on the other stays a divergence.
 */
function sameFieldContent(rowValue: unknown, shownValue: unknown): boolean {
	const empty = (value: unknown) => value === null || value === undefined || value === '';
	return (empty(rowValue) && empty(shownValue)) || canonicalJsonString(rowValue) === canonicalJsonString(shownValue);
}

/** True when the app shows the same values the row holds, over exactly the fields the VTF overlay overrides. */
function vtfContentMatchesRow(base: Character, shown: Character): boolean {
	for (const field of VTF_CONTENT_OVERRIDE_FIELDS) {
		if (!sameFieldContent(base[field], shown[field])) return false;
	}
	return true;
}

/** Shared read-only collaborators for the auditors below. */
interface AuditContext {
	readonly fileStore: FileStore;
	readonly content: ContentStore;
	readonly folder: CharacterFolder;
	readonly registry: CharacterDirectoryRegistry;
	/** Resolve a character id to its on-disk directory name; null when it has no directory. */
	resolveCharacterDir: (characterId: string) => Promise<string | null>;
}

async function auditCharacters(db: AppDb, ctx: AuditContext, rec: EntityRecorder): Promise<number> {
	const rows = await db.select().from(characters).all();
	for (const row of rows) {
		const dirName = await ctx.resolveCharacterDir(row.id);
		if (dirName === null) {
			rec.record('file-missing', `characters/${row.id}`);
			continue;
		}
		const rel = `characters/${dirName}`;
		// The VTF-native marker is a real filesystem check (not the text cache),
		// so «present» below is the same check the store's fast path makes.
		const profilePresent = await ctx.content.entityLeafExists(STORAGE_FOLDERS.characters, dirName, 'profile.md');
		if (!profilePresent) {
			rec.record('file-missing', rel);
			continue;
		}
		const override = await ctx.folder.readVtfOverride(dirName);
		if (override === null) {
			// A present profile.md the reader cannot read/parse — the lenient
			// reader failed for a present folder.
			rec.record('malformed', rel);
			continue;
		}
		if (isDegenerateContent(override)) {
			rec.record('degenerate', rel);
			continue;
		}
		const base = mapCharacterRow(row);
		const shown = mergeVtfContent(base, override);
		rec.record(vtfContentMatchesRow(base, shown) ? 'equal' : 'differs', rel);
	}
	return rows.length;
}

async function auditInactiveVersions(db: AppDb, ctx: AuditContext, rec: EntityRecorder): Promise<number> {
	const rows = await db
		.select()
		.from(characterVersions)
		.where(eq(characterVersions.isActive, false))
		.all();
	for (const row of rows) {
		const dirName = await ctx.resolveCharacterDir(row.characterId);
		const rel = `characters/${dirName ?? row.characterId}/versions/${row.id}`;
		if (dirName === null) {
			rec.record('file-missing', rel);
			continue;
		}
		const dirPresent = await ctx.fileStore.pathExists(
			ctx.fileStore.resolvePath(STORAGE_FOLDERS.characters, `${dirName}/versions/${row.id}`),
		);
		const entries = await ctx.folder.readEntriesAt(dirName, `versions/${row.id}`);
		if (entries.length === 0) {
			// Nothing readable in the folder: corruption when the folder is
			// present, a lost snapshot when it is gone.
			rec.record(dirPresent ? 'malformed' : 'file-missing', rel);
			continue;
		}
		// The app's own folder codec — the same parse a restore would apply.
		const content = parseCharacterFolder(entries);
		rec.record(isDegenerateContent(content) ? 'degenerate' : 'equal', rel);
	}
	return rows.length;
}

async function auditSummaries(db: AppDb, ctx: AuditContext, rec: EntityRecorder): Promise<number> {
	const rows = await db
		.select({ id: chatSummaries.id, contentHash: chatSummaries.contentHash })
		.from(chatSummaries)
		.all();
	for (const row of rows) {
		const rel = `summaries/${row.id}.md`;
		// The app's own read path (ChatSummaryStore.getContent).
		const text = await ctx.content.readText(STORAGE_FOLDERS.summaries, row.id);
		if (text === null) {
			const path = ctx.fileStore.resolvePath(STORAGE_FOLDERS.summaries, `${row.id}.md`);
			rec.record((await ctx.fileStore.pathExists(path)) ? 'malformed' : 'file-missing', rel);
			continue;
		}
		// The row's content_hash was stamped by the app's own writeText; a
		// mismatch (or a null stamp) means the file moved since the store last
		// wrote it. Reported as differs — the file is today's only text copy,
		// so this flags external edits for the reconcile pass to honor.
		rec.record(row.contentHash !== null && row.contentHash === ctx.content.hashText(text) ? 'equal' : 'differs', rel);
	}
	return rows.length;
}

/**
 * One mirrored store (personas / lorebooks / scripts / presets): the DB row is
 * authoritative and the file is a write-only mirror, so the comparison is
 * information only. `equal` = the file's canonical-JSON hash matches the row's
 * stamped `content_hash` (both written by the app's own dual-write);
 * `malformed` = the mirror file exists but the app's own reader cannot parse it;
 * `differs` covers everything else that is present but unverifiable/mismatched.
 */
async function auditMirrorStore(
	db: AppDb,
	ctx: AuditContext,
	rec: EntityRecorder,
	table: typeof personas | typeof lorebooks | typeof scripts | typeof promptPresets,
	folder: StorageFolder,
	leafName: string | null,
): Promise<number> {
	const rows = await db
		.select({ id: table.id, contentHash: table.contentHash })
		.from(table)
		.all();
	for (const row of rows) {
		const rel = leafName ? `${folder}/${row.id}/${leafName}.json` : `${folder}/${row.id}.json`;
		const data = leafName
			? await ctx.content.readEntityFile<unknown>(folder, row.id, leafName)
			: await ctx.content.readEntity<unknown>(folder, row.id);
		if (data === null) {
			const path = leafName
				? ctx.fileStore.resolvePath(folder, `${row.id}/${leafName}.json`)
				: ctx.fileStore.resolvePath(folder, `${row.id}.json`);
			rec.record((await ctx.fileStore.pathExists(path)) ? 'malformed' : 'file-missing', rel);
			continue;
		}
		rec.record(row.contentHash !== null && row.contentHash === hashCanonicalJson(data) ? 'equal' : 'differs', rel);
	}
	return rows.length;
}

// ─── Entry point ──────────────────────────────────────────────────────────────

/**
 * Audit one data dir against its own database, READ-ONLY. The DB is opened on
 * a raw read-only connection (never `createDb` — migrations would change what
 * is audited); every file read goes through the app's own readers. Throws on
 * a missing DB file or on registry-level data corruption
 * (`DuplicateStorageIdError`) — surfacing those loudly is the audit's job.
 */
export async function auditStorageDivergence(input: StorageDivergenceAuditInput): Promise<StorageDivergenceReport> {
	const dataDir = resolve(input.dataDir);
	const dbPath = resolve(input.dbPath);
	const maxSamples = input.maxSamplesPerClass ?? 20;

	if (!(await Bun.file(dbPath).exists())) {
		throw new Error(`No database file at '${dbPath}' — nothing to audit.`);
	}

	const fileStore = createFileStore(dataDir);
	const content = new ContentStore({ fileStore });
	const folder = new CharacterFolder(content);
	const registry = new CharacterDirectoryRegistry(content);
	await registry.init();

	const client = new Database(dbPath, { readonly: true });
	try {
		const db: AppDb = drizzle(client, { schema });
		const ctx: AuditContext = {
			fileStore,
			content,
			folder,
			registry,
			resolveCharacterDir: (characterId) => registry.resolve(characterId),
		};

		const charactersRec = new EntityRecorder(maxSamples);
		const versionsRec = new EntityRecorder(maxSamples);
		const summariesRec = new EntityRecorder(maxSamples);
		const personasRec = new EntityRecorder(maxSamples);
		const lorebooksRec = new EntityRecorder(maxSamples);
		const scriptsRec = new EntityRecorder(maxSamples);
		const presetsRec = new EntityRecorder(maxSamples);

		const charactersTotal = await auditCharacters(db, ctx, charactersRec);
		const versionsTotal = await auditInactiveVersions(db, ctx, versionsRec);
		const summariesTotal = await auditSummaries(db, ctx, summariesRec);
		const personasTotal = await auditMirrorStore(db, ctx, personasRec, personas, STORAGE_FOLDERS.personas, 'persona');
		const lorebooksTotal = await auditMirrorStore(db, ctx, lorebooksRec, lorebooks, STORAGE_FOLDERS.lorebooks, null);
		const scriptsTotal = await auditMirrorStore(db, ctx, scriptsRec, scripts, STORAGE_FOLDERS.scripts, null);
		const presetsTotal = await auditMirrorStore(db, ctx, presetsRec, promptPresets, STORAGE_FOLDERS.promptPresets, null);

		return {
			entities: {
				characters: charactersRec.finish(charactersTotal),
				versions: versionsRec.finish(versionsTotal),
				summaries: summariesRec.finish(summariesTotal),
				personas: personasRec.finish(personasTotal),
				lorebooks: lorebooksRec.finish(lorebooksTotal),
				scripts: scriptsRec.finish(scriptsTotal),
				presets: presetsRec.finish(presetsTotal),
			},
		};
	} finally {
		client.close();
	}
}
