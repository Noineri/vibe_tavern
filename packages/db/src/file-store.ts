import { access, readdir, rename, rm } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";

export const STORAGE_FOLDERS = {
	characters: "characters",
	personas: "personas",
	promptPresets: "promptPresets",
	lorebooks: "lorebooks",
	scripts: "scripts",
	chatMirrors: "chatMirrors",
	assets: "assets",
	traces: "traces",
	summaries: "summaries",
} as const;

export type StorageFolder =
	(typeof STORAGE_FOLDERS)[keyof typeof STORAGE_FOLDERS];

/**
 * Image extensions probed when locating a flat asset file on disk
 * (data/assets/{assetId}.{ext}). Asset ids never encode the ext, so the ext is
 * discovered by probe at migration time. Ordered by commonality.
 */
export const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp"] as const;

export interface FileStore {
	readonly dataRoot: string;
	resolvePath(folder: StorageFolder, relativePath: string): string;
	readJson<T = unknown>(absolutePath: string): Promise<T>;
	writeJson(absolutePath: string, data: unknown): Promise<void>;
	asyncWriteJson(absolutePath: string, data: unknown): Promise<void>;
	readText(absolutePath: string): Promise<string>;
	writeText(absolutePath: string, text: string): Promise<void>;
	deleteFile(absolutePath: string): Promise<void>;
	/** Write raw bytes atomically (tmp→rename). */
	writeBinary(absolutePath: string, data: Uint8Array): Promise<void>;
	/** Read raw bytes as a Buffer. Throws if the path is missing — check pathExists first. */
	readBinary(absolutePath: string): Promise<Buffer>;
	/** Recursively remove a directory (or a file). No-op if the path is missing. */
	removeDir(absolutePath: string): Promise<void>;
	/** Atomically rename/move a file or directory (same filesystem). Throws if the source is missing or the destination exists; the transient Windows sharing-violation class (EPERM/EBUSY/EACCES from a scanner holding the path) gets a bounded two-retry backoff. */
	rename(oldPath: string, newPath: string): Promise<void>;
	/** True if a file or directory exists at the path. */
	pathExists(absolutePath: string): Promise<boolean>;
	/**
	 * List the immediate SUBDIRECTORY names of data/{folder}/ (one level,
	 * non-recursive). Returns [] when the folder does not exist. Bounded to a
	 * known {@link StorageFolder} — never accepts an arbitrary path
	 * (HUMAN_READABLE_FOLDERS registry scan).
	 */
	listSubdirs(folder: StorageFolder): Promise<string[]>;
}

function sortObjectKeys(_key: string, value: unknown): unknown {
	if (value !== null && typeof value === "object" && !Array.isArray(value)) {
		const obj = value as Record<string, unknown>;
		const sorted: Record<string, unknown> = {};
		for (const k of Object.keys(obj).sort()) {
			sorted[k] = obj[k];
		}
		return sorted;
	}
	return value;
}

function safeResolve(
	root: string,
	folder: StorageFolder,
	relativePath: string,
): string {
	if (isAbsolute(relativePath)) {
		throw new Error("Absolute paths are not allowed");
	}
	if (/^[a-zA-Z]:/.test(relativePath)) {
		throw new Error("Drive-letter paths are not allowed");
	}

	const parts = relativePath.split(/[/\\]/);
	for (const part of parts) {
		if (part === "" || part === ".") {
			throw new Error("Empty or dot segments are not allowed");
		}
		if (part === "..") {
			throw new Error("Path traversal not allowed");
		}
	}

	const target = resolve(root, folder, relativePath);
	const normalizedRoot = resolve(root);
	if (!target.startsWith(normalizedRoot + sep) && target !== normalizedRoot) {
		throw new Error("Resolved path escapes data root");
	}

	return target;
}

/**
 * node:fs/promises rename with a bounded retry for the Windows transient
 * sharing-violation class. Two measured causes (supervisor, 2026-12-09):
 * an antivirus scanner or the search indexer can hold a just-written
 * file/directory open without FILE_SHARE_DELETE, failing the rename with
 * EPERM/EBUSY/EACCES milliseconds before it would succeed — the same class
 * rmWithRetry (db-connection) and vacuumWithRetry (update-db-snapshot)
 * already absorb; and Bun.write resolves BEFORE its own handle is gone on
 * Windows, so a file it just wrote cannot be REPLACED for under a
 * millisecond usually (0.2% of replaces under load, the longest 63 ms) —
 * which is why every atomic write goes through {@link writeFileAtomic} and
 * is never hand-rolled. Contract failures stay immediate: ENOENT (source
 * missing) and EEXIST/ENOTEMPTY (destination occupied) are not retried, so
 * rename's documented throw behavior is unchanged.
 */
