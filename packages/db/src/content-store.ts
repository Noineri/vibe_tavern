import { readdir, mkdir } from "node:fs/promises";
import { join, dirname, basename } from "node:path";
import type { FileStore, StorageFolder } from "./file-store.js";
import { STORAGE_FOLDERS, hashCanonicalJson } from "./file-store.js";

export interface ContentStoreConfig {
	fileStore: FileStore;
}

/** Options for writeEntity — displayName makes the filename human-readable. */
export interface WriteEntityOptions {
	displayName?: string;
}

/**
 * A listener notified before the first file write into an entity folder.
 * SU-10/B (STORAGE_UNIFICATION_PLAN): a folder's identity must exist before
 * its first file does, so a crash between the two never leaves a folder
 * without an owner — the character-directory registry stamps
 * `.vt-storage-id` through this hook.
 */
export type EntityFolderWriteListener = (folder: StorageFolder, dirName: string) => Promise<void>;

/**
 * Coordination layer between entity stores and file I/O.
 *
 * Handles file paths, hashing, in-memory caching, and the flat-file
 * copy-forward migration helpers. Not a Drizzle store — works purely through
 * FileStore.
 *
 * SU-6/C (STORAGE_UNIFICATION_PLAN): the file-era summary text surface
 * (writeText/deleteText), the lazy readOrMigrate factory, and the JSON exists
 * probe are gone — no caller survived the stores' DB-only switch.
 *
 * File naming: `{entityId}.json` by default, or `{entityId}.{slug}.json` when displayName is provided.
 */
export class ContentStore {
	private readonly _fileStore: FileStore;
	private readonly cache = new Map<string, { hash: string; data: unknown }>();
	private readonly textCache = new Map<string, { hash: string; text: string }>();
	private readonly entityFolderWriteListeners = new Set<EntityFolderWriteListener>();

	constructor(config: ContentStoreConfig) {
		this._fileStore = config.fileStore;
	}

	/**
	 * Subscribe to entity-folder writes: the listener runs BEFORE any path is
	 * resolved or written by writeEntityFile, writeBinary, or
	 * writeEntityTextFile — a folder's identity must exist before its first
	 * file does, so a crash between the two never leaves a folder without an
	 * owner (SU-10/B: the character-directory registry stamps
	 * `.vt-storage-id` here). Reads, deletes, renames, and the legacy
	 * flat-layout methods never notify. Returns the function that removes the
	 * listener again.
	 */
	onEntityFolderWrite(listener: EntityFolderWriteListener): () => void {
		this.entityFolderWriteListeners.add(listener);
		return () => {
			this.entityFolderWriteListeners.delete(listener);
		};
	}

	/** Await every registered folder-write listener in order. */
	private async notifyEntityFolderWrite(folder: StorageFolder, dirName: string): Promise<void> {
		for (const listener of this.entityFolderWriteListeners) {
			await listener(folder, dirName);
		}
	}

	private cacheKey(folder: StorageFolder, entityId: string): string {
		return `${folder}/${entityId}`;
	}

	/**
	 * Drop every cached read — the JSON entity cache and the text cache at
	 * once. BR-13d (the merge without a restart): a live merge's media and
	 * file operations replace folder content through the filesystem DIRECTLY
	 * (the hook's appliers), so no write of theirs evicts anything here, and
	 * a stale entry under a reused folder key (a persona id folder, a
	 * suffix-reused character directory) would serve replaced content. The
	 * server's library-changed signal clears the caches after an apply; the
	 * next read repopulates from disk.
	 */
	clearReadCaches(): void {
		this.cache.clear();
		this.textCache.clear();
	}

	private resolvePath(folder: StorageFolder, entityId: string, displayName?: string): string {
		if (displayName) {
			const slug = displayName
				.replace(/[^a-zA-Z0-9а-яА-ЯёЁ_-]/g, '-')
				.replace(/-+/g, '-')
				.replace(/^-|-$/g, '');
			return this._fileStore.resolvePath(folder, `${entityId}.${slug}.json`);
		}
		return this._fileStore.resolvePath(folder, `${entityId}.json`);
	}

	private resolveTextPath(folder: StorageFolder, entityId: string, extension = "md"): string {
		const safeExtension = extension.replace(/[^a-zA-Z0-9]/g, "") || "md";
		return this._fileStore.resolvePath(folder, `${entityId}.${safeExtension}`);
	}

