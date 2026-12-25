/**
 * In-process release-archive extraction.
 *
 * The updater must never depend on a tool being present on the user's machine.
 * Shelling out to `tar` broke Windows installs in the wild (tar.exe only ships
 * on Windows 10 17063+ and is stripped from some managed images), and the
 * PowerShell fallback that replaced it was itself removed. Both formats are
 * therefore read by this process, streaming, with no external command.
 *
 * `.tar.gz`   — node:zlib's native gunzip into `tar-stream`.
 * `.zip`      — this module's own reader, driven by the archive's central
 *               directory (see readZipDirectory); the data is never searched
 *               for markers.
 * `.vtbackup` — the backup archives of the Data settings section
 *               (DATA_BACKUP_RESTORE_PLAN): zips by contract, so they ride
 *               the same zip reader — never a second extractor.
 *
 * Both are streamed to disk entry by entry, so peak memory is a few buffers
 * regardless of archive size. Measured against the real artifacts: the 65 MB
 * linux tarball extracts 192 MB across 115 files for +37 MB RSS, and the 79 MB
 * windows zip extracts 215 MB across 108 files for +31 MB RSS.
 *
 * The zip reader was fflate's streaming `Unzip` until 2026-12-06. A streaming
 * writer — the backup pump among them — can state an entry's sizes only AFTER
 * its bytes, in a trailing data descriptor, so the entry's local header
 * carries none; a reader without a size has to LOOK for where the entry ends,
 * and that one took the first data-descriptor signature (`PK\x07\x08`) it
 * met. A media file can hold those four bytes by chance: the storage
 * unification's rehearsal on the owner's install found one stored PNG cut
 * short that way, and with it the restore point failing its own validation on
 * every start. The central directory records every entry's exact compressed
 * length, so an entry's data is now copied and inflated BY COUNT.
 *
 * Hostile-archive handling is the same on both paths: entry names are
 * normalized, absolute paths and anything escaping the destination are
 * rejected, and link entries are refused outright rather than followed (a zip
 * entry's Unix mode, where its maker recorded one, rides the directory).
 */

import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, stat, writeFile, type FileHandle } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createInflateRaw } from "node:zlib";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { extract, type Header as TarHeaders, type ExtractEvents } from "tar-stream";

type TarEntryStream = ExtractEvents["entry"][1];

/** Thrown for anything the archive itself is at fault for. */
export class ArchiveExtractError extends Error {
	/**
	 * Stable machine code for a known refusal (`unsafe_entry`,
	 * `duplicate_entry`, `not_an_archive`); null for raw stream failures the
	 * extractor cannot classify. Consumers (the backup validator) map it to
	 * their own named rejections without parsing messages.
	 */
	readonly code: string | null;

	constructor(message: string, code?: string) {
		super(message);
		this.name = "ArchiveExtractError";
		this.code = code ?? null;
	}
}

/**
 * A counting loop's observer (OF-13): the entries done so far and the total,
 * read from the loop itself — never estimated. The extractor guards the
 * invocation: a throwing observer (any reporter a caller wired in) is
 * swallowed here and can neither break the extraction nor change its
 * outcome — the progress record stays observational (restore-progress.ts).
 */
export type ExtractProgressObserver = (done: number, total: number) => void;

function reportExtractProgress(observer: ExtractProgressObserver | undefined, done: number, total: number): void {
	if (observer === undefined) return;
	try {
		observer(done, total);
	} catch {
		// Observational only — the extraction goes on.
	}
}

/**
 * Extract `archivePath` into `destDir`, dispatching on the file extension.
 * `destDir` is created if it does not exist. `onProgress` — OF-13's share:
 * after each file entry lands, the loop's own done/total (file entries
 * only; the zip path is the one backup archives take — a `.vtbackup` is a
 * zip by contract, so the tar path carries no observer).
 */
