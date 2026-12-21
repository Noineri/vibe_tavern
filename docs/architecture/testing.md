# Testing

> Companion to [CONTRIBUTING.md → Running the gates](../../CONTRIBUTING.md#running-the-gates) and [Backend Architecture](./backend.md).

Vibe Tavern uses **`bun:test`**, Bun's built-in test runner. There is no Jest, Vitest, or separate test config — `bun test` is the whole story. This document covers where tests live, the patterns that recur across the suite, and the three mechanism-level gotchas that have historically shipped silent cross-file failures.

---

## Commands

```bash
bun run test           # all workspaces (scripts + packages + api + web)
bun run test web       # just the web suite
bun test <path>        # one file or directory (packages/services/scripts)
cd apps/web && bun run test apps/web/src/lib/avatar.test.ts   # one web file (path is repo-root-relative), via the web orchestrator
bun test -t "name"     # filter by test name
bun run check          # typecheck + test + i18n:check (the full local gate)
```

The web suite is orchestrated by [`scripts/test-web.ts`](../../scripts/test-web.ts): it discovers `apps/web/src/**/*.test.{ts,tsx}` plus `apps/web/test/*.test.{ts,tsx}` (336 files as of this writing), pins the `apps/web/test/harness.smoke.test.tsx` canary last, and hands them to a single `bun test --parallel=8` run. `--parallel` implies `--isolate`, so every file still gets a fresh global **and** a fresh module registry — the property the suite depends on — without paying for one process per file (18.4s -> 13.8s for 217 files). The orchestrator adds the one guard `bun test` does not: a file that registers zero tests exits 0 on its own, so the run is cross-checked against the JUnit report and any file with no test case fails the suite.

`--randomize` (optionally `--seed <n>`) shuffles test order for the run, replacing the old `--reverse` flag: per-file isolation makes in-process file-order dependence structurally impossible, and a seed makes a shuffled failure replayable.

### Opt-in gentle profile

`bun run test:gentle` runs the same suite selection, assertions, timeouts, quarantine verdicts and JUnit/zero-test checks with one suite at a time and one isolated web worker (`--parallel=1`, not a shared module registry).
`bun run test:gentle web` selects only web; the web orchestrator also accepts `--gentle` directly.
The ordinary `bun run test` command and CI defaults remain unchanged: the root pool is still CPU-derived and web still uses eight workers unless the profile is explicitly selected.
`VIBE_TAVERN_TEST_PROFILE=gentle` is the equivalent explicit environment opt-in for gate integrations; unset/empty/`normal` retains normal behavior and an invalid value fails before dispatch.
Resource policy and the priority launcher live only in `scripts/test-profile.ts`; pure command-building APIs default to normal rather than reading ambient environment.
When using the optional Pi `vt_gates_quick` / `vt_gates_full` integration, explicitly pass `gentle: true` to run every gate workload through that launcher; reload Pi after updating its extension so the new parameter is actually available.
The launcher lowers its own CPU priority before starting the workload, whose children inherit the lower nice level / Windows priority class; it never raises an already lower priority or changes the caller's priority.
A priority-setting failure aborts before the workload rather than silently running it at normal priority, and `--no-orphans` remains in the launch chain.
This is a concurrency/CPU-priority trade-off, not a hard RAM, I/O or total-process sandbox: individual tests may intentionally spawn children, and unrelated applications and language servers remain outside its control.
The profile does not prove that a previous browser hang was an out-of-memory event or guarantee host responsiveness under arbitrary background load.

`bun run test` invokes the runner as `bun --no-orphans scripts/test.ts`. The runner fans out to four suite subprocesses, and `web`'s orchestrator forks eight more, none of which see a signal aimed at the runner: killing it with SIGTERM/SIGKILL (IDE stop button, `kill`, a crashed shell) left **16** live processes behind — the parallel workers, `scripts/test-web.ts`, and whatever a test had spawned, including a `bun add -g` pointed at a hanging registry. With the flag the same kill leaves none. Real Ctrl+C in a terminal was never the problem: the tty sends SIGINT to the whole foreground process group, which already takes the tree down. The flag is not a substitute for signal handlers — it makes bun exit when its *parent* dies and kill its live descendants on the way out, so re-parented grandchildren (a browser launched through `xdg-open`, whose opener already exited) are deliberately out of scope.

CI runs three blocking root jobs — `typecheck`, `test-linux` and `test-windows` (`.github/workflows/ci.yml`; no job carries `continue-on-error`). The local `bun run check` is still the wider gate, because it adds `i18n:types`/`i18n:check` on top. See [CONTRIBUTING.md → Running the gates](../../CONTRIBUTING.md#running-the-gates) for the typecheck caveat (always `bun run typecheck` from the repo root; bare `tsc` from `apps/web/` emits ~80 false errors).

---

## Where tests live

| Location | Convention | Typechecked? |
|----------|-----------|--------------|
| `<package>/test/<module>.test.ts` | Backend & package tests (`packages/*/test/`, `services/api/test/`) | ✅ |
| `apps/web/src/**/<module>.test.ts(x)` | **Colocated** next to the source under test | ✅ |
| `apps/web/test/**` | Non-colocated web tests (suites + seam infrastructure) | ✅ |

Every test file is compiled by `tsc` as part of `bun run typecheck` — since 2026-11-09 via the test-typecheck ratchet gate, [`scripts/test-type-gate.ts`](../../scripts/test-type-gate.ts). Before that gate, only the workspaces whose main tsconfig happened to include their test tree (`packages/api-contracts`, the colocated `apps/web/src` tests, top-level `scripts/*.ts`) were checked; `packages/*/test/`, `services/api/test/` and `apps/web/test/` ran forever unchecked, because `bun test` transpiles without typechecking. The gate runs one `tsc --noEmit` program per workspace over a `<workspace>/tsconfig.test.json` (each extends the workspace's own config, so apps/web keeps DOM and the server keeps its no-DOM lib pin), and diffs the errors against `scripts/test-type-baseline.json` — a ratchet: a NEW error fails the build naming every offender; existing debt shrinks through `bun scripts/test-type-gate.ts --update-baseline`, whose diff must only ever shrink. Keys are `file:code:message` — deliberately not line-addressed, so moving code never churns the baseline (the cast-gate's line-addressed keys cost a manual shift-pairing audit on every refactor). A test file no known tsconfig include covers is a hard failure — the hole cannot silently reopen.

Dead keys prune too: when an upstream fix removes a diagnostic, its baseline entry lingers and the gate's clean run carries a standing advisory (`N baseline error(s) no longer present`) until the same `--update-baseline` prunes them (2026-11-12: 852 → 805). The prune diff is the proof: keys are shift-immune, so it must be exactly N deletions and zero insertions — an insertion means churn or a live type change, stop and read it before committing.

The suite spans every workspace; the bulk lives in `services/api/test/`, `packages/db/test/`, and colocated under `apps/web/src/`. File counts drift constantly — count them (`rg --files -g '*.test.ts*' | wc -l`) rather than trusting any number written here.

---

## Mocking

Three primitives from `bun:test`, each with a different blast radius.

### `mock()` — function spies

```ts
import { mock, describe, it, expect } from "bun:test";

const onSave = mock();
// ... exercise code that calls onSave ...
expect(onSave).toHaveBeenCalledTimes(1);
```

File-scoped. Safe to use freely.

### `globalThis.fetch = mock(...)` — network stubs

For tests that exercise code calling `fetch`. Assign in `beforeEach`, restore in `afterEach`. The override is process-global while it's in place, so always restore it — a stale `fetch` mock leaks into later files in the same `bun test` run.

### `mock.module()` — whole-module replacement (⚠️ process-global)

**This is the dangerous one.** A mock registered with `mock.module(specifier, factory)` persists for the **entire process** across every test file that shares it, not just the file that registered it. If the factory returns only a few exports, every *other* export of that module becomes `undefined` for all subsequent files — a silent cross-file leak.

Blast radius differs by suite: the web orchestrator ([`scripts/test-web.ts`](../../scripts/test-web.ts)) runs under `--isolate`, which gives every file its own global and module registry, so a web leak is contained to the file that registered it. The packages/services/scripts suites share one process per `bun test` invocation, so there the leak crosses files and the safe pattern below is mandatory.

The safe pattern: import the real module **before** registering the mock to capture genuine references, then in the factory spread `...real` first and override only the specific function(s):

```ts
import { mock } from "bun:test";

// Import the real module FIRST — `real` holds the genuine function references.
const real = await import("../src/infrastructure/ai/vision-gate.js");

await mock.module("../src/infrastructure/ai/vision-gate.js", () => ({
  ...real,                          // ← every other export passes through unchanged
  describeAttachments: async (attachments) => {
    /* the one function we want to stub */
  },
}));
```

The canonical example is [`services/api/test/gallery-describe.test.ts`](../../services/api/test/gallery-describe.test.ts), which overrides two functions of `vision-gate.js` but spreads the real module so `vision-gate.test.ts` (a different file that exercises the un-mocked `resolveMultimodalContent` directly) still works. **Diagnose suspected leaks by binary-searching test-file pairs** (`bun test A.test.ts B.test.ts`) — if B passes alone but fails after A, A's `mock.module` is shadowing an export B needs.

### Fake timers — `jest.*` compat from `bun:test`

`jest.useFakeTimers()` and `jest.advanceTimersByTime()` (imported from `bun:test`) work and are the sanctioned way to control `setTimeout`/`setInterval` in tests. **`jest.setSystemTime()` also works** on the pinned Bun build — verified on 1.4.2: under `useFakeTimers()` it moves `Date.now()` to the given date, and `useRealTimers()` restores the real clock. (An earlier note here claimed it was inert; that was wrong.)

That does not make it the default for time-dependent code. The injected `StoreClock` in [`packages/db`](../../packages/db) is a product-level port, not a test workaround — several stores need a clock that *increments* per call so consecutive rows get distinct timestamps, which a frozen system time cannot give. Keep using the injected clock there; reach for `setSystemTime()` only where the code under test reads the ambient `Date` and there is nothing to inject.

---

## Cross-platform: the suite runs on Windows too

CI runs on both `ubuntu-latest` (`test-linux`) and `windows-latest` (`test-windows`), and **both are blocking**. Development happens almost entirely on Linux, so `test-windows` is where portability mistakes surface — every red `test-windows` to date has been a test written against Linux semantics rather than a product bug. The job stays blocking anyway: the code it covers (self-updater, installer, archive extraction, path handling) is precisely where Windows behaves differently, and that is also where most users are.

Linux runs everything. Windows runs everything with platform-sensitive behaviour to pin, which is not the same list — a Windows runner costs 2–4× per syscall (process creation and file creation above all), so coverage that is identical on both platforms is paid for once, on Linux. What Windows skips is declared in the test code, never in the workflow, so a `bun run test` on a Windows dev box behaves like CI:

| Skipped on Windows | Declared at | Why |
|---|---|---|
| the whole `web` suite | `skipOnWindows` in [`scripts/test.ts`](../../scripts/test.ts) | All but two of its 336 files are React components and stores; exactly two touch `node:fs`/`node:path`/`process.platform`. ~83s for no platform coverage. `bun run test web` still runs it there. |
| `scripts/cli-args.test.ts` | `test.skipIf(process.platform === "win32")` | Nine cases that each spawn a full `bun` to pin argv parsing — pure Bun/Node semantics. |
| `scripts/bump-version.test.ts` | `describe.skipIf(process.platform === "win32")` | Builds a disposable workspace and two git repos per case; the release script it covers only ever runs on the Linux release job. |

**Never conclude anything from a single Windows CI run.** Two runs of identical test code on this branch, minutes apart, reported `api` at 115.5s and 68.5s and `db` at 103.4s and 62.7s — the slow one drew an `eastus` runner, the fast one `northcentralus`. The `bun install` step ranges 43–101s across runs with no code change at all. Any Windows timing claim needs several samples and a stated range, or it is measuring which machine GitHub happened to hand out.

Adding to that list is a judgement call with one rule: **do not leave a test green on Windows when its named behaviour is not being exercised there.** Skip the whole thing and say why, or keep it running on both. A test that silently no-ops is worse than a skip.

Suites run several at a time (`suiteConcurrency()` in [`scripts/test.ts`](../../scripts/test.ts): half the cores, floored at 2, capped at 4), so any suite may be competing with `web`'s own 8-way subprocess pool for the box. That is why every `bun test` invocation carries `--timeout 45000` (`TEST_TIMEOUT_MS` in [`scripts/test.ts`](../../scripts/test.ts)) on every platform — bun's 5s default is a product-sized budget, and a test doing a normal amount of SQLite + filesystem work can lose seconds to contention alone. **Do not treat that headroom as a licence for slow tests**; it is a floor for a loaded runner, not a budget.

Six rules, each one a real failure that has already cost a red build:

**Never spell a path as a literal in an assertion.** `resolveEntryPath("/tmp/x", "web/a.js")` returns `/tmp/x/web/a.js` on Linux and `D:\tmp\x\web\a.js` on Windows — both correct. Build the expectation the same way the code does, with `join()`/`resolve()`, so the pin is the *nesting* an entry maps to rather than the separator character.

**Never inject a failure with POSIX mode bits.** `chmod(dir, 0o555)` is the obvious way to make a rename or an unlink fail on Linux; on Windows the read-only attribute does not block either, so the injection silently does nothing, the operation succeeds, and a test expecting `rejects.toThrow()` goes red. This failure mode is dangerous because it **fails open** — an assertion that passes under a Windows-inert injection is telling you the injection did nothing, not that the code handled the failure.

**Never assert on an RSS or an mtime delta.** Windows reports the process working set, which includes file-cache pages: a correctly-streaming 128 MB download measured +302 MB there against +17 MB on Linux. NTFS likewise bumps mtime even for a read-only SQLite open. Pin the property you actually care about instead — the schema is unchanged, the digest matches, the file on disk is the right size. "Streams instead of buffering" is such a property too, and it is observable without a byte counter: in [`updater-download.test.ts`](../../services/api/test/updater-download.test.ts) the fixture `stat`s the destination file at the moment it is about to produce the last chunk of the body, and the test asserts most of the payload is already committed. A streaming downloader reports 86–95 % there; the buffer-everything shape reports 0, because the file does not exist until the response has ended.

**Never assert that something happened within a wall-clock deadline.** The Windows runner stalls for seconds at a time, and whichever test is holding a stopwatch when that happens goes red. The stalls are indiscriminate — over two weeks they took out an asset-store delete, a dice-script resolver, a `bump-version` argument parse, a DOM expand and a SOCKS5 first-chunk deadline, all at 5–22 s for work that takes milliseconds. Widening the deadline only moves the threshold; the stopwatch is the defect. Pin the *ordering* instead, by having the fixture record what it did and asserting on that:

```ts
let secondChunkSent = false;
// ...fixture: secondChunkSent = true, immediately before writing chunk two.

const first = await iterator.next();
expect(first.value.length).toBeGreaterThan(0);
// The client had chunk one before the server produced chunk two — which is
// what "streamed, not buffered" means, at any speed.
expect(secondChunkSent).toBe(false);
```

A deadline is acceptable only as a *hang* guard, where the budget is orders of magnitude above the real cost and exceeding it means "never" rather than "slowly".

**Never shell out to a tool that is not on every runner.** `zip` is not installed on `windows-latest` (`tar` is). Prefer an in-process library; if the point of the test is specifically to consume a *foreign* artifact, branch to the platform's native tool — `Compress-Archive` on Windows — rather than dropping the case.

**Always close every `Database` handle before the temp dir is removed.** Windows locks an open SQLite file, so `rm(root, { recursive: true, force: true })` in `afterEach` fails with `EBUSY`, the directory survives, and later tests in the file inherit it until something as unrelated as `VACUUM INTO` reports "unable to open database". POSIX unlinks a file with open handles happily, so this leak is invisible on Linux and silently fatal on Windows. If a fixture must keep a connection open *during* the test — snapshotting a live uncheckpointed WAL database, say — collect the handles and close them in `afterEach`:

```ts
const openDatabases: Database[] = [];
afterEach(async () => {
	for (const db of openDatabases.splice(0)) db.close();
	await rm(root, { recursive: true, force: true });
});
```

The same applies to any OS handle a test holds — file descriptors, servers, watchers. On Windows the cleanup step is where the leak surfaces, usually blamed on whichever test ran next.

Closing the handles is necessary but not sufficient: a scanner or the search indexer can hold a file the test just wrote, and SQLite reports that as `SQLITE_CANTOPEN`. That one is not a test bug and cannot be fixed in the test — `snapshotDatabase` retries it with a growing delay before giving up. Product code that opens a file moments after creating it should expect the same treatment on Windows.

On Windows `Bun.write` resolves before its own handle is gone, so a test that REPLACES a file it has just written can fail with `EPERM` — the shared atomic write `writeFileAtomic` (`packages/db/src/file-store.ts`) absorbs it with its bounded-retry rename.

Match that condition on the error's `code`, never on its wording. `SQLITE_CANTOPEN` arrives under at least two messages — `unable to open database file` from `sqlite3_open`, and `unable to open database: <path>` from the `ATTACH` that `VACUUM INTO` performs on its *destination*. A retry predicate written against the first spelling alone silently does nothing about the second, which is how the pre-update snapshot went on failing on Windows CI after it was supposedly fixed.

### Gating: use the smallest scope that stays honest

When behaviour genuinely has no Windows counterpart, skip explicitly and say why:

```ts
const IS_WINDOWS = process.platform === "win32";

// setuid is a POSIX-only escalation vector — there is no Windows bit to strip.
it.skipIf(IS_WINDOWS)("strips setuid/setgid bits rather than honoring them", async () => { … });
```

When only one *assertion* is unportable, keep the test running on both platforms and guard that line — the portable half still has value:

```ts
expect(await read("vibe-tavern")).toBe("#!/bin/sh\necho hi\n");   // runs everywhere
if (!IS_WINDOWS) {
	expect(((await stat(bin)).mode & 0o777).toString(8)).toBe("755");   // POSIX-only
}
```

Never leave a test green on Windows when the behaviour in its name is not being exercised there. A vacuous pass is worse than a skip: it reports coverage that does not exist.

**Known gap:** `performSwap`'s rollback path and `cleanupOldInstall`'s locked-generation sweep have no Windows coverage — their failure injection is mode-bit based and inert there, so those cases are skipped. Closing this needs a real injection seam in the updater rather than another filesystem trick.

---

## DOM tests (React components)

Component tests use **`@testing-library/react`** + **happy-dom**. The one rule that matters: **the DOM environment is scoped per file, never a global preload.**

### `useDomEnv()` — the scoped helper

Call [`useDomEnv()`](../../apps/web/test/dom-env.ts) once at the top of any `describe` that renders React:

```tsx
import { useDomEnv } from "../../../../test/dom-env.js";

describe("VibeMdView", () => {
  useDomEnv();   // registers happy-dom for THIS file only, extends expect with jest-dom, cleans up after each test

  it("renders the scenario", () => {
    const { getByText } = render(<Harness draft={makeDraft()} />);
    expect(getByText(/scenario/i)).toBeInTheDocument();
  });
});
```

**Why scoped, not a `bunfig.toml` preload:** the repo has DOM-averse tests (`avatar.test.ts`, `gateway-client`, …) that rely on `typeof window === "undefined"` so e.g. `getGatewayBaseUrl()` returns its SSR fallback. A global preload that registers happy-dom permanently injects a `window` into *every* file and breaks those. `useDomEnv()` registers at module load and **never** unregisters — `GlobalRegistrator.unregister()` closes the window React was evaluated against, after which updates stop flushing for every later DOM file in the process. What keeps pure-logic files windowless is therefore the file scope plus `--isolate`, not a teardown: a file that does not import `dom-env.js` never registers anything, and `--isolate` stops another file's window from reaching it. See the header comment in [`dom-env.ts`](../../apps/web/test/dom-env.ts). **Never add a `[test] preload = …` happy-dom line to `bunfig.toml`.**

### Import `@testing-library/*` dynamically, after `useDomEnv()`

```tsx
import { useDomEnv } from "../../test/dom-env.js";

useDomEnv();
const { render, screen } = await import("@testing-library/react");   // ✓ after registration
```

```tsx
import { render, screen } from "@testing-library/react";   // ✗ poisons `screen` for the whole process
import { useDomEnv } from "../../test/dom-env.js";
```

`@testing-library/dom` binds its `screen` export to `document.body` while its own module evaluates. Evaluate it before happy-dom is registered and every `screen` query becomes a throwing stub — permanently, for the rest of the process, no matter what registers a `window` afterwards.

Moving the static import *below* `dom-env.js`'s does **not** fix it, and the reason is not what an earlier version of this note claimed. Bun evaluates a module's **CommonJS** dependencies ahead of its ESM ones, out of source order — reproduced on 1.4.2 with a three-import probe: the relative CJS file evaluated first, then the top-level-await ESM module declared *above* it, then a bare ESM package. Specifier kind (bare vs relative) has nothing to do with it; module format does. `@testing-library/dom` — where `screen` is defined, and which `@testing-library/react` re-exports it from — ships a CJS `dist/index.js`, so a static import of either evaluates before *any* ESM module body in the file, `dom-env.ts`'s registration included. `await import(...)` placed after the `useDomEnv()` call is the only ordering that actually holds.

This is not theoretical. `@testing-library/jest-dom` 6.10 began importing `@testing-library/dom`, which turned a previously inert `import * as matchers` at the top of [`dom-env.ts`](../../apps/web/test/dom-env.ts) into a poisoned `screen` in every DOM test file at once — a suite-wide outage that presents as 100+ unrelated assertion failures. The `"the global \`screen\` is bound to a live document"` case in [`harness.smoke.test.tsx`](../../apps/web/test/harness.smoke.test.tsx) pins it; that file is appended to every full run.

Queries destructured from `render()` are bound to the rendered container at call time, so they are immune to this and remain a fine default.

### The DOM environment has no network

`useDomEnv()` replaces `fetch` with one that records the attempt and rejects; happy-dom's own `fetch` opens real sockets. This is not hypothetical tidiness: `message-ai-editor-controls.test.tsx` fired `GET /api/tts/profiles/all`, `/api/tts/links` and `/api/regex/resolve-active` at `127.0.0.1:8787` on every test — measured with a recorder bound to that port, 13 requests per run — and the only symptom was a swallowed `ECONNREFUSED`, because each caller degrades quietly on failure. On a machine where the app is running, a unit test talks to the live server and its real database.

Rejecting is enough to take the socket away, but not enough to make a leak visible, since the callers catch it. A file that must not touch the network at all asks for the strict form:

```tsx
useDomEnv({ failOnNetwork: true });   // any recorded attempt fails the test that made it
```

Nineteen of the 336 web files still mount a tree that fires an unmocked request — 34 distinct endpoints (`/api/lorebooks/all`, `/api/personas`, `/api/coauthor/skills`, …). They are safe (no socket) but not strict. When you mock the last fetching module a file needs, add `failOnNetwork` so the mock cannot go missing quietly. Mock with the safe `mock.module` pattern (spread the real module, override the one function) or assign `globalThis.fetch` for the test.

---

## Test databases

Build every test database through `createDb` or the helpers that wrap it (`createStoreContainer`, `createRuntimeStore`, the per-file `setup()`/`makeApp()` factories).
Never open a raw `bun:sqlite` handle and replay the migrations yourself.

**Fresh databases are cheap in tests.**
A real `createDb` replays all drizzle migrations (122 as of 2026-10), which costs ~260 ms per call; with a fresh database per test that was almost the whole `db` suite and most of the `api` suite (measured in TS-1: full run 452–532 s before, ~87 s after).
Both suites' preloads (`packages/db/test/store-cleanup.ts`, `services/api/test/store-cleanup.ts`) call `enableTestDbTemplate()` ([`packages/db/src/db-template.ts`](../../packages/db/src/db-template.ts)).
With it on, the first eligible `createDb` in the process runs the real migrations into memory and keeps the result as a template; every later eligible call gets a byte copy in under a millisecond, with the same pragmas a real database gets (`journal_mode = WAL`, `busy_timeout`, `foreign_keys = ON`).
The template is rebuilt from the current migrations on every run, so a new migration is picked up immediately — there is no snapshot to regenerate.
Production never calls the switch; without it `createDb` takes the full migration path.

So prefer a fresh database per test over sharing one across tests: isolation costs almost nothing now.

**Which calls use the template.**
A call is served from the template when it passes no `migrationsFolderOverride`, no `{ realMigrations: true }`, and the target is `":memory:"` or a file that does not exist yet.
Everything else runs the real migration path unchanged:

- a migrations-folder override (`createDb(path, folder)`) — the usual shape of a migration test;
- a database file that already exists — the shape of an upgrade test (seed a legacy file, then open it);
- the explicit opt-out `createDb(path, undefined, { realMigrations: true })` — for a test whose subject is the migration replay itself on a brand-new database (journal stamping, healing, repair passes, boot data passes).

If you write a test that checks what migrations do, make sure it is on one of those three paths; otherwise it is testing the template, not the migrations.
The canary [`packages/db/test/db-template.test.ts`](../../packages/db/test/db-template.test.ts) pins that a template copy is identical to a fresh migration (schema, `__drizzle_migrations`, pragmas, foreign-key enforcement) and that the three real paths stay real.

**A `:memory:` database still owns a filesystem root.**
`createStoreContainer(":memory:", dataRoot)` keeps SQLite in memory, but the container also owns a *content* filesystem root — personas, assets, attachments.
`createRuntimeStore(dataRoot)` instead takes a data directory, not a DB path: it opens a file-backed `vibe-tavern.db` there unless `VIBE_TAVERN_DB_PATH` selects another file path.
Both fixture forms still require an explicit unique content root.
Without an explicit `dataDir`, `createStoreContainer` resolves its content root from the CWD (`join(process.cwd(), "data")`), so a fixture running from an ordinary workspace CWD scans and materializes into the shared `data/` tree there: it silently pays for every file ever accumulated under that root and adds its own writes to it (measured 2026-11-17, TEST_SUITE_SPEED_REPORT TS-4–TS-6: one such fixture cost 18.1 s against a 67 000-file tree, and 22 fixture sites across the api suite were growing it on every run).
Omitting `createRuntimeStore`'s `dataDir` instead uses the runtime root/environment configuration, including `VIBE_TAVERN_DATA_DIR`.
The `bun run test:file` wrapper redirects TEMP into a private swept root; it does **not** override either content-root default — pass each fixture's unique `dataDir` explicitly.
Both wrappers' removal of their own root retries by hand and bounded (`scripts/remove-with-retry.ts` — Bun's `rm` ignores `maxRetries`/`retryDelay`), and when the deadline passes it never throws: one line names the folder that stayed, the run's report and exit code stay those of the tests, and every `vibe-tavern-test-run-*` / `vibe-tavern-spot-*` root under the temp base older than a day is swept away by whichever wrapper runs next (`scripts/test-temp-cleanup.ts`, the one derivation both call).
The adopted pattern is one unique root per fixture, named for the file and left to the preload lifecycle for cleanup:

```ts
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataRoot = await mkdtemp(join(tmpdir(), "vt-<file-or-suite-prefix>-"));
const stores = await createStoreContainer(":memory:", dataRoot);
```

Both preloads' `closeAllDbs({ sweepSince })` sweeps `vt-`-prefixed tmpdir roots after closing the databases, so the prefix and the DB-closed-before-removal ordering are part of the contract — keep the `vt-` prefix and let the preload own cleanup instead of adding a second competing per-file teardown.
When a fixture built this way is slow, repair it by giving it its own root — never by deleting its filesystem-owning construction: the real stores, real SQLite and real adapter/route paths the container carries are the coverage (the TS-4–TS-6 repairs each kept a root-isolation test pinning that two fixtures resolve distinct roots and that a marker written through one is invisible to the other and to the workspace tree — see [`services/api/test/experience-copilot-wire-attachments.test.ts`](../../services/api/test/experience-copilot-wire-attachments.test.ts) for the factory shape).
The isolation test is the assertion that survives in CI; the timing improvement is diagnostic evidence and is never something a test asserts.

**Keep per-test setup cheap in general.**
The `api` and `db` suites run their files one after another in a single process, and the full suite is the gate for every change, so a slow `beforeEach` is paid by every contributor on every run.
Heavy per-test work — builds, image encoding, large filesystem trees, a real migration replay — belongs in `beforeAll` or behind a cheaper seam, as long as no mutable state leaks between tests.

**A byte comparison of a store file reads a settled file.**
A drizzle client's `close()` is deferred: its cached statements keep the SQLite handle open until a garbage-collection cycle finalizes them, and that deferred close is what checkpoints the WAL into the main file — at a moment the test does not choose.
A test that compares a store's database file before and after an operation runs `PRAGMA wal_checkpoint(TRUNCATE)` through a raw connection first, so the comparison reads a settled file and never races the collector (2026-12-21: a full-suite run saw the checkpoint land between the two reads of the merge rollback test in `services/api/test/backup-merge-apply.test.ts`; `BUN_JSC_forceRAMSize=48` reproduces it every time).

---

## Fake generation providers: seed the model cache, guard discovery

A test can fake a provider endpoint (`https://rp-provider.invalid/v1`, say) and still exercise the real send/regenerate paths — but every such generation resolves *reply media*, and that resolution reads the provider's cached models (`resolveCachedModels` behind `chat-adapter`'s `resolveReplyMediaAssets`).
With an empty cache it attempts a real `GET <endpoint>/models` per generation, and the resolver **catches the failure** — the test stays green while the suite pays a network attempt every time (measured 2026-11-17, TEST_SUITE_SPEED_REPORT TS-7: two director fixtures carried ~77 s of swallowed DNS waits; after the fix 48.5 s → 2.6 s and 33.2 s → 2.2 s).