	/**
	 * Read entity content from file. Try filename with ID first, then try any file starting with the ID.
	 * This handles both old format (id.json) and new format (id.slug.json).
	 *
	 * Legacy flat-layout read; prefer readEntityFile for folder-resident entities.
	 */
	async readEntity<T>(folder: StorageFolder, entityId: string): Promise<T | null> {
		const key = this.cacheKey(folder, entityId);
		const cached = this.cache.get(key);
		if (cached) return cached.data as T;

		const path = this.resolvePath(folder, entityId);
		try {
			const data = await this._fileStore.readJson<T>(path);
			const hash = hashCanonicalJson(data);
			this.cache.set(key, { hash, data });
			return data;
		} catch {
			return null;
		}
	}

	/**
	 * Write entity content to file with atomic tmp→rename.
	 * Updates cache. Returns the content hash.
	 *
	 * Legacy flat-layout write (data/{folder}/{id}(.{slug}).json). Prefer
	 * writeEntityFile for new folder-resident entities.
	 */
	async writeEntity(folder: StorageFolder, entityId: string, data: unknown, opts?: WriteEntityOptions): Promise<string> {
		const path = this.resolvePath(folder, entityId, opts?.displayName);
		const hash = hashCanonicalJson(data);
		await this._fileStore.writeJson(path, data);
		this.cache.set(this.cacheKey(folder, entityId), { hash, data });
		return hash;
	}

	/** Read UTF-8 text content from a file-backed entity such as summaries/*.md. */
	async readText(folder: StorageFolder, entityId: string, extension = "md"): Promise<string | null> {
		const key = `${this.cacheKey(folder, entityId)}.${extension}`;
		const cached = this.textCache.get(key);
		if (cached) return cached.text;

		const path = this.resolveTextPath(folder, entityId, extension);
		try {
			const text = await this._fileStore.readText(path);
			this.textCache.set(key, { hash: this.hashText(text), text });
			return text;
		} catch {
			return null;
		}
	}

	/**
	 * Compute canonical JSON hash for arbitrary data.
	 */
	hashContent(data: unknown): string {
		return hashCanonicalJson(data);
	}

	hashText(text: string): string {
		return new Bun.CryptoHasher("sha256").update(new TextEncoder().encode(text)).digest("hex");
	}

	/**
	 * Delete entity file from disk and evict from cache.
	 * Tries both filename formats.
	 *
	 * Legacy flat-layout delete; prefer deleteEntityFolder for folder-resident
	 * entities (which also removes original.json, avatar.*, and gallery/).
	 */
	async deleteEntity(folder: StorageFolder, entityId: string): Promise<void> {
		// Try default path
		const path = this.resolvePath(folder, entityId);
		const file = Bun.file(path);
		if (await file.exists()) {
			await file.delete();
		}
		this.cache.delete(this.cacheKey(folder, entityId));
		for (const key of this.textCache.keys()) {
			if (key.startsWith(`${this.cacheKey(folder, entityId)}.`)) this.textCache.delete(key);
		}
	}

	// ─── Folder-aware primitives ───────────────────────────────────────────
	// Each entity lives in data/{folder}/{entityId}/ with named files inside
	// (card.json, persona.json, original.json, avatar.{ext}, gallery/, ...).
	// New code should prefer these over the flat writeEntity/readEntity/
	// deleteEntity above, which remain only to read/serve legacy flat files
	// during migration.

	private resolveLeafPath(folder: StorageFolder, entityId: string, leafName: string): string {
		return this._fileStore.resolvePath(folder, `${entityId}/${leafName}`);
	}

	/**
	 * TPE-18c: absolute path of a named leaf inside an entity folder, for
	 * hosts that must hand the path to the OS (the narration-library reveal
	 * spawns the platform file manager). Pure resolve, no I/O — containment
	 * is still enforced by FileStore.safeResolve (absolute/drive-letter/..
	 * segments throw), so callers validate ID segments first and this stays
	 * the second gate, never the only one.
	 */
	entityLeafPath(folder: StorageFolder, entityId: string, leafName: string): string {
		return this.resolveLeafPath(folder, entityId, leafName);
	}

	/**
	 * Write a named entity file inside its folder:
	 * data/{folder}/{entityId}/{name}.json. Atomic (tmp→rename). Returns hash.
	 */
	async writeEntityFile(folder: StorageFolder, entityId: string, name: string, data: unknown): Promise<string> {
		await this.notifyEntityFolderWrite(folder, entityId);
		const path = this.resolveLeafPath(folder, entityId, `${name}.json`);
		const hash = hashCanonicalJson(data);
		await this._fileStore.writeJson(path, data);
		this.cache.set(`${this.cacheKey(folder, entityId)}/${name}`, { hash, data });
		return hash;
	}