export async function extractArchive(archivePath: string, destDir: string, onProgress?: ExtractProgressObserver): Promise<void> {
	await mkdir(destDir, { recursive: true });
	const lower = archivePath.toLowerCase();
	if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) {
		await extractTarGz(archivePath, destDir);
		return;
	}
	if (lower.endsWith(".zip") || lower.endsWith(".vtbackup")) {
		await extractZip(archivePath, destDir, onProgress);
		return;
	}
	throw new ArchiveExtractError(`Unsupported archive format: ${archivePath}`);
}

/**
 * The total uncompressed size the archive's OWN records declare — every
 * file entry's `uncompressedSize` from the central directory, the same
 * records (and the ONE reader) extraction is driven by, answered WITHOUT
 * extracting (RV-5b: the staging's room ask sums this before the first
 * entry is written). Answers null when it cannot know without extracting —
 * a non-zip (`.tar.gz` streams its headers; the total is not knowable up
 * front), an unreadable file, or a malformed archive. Null is the caller's
 * signal to skip the room ask: extraction then proceeds as before, and its
 * failures are classified downstream. This is never a second zip reader —
 * it is `readZipDirectory` answering a question the extractor already reads.
 */
export async function declaredUncompressedSize(archivePath: string): Promise<number | null> {
	const lower = archivePath.toLowerCase();
	if (!lower.endsWith(".zip") && !lower.endsWith(".vtbackup")) return null;
	let handle: FileHandle;
	try {
		handle = await open(archivePath, "r");
	} catch {
		return null;
	}
	try {
		const { entries } = await readZipDirectory(handle, (await handle.stat()).size);
		let total = 0;
		for (const entry of entries) {
			// Directory entries carry no data — the extractor's own shape rule
			// (a name ending in a separator) is what says so.
			if (entry.name.endsWith("/") || entry.name.endsWith("\\")) continue;
			total += entry.uncompressedSize;
		}
		return total;
	} catch {
		// A malformed or unreadable archive answers null: the room ask is
		// advisory, and the archive's fault stays extraction's to name.
		return null;
	} finally {
		await handle.close();
	}
}

/**
 * Every entry name in the archive's central directory, answered WITHOUT
 * extracting — the same records (and the ONE reader) extraction is driven
 * by, with `declaredUncompressedSize`'s own without-extracting shape.
 * Answers null when the directory cannot be read (a non-zip, an unreadable
 * or malformed archive): the caller's fallback signal, never a second zip
 * reader. The data-directory copy inventory reads this to prove an archive
 * carries nothing beyond what its manifest owns before the archive rides a
 * portable clone.
 */
export async function listZipEntryNames(archivePath: string): Promise<string[] | null> {
	const lower = archivePath.toLowerCase();
	if (!lower.endsWith(".zip") && !lower.endsWith(".vtbackup")) return null;
	let handle: FileHandle;
	try {
		handle = await open(archivePath, "r");
	} catch {
		return null;
	}
	try {
		const { entries } = await readZipDirectory(handle, (await handle.stat()).size);
		return entries.map((entry) => entry.name);
	} catch {
		return null;
	} finally {
		await handle.close();
	}
}

/** Above this size a manifest entry is not something this process reads
 *  whole — an honest manifest (every packed entry's path, size and SHA-256,
 *  ~150 bytes per entry) stays orders of magnitude below it even for an
 *  install of hundreds of thousands of files. */
const MANIFEST_MAX_BYTES = 64 * 1024 * 1024;
/** The manifest entry's name, exactly as the create side writes it — at the
 *  zip root (the manifest contract in backup-manifest.ts). */
const MANIFEST_ENTRY_NAME = "manifest.json";

/**
 * The parsed JSON of the archive's `manifest.json` entry, read from the same
 * central-directory records (and the ONE reader) extraction is driven by,
 * answered WITHOUT extracting — the archive-lists' per-row content fact
 * (OF-7) asks one manifest per listed archive, and extracting each whole
 * archive for it would be absurd. Answers null when it cannot know without
 * extracting — a non-zip (`.tar.gz`), an unreadable file, a malformed or
 * hostile archive, an absent manifest (a legacy data-dir zip), an oversized
 * or unreadable manifest entry. Null is the caller's fallback signal; the
 * JSON itself is UNTRUSTED — the domain's ONE manifest parse
 * (backup-manifest-parse.ts) judges it, never this function. This is never a
 * second zip reader — it is `readZipDirectory` answering one more question
 * the extractor already reads, with `declaredUncompressedSize`'s own
 * without-extracting shape.
 */
