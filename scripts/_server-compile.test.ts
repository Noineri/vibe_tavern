import { expect, test } from "bun:test";
import {
	SERVER_COMPILE_CLI_FLAGS,
	serverCompileBuildOptions,
	serverCompileTrimOptions,
} from "./_server-compile.js";

test("every shipped server binary compiles with AOT bytecode as ESM", () => {
	// Bytecode is what makes a compiled server start fast (measured on the
	// real standalone entry: 147ms median cold start without it, 46ms with).
	// ESM is not optional next to it: with Bun's default CJS output, bytecode
	// rejects top-level await ("await" can only be used inside an "async"
	// function), so one TLA anywhere in the dependency graph would break every
	// channel that compiles. The same entry with format "esm" compiles and
	// runs. Both facts pinned by probe on Bun 1.4.2.
	expect(serverCompileBuildOptions).toMatchObject({
		target: "bun",
		minify: true,
		bytecode: true,
		format: "esm",
	});
	expect(SERVER_COMPILE_CLI_FLAGS).toContain("--bytecode");
	expect(SERVER_COMPILE_CLI_FLAGS).toContain("--format=esm");
});

test("every shipped server binary is compiled with --trim", () => {
	// --trim (Bun 1.5, experimental) strips the APIs the compiled program
	// never calls: measured on the real windows-dist entry, 207095808 ->
	// 138639872 bytes (-33.06%, 2026-12-31). A removed feature
	// keeps its names and fails loudly (ERR_FEATURE_REMOVED / exit code 70),
	// so a wrongly removed API shows up as a startup failure, not a silent
	// break — the trimmed exe's smoke start check (health + index served on a
	// fresh data dir) is what vouches for the flag staying. In the Bun.build
	// API trim is a compile-level option, hence its own const the two API
	// channels spread into `compile`.
	expect(SERVER_COMPILE_CLI_FLAGS).toContain("--trim");
	expect(serverCompileTrimOptions).toEqual({ trim: true });
});

test("trim keeps locale data — the app serves ru and zh-cn", () => {
	// --trim-locales / compile.trim.locales would strip ICU data for every
	// locale not named, breaking Intl formatting for the served ru and zh-cn
	// UI. Plain --trim never touches locale data; the locales variants must
	// stay out of both shapes.
	expect(SERVER_COMPILE_CLI_FLAGS).not.toContain("--trim-locales");
	expect("locales" in serverCompileTrimOptions).toBe(false);
});

test("keeps the default bytecode depth instead of truncating it", () => {
	// Measured on the real standalone entry (30 runs each): default depth
	// starts in 46ms median, depth 1 in 71ms, depth 0 in 91ms, no bytecode in
	// 147ms — the truncated depths hand back half the startup win to shave a
	// third of the bytecode size. Startup is user-visible on every launch;
	// binary size is downloaded once.
	expect(SERVER_COMPILE_CLI_FLAGS).not.toContain("--bytecode-depth");
	expect("bytecodeDepth" in serverCompileBuildOptions).toBe(false);
});