	/** Read a named entity file: data/{folder}/{entityId}/{name}.json. Null if missing. */
	async readEntityFile<T>(folder: StorageFolder, entityId: string, name: string): Promise<T | null> {
		const key = `${this.cacheKey(folder, entityId)}/${name}`;
		const cached = this.cache.get(key);
		if (cached) return cached.data as T;
		const path = this.resolveLeafPath(folder, entityId, `${name}.json`);
		try {
			const data = await this._fileStore.readJson<T>(path);
			const hash = hashCanonicalJson(data);
			this.cache.set(key, { hash, data });
			return data;
		} catch {
			return null;
		}
	}

	/**
	 * Write a binary file inside an entity folder (avatar, gallery image, ...).
	 * `leafName` includes the extension, e.g. "avatar.png". Returns the path.
	 */
	async writeBinary(folder: StorageFolder, entityId: string, leafName: string, data: Uint8Array): Promise<string> {
		await this.notifyEntityFolderWrite(folder, entityId);
		const path = this.resolveLeafPath(folder, entityId, leafName);
		await this._fileStore.writeBinary(path, data);
		return path;
	}

	/** Read a binary file inside an entity folder. Null if missing. `leafName` includes the ext. */
	async readBinary(folder: StorageFolder, entityId: string, leafName: string): Promise<Buffer | null> {
		const path = this.resolveLeafPath(folder, entityId, leafName);
		if (!(await this._fileStore.pathExists(path))) return null;
		return this._fileStore.readBinary(path);
	}

	/**
	 * Delete a single binary file inside an entity folder
	 * (e.g. data/{folder}/{entityId}/gallery/{id}.{ext}). No-op if missing.
	 * `leafName` includes the extension and may be multi-segment. Binary writes
	 * are not cached, so there is no cache eviction.
	 */
	async deleteBinary(folder: StorageFolder, entityId: string, leafName: string): Promise<void> {
		const path = this.resolveLeafPath(folder, entityId, leafName);
		await this._fileStore.deleteFile(path);
	}

	// ─── VTF multi-file folder primitives ─────────────────────────────────
	// VTF stores a character as a folder of named text files (profile.md,
	// extensions.json, greetings/_index.yaml, greetings/g_0000.md, ...). These
	// are the path-flexible text analogues of writeBinary/readBinary: `leafName`
	// includes the extension and may be multi-segment (subfolders). Writes are
	// byte-faithful (no auto-newline — codecs own canonical formatting) and
	// atomic (tmp→rename via writeLocked). Subfolder parents are created on
	// demand so `greetings/g_0000.md` works without a pre-create step.

	/**
	 * Write a named text file inside an entity folder:
	 * data/{folder}/{entityId}/{leafName}. `leafName` includes the extension
	 * and may be multi-segment (e.g. `profile.md`, `greetings/_index.yaml`).
	 * Atomic (tmp→rename). Creates subfolders on demand. Returns sha256 hash of
	 * the stored text. Byte-faithful: writes `text` exactly as given.
	 */
	async writeEntityTextFile(folder: StorageFolder, entityId: string, leafName: string, text: string): Promise<string> {
		await this.notifyEntityFolderWrite(folder, entityId);
		const path = this.resolveLeafPath(folder, entityId, leafName);
		const hash = this.hashText(text);
		await mkdir(dirname(path), { recursive: true });
		await this._fileStore.writeText(path, text);
		this.textCache.set(`${this.cacheKey(folder, entityId)}/${leafName}`, { hash, text });
		return hash;
	}

	/** Read a named text file inside an entity folder. Null if missing. Never throws. */
	async readEntityTextFile(folder: StorageFolder, entityId: string, leafName: string): Promise<string | null> {
		const key = `${this.cacheKey(folder, entityId)}/${leafName}`;
		const cached = this.textCache.get(key);
		if (cached) return cached.text;
		const path = this.resolveLeafPath(folder, entityId, leafName);
		try {
			const text = await this._fileStore.readText(path);
			this.textCache.set(key, { hash: this.hashText(text), text });
			return text;
		} catch {
			return null;
		}
	}

	/** True if a named leaf file exists inside an entity folder. */
	async entityLeafExists(folder: StorageFolder, entityId: string, leafName: string): Promise<boolean> {
		const path = this.resolveLeafPath(folder, entityId, leafName);
		return this._fileStore.pathExists(path);
	}