export async function readArchiveManifestJson(archivePath: string): Promise<unknown | null> {
	const lower = archivePath.toLowerCase();
	if (!lower.endsWith(".zip") && !lower.endsWith(".vtbackup")) return null;
	let handle: FileHandle;
	try {
		handle = await open(archivePath, "r");
	} catch {
		return null;
	}
	try {
		const { entries, directoryStart, base } = await readZipDirectory(handle, (await handle.stat()).size);
		// The manifest contract's exact root name — a nested or differently
		// spelled entry is not the manifest, and the validator's extraction
		// would not find it under this name either.
		const entry = entries.find((candidate) => candidate.name === MANIFEST_ENTRY_NAME);
		if (entry === undefined) return null;
		if ((entry.flags & FLAG_ENCRYPTED) !== 0) return null;
		if (entry.method !== METHOD_STORED && entry.method !== METHOD_DEFLATED) return null;
		if (entry.uncompressedSize > MANIFEST_MAX_BYTES) return null;
		// The local header locates the data — its name and extra field may
		// differ in length from the directory's copy (the extractor's rule),
		// and the streamed pump's local header carries no sizes at all.
		const localAt = entry.localOffset + base;
		if (localAt < 0 || localAt + LOCAL_BYTES > directoryStart) return null;
		const local = viewOf(await readExactly(handle, localAt, LOCAL_BYTES));
		if (u32(local, 0) !== LOCAL_SIGNATURE) return null;
		const dataStart = localAt + LOCAL_BYTES + u16(local, 26) + u16(local, 28);
		if (dataStart + entry.compressedSize > directoryStart) return null;

		const parts: Uint8Array[] = [];
		let total = 0;
		if (entry.method === METHOD_STORED) {
			// A stored entry's compressed bytes ARE its contents — the extractor
			// refuses the two-sizes lie before reading, and so does this read.
			if (entry.compressedSize !== entry.uncompressedSize) return null;
			for await (const chunk of entryData(handle, dataStart, entry.compressedSize)) {
				parts.push(chunk);
				total += chunk.length;
			}
		} else {
			const source = Readable.from(entryData(handle, dataStart, entry.compressedSize), { objectMode: false });
			await pipeline(
				source,
				createInflateRaw(),
				// The same while-streaming guard the extractor inflates under: a
				// record that promises small and inflates huge never reaches the
				// buffer whole.
				sizeGuard(entry.uncompressedSize, entry.name),
				async (chunks: AsyncIterable<Uint8Array>) => {
					for await (const chunk of chunks) {
						parts.push(chunk);
						total += chunk.length;
					}
				},
			);
		}
		// The records' declared size decides the read — a short inflate is a
		// truncated manifest, never a guess about where it ends.
		if (total !== entry.uncompressedSize) return null;
		try {
			return JSON.parse(Buffer.concat(parts).toString("utf-8"));
		} catch {
			return null;
		}
	} catch {
		// A malformed or unreadable archive answers null: the row's fact is
		// advisory, and the archive's fault stays the validator's to name.
		return null;
	} finally {
		await handle.close();
	}
}

// ─── Path safety ────────────────────────────────────────────────────────────

/**
 * Resolve an archive entry name to an absolute path inside `destDir`, or null
 * if the entry is not safe to write.
 *
 * Backslashes are normalized first because `Compress-Archive` emits them as
 * separators on some hosts — without that, `web\index.html` would be treated
 * as a single filename containing backslashes rather than a nested path, and a
 * `..\..\` traversal would sail straight past a forward-slash-only check.
 */