Two rules close it:

1. **Seed the cache with the fixture's *effective* model, capabilities included.**

   ```ts
   await stores.providers.saveCachedModels(providerRow.id, [
     { modelSlug: "test-model", modelName: "Test model", contextLength: null, capabilities: { vision: false } },
   ]);
   ```

   A slug-only entry is not enough: the fast path checks the *effective default model's* capabilities, so seed every slug a scenario will actually resolve — the profile default **and** any model override the fixture sets (an override can beat the base default). `capabilities: { vision: false }` states the text-only fixture contract explicitly. Seed between `providers.create` and `activateProviderProfile` (the TS-3 convention; see [`chat-generation-background-routes.test.ts`](../../services/api/test/chat-generation-background-routes.test.ts)).

2. **Register [`guardModelDiscovery(hostname)`](../../services/api/test/model-discovery-guard.ts) so the zero is asserted, not assumed.**
   Call it once at file scope with the fake endpoint's hostname; it records and rejects `/models` attempts, asserts zero attempts after every case, and restores `fetch` between cases and after the file.
   The assertion is the point: a failing or throwing `fetch` alone proves nothing, because the application catches the refresh error — a caught fetch error is not a no-network assertion. The guard's recorded-attempt pin is what turns accidental discovery into a red test instead of a slow one, and it is the form that holds in CI; the timing drop is diagnostic evidence only.