	/**
	 * Remove a subfolder inside an entity folder (e.g. `greetings/`). No-op if
	 * missing. Evicts every textCache entry under the subfolder path. Used by
	 * the VTF character store to garbage-collect stale greeting files before
	 * rewriting the greetings manifest.
	 */
	async removeEntitySubfolder(folder: StorageFolder, entityId: string, subdir: string): Promise<void> {
		const path = this._fileStore.resolvePath(folder, `${entityId}/${subdir}`);
		await this._fileStore.removeDir(path);
		const prefix = `${this.cacheKey(folder, entityId)}/${subdir}/`;
		for (const key of [...this.textCache.keys()]) {
			if (key.startsWith(prefix)) this.textCache.delete(key);
		}
	}

	/**
	 * Delete the entire entity folder data/{folder}/{entityId}/ and everything
	 * under it (card.json, original.json, avatar.*, gallery/). Evicts all cache
	 * entries for this entity (flat key + nested-name keys). No-op if the folder
	 * is missing. Legacy flat files at data/{folder}/{entityId}.json are a
	 * separate path and are intentionally left in place (copy-forward policy).
	 */
	async deleteEntityFolder(folder: StorageFolder, entityId: string): Promise<void> {
		const dirPath = this._fileStore.resolvePath(folder, entityId);
		await this._fileStore.removeDir(dirPath);
		const prefix = this.cacheKey(folder, entityId);
		this.cache.delete(prefix);
		for (const key of [...this.cache.keys()]) {
			if (key.startsWith(`${prefix}/`)) this.cache.delete(key);
		}
		for (const key of [...this.textCache.keys()]) {
			if (key === prefix || key.startsWith(`${prefix}.`) || key.startsWith(`${prefix}/`)) {
				this.textCache.delete(key);
			}
		}
	}

	/** True if the entity folder data/{folder}/{entityId}/ exists on disk. */
	async entityFolderExists(folder: StorageFolder, entityId: string): Promise<boolean> {
		const dirPath = this._fileStore.resolvePath(folder, entityId);
		return this._fileStore.pathExists(dirPath);
	}

	/**
	 * List the immediate subdirectory names of data/{folder}/ (one level,
	 * non-recursive). Delegates to FileStore; returns [] when the folder is
	 * missing. Used by the character-directory registry scan.
	 */
	async listSubdirs(folder: StorageFolder): Promise<string[]> {
		return this._fileStore.listSubdirs(folder);
	}

	/**
	 * Rename an entity folder data/{folder}/{oldEntityId}/ →
	 * data/{folder}/{newEntityId}/ (HUMAN_READABLE_FOLDERS — character rename).
	 * Explicitly REJECTS an occupied destination before touching the filesystem
	 * (collision safety), and evicts the old-name cache entries only AFTER a
	 * successful rename (new-name entries repopulate lazily on next access).
	 * No-op if the source folder is absent (entity never written to disk).
	 */
	async renameEntityFolder(folder: StorageFolder, oldEntityId: string, newEntityId: string): Promise<void> {
		const oldDir = this._fileStore.resolvePath(folder, oldEntityId);
		if (!(await this._fileStore.pathExists(oldDir))) return; // source absent → no-op
		const newDir = this._fileStore.resolvePath(folder, newEntityId);
		if (await this._fileStore.pathExists(newDir)) {
			throw new Error(`renameEntityFolder: destination already exists (${folder}/${newEntityId})`);
		}
		await this._fileStore.rename(oldDir, newDir);
		// Evict old-name cache entries (best-effort hygiene — the store only
		// references the new name after a rename, so stale entries are harmless,
		// but they'd leak across many renames in a long-running server).
		const oldPrefix = this.cacheKey(folder, oldEntityId);
		this.cache.delete(oldPrefix);
		for (const key of [...this.cache.keys()]) {
			if (key.startsWith(`${oldPrefix}/`)) this.cache.delete(key);
		}
		for (const key of [...this.textCache.keys()]) {
			if (key === oldPrefix || key.startsWith(`${oldPrefix}.`) || key.startsWith(`${oldPrefix}/`)) {
				this.textCache.delete(key);
			}
		}
	}

	// ─── Legacy flat-file migration helpers ───────────────────────────────
	// Pre-folder-layout entities live as flat data/{folder}/{id}(.{slug}).json.
	// These helpers find and copy them into the folder layout WITHOUT deleting
	// the source (copy-forward policy — single-user data-safety invariant).