export function resolveEntryPath(destDir: string, rawName: string): string | null {
	const normalized = rawName.replace(/\\/g, "/").trim();
	if (normalized.length === 0) return null;
	// POSIX-absolute, or a Windows drive letter that survived normalization.
	if (isAbsolute(normalized) || /^[a-zA-Z]:\//.test(normalized)) return null;
	// A UNC path also starts with separators, which the normalization above
	// turns into leading slashes; isAbsolute catches those on POSIX too.
	if (normalized.startsWith("/")) return null;

	const root = resolve(destDir);
	const full = resolve(root, normalized);
	if (full !== root && !full.startsWith(root + sep)) return null;
	return full;
}

function unsafeEntry(name: string): ArchiveExtractError {
	return new ArchiveExtractError(`Refusing archive entry that escapes the destination: ${name}`, "unsafe_entry");
}

/** Two archive entries resolving to the same destination path: the second
 *  would silently overwrite the first, so the archive is refused. */
function duplicateEntry(name: string): ArchiveExtractError {
	return new ArchiveExtractError(`Refusing duplicate archive entry: ${name}`, "duplicate_entry");
}

// ─── tar.gz ─────────────────────────────────────────────────────────────────

/** Strip setuid/setgid/sticky; keep only the permission bits we intend to set. */
function safeMode(mode: number | undefined, fallback: number): number {
	if (mode === undefined || !Number.isFinite(mode)) return fallback;
	return mode & 0o777;
}

async function extractTarGz(archivePath: string, destDir: string): Promise<void> {
	const tar = extract();

	tar.on("entry", (header, stream, next) => {
		void handleTarEntry(header, stream, destDir).then(
			() => next(),
			(err: unknown) => {
				const failure = err instanceof Error ? err : new ArchiveExtractError(String(err));
				// tar-stream destroys the current entry with its own error; observe it
				// here so rejecting does not leave an unhandled stream error.
				stream.once("error", (streamError) => {
					if (streamError !== failure) tar.destroy(streamError);
				});
				tar.destroy(failure);
			},
		);
	});

	await pipeline(createReadStream(archivePath), createGunzip(), tar);
}

async function handleTarEntry(header: TarHeaders, stream: TarEntryStream, destDir: string): Promise<void> {
	const name = header.name;
	const type = header.type;

	if (type === "symlink" || type === "link") {
		// Never recreate links: a symlink pointing outside the destination turns
		// every later entry written "through" it into an arbitrary-file write.
		throw new ArchiveExtractError(`Refusing link entry in release archive: ${name}`);
	}

	const target = resolveEntryPath(destDir, name);
	if (target === null) {
		throw unsafeEntry(name);
	}

	if (type === "directory") {
		await drain(stream);
		await mkdir(target, { recursive: true });
		return;
	}

	if (type !== "file" && type !== undefined) {
		// Character/block devices, FIFOs — nothing a release archive should carry.
		throw new ArchiveExtractError(`Refusing ${type} entry in release archive: ${name}`);
	}

	await mkdir(dirname(target), { recursive: true });
	// header.mode carries the real permission bits, so the binary's exec bit is
	// restored by honoring the archive rather than by special-casing a filename.
	await pipeline(stream, createWriteStream(target, { mode: safeMode(header.mode, 0o644) }));
}

/** Consume an entry stream to completion — tar-stream stalls otherwise. */
function drain(stream: TarEntryStream): Promise<void> {
	return new Promise((resolvePromise, reject) => {
		stream.on("end", resolvePromise);
		stream.on("error", reject);
		stream.resume();
	});
}

// ─── zip ────────────────────────────────────────────────────────────────────

const EOCD_SIGNATURE = 0x06054b50;
const EOCD_BYTES = 22;
/** An end record may be followed by a comment of up to 64 KiB. */
const EOCD_MAX_COMMENT_BYTES = 0xffff;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_LOCATOR_BYTES = 20;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const ZIP64_EOCD_BYTES = 56;
const CENTRAL_SIGNATURE = 0x02014b50;
const CENTRAL_BYTES = 46;
const LOCAL_SIGNATURE = 0x04034b50;
const LOCAL_BYTES = 30;
/** The extra field carrying a ZIP64 entry's 64-bit sizes and offset. */
const ZIP64_EXTRA_ID = 0x0001;
/** What a 32-bit field holds when its real value is in the ZIP64 extra field. */
const UINT32_MAX = 0xffffffff;
const METHOD_STORED = 0;
const METHOD_DEFLATED = 8;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_UTF8_NAME = 0x0800;
/** A Unix file type, where the maker recorded one: the top 16 bits of an entry's external attributes. */
const UNIX_FILE_TYPE = 0xf000;
const UNIX_SYMLINK = 0xa000;
/** Above this size the central directory is not something this process reads whole. */
const CENTRAL_MAX_BYTES = 256 * 1024 * 1024;
/** Bytes per read step while an entry streams to disk. */
const ENTRY_READ_BYTES = 1024 * 1024;

/** A name is UTF-8 when its entry says so (general-purpose bit 11); otherwise
 *  the format's original encoding is read as Latin-1, ASCII included. */
const UTF8_DECODER = new TextDecoder("utf-8");
const LATIN1_DECODER = new TextDecoder("latin1");

/** An archive at fault: no code, so the backup validator files it as `corrupt_archive`. */
function corrupt(message: string): ArchiveExtractError {
	return new ArchiveExtractError(message);
}

const u16 = (view: DataView, at: number): number => view.getUint16(at, true);
const u32 = (view: DataView, at: number): number => view.getUint32(at, true);

/** A little-endian 64-bit field as a safe integer. */
function u64(view: DataView, at: number): number {
	const high = u32(view, at + 4);
	if (high > 0x1f_ffff) throw corrupt("a size or offset in the archive exceeds what this process can address");
	return high * 0x1_0000_0000 + u32(view, at);
}

const viewOf = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** Read exactly `length` bytes at `position`. A read may answer with fewer
 *  bytes than asked for, so the loop runs until the buffer is full — the
 *  length decides, never one read's return. */
async function readExactly(handle: FileHandle, position: number, length: number): Promise<Buffer> {
	const buffer = Buffer.allocUnsafe(length);
	let filled = 0;
	while (filled < length) {
		const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled);
		if (bytesRead === 0) throw corrupt("the archive ends before its directory does");
		filled += bytesRead;
	}
	return buffer;
}

