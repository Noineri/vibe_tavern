/**
// hygiene:allow-abs-path-inputs — absolute paths are zip-slip ATTACK inputs passed to the resolver, never loaded
 * Round-trip and hostile-archive coverage for in-process extraction.
 *
 * Fixtures are built in the test rather than committed: the tar fixtures come
 * from `tar-stream`'s packer and the system `tar` (so we prove we can read what
 * the release workflow actually produces, not just what we ourselves wrote),
 * and the zip fixtures from `fflate`'s `zipSync`.
 */

import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip, deflateRawSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { strToU8, Zip, ZipDeflate, ZipPassThrough, zipSync } from "fflate";
import { pack } from "tar-stream";
import { ArchiveExtractError, extractArchive, readArchiveManifestJson, resolveEntryPath } from "../src/server/archive-extract.js";

/**
 * POSIX permission bits have no Windows counterpart: `chmod` there only toggles
 * the read-only attribute, and every extracted file reports mode 0o666. A test
 * whose SUBJECT is a mode bit therefore pins nothing on Windows — it is skipped
 * rather than weakened, and tests that merely happen to check a mode alongside
 * something portable keep the portable half running everywhere.
 */
const IS_WINDOWS = process.platform === "win32";

let root = "";
let dest = "";

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "vt-extract-"));
	dest = join(root, "out");
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

interface TarEntry {
	readonly name: string;
	readonly content?: string;
	readonly mode?: number;
	readonly type?: "file" | "directory" | "symlink";
	readonly linkname?: string;
}

/** Build a .tar.gz from entry descriptors using tar-stream's packer. */
async function makeTarGz(name: string, entries: readonly TarEntry[]): Promise<string> {
	const archivePath = join(root, name);
	const packer = pack();
	const write = pipeline(packer, createGzip(), createWriteStream(archivePath));
	for (const e of entries) {
		packer.entry(
			{
				name: e.name,
				type: e.type ?? "file",
				mode: e.mode,
				linkname: e.linkname,
			},
			e.content ?? "",
		);
	}
	packer.finalize();
	await write;
	return archivePath;
}

/** Build a tar.gz that ends partway through the payload of a forbidden entry. */
async function makeTruncatedTraversalTarGz(name: string): Promise<string> {
	const packer = pack();
	const chunks: Uint8Array[] = [];
	const ended = Promise.withResolvers<void>();
	packer.on("data", (chunk) => {
		if (chunk instanceof Uint8Array) chunks.push(chunk);
	});
	packer.on("end", ended.resolve);
	packer.entry({ name: "../escaped.bin", type: "file" }, new Uint8Array(1024 * 1024));
	packer.finalize();
	await ended.promise;

	const archivePath = join(root, name);
	const partialTar = Buffer.concat(chunks).subarray(0, 512 + 1024);
	await writeFile(archivePath, gzipSync(partialTar));
	return archivePath;
}

async function makeZip(name: string, files: Record<string, string>): Promise<string> {
	const archivePath = join(root, name);
	const enc = new TextEncoder();
	const payload: Record<string, Uint8Array> = {};
	for (const [k, v] of Object.entries(files)) payload[k] = enc.encode(v);
	await writeFile(archivePath, zipSync(payload));
	return archivePath;
}

/** An entry of a streamed zip: `stored` rides uncompressed (already-compressed media). */
interface StreamedEntry {
	readonly path: string;
	readonly bytes: Uint8Array;
	readonly stored: boolean;
}

/**
 * Build a zip with fflate's STREAMING writer — the shape the backup pump emits.
 * `zipSync` sizes every entry in its local header; the streaming writer cannot
 * (the bytes are still arriving), so each entry's sizes travel in a trailing
 * data descriptor instead.
 */
async function makeStreamedZip(name: string, entries: readonly StreamedEntry[]): Promise<string> {
	const archivePath = join(root, name);
	const sink = createWriteStream(archivePath);
	const ended = new Promise<void>((resolvePromise, reject) => {
		sink.on("finish", () => resolvePromise());
		sink.on("error", reject);
	});
	const zip = new Zip((err, data, final) => {
		if (err) {
			sink.destroy(err);
			return;
		}
		if (data.length > 0) sink.write(Buffer.from(data));
		if (final) sink.end();
	});
	for (const entry of entries) {
		const stream = entry.stored ? new ZipPassThrough(entry.path) : new ZipDeflate(entry.path, { level: 6 });
		zip.add(stream);
		for (let at = 0; at < entry.bytes.length; at += 256 * 1024) {
			stream.push(entry.bytes.subarray(at, at + 256 * 1024), false);
		}
		stream.push(new Uint8Array(0), true);
	}
	zip.end();
	await ended;
	return archivePath;
}

/**
 * A ZIP64 archive holding one STORED file. Its sizes and its directory's place
 * travel in the format's 64-bit records; the 32-bit fields hold only the value
 * that says "look in the wide field". Hand-built: no writer in this repo emits
 * the shape for a file this small.
 */