	/**
	 * Find the legacy flat file for an entity, if any. Tries `{id}.json` first,
	 * then any `{id}.{slug}.json`. Returns the absolute path or null. Never
	 * matches the entity *folder* (`{id}/`) or unrelated ids sharing a prefix.
	 */
	async findLegacyFlatFile(folder: StorageFolder, entityId: string): Promise<string | null> {
		const dir = join(this._fileStore.dataRoot, folder);
		let entries: string[];
		try {
			entries = await readdir(dir);
		} catch {
			return null;
		}
		// Prefer the exact `{id}.json` then fall back to `{id}.{slug}.json`.
		const exact = `${entityId}.json`;
		let fallback: string | null = null;
		for (const name of entries) {
			if (name === exact) return join(dir, name);
			if (name.endsWith(".json") && name.startsWith(`${entityId}.`)) {
				// startsWith(`${id}.`) excludes the folder `{id}` (no dot) and ids
				// that merely share a prefix (e.g. `char_1` vs `char_10`).
				fallback ??= join(dir, name);
			}
		}
		return fallback;
	}

	/**
	 * Copy-forward migration of a single entity from flat file to folder.
	 * Reads the legacy flat file → writes `{entityId}/{targetName}.json` →
	 * **does NOT delete the source**. Returns `true` if a migration happened,
	 * `false` if the folder already has the target file or there is no legacy
	 * source to migrate from. Idempotent and safe to retry.
	 */
	async migrateFlatToFolder(folder: StorageFolder, entityId: string, targetName: string): Promise<boolean> {
		// Already in folder — nothing to do.
		const existing = await this.readEntityFile(folder, entityId, targetName);
		if (existing !== null) return false;

		const legacyPath = await this.findLegacyFlatFile(folder, entityId);
		if (legacyPath === null) return false;

		const data = await this._fileStore.readJson<unknown>(legacyPath);
		await this.writeEntityFile(folder, entityId, targetName, data);
		// Intentionally do NOT delete legacyPath — copy-forward policy.
		return true;
	}

	/**
	 * HRF-5 cleanliness step: MOVE a legacy root-level flat file
	 * (`{id}.json` / `{id}.{slug}.json`) into `backupDir`. Unlike the copy-forward
	 * migration helpers above, this MOVES the source (the backup preserves the
	 * data-safety invariant) so data/{folder}/ is left flat-free after a
	 * successful migration. Idempotent: returns null (nothing to move) once the
	 * flat file is gone. Returns the moved source absolute path, or null.
	 */
	async archiveLegacyFlatFile(folder: StorageFolder, entityId: string, backupDir: string): Promise<string | null> {
		const legacyPath = await this.findLegacyFlatFile(folder, entityId);
		if (legacyPath === null) return null;
		await mkdir(backupDir, { recursive: true });
		const dest = join(backupDir, basename(legacyPath));
		await this._fileStore.rename(legacyPath, dest);
		return legacyPath;
	}

	/**
	 * Copy a flat asset from data/assets/{assetId}.{ext} into an entity folder
	 * at data/{folder}/{entityId}/{leafBaseName}.{ext}. Probes the candidate
	 * extensions in order and copies the first one found. Copy-forward: the
	 * flat source is NOT deleted (single-user data-safety invariant).
	 *
	 * This is the lazy-migration path for legacy flat avatars: the caller
	 * passes the stored `avatarAssetId` and gets back the discovered ext to
	 * persist in `avatarExt`. Returns null if no candidate file exists on disk
	 * (caller leaves `avatarAssetId` as-is — the avatar 404s, same as today) or
	 * if `assetId` is not a single safe filename. Idempotent and safe to retry.
	 */
	async copyAssetToEntityFolder(
		assetId: string,
		folder: StorageFolder,
		entityId: string,
		leafBaseName: string,
		candidateExts: readonly string[],
	): Promise<string | null> {
		// assetId must be a single filename segment — asset ids are always
		// `asset_<hex>`. Reject anything that could traverse or nest.
		if (!assetId || assetId.includes("/") || assetId.includes("\\") || assetId.includes("..")) {
			return null;
		}
		for (const ext of candidateExts) {
			const safeExt = ext.replace(/[^a-zA-Z0-9]/g, "");
			if (!safeExt) continue;
			try {
				const srcPath = this._fileStore.resolvePath(STORAGE_FOLDERS.assets, `${assetId}.${safeExt}`);
				if (!(await this._fileStore.pathExists(srcPath))) continue;
				const buf = await this._fileStore.readBinary(srcPath);
				if (buf.byteLength === 0) continue;
				await this.writeBinary(folder, entityId, `${leafBaseName}.${safeExt}`, new Uint8Array(buf));
				return safeExt;
			} catch {
				// try next extension
			}
		}
		return null;
	}

	/** Expose underlying FileStore for path resolution and raw I/O. */
	get fileStore(): FileStore {
		return this._fileStore;
	}
}