/** One entry as the central directory records it. */
interface ZipDirectoryEntry {
	readonly name: string;
	readonly flags: number;
	readonly method: number;
	readonly compressedSize: number;
	readonly uncompressedSize: number;
	/** Where the entry's local header starts, relative to the archive's first entry. */
	readonly localOffset: number;
	/** A link, where the entry's attributes say so — refused like the tar path's. */
	readonly symlink: boolean;
}

interface ZipDirectory {
	readonly entries: readonly ZipDirectoryEntry[];
	/** The central directory's absolute offset: no entry's data may reach into it. */
	readonly directoryStart: number;
	/** Bytes carried before the first entry (a self-extractor stub); every
	 *  recorded offset counts from after them. */
	readonly base: number;
}

/**
 * The whole entry list from the records the zip format keeps at the END of an
 * archive: the end record, its ZIP64 form when present, and the central
 * directory they point at. Sizes and offsets there are exact — the reason the
 * extractor is driven by this list and never looks into the data.
 */
async function readZipDirectory(handle: FileHandle, fileSize: number): Promise<ZipDirectory> {
	const tailLength = Math.min(fileSize, EOCD_BYTES + EOCD_MAX_COMMENT_BYTES + ZIP64_LOCATOR_BYTES + ZIP64_EOCD_BYTES);
	const tail = viewOf(await readExactly(handle, fileSize - tailLength, tailLength));
	let endAt = -1;
	// The LAST record whose comment reaches the file's end: a comment may itself hold the signature.
	for (let at = tailLength - EOCD_BYTES; at >= 0; at -= 1) {
		if (u32(tail, at) === EOCD_SIGNATURE && at + EOCD_BYTES + u16(tail, at + 20) === tailLength) {
			endAt = at;
			break;
		}
	}
	if (endAt < 0) {
		// Tell the two no-end-record shapes apart by the file's first bytes: a
		// zip signature there is an archive cut short (uncoded, so corrupt_archive
		// downstream); anything else never was a zip at all, which the contract
		// calls not_an_archive. Only reached when no end record was found — a zip
		// behind a prefix (a self-extractor stub) still finds its end record.
		const head = await readExactly(handle, 0, Math.min(4, fileSize));
		const first = head.byteLength === 4 ? u32(viewOf(head), 0) : -1;
		if (first === LOCAL_SIGNATURE || first === EOCD_SIGNATURE) {
			throw corrupt("no end-of-central-directory record — the archive is cut short");
		}
		throw new ArchiveExtractError("no end-of-central-directory record — not a zip archive", "not_an_archive");
	}
	if (u16(tail, endAt + 4) !== 0 || u16(tail, endAt + 6) !== 0) throw corrupt("multi-disk archives are not supported");
	let entryCount = u16(tail, endAt + 10);
	let directorySize = u32(tail, endAt + 12);
	let directoryOffset = u32(tail, endAt + 16);
	// Where the central directory ends: the end record follows it directly —
	// or, in a ZIP64 archive, the 64-bit end record does, with the plain one
	// and a locator trailing after that.
	const endRecordAt = fileSize - tailLength + endAt;
	let directoryEnd = endRecordAt;
	const locatorAt = endAt - ZIP64_LOCATOR_BYTES;
	if (locatorAt >= 0 && u32(tail, locatorAt) === ZIP64_LOCATOR_SIGNATURE) {
		const zip64RecordAt = u64(tail, locatorAt + 8);
		const zip64 = viewOf(await readExactly(handle, zip64RecordAt, ZIP64_EOCD_BYTES));
		if (u32(zip64, 0) !== ZIP64_EOCD_SIGNATURE) throw corrupt("the ZIP64 end record is not where its locator points");
		// The 64-bit record repeats the plain one's disk numbers — a set spread
		// over disks is just as unreadable here.
		if (u32(zip64, 16) !== 0 || u32(zip64, 20) !== 0) throw corrupt("multi-disk archives are not supported");
		entryCount = u64(zip64, 32);
		directorySize = u64(zip64, 40);
		directoryOffset = u64(zip64, 48);
		directoryEnd = zip64RecordAt;
	}
	if (directorySize > CENTRAL_MAX_BYTES) throw corrupt("the central directory is larger than this process reads");
	const base = directoryEnd - directorySize - directoryOffset;
	const directoryStart = directoryOffset + base;
	if (directoryStart < 0) throw corrupt("the central directory lies outside the archive");

	const directory = await readExactly(handle, directoryStart, directorySize);
	const view = viewOf(directory);
	const entries: ZipDirectoryEntry[] = [];
	let at = 0;
	for (let index = 0; index < entryCount; index += 1) {
		if (at + CENTRAL_BYTES > directorySize || u32(view, at) !== CENTRAL_SIGNATURE) {
			throw corrupt("the central directory is truncated or malformed");
		}
		const flags = u16(view, at + 8);
		const method = u16(view, at + 10);
		let compressedSize = u32(view, at + 20);
		let uncompressedSize = u32(view, at + 24);
		const nameLength = u16(view, at + 28);
		const extraLength = u16(view, at + 30);
		const commentLength = u16(view, at + 32);
		let localOffset = u32(view, at + 42);
		const nameAt = at + CENTRAL_BYTES;
		const extraAt = nameAt + nameLength;
		const next = extraAt + extraLength + commentLength;
		if (next > directorySize) throw corrupt(`the central directory entry #${index} runs past the directory's end`);
		if (uncompressedSize === UINT32_MAX || compressedSize === UINT32_MAX || localOffset === UINT32_MAX) {
			// ZIP64: each widened field is replaced, in this fixed order, by an 8-byte value.
			const extraEnd = extraAt + extraLength;
			let cursor = extraAt;
			let found = false;
			while (cursor + 4 <= extraEnd) {
				const fieldId = u16(view, cursor);
				const fieldSize = u16(view, cursor + 2);
				cursor += 4;
				if (fieldId === ZIP64_EXTRA_ID) {
					let field = cursor;
					const wide = (): number => {
						if (field + 8 > extraEnd) throw corrupt(`the ZIP64 extra field of entry #${index} is truncated`);
						const value = u64(view, field);
						field += 8;
						return value;
					};
					if (uncompressedSize === UINT32_MAX) uncompressedSize = wide();
					if (compressedSize === UINT32_MAX) compressedSize = wide();
					if (localOffset === UINT32_MAX) localOffset = wide();
					found = true;
					break;
				}
				cursor += fieldSize;
			}
			if (!found) throw corrupt(`entry #${index} widens a field to ZIP64 but carries no ZIP64 extra field`);
		}
		entries.push({
			name: (flags & FLAG_UTF8_NAME) !== 0 ? UTF8_DECODER.decode(directory.subarray(nameAt, extraAt)) : LATIN1_DECODER.decode(directory.subarray(nameAt, extraAt)),
			flags,
			method,
			compressedSize,
			uncompressedSize,
			localOffset,
			symlink: ((u32(view, at + 38) >>> 16) & UNIX_FILE_TYPE) === UNIX_SYMLINK,
		});
		at = next;
	}
	return { entries, directoryStart, base };
}