async function makeZip64Archive(
	name: string,
	path: string,
	bytes: Uint8Array,
	options: {
		/** The 64-bit end record's disk fields, for the multi-disk refusal. */
		readonly thisDisk?: number;
		readonly directoryDisk?: number;
		/** Declare the central ZIP64 extra field smaller than one 64-bit value. */
		readonly truncatedZip64Extra?: boolean;
	} = {},
): Promise<string> {
	const size = BigInt(bytes.length);
	const fileName = Buffer.from(path, "utf8");
	const dataAt = 30 + fileName.length + 20;
	const centralAt = dataAt + bytes.length;
	const centralSize = 46 + fileName.length + (options.truncatedZip64Extra ? 4 : 28);
	const zip64At = centralAt + centralSize;

	const local = Buffer.alloc(30);
	local.writeUInt32LE(0x04034b50, 0);
	local.writeUInt16LE(45, 4);
	local.writeUInt32LE(0xffffffff, 18);
	local.writeUInt32LE(0xffffffff, 22);
	local.writeUInt16LE(fileName.length, 26);
	local.writeUInt16LE(20, 28);
	const localExtra = Buffer.alloc(20);
	localExtra.writeUInt16LE(0x0001, 0);
	localExtra.writeUInt16LE(16, 2);
	localExtra.writeBigUInt64LE(size, 4);
	localExtra.writeBigUInt64LE(size, 12);

	const central = Buffer.alloc(centralSize);
	central.writeUInt32LE(0x02014b50, 0);
	central.writeUInt16LE(45, 4);
	central.writeUInt16LE(45, 6);
	central.writeUInt32LE(0xffffffff, 20);
	central.writeUInt32LE(0xffffffff, 24);
	central.writeUInt16LE(fileName.length, 28);
	central.writeUInt16LE(options.truncatedZip64Extra ? 4 : 28, 30);
	central.writeUInt32LE(0xffffffff, 42);
	fileName.copy(central, 46);
	const extraAt = 46 + fileName.length;
	if (options.truncatedZip64Extra) {
		// The field claims a 4-byte value where each widened size needs 8.
		central.writeUInt16LE(0x0001, extraAt);
		central.writeUInt16LE(4, extraAt + 2);
	} else {
		central.writeUInt16LE(0x0001, extraAt);
		central.writeUInt16LE(24, extraAt + 2);
		central.writeBigUInt64LE(size, extraAt + 4);
		central.writeBigUInt64LE(size, extraAt + 12);
		central.writeBigUInt64LE(BigInt(0), extraAt + 20);
	}

	const zip64 = Buffer.alloc(56);
	zip64.writeUInt32LE(0x06064b50, 0);
	zip64.writeBigUInt64LE(BigInt(44), 4);
	zip64.writeUInt32LE(options.thisDisk ?? 0, 16);
	zip64.writeUInt32LE(options.directoryDisk ?? 0, 20);
	zip64.writeBigUInt64LE(BigInt(1), 24);
	zip64.writeBigUInt64LE(BigInt(1), 32);
	zip64.writeBigUInt64LE(BigInt(centralSize), 40);
	zip64.writeBigUInt64LE(BigInt(centralAt), 48);
	const locator = Buffer.alloc(20);
	locator.writeUInt32LE(0x07064b50, 0);
	locator.writeBigUInt64LE(BigInt(zip64At), 8);
	locator.writeUInt32LE(1, 16);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(0xffff, 10);
	eocd.writeUInt32LE(0xffffffff, 12);
	eocd.writeUInt32LE(0xffffffff, 16);

	const archivePath = join(root, name);
	await writeFile(archivePath, Buffer.concat([local, fileName, localExtra, Buffer.from(bytes), central, zip64, locator, eocd]));
	return archivePath;
}

/** One entry for `makeRawZipArchive`: payload carried verbatim (method 0) or
 *  pre-deflated (method 8). */
interface RawZipEntrySpec {
	readonly name: string;
	/** The bytes as the archive carries them (already deflated for method 8). */
	readonly bytes: Uint8Array;
	readonly method: number;
	/** The general-purpose flags verbatim (bit 0 is the encrypted flag). */
	readonly flags?: number;
	/** Field lies for the CENTRAL record; the local header always tells the
	 *  truth. These are shapes no writer emits — exactly why they must be
	 *  assembled by hand here. */
	readonly declares?: {
		readonly compressedSize?: number;
		readonly uncompressedSize?: number;
		readonly localOffset?: number;
		readonly directorySize?: number;
	};
}

/**
 * Byte-level assembly of a one-entry archive whose record fields no writer
 * lets you set — the hostile shapes below pin the reader against exactly these
 * lies. Everything not overridden is written honestly, entry first, directory
 * and end record trailing: the layout real archives have.
 */
async function makeRawZipArchive(name: string, spec: RawZipEntrySpec): Promise<string> {
	const fileName = Buffer.from(spec.name, "utf8");
	const declares = spec.declares ?? {};

	const local = Buffer.alloc(30);
	local.writeUInt32LE(0x04034b50, 0); // local header signature
	local.writeUInt16LE(20, 4); // version needed to extract
	local.writeUInt16LE(spec.flags ?? 0, 6); // general-purpose flags
	local.writeUInt16LE(spec.method, 8); // compression method
	local.writeUInt32LE(spec.bytes.length, 18); // the reader never reads the local header's size fields
	local.writeUInt32LE(spec.bytes.length, 22); // the reader never reads the local header's size fields
	local.writeUInt16LE(fileName.length, 26);
	local.writeUInt16LE(0, 28); // no local extra field

	const centralSize = 46 + fileName.length;
	const central = Buffer.alloc(centralSize);
	central.writeUInt32LE(0x02014b50, 0); // central directory signature
	central.writeUInt16LE(20, 4);
	central.writeUInt16LE(20, 6);
	central.writeUInt16LE(spec.flags ?? 0, 8); // general-purpose flags
	central.writeUInt16LE(spec.method, 10); // compression method
	central.writeUInt32LE(declares.compressedSize ?? spec.bytes.length, 20);
	central.writeUInt32LE(declares.uncompressedSize ?? spec.bytes.length, 24);
	central.writeUInt16LE(fileName.length, 28);
	central.writeUInt16LE(0, 30); // no central extra field
	central.writeUInt16LE(0, 32); // no comment
	central.writeUInt32LE(declares.localOffset ?? 0, 42); // the entry sits at the archive's start
	fileName.copy(central, 46);

	const centralAt = 30 + fileName.length + spec.bytes.length;
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0); // end-of-central-directory signature
	eocd.writeUInt16LE(1, 8); // one entry on this disk
	eocd.writeUInt16LE(1, 10); // one entry in total
	eocd.writeUInt32LE(declares.directorySize ?? centralSize, 12);
	eocd.writeUInt32LE(centralAt, 16); // the directory follows the entry

	const archivePath = join(root, name);
	await writeFile(archivePath, Buffer.concat([local, fileName, Buffer.from(spec.bytes), central, eocd]));
	return archivePath;
}

