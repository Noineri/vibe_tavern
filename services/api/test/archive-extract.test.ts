/**
// hygiene:allow-abs-path-inputs — absolute paths are zip-slip ATTACK inputs passed to the resolver, never loaded
 * Round-trip and hostile-archive coverage for in-process extraction.
 *
 * Fixtures are built in the test rather than committed: the tar fixtures come
 * from `tar-stream`'s packer and the system `tar` (so we prove we can read what
 * the release workflow actually produces, not just what we ourselves wrote),
 * and the zip fixtures from `fflate`'s `zipSync`.
 */

import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { zipSync } from "fflate";
import { pack } from "tar-stream";
import { ArchiveExtractError, extractArchive, resolveEntryPath } from "../src/server/archive-extract.js";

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