/** One entry, resolved to a destination and located in the archive. */
interface ZipEntryPlan {
	readonly name: string;
	readonly target: string;
	readonly directory: boolean;
	readonly method: number;
	readonly compressedSize: number;
	readonly uncompressedSize: number;
	/** Absolute offset of the entry's first data byte. */
	readonly dataStart: number;
}

/**
 * An entry's compressed bytes in bounded steps. Every step reads into a fresh
 * buffer and a short read only moves the position: the entry's declared
 * length decides when its data ends, never what one read happened to return.
 */
async function* entryData(handle: FileHandle, start: number, length: number): AsyncGenerator<Uint8Array> {
	let position = start;
	let remaining = length;
	while (remaining > 0) {
		const buffer = new Uint8Array(Math.min(ENTRY_READ_BYTES, remaining));
		const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, position);
		if (bytesRead === 0) throw corrupt("the archive ends inside an entry's data");
		position += bytesRead;
		remaining -= bytesRead;
		yield bytesRead === buffer.byteLength ? buffer : buffer.subarray(0, bytesRead);
	}
}

/**
 * Refuse an entry WHILE it streams, before the bytes that would pass what its
 * record declares ever reach the file. A central record is attacker-owned:
 * declaring 16 bytes over data that inflates to gigabytes is a decompression
 * bomb, and a reader that compares sizes only after the write has already
 * written every bomb byte. The chunk that would cross the declared size is
 * never forwarded. The stored path needs no guard — its byte count is already
 * the declared compressed length.
 */