/** The zip data-descriptor signature: `PK` + `0x07 0x08`. */
const DATA_DESCRIPTOR_SIGNATURE = Uint8Array.from([0x50, 0x4b, 0x07, 0x08]);

/** How often the needle's byte sequence occurs in the haystack. */
function occurrences(haystack: Uint8Array, needle: Uint8Array): number {
	let hits = 0;
	outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
		for (let j = 0; j < needle.length; j++) {
			if (haystack[i + j] !== needle[j]) continue outer;
		}
		hits += 1;
	}
	return hits;
}

/**
 * Media-like bytes: deterministic pseudo-random (an LCG — no Math.random, no
 * crypto), so they do not compress. `signatureAt` below zero leaves the bytes
 * alone; otherwise the data-descriptor signature is planted at that offset.
 */
function mediaBytes(size: number, signatureAt: number): Uint8Array {
	const bytes = new Uint8Array(size);
	let state = 20261206;
	for (let i = 0; i < size; i++) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		bytes[i] = state >>> 24;
	}
	if (signatureAt >= 0) bytes.set(DATA_DESCRIPTOR_SIGNATURE, signatureAt);
	return bytes;
}

async function read(rel: string): Promise<string> {
	return readFile(join(dest, rel), "utf8");
}

async function exists(rel: string): Promise<boolean> {
	return stat(join(dest, rel)).then(() => true, () => false);
}

describe("resolveEntryPath", () => {
	// The function returns a resolved absolute path, so the expectation has to be
	// built the same way rather than spelled as a POSIX literal — on Windows
	// `resolve("/tmp/x")` is `D:\tmp\x` and the separator is a backslash. What is
	// being pinned is the NESTING an entry name maps to under the destination,
	// which is what `join` expresses portably.
	const BASE = "/tmp/x";
	const inBase = (...parts: readonly string[]): string => join(resolve(BASE), ...parts);

	it("accepts ordinary relative entries", () => {
		expect(resolveEntryPath(BASE, "web/index.html")).toBe(inBase("web", "index.html"));
		expect(resolveEntryPath(BASE, "./vibe-tavern")).toBe(inBase("vibe-tavern"));
	});

	it("normalizes backslash separators into real nesting", () => {
		expect(resolveEntryPath(BASE, "web\\assets\\app.js")).toBe(inBase("web", "assets", "app.js"));
	});

	it("rejects parent traversal, including the backslash spelling", () => {
		expect(resolveEntryPath(BASE, "../escaped")).toBeNull();
		expect(resolveEntryPath(BASE, "web/../../escaped")).toBeNull();
		expect(resolveEntryPath(BASE, "..\\..\\escaped")).toBeNull();
	});

	it("rejects absolute paths", () => {
		expect(resolveEntryPath(BASE, "/etc/passwd")).toBeNull();
		expect(resolveEntryPath(BASE, "C:\\Windows\\System32\\evil.dll")).toBeNull();
		expect(resolveEntryPath(BASE, "\\\\server\\share\\evil")).toBeNull();
	});

	it("rejects an empty name", () => {
		expect(resolveEntryPath(BASE, "")).toBeNull();
		expect(resolveEntryPath(BASE, "   ")).toBeNull();
	});

	it("does not treat a sibling directory with a shared prefix as inside", () => {
		expect(resolveEntryPath(BASE, "../x-evil/f")).toBeNull();
	});
});