export async function renameWithRetry(
	oldPath: string,
	newPath: string,
	impl: (oldPath: string, newPath: string) => Promise<void> = rename,
	delayMs = 30,
): Promise<void> {
	// Two quick retries only (rmWithRetry's budget): a permanently held path
	// must still fail fast instead of adding a long backoff to every caller.
	for (let attempt = 0; ; attempt++) {
		try {
			await impl(oldPath, newPath);
			return;
		} catch (err: unknown) {
			const code = (err as NodeJS.ErrnoException).code;
			if (attempt < 2 && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
				await new Promise((done) => setTimeout(done, delayMs * (attempt + 1)));
				continue;
			}
			throw err;
		}
	}
}

/**
 * The ONE atomic write — bytes to `tempPath` through Bun.write (the
 * repository's write call), then ONE rename into place through
 * {@link renameWithRetry}. The retry is the remedy, never a hand-rolled
 * copy of these two lines: on Windows Bun.write resolves before its own
 * handle is gone, so the replacing rename of a temp file it just wrote
 * fails with EPERM for under a millisecond usually (0.2% of replaces under
 * load, the longest 63 ms); an antivirus scanner or the search indexer
 * holding a path is the same EPERM/EBUSY/EACCES class. The temp-name
 * generation stays with the caller (beside the target, its own naming
 * discipline); this function only writes and puts in place.
 */
export async function writeFileAtomic(
	tempPath: string,
	targetPath: string,
	data: string | Uint8Array,
): Promise<void> {
	await Bun.write(tempPath, data);
	await renameWithRetry(tempPath, targetPath);
}

async function writeLocked(
	writeLocks: Map<string, Promise<void>>,
	absolutePath: string,
	data: string | Uint8Array,
): Promise<void> {
	const previous = writeLocks.get(absolutePath) ?? Promise.resolve();
	const next = previous
		.then(async () => {
			const dir = resolve(absolutePath, "..");
			const tmpPath = join(
				dir,
				`.tmp-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
			);
			await writeFileAtomic(tmpPath, absolutePath, data);
		})
		.finally(() => {
			writeLocks.delete(absolutePath);
		});
	writeLocks.set(absolutePath, next);
	await next;
}

export function createFileStore(dataRoot?: string): FileStore {
	const root = resolve(dataRoot ?? join(process.cwd(), "data"));
	const writeLocks = new Map<string, Promise<void>>();
	return {
		dataRoot: root,
		resolvePath(folder, relativePath) {
			return safeResolve(root, folder, relativePath);
		},
		readJson<T = unknown>(absolutePath: string): Promise<T> {
			return Bun.file(absolutePath).json() as Promise<T>;
		},
		writeJson(absolutePath: string, data: unknown): Promise<void> {
			return writeLocked(writeLocks, absolutePath, canonicalJsonBytes(data));
		},
		asyncWriteJson(absolutePath: string, data: unknown): Promise<void> {
			return writeLocked(writeLocks, absolutePath, canonicalJsonBytes(data));
		},
		readText(absolutePath: string): Promise<string> {
			return Bun.file(absolutePath).text();
		},
		writeText(absolutePath: string, text: string): Promise<void> {
			return writeLocked(writeLocks, absolutePath, text);
		},
		async deleteFile(absolutePath: string): Promise<void> {
			const file = Bun.file(absolutePath);
			if (await file.exists()) await file.delete();
		},
		writeBinary(absolutePath: string, data: Uint8Array): Promise<void> {
			return writeLocked(writeLocks, absolutePath, data);
		},
		async readBinary(absolutePath: string): Promise<Buffer> {
			return Buffer.from(await Bun.file(absolutePath).arrayBuffer());
		},
		async removeDir(absolutePath: string): Promise<void> {
			// force:true makes removal a no-op when the path is missing.
			await rm(absolutePath, { recursive: true, force: true });
		},
		async rename(oldPath: string, newPath: string): Promise<void> {
			// node:fs/promises rename — atomic on the same filesystem (data/ is one
			// tree). Throws if the source is missing or the destination exists;
			// renameWithRetry absorbs only the transient sharing-violation class.
			await renameWithRetry(oldPath, newPath);
		},
		pathExists(absolutePath: string): Promise<boolean> {
			// access() resolves both files and directories; its "missing" failure
			// is the expected negative result, not a swallowed real error.
			return access(absolutePath)
				.then(() => true)
				.catch(() => false);
		},
		async listSubdirs(folder: StorageFolder): Promise<string[]> {
			// One-level, non-recursive, folder-bounded — no arbitrary path surface.
			const dir = join(root, folder);
			try {
				const entries = await readdir(dir, { withFileTypes: true });
				return entries.filter((e) => e.isDirectory()).map((e) => e.name);
			} catch {
				return []; // folder missing on first run → empty
			}
		},
	};
}

// forks: 1 — services/api/src/domain/coauthor/card-baseline.ts (digest: the
// same sorted-keys canonical JSON, without the file-hash trailing newline; its
// form is frozen for persisted-baseline stability).
export function canonicalJsonString(value: unknown): string {
	return JSON.stringify(value, sortObjectKeys) + "\n";
}

export function canonicalJsonBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(canonicalJsonString(value));
}

export function hashCanonicalJson(value: unknown): string {
  return new Bun.CryptoHasher("sha256").update(canonicalJsonBytes(value)).digest("hex");
}