function sizeGuard(limit: number, name: string): Transform {
	let accepted = 0;
	return new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			if (accepted + chunk.length > limit) {
				callback(corrupt(`the entry inflates past the ${limit} bytes its record declares: ${name}`));
				return;
			}
			accepted += chunk.length;
			callback(null, chunk);
		},
	});
}

async function extractZip(archivePath: string, destDir: string, onProgress?: ExtractProgressObserver): Promise<void> {
	const handle = await open(archivePath, "r");
	try {
		const { entries, directoryStart, base } = await readZipDirectory(handle, (await handle.stat()).size);

		// Duplicate names are refused on the RESOLVED destination, so spellings
		// that normalize together (`a/x` vs `a\\x`, `./x` vs `x`) count as one
		// entry, exactly as they would on disk. On case-insensitive filesystems
		// (Windows, macOS) two names differing only by letter case are also one
		// destination — the key folds case there; on POSIX they are genuinely
		// distinct files and keep distinct keys.
		const foldCase = process.platform === "win32" || process.platform === "darwin";
		const duplicateKeyOf = (target: string): string => (foldCase ? target.toLowerCase() : target);
		const seenTargets = new Set<string>();
		const plan: ZipEntryPlan[] = [];

		// Every entry is checked before the first byte is written, so a refused
		// archive — an unsafe or duplicate name, an unsupported method — leaves
		// the destination exactly as it was.
		for (const entry of entries) {
			// The tar path's rule: never recreate links — one pointing outside
			// the destination turns every later entry written "through" it into
			// an arbitrary-file write.
			if (entry.symlink) throw new ArchiveExtractError(`Refusing link entry in zip archive: ${entry.name}`);
			if ((entry.flags & FLAG_ENCRYPTED) !== 0) throw corrupt(`the encrypted entry is not supported: ${entry.name}`);
			if (entry.method !== METHOD_STORED && entry.method !== METHOD_DEFLATED) {
				throw corrupt(`unsupported compression method ${entry.method}: ${entry.name}`);
			}
			const directory = entry.name.endsWith("/") || entry.name.endsWith("\\");
			const target = resolveEntryPath(destDir, entry.name);
			if (target === null) throw unsafeEntry(entry.name);
			if (seenTargets.has(duplicateKeyOf(target))) throw duplicateEntry(entry.name);
			seenTargets.add(duplicateKeyOf(target));
			if (directory) {
				plan.push({ name: entry.name, target, directory: true, method: entry.method, compressedSize: 0, uncompressedSize: 0, dataStart: 0 });
				continue;
			}
			if (entry.method === METHOD_STORED && entry.compressedSize !== entry.uncompressedSize) {
				throw corrupt(`the stored entry declares two different sizes: ${entry.name}`);
			}
			const localAt = entry.localOffset + base;
			if (localAt < 0 || localAt + LOCAL_BYTES > directoryStart) throw corrupt(`the local header lies outside the archive: ${entry.name}`);
			const local = viewOf(await readExactly(handle, localAt, LOCAL_BYTES));
			if (u32(local, 0) !== LOCAL_SIGNATURE) throw corrupt(`the local header is not where the directory points: ${entry.name}`);
			// The local header's name and extra field may differ in length from the directory's copy.
			const dataStart = localAt + LOCAL_BYTES + u16(local, 26) + u16(local, 28);
			if (dataStart + entry.compressedSize > directoryStart) throw corrupt(`the data runs past the central directory: ${entry.name}`);
			plan.push({
				name: entry.name,
				target,
				directory: false,
				method: entry.method,
				compressedSize: entry.compressedSize,
				uncompressedSize: entry.uncompressedSize,
				dataStart,
			});
		}

		// OF-13: the share rides this loop's own count — file entries only
		// (a directory entry completes instantly; the sentence counts files).
		const fileEntries = plan.filter((entry) => !entry.directory);
		const totalFiles = fileEntries.length;
		let filesDone = 0;
		for (const entry of plan) {
			if (entry.directory) {
				await mkdir(entry.target, { recursive: true });
				continue;
			}
			await mkdir(dirname(entry.target), { recursive: true });
			if (entry.compressedSize === 0) {
				if (entry.uncompressedSize !== 0) throw corrupt(`the entry claims ${entry.uncompressedSize} bytes but carries no data: ${entry.name}`);
				await writeFile(entry.target, "");
			} else {
				const source = Readable.from(entryData(handle, entry.dataStart, entry.compressedSize), { objectMode: false });
				const sink = createWriteStream(entry.target);
				if (entry.method === METHOD_STORED) await pipeline(source, sink);
				else await pipeline(source, createInflateRaw(), sizeGuard(entry.uncompressedSize, entry.name), sink);
				const written = (await stat(entry.target)).size;
				if (written !== entry.uncompressedSize) {
					throw corrupt(`inflated to ${written} bytes where the directory says ${entry.uncompressedSize}: ${entry.name}`);
				}
			}
			// The entry landed and verified — the loop's own count, guarded (a
			// throwing observer can neither break the extraction nor change it).
			filesDone += 1;
			reportExtractProgress(onProgress, filesDone, totalFiles);
		}
	} finally {
		await handle.close();
	}
}
