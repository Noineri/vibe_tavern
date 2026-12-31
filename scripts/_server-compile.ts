/**
 * Single source of truth for how every shipped server binary is compiled.
 *
 * Four release channels compile the same standalone entrypoint — the local
 * standalone build, the Windows/Linux distributions, and the Android native
 * server — and they must agree on the compile options. Two of them go through
 * the Bun.build API, two through the CLI, so the shared settings exist in both
 * shapes; nothing channel-specific lives here.
 *
 * `bytecode` precompiles the bundle to AOT bytecode: measured on the real
 * entrypoint (Bun 1.4.2, 30 runs), the binary starts in 46ms median instead of
 * 147ms. `format: "esm"` is load-bearing next to it: with the default CJS
 * output, bytecode rejects top-level await, so one TLA anywhere in the
 * dependency graph would fail the whole build. Bytecode depth is left at the
 * default — measured, depth 0/1 give back half the startup win (91ms/71ms) to
 * save only a third of the bytecode size.
 *
 * `trim` strips the Bun and Node.js APIs the compiled program never calls
 * from the executable (Bun 1.5, experimental; `--trim` / `compile.trim`).
 * A removed feature keeps its names, so a late call to it fails loudly
 * (`ERR_FEATURE_REMOVED`, or exit code 70) rather than silently. Without
 * `aot` the trimmer only removes the command-line tools, which a server
 * executable never serves. The known risk channel is a Bun API reached
 * through a computed name the trimmer cannot see — the trimmed exe's smoke
 * start check (it must boot, listen and serve health + index) is what
 * vouches for the flag at every build. Locale data is NOT trimmed
 * (`--trim-locales` / `compile.trim.locales` stay out): the app serves ru
 * and zh-cn, and stripping ICU data would break their Intl formatting.
 */

/** Options object spread into `Bun.build()` (standalone, windows-dist). */
export const serverCompileBuildOptions = {
	target: "bun",
	minify: true,
	bytecode: true,
	format: "esm",
} as const;

/**
 * Trim options spread INTO the `compile` object of the same two `Bun.build()`
 * channels (in the API, `trim` is a compile-level option, not a top-level
 * one). Kept as its own const so the two shapes — this and
 * SERVER_COMPILE_CLI_FLAGS — carry the trim decision from this ONE file.
 */
export const serverCompileTrimOptions = { trim: true } as const;

/** Equivalent CLI flags spliced into the `bun build --compile` argv
 *  (linux-dist, android-native). */
export const SERVER_COMPILE_CLI_FLAGS = ["--bytecode", "--format=esm", "--trim"] as const;