describe("extractArchive — .tar.gz", () => {
	it("round-trips files, nested directories, and contents", async () => {
		const archive = await makeTarGz("a.tar.gz", [
			{ name: "vibe-tavern", content: "#!/bin/sh\n", mode: 0o755 },
			{ name: "web", type: "directory", mode: 0o755 },
			{ name: "web/index.html", content: "<html/>", mode: 0o644 },
			{ name: "web/assets/app.js", content: "console.log(1)", mode: 0o644 },
		]);

		await extractArchive(archive, dest);

		expect(await read("vibe-tavern")).toBe("#!/bin/sh\n");
		expect(await read("web/index.html")).toBe("<html/>");
		expect(await read("web/assets/app.js")).toBe("console.log(1)");
	});

	it.skipIf(IS_WINDOWS)("preserves the executable bit from the archive's mode, not from the filename", async () => {
		const archive = await makeTarGz("b.tar.gz", [
			{ name: "vibe-tavern", content: "binary", mode: 0o755 },
			{ name: "notes.txt", content: "text", mode: 0o644 },
		]);

		await extractArchive(archive, dest);

		expect(((await stat(join(dest, "vibe-tavern"))).mode & 0o777).toString(8)).toBe("755");
		expect(((await stat(join(dest, "notes.txt"))).mode & 0o777).toString(8)).toBe("644");
	});

	// setuid/setgid are a POSIX-only escalation vector, so this is where the pin
	// belongs; Windows has no bit for the extractor to strip.
	it.skipIf(IS_WINDOWS)("strips setuid/setgid bits rather than honoring them", async () => {
		const archive = await makeTarGz("suid.tar.gz", [
			{ name: "sneaky", content: "x", mode: 0o4755 },
		]);

		await extractArchive(archive, dest);

		const mode = (await stat(join(dest, "sneaky"))).mode;
		expect(mode & 0o4000).toBe(0);
		expect((mode & 0o777).toString(8)).toBe("755");
	});

	it("rejects a ../ traversal entry and does not write outside the destination", async () => {
		const archive = await makeTarGz("evil.tar.gz", [
			{ name: "ok.txt", content: "fine" },
			{ name: "../escaped.txt", content: "pwned" },
		]);

		await expect(extractArchive(archive, dest)).rejects.toThrow(/escapes the destination/);
		expect(await stat(join(root, "escaped.txt")).then(() => true, () => false)).toBe(false);
	});

	it("rejects a traversal header before its truncated payload arrives and closes extraction", async () => {
		const archive = await makeTruncatedTraversalTarGz("truncated-evil.tar.gz");

		await expect(extractArchive(archive, dest)).rejects.toMatchObject({
			constructor: ArchiveExtractError,
			message: expect.stringMatching(/escapes the destination/),
		});
		expect(await stat(join(root, "escaped.bin")).then(() => true, () => false)).toBe(false);
	});

	it("rejects an absolute-path entry", async () => {
		const archive = await makeTarGz("abs.tar.gz", [
			{ name: "/tmp/vt-absolute-escape.txt", content: "pwned" },
		]);

		await expect(extractArchive(archive, dest)).rejects.toThrow(/escapes the destination/);
	});

	it("refuses symlink entries instead of following them", async () => {
		const archive = await makeTarGz("link.tar.gz", [
			{ name: "web", type: "symlink", linkname: "/etc", content: "" },
		]);

		await expect(extractArchive(archive, dest)).rejects.toThrow(/link entry/);
	});

	it("reads a .tar.gz produced by the system tar, as the release workflow does", async () => {
		const src = join(root, "src");
		await mkdir(join(src, "web"), { recursive: true });
		await writeFile(join(src, "vibe-tavern"), "#!/bin/sh\necho hi\n");
		await chmod(join(src, "vibe-tavern"), 0o755);
		await writeFile(join(src, "web", "index.html"), "<html/>");
		const archive = join(root, "sys.tar.gz");
		// Keep tar operands relative to its cwd: GNU tar treats a Windows drive
		// letter in the archive argument (`C:\\...`) as remote-host syntax.
		await Bun.$`tar -czf sys.tar.gz -C src .`.cwd(root).quiet();

		await extractArchive(archive, dest);

		expect(await read("vibe-tavern")).toBe("#!/bin/sh\necho hi\n");
		expect(await read("web/index.html")).toBe("<html/>");
		// Reading what the release workflow's tar produces is the portable half
		// and runs everywhere; only the mode carried through it is POSIX-only.
		if (!IS_WINDOWS) {
			expect(((await stat(join(dest, "vibe-tavern"))).mode & 0o777).toString(8)).toBe("755");
		}
	});

	it("handles an archive with many small files without dropping any", async () => {
		const entries: TarEntry[] = [];
		for (let i = 0; i < 200; i++) {
			entries.push({ name: `web/assets/chunk-${i}.js`, content: `export const n = ${i};` });
		}
		const archive = await makeTarGz("many.tar.gz", entries);

		await extractArchive(archive, dest);

		expect(await read("web/assets/chunk-0.js")).toBe("export const n = 0;");
		expect(await read("web/assets/chunk-199.js")).toBe("export const n = 199;");
	});
});