---

## Test factories

Factories are **inline per file** — there are no shared fixtures. Each test file defines its own small builders next to the tests that use them:

```ts
// common shapes: baseContext(), makeDeps(), ctx()
function baseContext(overrides: Partial<PromptAssemblyContext> = {}): PromptAssemblyContext {
  return {
    identity: { chatId: "chat_1" },
    character: { id: "char_1", name: "Aria", /* …defaults… */ },
    chat: { recentMessages: [] },
    /* … */
    ...overrides,
  };
}
```

This looks repetitive across files, but it's deliberate: shared fixtures couple every test to one builder, so a change to the shared shape breaks unrelated suites silently. A per-file `baseContext()` only changes when *that file's* needs change. Copy the closest existing factory and adapt — don't extract a shared one.

---

## What there is no framework for

- **E2E / browser automation:** there is currently no committed end-to-end test harness. For live frontend verification, run the dev server ([`bun run dev`](../../CONTRIBUTING.md#first-run) or the [split HMR setup](../../CONTRIBUTING.md#frontend-development-with-hot-module-replacement-hmr)) and test manually at desktop and mobile widths. The layout-sensitive areas (i18n text length, theme gradients, bottom-pinned message lists) are documented with the manual checks that cover them — see the checklists in [adding-a-language](../guides/adding-a-language.md#checklist) and [adding-a-theme](../guides/adding-a-theme.md#checklist).
- **Snapshot tests:** none. Behavioral assertions (`expect(...).toBe(...)`, `.toEqual(...)`, `.toBeInTheDocument()`) are preferred — they describe *what* the code does, not *what the source looked like* last Tuesday.
- **Coverage thresholds:** none configured. Coverage is uneven by design in some areas; the [tests-before-changes](../../CONTRIBUTING.md#tests-before-changes) practice (write a characterization test first) is the safeguard where coverage is thin.