describe("extractArchive — .zip", () => {
	it("round-trips files and nested directories", async () => {
		const archive = await makeZip("a.zip", {
			"vibe-tavern.exe": "MZbinary",
			"web/index.html": "<html/>",
			"web/assets/app.js": "console.log(1)",
		});

		await extractArchive(archive, dest);

		expect(await read("vibe-tavern.exe")).toBe("MZbinary");
		expect(await read("web/index.html")).toBe("<html/>");
		expect(await read("web/assets/app.js")).toBe("console.log(1)");
	});

	it("reports the extraction share per file entry — the loop's own done/total (OF-13)", async () => {
		// The share is the loop's own count, never an estimate: one call per
		// file entry on its landing, the total the archive's file entries.
		const archive = await makeZip("share.zip", {
			"a.txt": "one",
			"dir/b.txt": "two",
			"dir/c.txt": "three",
		});

		const calls: [number, number][] = [];
		await extractArchive(archive, dest, (done, total) => {
			calls.push([done, total]);
		});

		expect(calls).toEqual([
			[1, 3],
			[2, 3],
			[3, 3],
		]);
		// The extraction completed as usual — the observer rides it.
		expect(await read("dir/c.txt")).toBe("three");
	});

	it("a throwing share observer changes neither the extraction nor its outcome (OF-13)", async () => {
		// The record stays observational: the loop guards the observer, so a
		// reporter that throws is swallowed and every entry still lands.
		const archive = await makeZip("throwing-share.zip", {
			"keep.txt": "kept",
		});

		await extractArchive(archive, dest, () => {
			throw new Error("the observer throws");
		});

		expect(await read("keep.txt")).toBe("kept");
	});

	it("treats backslash-separated entry names as nested paths", async () => {
		// Compress-Archive emits these on some hosts.
		const archive = await makeZip("bs.zip", {
			"web\\assets\\app.js": "console.log(2)",
		});

		await extractArchive(archive, dest);

		expect(await read("web/assets/app.js")).toBe("console.log(2)");
	});

	it("rejects a ../ traversal entry", async () => {
		const archive = await makeZip("evil.zip", {
			"ok.txt": "fine",
			"../escaped.txt": "pwned",
		});

		await expect(extractArchive(archive, dest)).rejects.toThrow(/escapes the destination/);
		expect(await stat(join(root, "escaped.txt")).then(() => true, () => false)).toBe(false);
	});

	it("rejects a backslash traversal entry", async () => {
		const archive = await makeZip("evil2.zip", {
			"..\\..\\escaped.txt": "pwned",
		});

		await expect(extractArchive(archive, dest)).rejects.toThrow(/escapes the destination/);
	});

	it("rejects an absolute-path entry", async () => {
		const archive = await makeZip("abs.zip", {
			"C:\\Windows\\evil.dll": "pwned",
		});

		await expect(extractArchive(archive, dest)).rejects.toThrow(/escapes the destination/);
	});

	it("refuses symlink entries instead of following them", async () => {
		// A Unix maker records the file type in the top 16 bits of an entry's
		// external attributes; 0xA000 is a symlink. The zip path now sees them,
		// so it keeps the rule the tar path always had.
		const archive = join(root, "link.zip");
		await writeFile(archive, zipSync({ web: [strToU8("/etc"), { os: 3, attrs: (0o120777 << 16) >>> 0 }] }));

		await expect(extractArchive(archive, dest)).rejects.toThrow(/link entry/);
		expect(await exists("web")).toBe(false);
	});

	it("writes a file large enough to exercise write backpressure", async () => {
		const big = "x".repeat(4 * 1024 * 1024);
		const archive = await makeZip("big.zip", { "web/big.txt": big, "web/small.txt": "s" });

		await extractArchive(archive, dest);

		expect((await stat(join(dest, "web", "big.txt"))).size).toBe(big.length);
		expect(await read("web/small.txt")).toBe("s");
	});

	it("streams an incompressible entry across many source chunks", async () => {
		// Regression guard for the streaming path itself. Highly-compressible
		// data shrinks to a few KB and is handed over in ONE ondata call, so it
		// exercises none of that path — that is why an earlier all-'x' fixture
		// passed while real release zips died partway through. (The historical
		// failure was "strm.flush is not a function" from fflate's Blob-Worker
		// AsyncUnzipInflate; that Bun gap is fixed as of 1.4.2, but the
		// single-chunk blind spot this case covers is independent of it.)
		//
		// Random bytes cannot be compressed, so the archive stays multi-megabyte
		// and createReadStream delivers it in many chunks, forcing repeated
		// push() -> inflate -> write cycles.
		const size = 3 * 1024 * 1024;
		const noise = new Uint8Array(size);
		crypto.getRandomValues(noise.subarray(0, 65536));
		for (let off = 65536; off < size; off += 65536) {
			noise.set(noise.subarray(0, Math.min(65536, size - off)), off);
			crypto.getRandomValues(noise.subarray(off, Math.min(off + 4096, size)));
		}

		const archivePath = join(root, "noise.zip");
		await writeFile(archivePath, zipSync({ "web/noise.bin": noise, "after.txt": new TextEncoder().encode("still here") }));
		expect((await stat(archivePath)).size).toBeGreaterThan(1024 * 1024);

		await extractArchive(archivePath, dest);

		const out = await readFile(join(dest, "web", "noise.bin"));
		expect(out.length).toBe(size);
		expect(Buffer.from(noise).equals(out)).toBe(true);
		// An entry after the big one still lands: the stream did not stall.
		expect(await read("after.txt")).toBe("still here");
	});

	// The storage-unification rehearsal on the owner's copy (2026-12-06) found
	// the extractor cutting a STORED entry short: a streaming reader that has
	// no size for the entry ends it at the first data-descriptor SIGNATURE it
	// meets, and a media file can carry those four bytes by chance — one of her
	// PNGs did, and the restore point failed its own validation. Both pins use
	// the streaming writer's shape (sizes only in the data descriptor) and
	// plant the signature inside the payload. Each first proves the planted
	// signature really is in the archive, against a signature-free twin, so a
	// writer change cannot turn the pin vacuous.
	it("extracts a stored entry in full although its bytes contain the data-descriptor signature", async () => {
		const entries = (bytes: Uint8Array): StreamedEntry[] => [
			{ path: "assets/probe.png", bytes, stored: true },
			{ path: "after.txt", bytes: new TextEncoder().encode("still here"), stored: true },
		];
		const bytes = mediaBytes(300 * 1024, 100_000);
		const twin = await makeStreamedZip("sig-twin-stored.zip", entries(mediaBytes(300 * 1024, -1)));
		const archive = await makeStreamedZip("sig-stored.zip", entries(bytes));
		// Stored entries reach the archive verbatim: besides the real
		// descriptors, the stream now carries the planted signature.
		expect(occurrences(new Uint8Array(await readFile(archive)), DATA_DESCRIPTOR_SIGNATURE)).toBe(
			occurrences(new Uint8Array(await readFile(twin)), DATA_DESCRIPTOR_SIGNATURE) + 1,
		);

		await extractArchive(archive, dest);

		const out = await readFile(join(dest, "assets", "probe.png"));
		expect(out.length).toBe(bytes.length);
		expect(Buffer.from(bytes).equals(out)).toBe(true);
		expect(await read("after.txt")).toBe("still here");
	});

	it("extracts a deflated entry in full although its compressed bytes contain the data-descriptor signature", async () => {
		// The same bytes DEFLATED: incompressible input makes deflate fall back
		// to stored blocks, so the signature survives compression verbatim.
		const entries = (bytes: Uint8Array): StreamedEntry[] => [
			{ path: "assets/probe.bin", bytes, stored: false },
			{ path: "after.txt", bytes: new TextEncoder().encode("still here"), stored: true },
		];
		const bytes = mediaBytes(300 * 1024, 100_000);
		const twin = await makeStreamedZip("sig-twin-deflated.zip", entries(mediaBytes(300 * 1024, -1)));
		const archive = await makeStreamedZip("sig-deflated.zip", entries(bytes));
		expect(occurrences(new Uint8Array(await readFile(archive)), DATA_DESCRIPTOR_SIGNATURE)).toBe(
			occurrences(new Uint8Array(await readFile(twin)), DATA_DESCRIPTOR_SIGNATURE) + 1,
		);

		await extractArchive(archive, dest);

		const out = await readFile(join(dest, "assets", "probe.bin"));
		expect(out.length).toBe(bytes.length);
		expect(Buffer.from(bytes).equals(out)).toBe(true);
		expect(await read("after.txt")).toBe("still here");
	});

	it("reads a ZIP64 archive: the sizes and the directory's place sit in the 64-bit records", async () => {
		const bytes = mediaBytes(64 * 1024, 40_000);
		// The .vtbackup extension rides the same zip reader — the dispatch is part of the pin.
		const archive = await makeZip64Archive("zip64.vtbackup", "assets/probe.bin", bytes);

		await extractArchive(archive, dest);

		const out = await readFile(join(dest, "assets", "probe.bin"));
		expect(out.length).toBe(bytes.length);
		expect(Buffer.from(bytes).equals(out)).toBe(true);
	});

	it("refuses a multi-disk ZIP64 archive, by either disk field of its 64-bit end record", async () => {
		// The plain end record's disk numbers are checked; the 64-bit record
		// carries its own pair, and a set spread over disks is just as unreadable.
		const bytes = mediaBytes(64 * 1024, -1);
		const thisDisk = await makeZip64Archive("zip64-disk1.zip", "assets/probe.bin", bytes, { thisDisk: 1 });
		await expect(extractArchive(thisDisk, dest)).rejects.toThrow(/multi-disk/);
		const directoryDisk = await makeZip64Archive("zip64-dirdisk.zip", "assets/probe.bin", bytes, { directoryDisk: 1 });
		await expect(extractArchive(directoryDisk, dest)).rejects.toThrow(/multi-disk/);
	});

	it("refuses a deflated entry while streaming when it would inflate past the size its record declares", async () => {
		// A central record is attacker-controlled: declaring 16 bytes over data
		// that inflates to 64 KiB is the smallest decompression-bomb shape, and a
		// reader that checks the size only after the write has already written
		// every bomb byte to disk. The refusal must happen WHILE streaming, so
		// whatever the sink leaves behind stays under the inflated size — the
		// guard may refuse before the sink's first byte, in which case the file
		// does not exist at all, which is short by any measure.
		const archive = await makeRawZipArchive("bomb.zip", {
			name: "bomb.bin",
			bytes: deflateRawSync(new Uint8Array(64 * 1024)),
			method: 8,
			declares: { uncompressedSize: 16 },
		});

		await expect(extractArchive(archive, dest)).rejects.toThrow(/inflates past the 16 bytes its record declares/);
		const landed = await stat(join(dest, "bomb.bin")).then(
			(s) => s.size,
			() => 0,
		);
		// The guard forwards a chunk only while the running total stays within
		// the declared size, so the file can never hold more than those 16 bytes.
		expect(landed).toBeLessThanOrEqual(16);
	});

	// Malformed-record refusals, one pin per named branch of readZipDirectory
	// and the zip plan; the builder above writes each lie by hand.
	it("rejects bytes without an end-of-central-directory record", async () => {
		// A download cut short loses the records the format keeps at the END;
		// the reader says so — uncoded, the corrupt_archive shape — instead of
		// guessing where an entry's data ends.
		const honest = await makeZip("honest.zip", { "probe.bin": "payload" });
		const whole = new Uint8Array(await readFile(honest));
		await writeFile(join(root, "cut.zip"), whole.subarray(0, whole.length - 22));

		await expect(extractArchive(join(root, "cut.zip"), dest)).rejects.toMatchObject({
			constructor: ArchiveExtractError,
			message: expect.stringMatching(/cut short/),
			code: null,
		});
	});

	it("names plain bytes that never were a zip (not_an_archive)", async () => {
		// Text named .zip is a different refusal than an archive cut short:
		// the reader carries the contract's not_an_archive code for it.
		const archive = join(root, "text.zip");
		await writeFile(archive, "definitely not a zip file, just text");

		await expect(extractArchive(archive, dest)).rejects.toMatchObject({
			constructor: ArchiveExtractError,
			message: expect.stringMatching(/not a zip archive/),
			code: "not_an_archive",
		});
	});

	it("names an empty file the same way (not_an_archive)", async () => {
		const archive = join(root, "empty.zip");
		await writeFile(archive, "");

		await expect(extractArchive(archive, dest)).rejects.toMatchObject({
			constructor: ArchiveExtractError,
			message: expect.stringMatching(/not a zip archive/),
			code: "not_an_archive",
		});
	});

	it("rejects a central directory whose size the end record lies about", async () => {
		const archive = await makeRawZipArchive("lyingdir.zip", {
			name: "probe.bin",
			bytes: mediaBytes(2048, -1),
			method: 0,
			declares: { directorySize: 46 + 9 + 100 },
		});

		await expect(extractArchive(archive, dest)).rejects.toThrow(/truncated or malformed/);
	});

	it("rejects an entry whose local header is not where the directory points, or lies outside the archive", async () => {
		const misplaced = await makeRawZipArchive("misplaced.zip", {
			name: "probe.bin",
			bytes: new TextEncoder().encode("honest payload"),
			method: 0,
			declares: { localOffset: 2 },
		});
		await expect(extractArchive(misplaced, dest)).rejects.toThrow(/not where the directory points/);

		const outside = await makeRawZipArchive("outside.zip", {
			name: "probe.bin",
			bytes: new TextEncoder().encode("honest payload"),
			method: 0,
			declares: { localOffset: 1_000_000 },
		});
		await expect(extractArchive(outside, dest)).rejects.toThrow(/lies outside the archive/);
	});

	it("rejects an entry whose declared data would run into the central directory", async () => {
		// A deflated record, because a stored one with a single lying size is
		// refused earlier, by the size-consistency check the pin below covers.
		const archive = await makeRawZipArchive("overrun.zip", {
			name: "probe.bin",
			bytes: new TextEncoder().encode("short payload"),
			method: 8,
			declares: { compressedSize: 13 + 500 },
		});

		await expect(extractArchive(archive, dest)).rejects.toThrow(/runs past the central directory/);
	});

	it("rejects a ZIP64 entry whose extra field ends inside a 64-bit value", async () => {
		const archive = await makeZip64Archive("zip64-cutextra.zip", "assets/probe.bin", mediaBytes(1024, -1), {
			truncatedZip64Extra: true,
		});

		await expect(extractArchive(archive, dest)).rejects.toThrow(/extra field of entry #0 is truncated/);
	});

	it("refuses two names that normalize to one destination", async () => {
		// `a/b` and `a\b` are spellings of one path, not two files: the second
		// would silently overwrite the first on every platform.
		const archive = await makeZip("dup-sep.zip", { "a/b.txt": "first", "a\\b.txt": "second" });

		await expect(extractArchive(archive, dest)).rejects.toThrow(/duplicate archive entry/);
	});

	it("refuses a file entry and a directory entry resolving to the same target", async () => {
		// `x` and `x/` land on the same file system node either way round.
		const fileSecond = await makeZip("dup-fd.zip", { "x": "file", "x/": "" });
		await expect(extractArchive(fileSecond, dest)).rejects.toThrow(/duplicate archive entry/);
		const directorySecond = await makeZip("dup-df.zip", { "x/": "", "x": "file" });
		await expect(extractArchive(directorySecond, dest)).rejects.toThrow(/duplicate archive entry/);
	});

	it("refuses an unsupported compression method and an encrypted entry", async () => {
		const method = await makeRawZipArchive("method12.zip", {
			name: "probe.bin",
			bytes: new TextEncoder().encode("carried verbatim"),
			method: 12,
		});
		await expect(extractArchive(method, dest)).rejects.toThrow(/unsupported compression method 12/);

		const encrypted = await makeRawZipArchive("encrypted.zip", {
			name: "probe.bin",
			bytes: new TextEncoder().encode("carried verbatim"),
			method: 0,
			flags: 0x0001,
		});
		await expect(extractArchive(encrypted, dest)).rejects.toThrow(/encrypted entry is not supported/);
	});

	it("writes a zero-byte file as an empty file", async () => {
		const archive = await makeZip("empty-file.zip", { "empty.txt": "" });

		await extractArchive(archive, dest);

		expect((await stat(join(dest, "empty.txt"))).size).toBe(0);
	});

	it("creates the directory a trailing-slash entry names", async () => {
		const archive = await makeZip("dir-entry.zip", { "assets/": "" });

		await extractArchive(archive, dest);

		expect((await stat(join(dest, "assets"))).isDirectory()).toBe(true);
	});

	it("extracts an archive with zero entries into an empty destination", async () => {
		const archive = await makeZip("no-entries.zip", {});

		await extractArchive(archive, dest);

		expect(await readdir(dest)).toEqual([]);
	});

	it("refuses a stored entry whose record declares two different sizes", async () => {
		const archive = await makeRawZipArchive("mismatch.zip", {
			name: "probe.bin",
			bytes: new TextEncoder().encode("twelve bytes"),
			method: 0,
			declares: { uncompressedSize: 24 },
		});

		await expect(extractArchive(archive, dest)).rejects.toThrow(/declares two different sizes/);
	});

	// CI evidence (run 34752093986, test-windows): Compress-Archive's cold
	// start — powershell.exe + .NET types load — ran past the suite's global
	// 45s per-test budget on a throttled 2-core runner. The test's cost is
	// bounded by that external process, not by our code; the backslash and
	// traversal contracts it historically covered are pinned deterministically
	// above, so this fixture only proves cross-tool interop and gets a
	// Windows-only budget sized for the tool, not the suite.
	it(
		"reads a .zip produced by the system zip tool",
		async () => {
		const src = join(root, "zsrc");
		await mkdir(join(src, "web"), { recursive: true });
		await writeFile(join(src, "vibe-tavern.exe"), "MZ");
		await writeFile(join(src, "web", "index.html"), "<html/>");
		const archive = join(root, "sys.zip");

		// The point is to read a zip this process did NOT write, so the fixture
		// has to come from whatever zipper the host actually has. `zip` is not
		// installed on Windows runners; there the native tool is Compress-Archive
		// — which is also the one that emits backslash separators, so this is the
		// stronger fixture on that platform, not a substitute for a weaker one.
		if (IS_WINDOWS) {
			const proc = Bun.spawn([
				"powershell",
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`Compress-Archive -Path '${join(src, "*")}' -DestinationPath '${archive}' -Force`,
			], { stdout: "pipe", stderr: "pipe", windowsHide: true });
			const code = await proc.exited;
			if (code !== 0) {
				throw new Error(`Compress-Archive failed (${code}): ${await new Response(proc.stderr).text()}`);
			}
		} else {
			await Bun.$`zip -q -r ${archive} .`.cwd(src).quiet();
		}

		await extractArchive(archive, dest);

		expect(await read("vibe-tavern.exe")).toBe("MZ");
		expect(await read("web/index.html")).toBe("<html/>");
		},
		// undefined → the suite's global --timeout (45s) applies on Linux,
		// where `zip` is a native millisecond binary.
		IS_WINDOWS ? 180_000 : undefined);
});

describe("extractArchive — dispatch", () => {
	it("rejects an unrecognized extension", async () => {
		const archive = join(root, "mystery.7z");
		await writeFile(archive, "not an archive");
		await expect(extractArchive(archive, dest)).rejects.toThrow(/Unsupported archive format/);
	});

	it("creates the destination directory if it does not exist", async () => {
		const archive = await makeTarGz("c.tar.gz", [{ name: "f.txt", content: "hi" }]);
		const nested = join(dest, "deep", "deeper");

		await extractArchive(archive, nested);

		expect(await readFile(join(nested, "f.txt"), "utf8")).toBe("hi");
	});

	it("rejects a truncated/corrupt gzip stream", async () => {
		const archive = join(root, "corrupt.tar.gz");
		await writeFile(archive, "definitely not gzip");
		await expect(extractArchive(archive, dest)).rejects.toThrow();
	});

	it("leaves no partial output visible to the caller on rejection", async () => {
		const archive = await makeTarGz("half.tar.gz", [
			{ name: "written.txt", content: "before" },
			{ name: "../escaped.txt", content: "pwned" },
		]);

		await expect(extractArchive(archive, dest)).rejects.toThrow();

		// The staging dir is discarded wholesale by the caller; what matters is
		// that nothing escaped it.
		expect(await exists("../escaped.txt")).toBe(false);
	});
});

describe("readArchiveManifestJson — the manifest entry, read without extracting (OF-7)", () => {
	/** One manifest.json as the create side writes it: a JSON object at the
	 *  zip root. Only the fields the reader needs for the round-trip. */
	const manifest = {
		formatVersion: 1,
		kind: "db-and-files",
		vtVersion: "1.5.2-test",
		lastMigrationCreatedAt: null,
		appliedMigrationCount: 1,
		createdAt: "2026-12-14T12:00:00.000Z",
		sourcePlatform: process.platform,
		secretsIncluded: true,
		tracesIncluded: false,
		entries: [],
		skippedEntries: [],
	};

	it("reads the manifest of an archive whose entries stream with trailing data descriptors (the backup pump's shape)", async () => {
		const archive = await makeStreamedZip("pumped.vtbackup", [
			{ path: "vibe-tavern.db", bytes: mediaBytes(4096, -1), stored: false },
			{ path: "manifest.json", bytes: new TextEncoder().encode(JSON.stringify(manifest)), stored: false },
		]);

		expect(await readArchiveManifestJson(archive)).toEqual(manifest);
	});

	it("reads a stored (uncompressed) manifest entry", async () => {
		const archive = await makeStreamedZip("stored.vtbackup", [
			{ path: "manifest.json", bytes: new TextEncoder().encode(JSON.stringify(manifest)), stored: true },
		]);

		expect(await readArchiveManifestJson(archive)).toEqual(manifest);
	});

	it("reads a manifest from a zipSync-built archive (the validator's fixture shape)", async () => {
		const archive = await makeZip("sync.vtbackup", { "manifest.json": JSON.stringify(manifest) });

		expect(await readArchiveManifestJson(archive)).toEqual(manifest);
	});

	it("answers null when the archive carries no manifest.json", async () => {
		const archive = await makeZip("bare.vtbackup", { "other.json": "{}" });

		expect(await readArchiveManifestJson(archive)).toBeNull();
	});

	it("answers null for bytes that never were a zip", async () => {
		const archive = join(root, "text.vtbackup");
		await writeFile(archive, "not an archive at all");

		expect(await readArchiveManifestJson(archive)).toBeNull();
	});

	it("answers null for an unreadable file", async () => {
		expect(await readArchiveManifestJson(join(root, "absent.vtbackup"))).toBeNull();
	});

	it("answers null when the manifest entry is not JSON", async () => {
		const archive = await makeZip("badjson.vtbackup", { "manifest.json": "{not json" });

		expect(await readArchiveManifestJson(archive)).toBeNull();
	});

	it("answers null when the manifest entry's declared data runs past the central directory", async () => {
		// The record lie no writer emits: the central directory declares far
		// more compressed data than the archive carries — the entry's data
		// would run into the directory itself. Hand-assembled, exactly like
		// the extractor's own record-lie cases.
		const deflated = deflateRawSync(new TextEncoder().encode(JSON.stringify(manifest)));
		const archive = await makeRawZipArchive("overrun.vtbackup", {
			name: "manifest.json",
			bytes: deflated,
			method: 8,
			declares: { compressedSize: deflated.length + 50_000 },
		});

		expect(await readArchiveManifestJson(archive)).toBeNull();
	});

	it("answers null when the manifest entry declares more bytes than this process reads whole", async () => {
		// The hostile shape no writer emits: the central record declares an
		// uncompressed size beyond the read ceiling for a tiny entry. Hand-
		// assembled, exactly like the extractor's own record-lie cases.
		const archive = await makeRawZipArchive("oversized.vtbackup", {
			name: "manifest.json",
			bytes: new TextEncoder().encode(JSON.stringify(manifest)),
			method: 0,
			declares: { uncompressedSize: 0x08000000 },
		});

		expect(await readArchiveManifestJson(archive)).toBeNull();
	});

	it("answers null for an archive whose extension is neither .zip nor .vtbackup", async () => {
		const archive = await makeTarGz("other.tar.gz", [{ name: "manifest.json", content: JSON.stringify(manifest) }]);

		expect(await readArchiveManifestJson(archive)).toBeNull();
	});
});
