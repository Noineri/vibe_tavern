/**
 * The Data section's component tests (BR-10), one per flow — the
 * about-settings-section.test.tsx harness (L1): real section/shell/store/
 * registry, fetch the only external boundary (restored per test and after
 * the file), assertions on resolved states, registry/store/viewport
 * restored. The i18n is uninitialized in tests, so `t()` answers the raw
 * KEY — the queries below assert keys (and the numbers rendered beside
 * them), never translated sentences.
 *
 * Flows pinned: the section's registration at its slot (between sound and
 * network); the usage bars rendering the report's facts (sizes, caches
 * hint); the create block's two checkboxes defaulting OFF (the owner's
 * decision) and the download carrying them; the restore flow — pick →
 * upload (start/chunk/complete) → preview (version, date, keys warning,
 * counts, conflict legend) → the mode control defaulting to merge → replace
 * + confirm → the non-dismissable restart notice (the leave guard refuses
 * the modal close); the RV-0 pins — a zero-conflict merge still sends the
 * keep-current default, the captured body validated against the REAL wire
 * schema, and a restore confirmed from another device carries the restart
 * warning in its confirm; the archives list's rows + delete confirm + the
 * automatic-backup toggle's PATCH; the trace cleanup's preview-then-confirm
 * with the usage refetch; the restart wait (the staged notice polls /health
 * by the loading placeholder's rules plus the RV-0b record distinction: a
 * network error, a plain 503 and a 200 with the unchanged record keep
 * waiting, a 200 with a changed record, a 503 carrying `recovery` and a 500
 * reload once, unmount stops) and the recorded outcome notice the section
 * shows after the reload. The RV-12 pins: the notice's counts and drift
 * sentences (which accounting parts render, and what the user reads for one
 * and several counts in EN and RU through the real bundled resources), the
 * preview's file-only root labels and the WAL sidecar's interface words, and
 * an already-staged refusal drawing its own sentence. The RV-16 pins: the
 * prior-install rows' size and reason lines (a protected row offers no
 * removal), the empty list's line, the cancel/confirm law (cancel sends
 * nothing, confirm sends once), a refused or failed removal keeping the row
 * with its sentence, and the refresh — the list re-read and the usage bars
 * refetched after a removal — with the confirm's EN and RU sentences.
 * The OF-5 pins: the section's OWN vanished-archive and busy-staging refusal
 * sentences (no way-back instruction — the recovery screen's ones tell the
 * user to press "Back", a button this surface does not have), a failed delete
 * re-reading the archive list, the trace-cleanup days field's descriptive
 * accessible name, and the cleanup confirm's delete waiting for the preview.
 * The OF-8 pins: the waiting delete's disabled LOOK in both waiting states —
 * while the preview loads and after a failed preview (the dimming rides the
 * shared confirm's primary constants; the look's full class string is pinned
 * in the shared modal's own test).
 * The OF-10 pins: the storage report is one collapsible block, collapsed by
 * default — the section opens with the report's header alone and no usage
 * request, the header row expands and collapses the report (which renders as
 * before), a reopening shows it collapsed again (the expanded state is not
 * remembered), and the re-reads after a cleanup, an archive change and a
 * removal still run while the report is expanded.
 * The OF-11 pin: the trace cleanup's two action rows share one form — the
 * action's button first, its parameter after it (the older-than action is
 * the row's button, no bare delete trails the unit word) — with the sibling
 * blocks' gap-2 spacing.
 * The OF-12 pins: the restore picker's accept filter follows the device — a
 * phone's system picker cannot map `.vtbackup` to a type it knows (the
 * owner's phone test of 2026-12-16 reached the downloaded backup only
 * through the photos-and-videos entry), so on a phone the input carries no
 * accept attribute and the picker opens unfiltered (the server's validator
 * still refuses a wrong file), while a desktop keeps the `.vtbackup,.zip`
 * filter.
 * The OF-13 round-3 pin: the share sentence's two numbers carry the
 * interface language's digit grouping — the EN/RU sentence test builds the
 * expected share sentences through the same formatter the display formats
 * with (`formatGroupedNumber`, for the same five-digit numbers), so a
 * bare-digits regression cannot pass and no separator is hand-written here.
 * The OF-13 round-4 pin (the supervisor's review of 7b1e8f980): the count
 * the display hands the translation stays a NUMBER — it alone chooses the
 * plural form; the grouped spelling travels in its own `{total}` variable.
 * The needles build from the locale files' OWN values (ending included), and
 * small-total records (21 in Russian, 1 in English) pin the form selection a
 * five-digit total cannot see.
 */

import { afterAll, afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from "bun:test";
import { useDomEnv } from "../../../../test/dom-env.js";

useDomEnv({ failOnNetwork: true });

const { render, fireEvent, waitFor, act } = await import("@testing-library/react");
// OF-12: the phone/desktop split — the flippable useIsMobile mock (the
// RecoveryRestoreDialog.test.tsx pattern; a DOM test cannot drive real
// viewports). Registered BEFORE the section import so the restore block's
// input resolves the mocked hook. The default false is what the real hook
// evaluates to in this environment (happy-dom: a desktop viewport, and its
// UA carries no mobile token), so every test outside the OF-12 describe
// keeps today's behavior.
const realMobileHook = await import("../../../hooks/use-mobile.js");
let __isMobile = false;
mock.module("../../../hooks/use-mobile.js", () => ({
  ...realMobileHook,
  useIsMobile: () => __isMobile,
}));
const { DataSettingsSection, registerDataSettingsSection } = await import("./data-settings-section.js");
const { SettingsModal } = await import("../../modals/SettingsModal.js");
const { TooltipProvider } = await import("../../shared/Tooltip.js");
const { LocaleProvider } = await import("../../../i18n/context.js");
const { i18next, initI18n } = await import("../../../i18n/i18n.js");
// The share sentence's digit grouping (OF-13 round 3): the expected sentences
// below are built THROUGH the same formatter the display formats with, for
// the same numbers — never a hand-written separator. Round 4 adds the locale
// files themselves: the joining word and the noun's ending come from the
// file's own value too, so a plural-form regression cannot pass (the round-3
// needles carried the ending by hand and were blind to it — every form of
// the five-digit sentence reads the same, which is how 7b1e8f980 shipped
// green).
const { formatGroupedNumber } = await import("../../../lib/format-grouped-number.js");
// BR-13: the applied merge's return mark — the sessionStorage key the boot
// consume reads (the pin asserts the mark the applied path sets).
const { RESTORE_RETURN_KEY } = await import("./restore-return-mark.js");
const enLocale = (await import("../../../i18n/locales/en.json")).default;
const ruLocale = (await import("../../../i18n/locales/ru.json")).default;

/**
 * A share sentence built from a locale file's OWN value: the ending and the
 * joining word come from the file, the two numbers through the grouping
 * formatter for the same locale — never a hand-written separator or ending.
 * The value is the plural variant the numeric count must land in (`{total}`
 * carries the grouped total; the raw `count` chose this very form).
 */
function shareSentence(value: string, done: number, total: number, locale: "en" | "ru"): string {
  return value.replaceAll("{done}", formatGroupedNumber(done, locale)).replaceAll("{total}", formatGroupedNumber(total, locale));
}
// Deterministic language base for the EN/RU sentence tests (`initI18n` is
// once-only; a locale switch goes through `i18next.changeLanguage`, the
// image-description-settings-section pattern).
initI18n("en");
const { useModalStore } = await import("../../../stores/modal-store.js");
const { useBootstrapStore } = await import("../../../stores/api-actions/bootstrap-actions.js");
const { wireUiSettings } = await import("../../../../test/wire-fixtures.js");
const { getSettingsSections, registerSettingsSection, SETTINGS_SECTION } = await import("../../../lib/settings-section-registry.js");

// L1: no paths/DBs or module doubles; fetch restored per test and after the
// file; waits are resolved states; no OS/order assumptions; registry, store
// and object-URL stubs restored.

const originalFetch = globalThis.fetch;
const initialStore = useModalStore.getState();
const initialBootstrap = useBootstrapStore.getState();
const initialSections = getSettingsSections();

const USAGE = {
  // FIX-V1 (finding 2): the on-disk trio (4096) is deliberately NOT the
  // groups' sum (311 + 1000 + 222 = 1533) — dbstat page bytes and disk bytes
  // legitimately differ, which is exactly why the header must show the SUM
  // (its parts add up on screen) and the disk size rides its own muted line.
  database: { fileSizeBytes: 4096, groups: { chats: 311, traces: 1000, other: 222 } },
  dataDir: {
    folders: [
      { name: "characters", sizeBytes: 701 },
      { name: "backups", sizeBytes: 305 },
    ],
    excludedCaches: [{ name: "kokoro-model-cache", sizeBytes: 500, reason: "re-downloadable" }],
    // OF-3: a complete walk names nothing; the partial-report test flips this
    // to a named folder and pins the note.
    unreadableFolders: [] as string[],
  },
};

const PREVIEW = {
  vtVersion: "1.5.1",
  createdAt: "2026-12-01T00:00:00.000Z",
  entityCounts: { characters: 2, chats: 1 },
  mergeAnalysis: {
    characters: { new: 1, identical: 1, conflict: 0 },
    chats: { new: 0, identical: 0, conflict: 2 },
  },
  secretsIncluded: true,
  tracesIncluded: false,
  droppedEntries: [{ path: "logs/send-debug.log", reason: "install-local logs" }],
  directLocal: true,
};

/** A zero-conflict preview — RV-0's ordinary path: nothing in conflict, so
 *  the block shows no policy radios, and the merge still carries the
 *  keep-current default on the wire. */
const PREVIEW_NO_CONFLICTS = {
  vtVersion: "1.5.1",
  createdAt: "2026-12-01T00:00:00.000Z",
  entityCounts: { characters: 2, chats: 1 },
  mergeAnalysis: {
    characters: { new: 1, identical: 1, conflict: 0 },
    chats: { new: 1, identical: 0, conflict: 0 },
  },
  secretsIncluded: false,
  tracesIncluded: false,
  droppedEntries: [],
  directLocal: true,
};

/** The recorded outcome the status route answers after a restart (the shape
 *  the server parses out of `restore-result.json`). */
const RESTORE_OUTCOME = {
  resultVersion: 1,
  status: "applied",
  mode: "replace",
  nonce: "nonce-section-test",
  restorePoint: "pre-restore-2026-12-02T00-00-00-000Z.vtbackup",
  reason: null,
  detail: null,
  movedAsideDir: "replaced-2026-12-02T00-00-00-000Z",
  appliedCount: 4,
  finishedAt: "2026-12-02T00:10:00.000Z",
};

const ARCHIVES = [
  {
    name: "auto-2026-12-01T00-00-00-000Z.vtbackup",
    size: 1234,
    modifiedAt: "2026-12-01T00:00:00.000Z",
    archivedAt: "2026-12-01T00:00:00.000Z",
    kind: "auto-backup",
    manifestKind: "db-only",
  },
  {
    name: "pre-restore-2026-12-02T00-00-00-000Z.vtbackup",
    size: 4567,
    modifiedAt: "2026-12-02T00:00:00.000Z",
    archivedAt: "2026-12-02T00:00:00.000Z",
    kind: "pre-restore",
    manifestKind: "full",
  },
  {
    // OF-7: a since-OF-4 automatic copy — its row says the database with the
    // themes and the skills, its own manifest's answer.
    name: "auto-2026-12-03T00-00-00-000Z.vtbackup",
    size: 8910,
    modifiedAt: "2026-12-03T00:00:00.000Z",
    archivedAt: "2026-12-03T00:00:00.000Z",
    kind: "auto-backup",
    manifestKind: "db-and-files",
  },
];

/** The WAL sidecar's wire reason strings (RV-5a, `legacy-wal-reconcile.ts`'s
 *  FOLDED/LOST constants) — the exact facts the preview's dropped list can
 *  carry for a legacy zip of a running install. */
const FOLDED_WAL_REASON = "live DB WAL sidecar — its committed frames were folded into the restored database";
const LOST_WAL_REASON =
  "live DB WAL sidecar — carried committed changes that could not be folded into the database; the restored install may be missing the last changes made before the backup";

/** A preview carrying the RV-9 file-only roots in the merge analysis and the
 *  RV-5a WAL sidecar report among the dropped entries. */
const PREVIEW_FILES = {
  vtVersion: "1.5.1",
  createdAt: "2026-12-01T00:00:00.000Z",
  entityCounts: { characters: 2 },
  mergeAnalysis: {
    characters: { new: 1, identical: 1, conflict: 0 },
    themes: { new: 2, identical: 0, conflict: 1 },
    "coauthor/skills": { new: 1, identical: 0, conflict: 0 },
    "experience-copilot/skills": { new: 0, identical: 3, conflict: 0 },
    "agent-script/skills": { new: 1, identical: 0, conflict: 0 },
    "agent-sidechat/skills": { new: 0, identical: 0, conflict: 0 },
  },
  secretsIncluded: false,
  tracesIncluded: true,
  droppedEntries: [
    { path: "vibe-tavern.db-wal", reason: FOLDED_WAL_REASON },
    { path: "vibe-tavern.db-shm", reason: "live DB sidecar files" },
  ],
  directLocal: true,
};

const CLEANUP_PREVIEW = { scope: "all", traceCount: 3, estimatedFreeableBytes: 30_000, deferredChunkBytes: 500, previewToken: "cleanup-token-1" };

let requests: string[];
let usageCalls: number;
/** The usage report the mock answers — the standing complete fixture, re-set
 *  per test; the partial-report test flips `unreadableFolders` (OF-3). */
let usageReport: typeof USAGE = USAGE;
/** The run bodies that reached the seam (RV-14: the scope AND the preview's token). */
let cleanupBodies: unknown[] = [];
/** How many of the NEXT cleanup runs answer the named `preview_stale` 409. */
let cleanupStaleRunsLeft = 0;
let archivesAnswer: readonly { name: string; size: number; modifiedAt: string; archivedAt: string; kind: string; manifestKind: string | null }[] = [];
/** The list's per-request direct-local fact (RV-0) — flipped by the remote tests. */
let archivesDirectLocal = true;
/** The prior-install inventory the list route answers (RV-16) — the mock
 *  reads the CURRENT value at request time, so a test can empty it mid-flow
 *  to stand in for the removal the refresh then sees. */
let priorInstallsAnswer: unknown[] = [];
/** When set, the next prior-install DELETE answers the named 404 refusal or
 *  rejects like a dead connection — the kept-row refusal frames (RV-16). */
let priorInstallDeleteRefusal: "not_found" | "network" | null = null;
/** When set, the next archive DELETE answers the named 404 (the vanished
 *  archive, OF-5) — the failed-delete re-read pin's refusal: the row's
 *  existence is exactly what this refusal questions. */
let archiveDeleteRefusal: "not_found" | null = null;

/** One removable completed copy, one copy a live pending-restore marker
 *  protects, and one foreign non-folder entry with a replaced name — the
 *  three row states the inventory answers (RV-15's classifier). Each row
 *  carries `kind` — the row's own identity of what its name carries (the
 *  owner's decision of 2026-12-23); a fixture without it would render the
 *  section's failed-list line, which is not the test's subject. */
const PRIOR_REMOVABLE = {
  name: "replaced-2026-12-02T00-00-00-000Z",
  kind: "install",
  replacedAt: "2026-12-02T00:00:00.000Z",
  bytes: 7340032,
  removable: true,
  blockedReason: null,
};
const PRIOR_PROTECTED = {
  name: "replaced-2026-12-03T00-00-00-000Z",
  kind: "install",
  replacedAt: "2026-12-03T00:00:00.000Z",
  bytes: 15728640,
  removable: false,
  blockedReason: "protected_by_pending_restore",
};
const PRIOR_UNSAFE = {
  name: "replaced-2026-12-04T00-00-00-000Z",
  kind: "install",
  replacedAt: "2026-12-04T00:00:00.000Z",
  bytes: 52428800,
  removable: false,
  blockedReason: "unsafe_prior_install_path",
};
/** The validate route's answer — flipped to a remote or zero-conflict preview per test. */
let validateAnswer: Record<string, unknown> = PREVIEW;
/** When set, the next validate POST parks until the test releases it — the
 *  validating phase's persistent frame the progress-display assertions read
 *  (OF-13). */
let parkNextValidate = false;
let releaseValidate: (() => void) | null = null;
/** The progress route's answer (OF-13) — the running preparation's step
 *  facts. The standing default is the INACTIVE record: every test that does
 *  not exercise the progress display sees nothing new, exactly what the
 *  inactive server answers. */
const PROGRESS_INACTIVE = { active: false, staged: false, operation: null, mode: null, phase: null, elapsedMs: null, steps: [] };
let progressAnswer: Record<string, unknown> = PROGRESS_INACTIVE;
/** The progress route's ask count — the poll-stop pin (OF-13) reads it. */
let progressCalls = 0;
/** When set, the progress route answers the standing record ONCE and parks
 *  every later ask — the between-answers frame the running-time pin reads
 *  (OF-13; the section's poll holds the parked ask, one ask at a time). */
let parkProgressAfterFirst = false;
let releaseProgress: (() => void) | null = null;
/** The restore-status route's answer — the recorded outcome after a restart
 *  (the standing default; the restart-wait tests re-point this per read). */
let restoreStatusAnswer: unknown = null;
/** The restart-wait tests' status answer (RV-0b): ONE factory the mock calls
 *  per read — mount read, post-staging baseline read, and every poll's
 *  serving read — so a test flips it when the NEXT read must differ. The
 *  default answers the standing `restoreStatusAnswer`, exactly what the
 *  tests outside this describe have always seen. */
type StatusReply = () => Response;
let restoreStatusReply: StatusReply = () => reply(restoreStatusAnswer);
/** The restart-wait poll's /health answers (RV-0b): factories pop per poll
 *  — every poll gets a fresh Response — and an exhausted script PARKS the
 *  poll's fetch until the test releases it, which is the unmount race's
 *  in-flight answer. A factory may throw: that is the network error of a
 *  process that is down. */
type HealthReply = () => Response;
let healthScript: HealthReply[] = [];
let releaseHealth: ((reply: HealthReply) => void) | null = null;
let healthCalls = 0;
/** The bodies the section actually PUT on the wire — the router records them. */
let backupBodies: unknown[] = [];
let restoreBodies: unknown[] = [];
/** When set, the next chunk POST parks until the test releases it — the mid-upload frame the progress assertions read. A parked chunk is an in-flight request: a cancel tears it down, so the park rejects on the abort signal like a real transport would (RV-13's stale-operation pin rides that teardown). */
let parkNextChunk = false;
let releaseChunk: (() => void) | null = null;
/** When set, every chunk POST rejects like a dead connection — the exhausted-retries pin (RV-13). */
let chunkFailure: "network" | null = null;
/** The upload starts hand out sequential ids (upload-1, upload-2, …) — the stale-operation pin reads the second upload's requests. */
let uploadCounter = 0;
/** When set, the next upload-path staging POST parks until the test releases it — the in-flight staging frame the leave-guard assertions read (RV-13). */
let parkNextRestore = false;
let releaseRestore: (() => void) | null = null;
/** When set, the next cleanup preview GET parks until the test releases it —
 *  the loading frame the confirm's wait-for-preview pin reads (OF-5). */
let parkNextCleanupPreview = false;
let releaseCleanupPreview: ((response?: Response) => void) | null = null;
/** When set, the next cleanup preview GET answers 500 — the failed-preview
 *  frame the confirm's still-disabled look reads (OF-8). */
let failNextCleanupPreview = false;
/** When set, the upload-path staging POST answers a 409 refusal instead of staging — the guard's release-on-failure pin (RV-13). */
let restoreRefusal: "busy" | null = null;
/** The archives-list restore's park and refusal — the same two frames on the list path (RV-13). */
let parkNextArchiveRestore = false;
let releaseArchiveRestore: (() => void) | null = null;
let archiveRestoreRefusal: "busy" | null = null;
let restoreStagedAnswer: Record<string, unknown> = { restartRequired: true, name: "auto-2026-12-01T00-00-00-000Z.vtbackup", kind: "db-only", createdAt: null };

function stagingBusyRefusal(): Response {
  return Response.json(
    { error: { message: "A completed staging is holding the process for its exit grace.", details: { reason: "staging_in_progress" } } },
    { status: 409 },
  );
}

function reply(payload: unknown): Response {
  return Response.json(payload);
}

/** The recorded outcome right after the staging (the PREVIOUS swap's record,
 *  what the route answers until the swap applies) and the record the swap's
 *  own restart writes (nonce and finishedAt differ) — the two snapshots the
 *  wait's comparison distinguishes. */
const RECORD_SWAPPED = { ...RESTORE_OUTCOME, nonce: "nonce-returned", finishedAt: "2026-12-13T00:20:00.000Z" };

function statusRecord(record: unknown): StatusReply {
  return () => reply(record);
}

/** A failed status read — `fetchRestoreStatus` answers null for it, which is
 *  never a change. */
function statusFailed(): StatusReply {
  return () => new Response("status route down", { status: 500 });
}

function healthJson(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/** A Vibe Tavern process answers 200 — in the exit grace this is the OLD
 *  server, with the record unchanged. */
function okHealth(): HealthReply {
  return () => healthJson(200, { ok: true, service: "vibe-tavern-api", time: "2026-12-13T00:00:00.000Z" });
}

/** The placeholder's plain starting 503 — no recovery object. */
function startingHealth(): HealthReply {
  return () => healthJson(503, { ok: false, service: "vibe-tavern-api", error: "Server is still starting up" });
}

/** The recovery screen is served — a 503 whose body carries the recovery
 *  object (`services/api/src/server/recovery-app.ts`). */
function recoveryHealth(): HealthReply {
  return () =>
    healthJson(503, {
      ok: false,
      service: "vibe-tavern-api",
      error: "Server could not start — recovery mode",
      recovery: { stage: "database", storageUpdate: null, storeOpened: false },
    });
}

/** SU-12/A2: the recovery app itself failed to build — every path answers
 *  the static error page as a 500. */
function errorPageHealth(): HealthReply {
  return () => new Response("<html>recover by hand</html>", { status: 500 });
}

/** The process is down — the fetch itself rejects. */
function downHealth(): HealthReply {
  return () => {
    throw new TypeError("the process is down");
  };
}

/** The restart wait's poll delay — the section's own constant (1 s), the
 *  loading placeholder's interval; the tests advance the fake clock by it. */
const RESTART_POLL_DELAY_MS = 1_000;

/** Drain the pending promise chain (fetch → seam → state) without any
 *  timer: each turn runs one queued microtask, and the chains here are
 *  linear and shallower than the budget — a too-short drain fails the sync
 *  query after it loudly, never as a flake. */
async function drainMicrotasks(): Promise<void> {
  for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
}

/** The staged flow's real-timer half: pick → upload → preview → replace →
 *  the armed confirm. The caller switches to fake timers BEFORE clicking
 *  the returned confirm — THAT click is what arms the restart poll, so the
 *  poll's timer must be scheduled under the fake clock. */
async function stageRestoreToConfirm(view: ReturnType<typeof render>): Promise<HTMLButtonElement> {
  fireEvent.click(await view.findByRole("button", { name: "settings_data_restore_pick" }));
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [pickedFile()] } });
  await view.findByText("settings_data_restore_preview_title_versioned");
  fireEvent.click(view.getByText("import_replace"));
  fireEvent.click(view.getByRole("button", { name: "recovery_restore_choose" }));
  // The open dialog aria-hides the background: the modal's confirm is the
  // one button with this label left.
  const confirm = view.getAllByRole("button", { name: "recovery_restore_choose" });
  expect(confirm.length).toBe(1);
  return confirm[0] as HTMLButtonElement;
}

beforeEach(() => {
  globalThis.fetch = originalFetch;
  useModalStore.setState(initialStore, true);
  useBootstrapStore.setState(initialBootstrap, true);
  requests = [];
  usageCalls = 0;
  usageReport = USAGE;
  cleanupBodies = [];
  cleanupStaleRunsLeft = 0;
  archivesAnswer = [];
  archivesDirectLocal = true;
  priorInstallsAnswer = [];
  priorInstallDeleteRefusal = null;
  archiveDeleteRefusal = null;
  parkNextCleanupPreview = false;
  releaseCleanupPreview = null;
  failNextCleanupPreview = false;
  validateAnswer = PREVIEW;
  parkNextValidate = false;
  releaseValidate = null;
  progressAnswer = PROGRESS_INACTIVE;
  progressCalls = 0;
  parkProgressAfterFirst = false;
  releaseProgress = null;
  restoreStatusAnswer = null;
  restoreStatusReply = () => reply(restoreStatusAnswer);
  healthScript = [];
  releaseHealth = null;
  healthCalls = 0;
  backupBodies = [];
  restoreBodies = [];
  parkNextChunk = false;
  releaseChunk = null;
  chunkFailure = null;
  uploadCounter = 0;
  parkNextRestore = false;
  releaseRestore = null;
  restoreRefusal = null;
  parkNextArchiveRestore = false;
  releaseArchiveRestore = null;
  archiveRestoreRefusal = null;
  restoreStagedAnswer = { restartRequired: true, name: ARCHIVES[0]?.name, kind: "db-only", createdAt: null };
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    requests.push(`${method} ${url}`);
    if (method === "GET" && url.includes("/api/storage/usage")) { usageCalls += 1; return reply(usageReport); }
    if (method === "GET" && url.includes("/api/storage/traces/cleanup/preview")) {
      if (failNextCleanupPreview) {
        failNextCleanupPreview = false;
        return new Response("the preview read failed", { status: 500 });
      }
      if (parkNextCleanupPreview) {
        parkNextCleanupPreview = false;
        return new Promise<Response>((resolve) => {
          releaseCleanupPreview = (response = reply(CLEANUP_PREVIEW)) => resolve(response);
        });
      }
      if (url.includes("scope=olderThan")) {
        return reply({ ...CLEANUP_PREVIEW, scope: "olderThan", previewToken: "cleanup-token-older" });
      }
      return reply(CLEANUP_PREVIEW);
    }
    if (method === "POST" && url.includes("/api/storage/traces/cleanup")) {
      cleanupBodies.push(init?.body);
      if (cleanupStaleRunsLeft > 0) {
        cleanupStaleRunsLeft -= 1;
        return Response.json(
          { error: { kind: "Conflict", message: "the confirmed set no longer matches the preview", details: { reason: "preview_stale" } } },
          { status: 409 },
        );
      }
      return reply({ ...CLEANUP_PREVIEW, deletedTraceCount: 3, compaction: { status: "vacuumed" } });
    }
    if (method === "POST" && url === "/api/backup") {
      backupBodies.push(init?.body);
      return new Response(new Uint8Array([0x50, 0x4b]), {
        status: 200,
        headers: { "Content-Type": "application/zip", "Content-Disposition": 'attachment; filename="vibe-tavern-1.vtbackup"' },
      });
    }
    if (method === "POST" && url === "/api/backup/upload") {
      uploadCounter += 1;
      return reply({ uploadId: `upload-${uploadCounter}` });
    }
    if (method === "POST" && url.startsWith("/api/backup/upload/") && url.includes("/chunk")) {
      if (chunkFailure === "network") throw new TypeError("the connection is down");
      if (parkNextChunk) {
        parkNextChunk = false;
        const signal = init?.signal ?? null;
        await new Promise<void>((resolve, reject) => {
          // A parked chunk is an in-flight request: a cancel tears the
          // request down — the abort rejects the park like a real transport.
          const onAbort = (): void => reject(new DOMException("The upload was cancelled.", "AbortError"));
          if (signal !== null) {
            if (signal.aborted) {
              onAbort();
              return;
            }
            signal.addEventListener("abort", onAbort, { once: true });
          }
          releaseChunk = resolve;
        });
      }
      return reply({ stagedBytes: 1024 });
    }
    if (method === "POST" && url.startsWith("/api/backup/upload/") && url.endsWith("/complete")) {
      return reply({ uploadId: "upload", size: 1024, sha256: "a".repeat(64) });
    }
    if (method === "POST" && url.includes("/api/backup/upload/validate")) {
      if (parkNextValidate) {
        parkNextValidate = false;
        await new Promise<void>((resolve) => { releaseValidate = resolve; });
      }
      return reply(validateAnswer);
    }
    if (method === "GET" && url === "/api/backup/restore/progress") {
      progressCalls += 1;
      if (parkProgressAfterFirst && progressCalls > 1) {
        await new Promise<void>((resolve) => {
          releaseProgress = resolve;
        });
      }
      return reply(progressAnswer);
    }
    if (method === "POST" && url === "/api/backup/restore") {
      restoreBodies.push(init?.body);
      if (parkNextRestore) {
        parkNextRestore = false;
        await new Promise<void>((resolve) => { releaseRestore = resolve; });
      }
      if (restoreRefusal === "busy") return stagingBusyRefusal();
      // BR-13: the mode decides the answer, as on the server — a merge
      // applies live and answers `restartRequired: false`; a replace stages
      // and answers `restartRequired: true` for the exit.
      const requestedMode = (JSON.parse(String(init?.body)) as { mode?: string } | null)?.mode;
      return reply(requestedMode === "merge" ? { restartRequired: false } : { restartRequired: true });
    }
    if (method === "POST" && url === "/api/backup/archives/restore") {
      if (parkNextArchiveRestore) {
        parkNextArchiveRestore = false;
        await new Promise<void>((resolve) => { releaseArchiveRestore = resolve; });
      }
      if (archiveRestoreRefusal === "busy") return stagingBusyRefusal();
      return reply(restoreStagedAnswer);
    }
    if (method === "GET" && url === "/api/backup/archives") return reply({ archives: archivesAnswer, directLocal: archivesDirectLocal });
    if (method === "GET" && url === "/api/backup/prior-installs") return reply({ priorInstalls: priorInstallsAnswer });
    if (method === "GET" && url === "/api/backup/restore/status") return restoreStatusReply();
    if (method === "GET" && url === "/health") {
      healthCalls += 1;
      const next = healthScript.shift();
      if (next !== undefined) return next();
      // The script is dry: park the poll's fetch — the unmount race's
      // in-flight answer, released only by the test that parked it.
      return new Promise<Response>((resolve) => {
        releaseHealth = (answer) => {
          releaseHealth = null;
          resolve(answer());
        };
      });
    }
    if (method === "DELETE" && url.startsWith("/api/backup/archives/")) {
      if (archiveDeleteRefusal === "not_found") {
        return Response.json(
          { error: { kind: "Conflict", message: "the archive is gone", details: { reason: "archive_not_found" } } },
          { status: 404 },
        );
      }
      return reply({ deleted: true });
    }
    if (method === "DELETE" && url.startsWith("/api/backup/prior-installs/")) {
      if (priorInstallDeleteRefusal === "not_found") {
        return Response.json(
          { error: { kind: "Conflict", message: "the copy is gone", details: { reason: "prior_install_not_found" } } },
          { status: 404 },
        );
      }
      if (priorInstallDeleteRefusal === "network") throw new TypeError("the connection is down");
      return reply({ deleted: true });
    }
    if (method === "PATCH" && url.includes("/api/settings/ui")) {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      return reply({ ...wireUiSettings(), ...body });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  }, { preconnect: () => {} });
});

afterEach(() => {
  cleanupSections();
  useModalStore.setState(initialStore, true);
  useBootstrapStore.setState(initialBootstrap, true);
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  cleanupSections();
  useModalStore.setState(initialStore, true);
  useBootstrapStore.setState(initialBootstrap, true);
  // R13: the EN/RU sentence tests switch the shared i18next's language —
  // restore the app default so no sibling file inherits the last mount's
  // language.
  void i18next.changeLanguage("en");
});

function cleanupSections() {
  for (const section of initialSections) registerSettingsSection(section);
}

/** The bytes of a small .vtbackup file for the pick → upload flow. */
function pickedFile(): File {
  return new File([new Uint8Array(1024).fill(7)], "backup.vtbackup");
}

// RV-13's file-read repro at the UI's pick — the same double the API seam's
// test carries (backup-api.test.ts); test doubles are per-file on purpose.
class UnreadableBlob extends Blob {
  override arrayBuffer(): Promise<ArrayBuffer> {
    return Promise.reject(new Error("the read failed"));
  }
}

class UnreadableFile extends File {
  override slice(): Blob {
    return new UnreadableBlob();
  }
}

function unreadableFile(): File {
  return new UnreadableFile([new Uint8Array(1024).fill(7)], "backup.vtbackup");
}

describe("registration", () => {
  test("the data section registers at its reserved slot, between sound and network", () => {
    // The registry starts empty in a test process (main.tsx owns the real
    // registrations), so the neighbors register as stubs to prove the ORDER.
    const disposers = [
      registerSettingsSection({ id: SETTINGS_SECTION.sound, icon: null, labelKey: "settings_section_sound", render: () => null }),
      registerSettingsSection({ id: SETTINGS_SECTION.network, icon: null, labelKey: "settings_section_network", render: () => null }),
    ];
    const dispose = registerDataSettingsSection();
    try {
      const ids = getSettingsSections().map((section) => section.id);
      expect(ids.indexOf(SETTINGS_SECTION.data)).toBeGreaterThan(ids.indexOf(SETTINGS_SECTION.sound));
      expect(ids.indexOf(SETTINGS_SECTION.data)).toBeLessThan(ids.indexOf(SETTINGS_SECTION.network));
    } finally {
      dispose();
      for (const off of disposers.reverse()) off();
    }
  });
});

describe("usage bars", () => {
  test("renders the database groups, the data-dir folders and the caches from the report", async () => {
    const view = render(<DataSettingsSection />);
    // OF-10: the report is collapsed by default — the header expands it.
    fireEvent.click(view.getByRole("button", { name: "settings_data_usage_block" }));
    expect(await view.findByText("settings_data_usage_database")).toBeTruthy();
    // The three groups with their sizes (formatBytes output is data, not a key).
    expect(view.getByText("settings_data_usage_db_group_chats")).toBeTruthy();
    expect(view.getByText("311 Bytes")).toBeTruthy();
    expect(view.getByText("settings_data_usage_db_group_traces")).toBeTruthy();
    expect(view.getByText("1000 Bytes")).toBeTruthy();
    expect(view.getByText("settings_data_usage_db_group_other")).toBeTruthy();
    // The data dir's folders — backups/ counted like every other folder.
    expect(view.getByText("characters")).toBeTruthy();
    expect(view.getByText("backups")).toBeTruthy();
    // The caches carry the re-downloadable hint.
    expect(view.getByText("settings_data_usage_caches")).toBeTruthy();
    expect(view.getByText("settings_data_usage_caches_hint")).toBeTruthy();
    expect(view.getByText("kokoro-model-cache")).toBeTruthy();
    expect(usageCalls).toBe(1);
  });

  // FIX-V1 (finding 2, live defect): the header showed the on-disk file trio
  // (1.9 MB) while the three bars below it summed to 1.4 MB — the parts did
  // not add up to the header. After: the header IS the sum of the three
  // groups, and the on-disk size rides its own muted line under the bars.
  test("the database header shows the groups' sum; the on-disk size is the muted line under the bars", async () => {
    const view = render(<DataSettingsSection />);
    // OF-10: the report is collapsed by default — the header expands it.
    fireEvent.click(view.getByRole("button", { name: "settings_data_usage_block" }));
    expect(await view.findByText("settings_data_usage_database")).toBeTruthy();
    // The header number is the groups' sum (1533 → "1.5 KB"), not the
    // fixture's 4096-byte on-disk trio ("4 KB" appears nowhere in the block).
    expect(view.getByText("1.5 KB")).toBeTruthy();
    expect(view.queryByText("4 KB")).toBeNull();
    // The on-disk size rides its own sentence under the group bars.
    expect(view.getByText("settings_data_usage_db_file_on_disk")).toBeTruthy();
  });
});

// OF-3: one unreadable folder answers a PARTIAL report that names it — the
// Data section says so with one note carrying the folder's name, and shows
// nothing extra for a complete report.
describe("the usage note for unreadable folders (OF-3)", () => {
  test("a complete report shows no note; a partial one draws it", async () => {
    const complete = render(<DataSettingsSection />);
    // OF-10: the report is collapsed by default — the header expands it.
    fireEvent.click(complete.getByRole("button", { name: "settings_data_usage_block" }));
    expect(await complete.findByText("settings_data_usage_database")).toBeTruthy();
    expect(complete.queryByText("settings_data_usage_unreadable")).toBeNull();
    complete.unmount();

    usageReport = { ...USAGE, dataDir: { ...USAGE.dataDir, unreadableFolders: ["locked-dir"] } };
    const partial = render(<DataSettingsSection />);
    fireEvent.click(partial.getByRole("button", { name: "settings_data_usage_block" }));
    expect(await partial.findByText("settings_data_usage_unreadable")).toBeTruthy();
    partial.unmount();
  });

  test("the note names the folder, English and Russian (the real sentences)", async () => {
    usageReport = { ...USAGE, dataDir: { ...USAGE.dataDir, unreadableFolders: ["locked-dir"] } };
    await act(async () => {
      await i18next.changeLanguage("en");
    });
    const en = render(<LocaleProvider initialLocale="en"><DataSettingsSection /></LocaleProvider>);
    fireEvent.click(en.getByRole("button", { name: "Storage" }));
    expect(await en.findByText("Folders that could not be read are not counted: locked-dir.")).toBeTruthy();
    en.unmount();
    await act(async () => {
      await i18next.changeLanguage("ru");
    });
    const ru = render(<LocaleProvider initialLocale="ru"><DataSettingsSection /></LocaleProvider>);
    fireEvent.click(ru.getByRole("button", { name: "Хранилище" }));
    expect(await ru.findByText("Папки, которые не удалось прочитать, в подсчёт не вошли: locked-dir.")).toBeTruthy();
    ru.unmount();
  });
});

// OF-10: the storage report stands under one header, collapsed by default —
// the whole report (the database's bar with its three groups, the data
// folder's list, the model caches) is one block; the header row is the
// toggle; the expanded state is not remembered; the report is read at the
// first expand, so a block that was never expanded costs no walk of the data
// folder.
describe("the storage report's collapsible block (OF-10)", () => {
  test("the section opens with the report's header alone and no usage request", async () => {
    const view = render(<DataSettingsSection />);
    // The header stands, collapsed; the report's own content does not.
    const header = view.getByRole("button", { name: "settings_data_usage_block" });
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(view.queryByText("settings_data_usage_database")).toBeNull();
    expect(view.queryByText("settings_data_usage_loading")).toBeNull();
    // The never-expanded block costs no walk of the data folder.
    expect(usageCalls).toBe(0);
  });

  test("the header expands the report, which renders as before, and collapses it again", async () => {
    const view = render(<DataSettingsSection />);
    // The read happens at the expand.
    fireEvent.click(view.getByRole("button", { name: "settings_data_usage_block" }));
    expect(view.getByRole("button", { name: "settings_data_usage_block" }).getAttribute("aria-expanded")).toBe("true");
    expect(await view.findByText("settings_data_usage_database")).toBeTruthy();
    expect(view.getByText("settings_data_usage_db_group_chats")).toBeTruthy();
    expect(view.getByText("characters")).toBeTruthy();
    expect(view.getByText("kokoro-model-cache")).toBeTruthy();
    expect(usageCalls).toBe(1);

    // The press again hides the report — collapsed, nothing of it in the
    // tree. The shared disclosure unmounts the body when its exit animation
    // ends, so the pin reads the resolved state (R5: never a bare sleep).
    fireEvent.click(view.getByRole("button", { name: "settings_data_usage_block" }));
    expect(view.getByRole("button", { name: "settings_data_usage_block" }).getAttribute("aria-expanded")).toBe("false");
    await waitFor(() => expect(view.queryByText("settings_data_usage_database")).toBeNull());
    expect(view.queryByText("settings_data_usage_db_group_chats")).toBeNull();
    // Collapsing asks nothing.
    expect(usageCalls).toBe(1);
  });

  test("a reopening shows it collapsed again — the expanded state is not remembered", async () => {
    const first = render(<DataSettingsSection />);
    fireEvent.click(first.getByRole("button", { name: "settings_data_usage_block" }));
    expect(await first.findByText("settings_data_usage_database")).toBeTruthy();
    first.unmount();

    const second = render(<DataSettingsSection />);
    expect(second.getByRole("button", { name: "settings_data_usage_block" }).getAttribute("aria-expanded")).toBe("false");
    expect(second.queryByText("settings_data_usage_database")).toBeNull();
    // A fresh section makes no usage request of its own either.
    expect(usageCalls).toBe(1);
    second.unmount();
  });
});

describe("create backup", () => {
  test("both checkboxes default OFF; the download carries the chosen flags and the server's filename", async () => {
    const createdUrls: string[] = [];
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = (): string => { const url = `blob-${createdUrls.length}`; createdUrls.push(url); return url; };
    URL.revokeObjectURL = (): void => {};
    try {
      const view = render(<DataSettingsSection />);
      expect(await view.findByText("settings_data_create_include_keys")).toBeTruthy();
      // The two switches, both off (the owner's default-off decision).
      const keysToggle = view.getByRole("switch", { name: "settings_data_create_include_keys" }) as HTMLButtonElement;
      const tracesToggle = view.getByRole("switch", { name: "settings_data_create_include_traces" }) as HTMLButtonElement;
      expect(keysToggle.getAttribute("aria-checked")).toBe("false");
      expect(tracesToggle.getAttribute("aria-checked")).toBe("false");

      fireEvent.click(keysToggle);
      expect((view.getByRole("switch", { name: "settings_data_create_include_keys" }) as HTMLButtonElement).getAttribute("aria-checked")).toBe("true");
      fireEvent.click(view.getByRole("button", { name: "settings_data_create_button" }));
      await waitFor(() => expect(createdUrls.length).toBe(1));
      // The archive POST is the observable half here (the saveBlob anchor is
      // detached); the filename handling is pinned in the client test. The
      // BODY carries the toggled state: keys ON, traces still OFF.
      expect(backupBodies).toEqual([JSON.stringify({ secretsIncluded: true, tracesIncluded: false })]);
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  });
});

describe("restore flow", () => {
  test("pick → upload → preview shows version, keys warning, counts and the conflict legend", async () => {
    const view = render(<DataSettingsSection />);
    fireEvent.click(await view.findByRole("button", { name: "settings_data_restore_pick" }));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input).toBeTruthy();
    fireEvent.change(input, { target: { files: [pickedFile()] } });

    // The mid-upload frame renders the progress row (label, percent, bytes)
    // while the chunk is parked mid-flight.
    parkNextChunk = true;
    expect(await view.findByText("settings_data_restore_uploading")).toBeTruthy();
    expect(view.getByText("0%")).toBeTruthy();
    expect(view.getByText("0 Bytes / 1 KB")).toBeTruthy();
    releaseChunk?.();
    // The upload runs start → chunk → complete → validate.
    expect(await view.findByText("settings_data_restore_preview_title_versioned")).toBeTruthy();
    expect(requests.some((entry) => entry.startsWith("POST /api/backup/upload") && !entry.includes("upload/upload-1"))).toBe(true);
    expect(requests.some((entry) => entry.includes("/api/backup/upload/upload-1/chunk"))).toBe(true);
    expect(requests.some((entry) => entry.includes("/api/backup/upload/upload-1/complete"))).toBe(true);
    expect(requests.some((entry) => entry.includes("/api/backup/upload/validate"))).toBe(true);
    // The keys warning (the preview says secretsIncluded).
    expect(view.getByText("settings_data_restore_preview_keys_warning")).toBeTruthy();
    // The counts rows render the wire's own roots — each label twice here:
    // once in the counts row, once in the merge analysis's legend row.
    expect(view.getAllByText("settings_data_entity_characters").length).toBe(2);
    expect(view.getAllByText("settings_data_entity_chats").length).toBe(2);
    // The merge analysis's conflict legend for chats (2 conflicts).
    expect(view.getByText("settings_data_merge_legend_conflict", { exact: false })).toBeTruthy();
    // The dropped-entries block: the count sentence and the file itself.
    expect(view.getByText("settings_data_restore_dropped")).toBeTruthy();
    expect(view.getByText("logs/send-debug.log")).toBeTruthy();
  });

  test("mode defaults to merge; replace + confirm stages the restore and shows the restart notice", async () => {
    const view = render(<DataSettingsSection />);
    fireEvent.click(await view.findByRole("button", { name: "settings_data_restore_pick" }));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [pickedFile()] } });
    await view.findByText("settings_data_restore_preview_title_versioned");

    // The two mode options render with the lorebook import's keys; the
    // replace description shows only after choosing replace.
    fireEvent.click(view.getByText("import_replace"));
    expect(view.getByText("settings_data_restore_mode_replace_desc")).toBeTruthy();
    expect(view.queryByText("settings_data_restore_mode_merge_desc")).toBeNull();

    // The archives list is empty in this test, so the preview's run is THE
    // one restore button until the confirm opens.
    fireEvent.click(view.getByRole("button", { name: "recovery_restore_choose" }));
    // The destructive confirm stands between the click and the staging — and
    // Radix's open dialog aria-hides the background, so the modal's own
    // confirm is now the ONLY button with this label.
    expect(view.getByText("settings_data_restore_confirm_replace_body")).toBeTruthy();
    const confirm = view.getAllByRole("button", { name: "recovery_restore_choose" });
    expect(confirm.length).toBe(1);
    fireEvent.click(confirm[0] as HTMLButtonElement);

    expect(await view.findByText("settings_data_restore_staged_title")).toBeTruthy();
    expect(requests.some((entry) => entry === "POST /api/backup/restore")).toBe(true);
    // Replace carries NO conflict policy — the body is exactly the mode choice.
    expect(restoreBodies).toEqual([JSON.stringify({ uploadId: "upload-1", mode: "replace" })]);
    // The staged notice REPLACED the section body — no create button anymore.
    expect(view.queryByRole("button", { name: "settings_data_create_button" })).toBeNull();
  });

  test("merge with the conflict choice: the RadioGroup renders and the CHOSEN policy rides the restore POST", async () => {
    // The contract's named scenario. PREVIEW carries chats.conflict = 2, the
    // mode defaults to merge — the ONE choice for all conflicts renders as
    // the Radix radio group (the recovery dialog's engine). BR-13: the
    // merge applies live — the section's applied path reloads the page onto
    // the outcome; no restart notice ever shows.
    const reloadSpy = spyOn(window.location, "reload").mockImplementation(() => {});
    try {
      const view = render(<DataSettingsSection />);
      fireEvent.click(await view.findByRole("button", { name: "settings_data_restore_pick" }));
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;
      fireEvent.change(input, { target: { files: [pickedFile()] } });
      await view.findByText("settings_data_restore_preview_title_versioned");

      // The one choice for all conflicts, in the plan's order — all three radios.
      expect(view.getByText("settings_data_restore_conflict_choice")).toBeTruthy();
      expect(view.getByRole("radio", { name: "settings_data_restore_conflict_keep_current" })).toBeTruthy();
      expect(view.getByRole("radio", { name: "settings_data_restore_conflict_take_backup" })).toBeTruthy();
      const keepBoth = view.getByRole("radio", { name: "settings_data_restore_conflict_keep_both" }) as HTMLInputElement;
      expect(keepBoth.getAttribute("aria-checked")).toBe("false");

      // The user's choice: keep BOTH — and that exact policy must reach the wire.
      fireEvent.click(keepBoth);
      expect((view.getByRole("radio", { name: "settings_data_restore_conflict_keep_both" }) as HTMLInputElement).getAttribute("aria-checked")).toBe("true");

      fireEvent.click(view.getByRole("button", { name: "recovery_restore_choose" }));
      // The merge confirm is the merge body — and the confirm runs the merge.
      expect(view.getByText("settings_data_restore_confirm_merge_body")).toBeTruthy();
      const confirm = view.getAllByRole("button", { name: "recovery_restore_choose" });
      expect(confirm.length).toBe(1);
      fireEvent.click(confirm[0] as HTMLButtonElement);

      // The `applied` answer: the page marks the return and reloads itself
      // onto the outcome — once. The restart notice is the replace's flow
      // and never shows for a merge.
      await waitFor(() => expect(reloadSpy).toHaveBeenCalledTimes(1));
      expect(window.sessionStorage.getItem(RESTORE_RETURN_KEY)).toBe("1");
      expect(view.queryByText("settings_data_restore_staged_title")).toBeNull();
      // THE pin: the chosen policy, not a constant and not undefined, is on the wire.
      expect(restoreBodies).toEqual([JSON.stringify({ uploadId: "upload-1", mode: "merge", conflictPolicy: "keep-both" })]);
    } finally {
      reloadSpy.mockRestore();
    }
  });

  test("the default conflict policy rides the POST when the user does not touch the radios", async () => {
    // BR-13: the confirm's applied answer reloads the page onto the outcome
    // — the boundary below is the wire body, the same as before.
    const reloadSpy = spyOn(window.location, "reload").mockImplementation(() => {});
    try {
      const view = render(<DataSettingsSection />);
      fireEvent.click(await view.findByRole("button", { name: "settings_data_restore_pick" }));
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;
      fireEvent.change(input, { target: { files: [pickedFile()] } });
      await view.findByText("settings_data_restore_preview_title_versioned");

      // Merge is the default; the default policy is keep-current — the radio
      // starts checked, and confirming as-is puts it on the wire.
      expect((view.getByRole("radio", { name: "settings_data_restore_conflict_keep_current" }) as HTMLInputElement).getAttribute("aria-checked")).toBe("true");
      fireEvent.click(view.getByRole("button", { name: "recovery_restore_choose" }));
      expect(view.getByText("settings_data_restore_confirm_merge_body")).toBeTruthy();
      const confirm = view.getAllByRole("button", { name: "recovery_restore_choose" });
      fireEvent.click(confirm[0] as HTMLButtonElement);
      await waitFor(() => expect(reloadSpy).toHaveBeenCalledTimes(1));
      expect(restoreBodies).toEqual([JSON.stringify({ uploadId: "upload-1", mode: "merge", conflictPolicy: "keep-current" })]);
    } finally {
      reloadSpy.mockRestore();
    }
  });

  // RV-0 (the closing review's finding F): with a zero-conflict preview the
  // block used to omit `conflictPolicy` — and the real adapter refused that
  // merge with `missing_conflict_policy` before staging. The defect was
  // invisible to a component test's echo of the translation function: it
  // lived in what reached the API seam. So this pin drives the component with
  // a conflict-free preview, captures the body that reaches the seam, and
  // validates THAT body against the REAL wire schema of api-contracts — the
  // same boundary the server re-gates behind.
  test("a merge with no conflicts still sends the keep-current default, valid against the real wire schema", async () => {
    validateAnswer = PREVIEW_NO_CONFLICTS;
    // BR-13: the applied answer's proof is the reload (the outcome follows
    // it), not a restart notice.
    const reloadSpy = spyOn(window.location, "reload").mockImplementation(() => {});
    try {
      const view = render(<DataSettingsSection />);
      fireEvent.click(await view.findByRole("button", { name: "settings_data_restore_pick" }));
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;
      fireEvent.change(input, { target: { files: [pickedFile()] } });
      await view.findByText("settings_data_restore_preview_title_versioned");

      // Nothing is in conflict: no legend row, and NO policy radios — the user
      // is never asked a question that cannot change the result.
      expect(view.queryByText("settings_data_merge_legend_conflict", { exact: false })).toBeNull();
      expect(view.queryByRole("radio", { name: "settings_data_restore_conflict_keep_current" })).toBeNull();

      fireEvent.click(view.getByRole("button", { name: "recovery_restore_choose" }));
      const confirm = view.getAllByRole("button", { name: "recovery_restore_choose" });
      expect(confirm.length).toBe(1);
      fireEvent.click(confirm[0] as HTMLButtonElement);
      await waitFor(() => expect(reloadSpy).toHaveBeenCalledTimes(1));

      // THE pin: the default rides the wire even with no conflicts on screen.
      expect(restoreBodies).toEqual([JSON.stringify({ uploadId: "upload-1", mode: "merge", conflictPolicy: "keep-current" })]);
      const { backupRestoreRequestSchema } = await import("@vibe-tavern/api-contracts");
      const parsed = backupRestoreRequestSchema.safeParse(JSON.parse(String(restoreBodies[0])));
      expect(parsed.success).toBe(true);
    } finally {
      reloadSpy.mockRestore();
    }
  });

  // RV-0 + BR-13: a restore confirmed from another device says where the
  // operation runs, per mode — a merge blocks that device's interface while
  // it lasts (no restart any more); the replace's restart warning keeps its
  // own sentence (pinned unchanged in the live-merge test file).
  test("a merge confirmed from another device carries the blocked-interface line in the confirm", async () => {
    validateAnswer = { ...PREVIEW, directLocal: false };
    const view = render(<DataSettingsSection />);
    fireEvent.click(await view.findByRole("button", { name: "settings_data_restore_pick" }));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [pickedFile()] } });
    await view.findByText("settings_data_restore_preview_title_versioned");

    fireEvent.click(view.getByRole("button", { name: "recovery_restore_choose" }));
    expect(view.getByText("settings_data_restore_confirm_merge_body")).toBeTruthy();
    expect(view.getByText("settings_data_restore_confirm_remote_merge_body")).toBeTruthy();
    // The restart warning is the replace's remote line — a merge restarts nothing.
    expect(view.queryByText("settings_data_restore_confirm_remote_body")).toBeNull();
  });

  test("a direct-local restore's confirm carries no remote line at all", async () => {
    const view = render(<DataSettingsSection />);
    fireEvent.click(await view.findByRole("button", { name: "settings_data_restore_pick" }));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [pickedFile()] } });
    await view.findByText("settings_data_restore_preview_title_versioned");

    fireEvent.click(view.getByRole("button", { name: "recovery_restore_choose" }));
    expect(view.getByText("settings_data_restore_confirm_merge_body")).toBeTruthy();
    expect(view.queryByText("settings_data_restore_confirm_remote_merge_body")).toBeNull();
    expect(view.queryByText("settings_data_restore_confirm_remote_body")).toBeNull();
  });

  // RV-9 + RV-12: the merge analysis carries the file-only roots (themes and
  // the four skill libraries) — the preview renders them under their label
  // keys like every entity root, zero roots under no row at all.
  test("the preview shows the file-only roots under their interface labels", async () => {
    validateAnswer = PREVIEW_FILES;
    const view = render(<DataSettingsSection />);
    fireEvent.click(await view.findByRole("button", { name: "settings_data_restore_pick" }));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [pickedFile()] } });
    await view.findByText("settings_data_restore_preview_title_versioned");

    expect(view.getByText("settings_data_entity_themes")).toBeTruthy();
    expect(view.getByText("settings_data_entity_coauthor_skills")).toBeTruthy();
    expect(view.getByText("settings_data_entity_copilot_skills")).toBeTruthy();
    expect(view.getByText("settings_data_entity_script_skills")).toBeTruthy();
    // The all-zero root says nothing (nothing to show — the legend skips it).
    expect(view.queryByText("settings_data_entity_sidechat_skills")).toBeNull();
    // The theme conflict rides the one conflict legend with the entity roots.
    expect(view.getByText("settings_data_merge_legend_conflict", { exact: false })).toBeTruthy();
  });

  // RV-5a + RV-12: the WAL sidecar's folded/lost reports are interface
  // sentences now — the raw wire strings never render verbatim.
  test("the preview words a folded legacy log, not the raw wire reason", async () => {
    validateAnswer = PREVIEW_FILES;
    const view = render(<DataSettingsSection />);
    fireEvent.click(await view.findByRole("button", { name: "settings_data_restore_pick" }));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [pickedFile()] } });
    await view.findByText("settings_data_restore_preview_title_versioned");

    expect(view.getByText("settings_data_restore_wal_folded")).toBeTruthy();
    expect(view.queryByText(FOLDED_WAL_REASON)).toBeNull();
    // The sidecar's raw path is the sentence's job now; the ordinary
    // dropped entry keeps its path line.
    expect(view.queryByText("vibe-tavern.db-wal")).toBeNull();
    expect(view.getByText("vibe-tavern.db-shm")).toBeTruthy();
  });

  test("the preview words a possibly-missing legacy log as the warning it is", async () => {
    validateAnswer = {
      ...PREVIEW_FILES,
      droppedEntries: [{ path: "vibe-tavern.db-wal", reason: LOST_WAL_REASON }],
    };
    const view = render(<DataSettingsSection />);
    fireEvent.click(await view.findByRole("button", { name: "settings_data_restore_pick" }));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [pickedFile()] } });
    await view.findByText("settings_data_restore_preview_title_versioned");

    expect(view.getByText("settings_data_restore_wal_lost")).toBeTruthy();
    expect(view.queryByText(LOST_WAL_REASON)).toBeNull();
    expect(view.queryByText("settings_data_restore_wal_folded")).toBeNull();
  });

  // RV-6 + RV-12: a staging refused because a completed staging awaits the
  // restart draws ITS sentence, never the generic fallback.
  test("an already-staged refusal draws its own sentence, never the generic one", async () => {
    const originalRestore = fetch;
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "POST" && url === "/api/backup/restore") {
        return Response.json(
          { error: { message: "A completed staging is holding the process for its exit grace.", details: { reason: "restore_already_staged" } } },
          { status: 409 },
        );
      }
      return originalRestore(input, init);
    }, { preconnect: () => {} });
    try {
      const view = render(<DataSettingsSection />);
      fireEvent.click(await view.findByRole("button", { name: "settings_data_restore_pick" }));
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;
      fireEvent.change(input, { target: { files: [pickedFile()] } });
      await view.findByText("settings_data_restore_preview_title_versioned");
      fireEvent.click(view.getByRole("button", { name: "recovery_restore_choose" }));
      const confirm = view.getAllByRole("button", { name: "recovery_restore_choose" });
      fireEvent.click(confirm[0] as HTMLButtonElement);

      expect(await view.findByText("settings_data_restore_fail_already_staged")).toBeTruthy();
      expect(view.queryByText("settings_data_restore_fail_generic")).toBeNull();
    } finally {
      globalThis.fetch = originalRestore;
    }
  });

  test("the staged restart notice is non-dismissable in the settings modal", async () => {
    const dispose = registerDataSettingsSection();
    try {
      useModalStore.getState().openSettings("data");
      const view = render(<TooltipProvider><SettingsModal /></TooltipProvider>);
      fireEvent.click(await view.findByRole("button", { name: "settings_data_restore_pick" }));
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;
      fireEvent.change(input, { target: { files: [pickedFile()] } });
      await view.findByText("settings_data_restore_preview_title_versioned");
      fireEvent.click(view.getByText("import_replace"));
      fireEvent.click(view.getByRole("button", { name: "recovery_restore_choose" }));
      // The open dialog aria-hides the background: the modal's confirm is the one left.
      const confirm = view.getAllByRole("button", { name: "recovery_restore_choose" });
      expect(confirm.length).toBe(1);
      fireEvent.click(confirm[0] as HTMLButtonElement);
      expect(await view.findByText("settings_data_restore_staged_title")).toBeTruthy();

      // The modal close refuses while the staged restore waits for the restart.
      fireEvent.click(view.getByRole("button", { name: "close" }));
      expect(useModalStore.getState().isSettingsOpen).toBe(true);
      expect(view.getByText("settings_data_restore_staged_body")).toBeTruthy();
    } finally {
      dispose();
    }
  });
});

// OF-12: the file picker the Restore block opens follows the device. A
// phone's system picker cannot map `.vtbackup` to a file type it knows — the
// owner's phone test (2026-12-16) reached the downloaded backup only through
// the photos-and-videos entry — so there the input carries no accept
// attribute and the picker opens the way an unfiltered one does, where a
// downloaded backup lies; the server's validator still refuses a wrong file.
// A desktop browser filters by the backup extensions as before.
describe("the restore picker's accept filter (OF-12)", () => {
  afterEach(() => {
    __isMobile = false;
  });

  test("on a phone the picker opens unfiltered — the input carries no accept attribute", async () => {
    __isMobile = true;
    const view = render(<DataSettingsSection />);
    fireEvent.click(await view.findByRole("button", { name: "settings_data_restore_pick" }));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input).toBeTruthy();
    expect(input.hasAttribute("accept")).toBe(false);
  });

  test("on a desktop the picker keeps the backup extensions' filter", async () => {
    const view = render(<DataSettingsSection />);
    fireEvent.click(await view.findByRole("button", { name: "settings_data_restore_pick" }));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input).toBeTruthy();
    expect(input.getAttribute("accept")).toBe(".vtbackup,.zip");
  });
});

// RV-13: the transfer's retryable terminal states. The exhausted retries and
// the failing file read each draw their OWN sentence (never the generic
// technical error) beside the pick button the retry rides; a stale answer
// for a superseded operation never replaces the newer operation's state.
describe("RV-13: the transfer's retryable terminal states", () => {
  test("exhausted retries draw the connection sentence and leave the pick button for the retry", async () => {
    chunkFailure = "network";
    const view = render(<DataSettingsSection />);
    fireEvent.click(await view.findByRole("button", { name: "settings_data_restore_pick" }));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [pickedFile()] } });
    expect(await view.findByText("settings_data_restore_fail_connection")).toBeTruthy();
    expect(view.queryByText("settings_data_restore_fail_generic")).toBeNull();
    // The retryable state: the pick button is back beside the sentence.
    expect(view.getByRole("button", { name: "settings_data_restore_pick" })).toBeTruthy();
    // Exactly the bounded attempts, and no complete was ever requested.
    const chunkPosts = requests.filter((entry) => entry.startsWith("POST /api/backup/upload/") && entry.includes("/chunk"));
    expect(chunkPosts).toHaveLength(3);
    expect(requests.some((entry) => entry.endsWith("/complete"))).toBe(false);
  });

  test("a file that cannot be read draws its own sentence and keeps the retry button", async () => {
    const view = render(<DataSettingsSection />);
    fireEvent.click(await view.findByRole("button", { name: "settings_data_restore_pick" }));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [unreadableFile()] } });
    expect(await view.findByText("settings_data_restore_fail_read")).toBeTruthy();
    expect(view.queryByText("settings_data_restore_fail_generic")).toBeNull();
    expect(view.getByRole("button", { name: "settings_data_restore_pick" })).toBeTruthy();
    // The first read failed before any byte went out — nothing further is
    // sent, and the complete is never requested.
    expect(requests.filter((entry) => entry.startsWith("POST /api/backup/upload/") && entry.includes("/chunk"))).toHaveLength(0);
    expect(requests.some((entry) => entry.endsWith("/complete"))).toBe(false);
  });

  test("a stale answer for an older operation never replaces the newer operation's state", async () => {
    const view = render(<DataSettingsSection />);
    fireEvent.click(await view.findByRole("button", { name: "settings_data_restore_pick" }));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    parkNextChunk = true;
    fireEvent.change(input, { target: { files: [pickedFile()] } });
    expect(await view.findByText("settings_data_restore_uploading")).toBeTruthy();
    // A second pick starts the newer operation while the older one is still
    // parked mid-chunk — the older flow settles only afterwards, so every
    // answer of it is stale.
    fireEvent.change(input, { target: { files: [pickedFile()] } });
    expect(await view.findByText("settings_data_restore_preview_title_versioned")).toBeTruthy();
    // The flow that ran to the preview is the SECOND upload's: one validate,
    // upload-2's complete; the parked older upload sent neither.
    expect(requests.filter((entry) => entry.includes("/api/backup/upload/validate"))).toHaveLength(1);
    expect(requests.some((entry) => entry.includes("/api/backup/upload/upload-1/complete"))).toBe(false);
    expect(requests.some((entry) => entry.includes("/api/backup/upload/upload-2/complete"))).toBe(true);
    // The stale release: the older operation resumes and must be discarded
    // wholesale — no validate of its own, no complete of its own, and the
    // newer operation's preview stays on screen.
    releaseChunk?.();
    await act(async () => {
      await drainMicrotasks();
    });
    expect(requests.filter((entry) => entry.includes("/api/backup/upload/validate"))).toHaveLength(1);
    expect(requests.some((entry) => entry.includes("/api/backup/upload/upload-1/complete"))).toBe(false);
    expect(view.getByText("settings_data_restore_preview_title_versioned")).toBeTruthy();
  });
});

// RV-13: the leave guard holds departure through the staging request itself
// — the upload path and the archives-list path — and releases when the
// operation ends (a staging that stages hands the hold to the non-dismissable
// restart notice; a refused one releases it back to the user).
describe("RV-13: the leave guard during the staging request", () => {
  test("the modal close is refused while the upload staging request is in flight, and after it stages", async () => {
    const dispose = registerDataSettingsSection();
    try {
      useModalStore.getState().openSettings("data");
      const view = render(<TooltipProvider><SettingsModal /></TooltipProvider>);
      const confirm = await stageRestoreToConfirm(view);
      parkNextRestore = true;
      fireEvent.click(confirm);
      // The staging request is in flight (the waiting display's spinner
      // line — the record has not arrived, the spinner alone stands).
      await waitFor(() => expect(document.querySelector(".animate-spin")).not.toBeNull());
      fireEvent.click(view.getByRole("button", { name: "close" }));
      expect(useModalStore.getState().isSettingsOpen).toBe(true);
      releaseRestore?.();
      expect(await view.findByText("settings_data_restore_staged_title")).toBeTruthy();
      // The staged notice's own non-dismissable law still holds.
      fireEvent.click(view.getByRole("button", { name: "close" }));
      expect(useModalStore.getState().isSettingsOpen).toBe(true);
    } finally {
      dispose();
    }
  });

  test("a refused upload staging releases the guard — the modal closes again", async () => {
    const dispose = registerDataSettingsSection();
    try {
      useModalStore.getState().openSettings("data");
      const view = render(<TooltipProvider><SettingsModal /></TooltipProvider>);
      const confirm = await stageRestoreToConfirm(view);
      restoreRefusal = "busy";
      fireEvent.click(confirm);
      // OF-5: the section's own sentence — never the recovery screen's way-back one.
      expect(await view.findByText("settings_data_restore_fail_busy")).toBeTruthy();
      expect(view.queryByText("recovery_restore_fail_busy")).toBeNull();
      fireEvent.click(view.getByRole("button", { name: "close" }));
      expect(useModalStore.getState().isSettingsOpen).toBe(false);
    } finally {
      dispose();
    }
  });

  test("the archives-list restore holds departure during its staging request and after it stages", async () => {
    archivesAnswer = ARCHIVES;
    const dispose = registerDataSettingsSection();
    try {
      useModalStore.getState().openSettings("data");
      const view = render(<TooltipProvider><SettingsModal /></TooltipProvider>);
      const restoreButtons = await view.findAllByRole("button", { name: "recovery_restore_choose" });
      parkNextArchiveRestore = true;
      fireEvent.click(restoreButtons[0] as HTMLButtonElement);
      const confirm = view.getAllByRole("button", { name: "recovery_restore_choose" });
      expect(confirm.length).toBe(1);
      fireEvent.click(confirm[0] as HTMLButtonElement);
      // The staging request is in flight (the waiting display's spinner
      // line — the record has not arrived, the spinner alone stands).
      await waitFor(() => expect(document.querySelector(".animate-spin")).not.toBeNull());
      fireEvent.click(view.getByRole("button", { name: "close" }));
      expect(useModalStore.getState().isSettingsOpen).toBe(true);
      releaseArchiveRestore?.();
      expect(await view.findByText("settings_data_restore_staged_title")).toBeTruthy();
    } finally {
      dispose();
    }
  });

  test("a refused archive restore releases the guard — the modal closes again", async () => {
    archivesAnswer = ARCHIVES;
    archiveRestoreRefusal = "busy";
    const dispose = registerDataSettingsSection();
    try {
      useModalStore.getState().openSettings("data");
      const view = render(<TooltipProvider><SettingsModal /></TooltipProvider>);
      const restoreButtons = await view.findAllByRole("button", { name: "recovery_restore_choose" });
      fireEvent.click(restoreButtons[0] as HTMLButtonElement);
      const confirm = view.getAllByRole("button", { name: "recovery_restore_choose" });
      expect(confirm.length).toBe(1);
      fireEvent.click(confirm[0] as HTMLButtonElement);
      // OF-5: the section's own sentence — never the recovery screen's way-back one.
      expect(await view.findByText("settings_data_restore_fail_busy")).toBeTruthy();
      expect(view.queryByText("recovery_restore_fail_busy")).toBeNull();
      fireEvent.click(view.getByRole("button", { name: "close" }));
      expect(useModalStore.getState().isSettingsOpen).toBe(false);
    } finally {
      dispose();
    }
  });
});

describe("automatic backups", () => {
  test("the list renders both archive kinds; the delete confirms and re-reads the list", async () => {
    archivesAnswer = ARCHIVES;
    const view = render(<DataSettingsSection />);
    // OF-10: the report is collapsed by default; expanded, it reads once —
    // so the re-read after the delete below is the second ask.
    fireEvent.click(view.getByRole("button", { name: "settings_data_usage_block" }));
    // The rows show identity + date + size (the name itself surfaces in the
    // delete confirm's title); the sizes are the archive file's bytes.
    expect(await view.findByText("1.2 KB", { exact: false })).toBeTruthy();
    expect(view.getByText("4.5 KB", { exact: false })).toBeTruthy();
    // The recovery dialog's identity lines by kind; OF-7: the automatic rows
    // say what THEIR copy carries — the before-OF-4 one the database alone,
    // the since-OF-4 one the database with the themes and the skills.
    expect(view.getByText("recovery_backup_pre_restore")).toBeTruthy();
    expect(view.getByText("recovery_backup_db_only")).toBeTruthy();
    expect(view.getByText("recovery_backup_db_and_files")).toBeTruthy();

    // The FIRST delete button is the archives block's row (OF-11: the
    // cleanup block's older-than action carries its own label, so the
    // lists' row deletes are the only ones).
    fireEvent.click(view.getAllByRole("button", { name: "delete" })[0] as HTMLButtonElement);
    expect(view.getByText("settings_data_archives_delete_confirm_body")).toBeTruthy();
    // The open dialog aria-hides the background: the modal's confirm is the one left.
    const confirm = view.getAllByRole("button", { name: "delete" });
    expect(confirm.length).toBe(1);
    fireEvent.click(confirm[0] as HTMLButtonElement);
    await waitFor(() => {
      // The FIRST row's archive is the one deleted — by its exact name.
      expect(requests.some((entry) => entry === "DELETE /api/backup/archives/auto-2026-12-01T00-00-00-000Z.vtbackup")).toBe(true);
    });
    // The usage bars refresh after an archive change.
    await waitFor(() => expect(usageCalls).toBe(2));
  });

  // OF-5: a failed delete leaves the row's existence in question — the list
  // re-reads (the answer may have been lost on the wire, the archive may
  // already be gone) and the refusal's sentence draws BESIDE the refreshed
  // list, never instead of it.
  test("a failed delete re-reads the list and keeps the refusal sentence beside it", async () => {
    archivesAnswer = ARCHIVES;
    archiveDeleteRefusal = "not_found";
    const view = render(<DataSettingsSection />);
    await view.findByText("1.2 KB", { exact: false });
    fireEvent.click(view.getAllByRole("button", { name: "delete" })[0] as HTMLButtonElement);
    const confirm = view.getAllByRole("button", { name: "delete" });
    expect(confirm.length).toBe(1);
    fireEvent.click(confirm[0] as HTMLButtonElement);
    // The section's own gone sentence — never the recovery screen's way-back one.
    expect(await view.findByText("settings_data_restore_fail_gone")).toBeTruthy();
    expect(view.queryByText("recovery_restore_fail_gone")).toBeNull();
    // The list re-reads after the failed delete.
    await waitFor(() => {
      expect(requests.filter((entry) => entry === "GET /api/backup/archives").length).toBe(2);
    });
    // The refreshed list renders beside the sentence; the row's buttons are live again.
    expect(view.getByText("1.2 KB", { exact: false })).toBeTruthy();
    const rowButton = view.getAllByRole("button", { name: "delete" })[0] as HTMLButtonElement;
    expect(rowButton.disabled).toBe(false);
  });

  test("the toggle PATCHes the auto-backup setting; the keep-count offers the count list", async () => {
    // The toggle reads the LIVE ui settings (the bootstrap store); seed it so
    // the patch's echo (wireUiSettings + the body) flips the controlled value.
    const data: import("../../../stores/api-actions/bootstrap-actions.js").BootstrapData = {
      initialChatId: null,
      snapshot: null,
      isFirstRun: false,
      allCharacters: [],
      promptPresets: [],
      uiSettings: { ...wireUiSettings() },
      agentKindSettings: {},
      isArmServer: false,
    };
    useBootstrapStore.setState({ data });
    const view = render(<DataSettingsSection />);
    const toggle = (await view.findByRole("switch", { name: "settings_data_archives_toggle" })) as HTMLButtonElement;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(view.getByText("settings_data_archives_keep_label")).toBeTruthy();
    expect(view.getByText("20")).toBeTruthy();

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(requests.some((entry) => entry.startsWith("PATCH") && entry.includes("/api/settings/ui"))).toBe(true);
    });
    const patch = requests.find((entry) => entry.startsWith("PATCH"));
    expect(patch).toBeTruthy();
    await waitFor(() => {
      expect((view.getByRole("switch", { name: "settings_data_archives_toggle" }) as HTMLButtonElement).getAttribute("aria-checked")).toBe("false");
    });
    // The toggled-off row hides the keep-count control (its setting stays).
    expect(view.queryByText("settings_data_archives_keep_label")).toBeNull();
  });

  test("restoring an archive from the list confirms first and shows the restart notice", async () => {
    archivesAnswer = ARCHIVES;
    const view = render(<DataSettingsSection />);
    const restoreButtons = await view.findAllByRole("button", { name: "recovery_restore_choose" });
    fireEvent.click(restoreButtons[0] as HTMLButtonElement);
    // The confirm is the recovery title with the archive's date.
    expect(view.getByText("settings_data_archives_restore_confirm_body")).toBeTruthy();
    // The open dialog aria-hides the background: the modal's confirm is the one left.
    const confirm = view.getAllByRole("button", { name: "recovery_restore_choose" });
    expect(confirm.length).toBe(1);
    fireEvent.click(confirm[0] as HTMLButtonElement);
    expect(await view.findByText("settings_data_restore_staged_title")).toBeTruthy();
    expect(requests.some((entry) => entry === "POST /api/backup/archives/restore")).toBe(true);
  });

  test("an archive restore confirmed from another device carries the warning; a local one does not", async () => {
    archivesAnswer = ARCHIVES;
    archivesDirectLocal = false;
    const view = render(<DataSettingsSection />);
    const restoreButtons = await view.findAllByRole("button", { name: "recovery_restore_choose" });
    fireEvent.click(restoreButtons[0] as HTMLButtonElement);
    expect(view.getByText("settings_data_archives_restore_confirm_body")).toBeTruthy();
    expect(view.getByText("settings_data_restore_confirm_remote_body")).toBeTruthy();

    // The delete confirm — the other archive action — needs no restart warning.
    fireEvent.click(view.getByRole("button", { name: "cancel" }));
    fireEvent.click(view.getAllByRole("button", { name: "delete" })[0] as HTMLButtonElement);
    expect(view.getByText("settings_data_archives_delete_confirm_body")).toBeTruthy();
    expect(view.queryByText("settings_data_restore_confirm_remote_body")).toBeNull();
  });
});

describe("prior installs (RV-16)", () => {
  // The rows render date · size like the archive rows; the date is the
  // locale's (formatArchiveDate, the same formatter the archive rows use —
  // asserted in the archives tests through the confirm title, not here), so
  // these pins read the sizes and the reason keys.
  test("the rows render size and reason; a protected row offers no removal; an empty list says so", async () => {
    priorInstallsAnswer = [PRIOR_REMOVABLE, PRIOR_PROTECTED, PRIOR_UNSAFE];
    const view = render(<DataSettingsSection />);
    expect(await view.findByText("7 MB", { exact: false })).toBeTruthy();
    expect(view.getByText("15 MB", { exact: false })).toBeTruthy();
    expect(view.getByText("50 MB", { exact: false })).toBeTruthy();
    // The protected row's reason is the archive protection's sentence (one
    // situation, one sentence, RV-15's principle); the foreign entry says its own.
    expect(view.getByText("settings_data_restore_fail_protected_archive")).toBeTruthy();
    expect(view.getByText("settings_data_prior_installs_reason_unsafe")).toBeTruthy();
    // Only the removable row offers removal — the row's delete is the only
    // "delete" button (OF-11: the cleanup block's older-than action carries
    // its own label, so no bare delete rides in from that block).
    expect(view.getAllByRole("button", { name: "delete" }).length).toBe(1);
  });

  test("an empty list renders the empty line and offers no removal", async () => {
    const view = render(<DataSettingsSection />);
    expect(await view.findByText("settings_data_prior_installs_empty")).toBeTruthy();
    // No "delete" button remains: an empty inventory offers no removal.
    expect(view.queryAllByRole("button", { name: "delete" }).length).toBe(0);
  });

  test("cancel keeps everything; confirm sends the request once", async () => {
    priorInstallsAnswer = [PRIOR_REMOVABLE];
    const view = render(<DataSettingsSection />);
    // The block's list is in BEFORE clicking — the row mounts with the
    // answered list, so the click cannot race it.
    await view.findByText("7 MB", { exact: false });
    fireEvent.click(view.getAllByRole("button", { name: "delete" })[0] as HTMLButtonElement);
    expect(view.getByText("settings_data_prior_installs_delete_confirm_title")).toBeTruthy();
    expect(view.getByText("settings_data_prior_installs_delete_confirm_body")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "cancel" }));
    // The confirm is gone, the row stands, nothing was sent.
    expect(view.queryByText("settings_data_prior_installs_delete_confirm_title")).toBeNull();
    expect(view.getByText("7 MB", { exact: false })).toBeTruthy();
    expect(requests.some((entry) => entry.startsWith("DELETE /api/backup/prior-installs/"))).toBe(false);

    fireEvent.click(view.getAllByRole("button", { name: "delete" })[0] as HTMLButtonElement);
    // The open dialog aria-hides the background: the modal's confirm is the one left.
    const confirm = view.getAllByRole("button", { name: "delete" });
    expect(confirm.length).toBe(1);
    fireEvent.click(confirm[0] as HTMLButtonElement);
    await waitFor(() => {
      expect(requests.some((entry) => entry === "DELETE /api/backup/prior-installs/replaced-2026-12-02T00-00-00-000Z")).toBe(true);
    });
    expect(requests.filter((entry) => entry.startsWith("DELETE /api/backup/prior-installs/")).length).toBe(1);
  });

  test("a refused removal keeps the row and draws its sentence", async () => {
    priorInstallsAnswer = [PRIOR_REMOVABLE];
    priorInstallDeleteRefusal = "not_found";
    const view = render(<DataSettingsSection />);
    await view.findByText("7 MB", { exact: false });
    fireEvent.click(view.getAllByRole("button", { name: "delete" })[0] as HTMLButtonElement);
    const confirm = view.getAllByRole("button", { name: "delete" });
    expect(confirm.length).toBe(1);
    fireEvent.click(confirm[0] as HTMLButtonElement);
    // The refusal's sentence draws beside the KEPT row; the button is live again.
    expect(await view.findByText("settings_data_prior_installs_fail_gone")).toBeTruthy();
    expect(view.getByText("7 MB", { exact: false })).toBeTruthy();
    const rowButton = view.getAllByRole("button", { name: "delete" })[0] as HTMLButtonElement;
    expect(rowButton.disabled).toBe(false);
  });

  test("a failed removal with no answer draws the retryable sentence, row kept", async () => {
    priorInstallsAnswer = [PRIOR_REMOVABLE];
    priorInstallDeleteRefusal = "network";
    const view = render(<DataSettingsSection />);
    await view.findByText("7 MB", { exact: false });
    fireEvent.click(view.getAllByRole("button", { name: "delete" })[0] as HTMLButtonElement);
    const confirm = view.getAllByRole("button", { name: "delete" });
    fireEvent.click(confirm[0] as HTMLButtonElement);
    expect(await view.findByText("settings_data_restore_fail_generic")).toBeTruthy();
    expect(view.getByText("7 MB", { exact: false })).toBeTruthy();
  });

  test("the sizes refresh after a removal: the list re-reads and the usage bars follow", async () => {
    priorInstallsAnswer = [PRIOR_REMOVABLE];
    const view = render(<DataSettingsSection />);
    // OF-10: expanded, the report reads once — the re-read after the removal
    // below is the second ask.
    fireEvent.click(view.getByRole("button", { name: "settings_data_usage_block" }));
    await view.findByText("7 MB", { exact: false });
    fireEvent.click(view.getAllByRole("button", { name: "delete" })[0] as HTMLButtonElement);
    // The copy is gone by the time the confirm lands — the refresh reads the
    // empty folder (the mock answers the CURRENT fixture at request time).
    priorInstallsAnswer = [];
    const confirm = view.getAllByRole("button", { name: "delete" });
    fireEvent.click(confirm[0] as HTMLButtonElement);
    await waitFor(() => {
      expect(requests.filter((entry) => entry === "GET /api/backup/prior-installs").length).toBe(2);
    });
    expect(await view.findByText("settings_data_prior_installs_empty")).toBeTruthy();
    // The section's usage bars re-read the report after the removal.
    await waitFor(() => expect(usageCalls).toBe(2));
  });
});

describe("the prior installs' confirm sentences, English and Russian (RV-16)", () => {
  // The confirmed removal's real sentences — the {name} and {size}
  // interpolations resolved through the REAL bundled resources (the raw-key
  // tests above pin which lines render). R13: the file restores the i18n
  // state in afterAll.
  test("EN names the folder and its size in the confirm", async () => {
    await act(async () => {
      await i18next.changeLanguage("en");
    });
    priorInstallsAnswer = [PRIOR_REMOVABLE];
    const view = render(<LocaleProvider initialLocale="en"><DataSettingsSection /></LocaleProvider>);
    // The block's list is in before the click — the row mounts with the
    // answered list, so the click cannot race it.
    await view.findByText("7 MB", { exact: false });
    fireEvent.click(view.getAllByRole("button", { name: "Delete" })[0] as HTMLButtonElement);
    expect(view.getByText("Delete replaced-2026-12-02T00-00-00-000Z?")).toBeTruthy();
    expect(view.getByText("The copy of the previous install is deleted for good — about 7 MB is freed.")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Cancel" }));
    view.unmount();
  });

  test("RU names the folder and its size in the confirm", async () => {
    await act(async () => {
      await i18next.changeLanguage("ru");
    });
    priorInstallsAnswer = [PRIOR_REMOVABLE];
    const view = render(<LocaleProvider initialLocale="ru"><DataSettingsSection /></LocaleProvider>);
    await view.findByText("7 MB", { exact: false });
    fireEvent.click(view.getAllByRole("button", { name: "Удалить" })[0] as HTMLButtonElement);
    expect(view.getByText("Удалить replaced-2026-12-02T00-00-00-000Z?")).toBeTruthy();
    expect(view.getByText("Копия прошлой установки удаляется безвозвратно — освободится около 7 MB.")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Отмена" }));
    view.unmount();
  });
});

// OF-5 (owner 2026-12-13): the Data section's own sentences for the vanished
// archive and the busy staging — the recovery screen's ones instruct pressing
// "Back", a button this surface does not have. The recovery sentences
// themselves are unchanged; this surface pins their absence.
describe("the followable refusal sentences, English and Russian (OF-5)", () => {
  async function setLocale(locale: "en" | "ru"): Promise<void> {
    await act(async () => {
      await i18next.changeLanguage(locale);
    });
  }

  test("EN: the vanished archive and the busy staging draw the section's sentences with no way-back instruction", async () => {
    await setLocale("en");
    archivesAnswer = ARCHIVES;
    archiveDeleteRefusal = "not_found";
    const view = render(<LocaleProvider initialLocale="en"><DataSettingsSection /></LocaleProvider>);
    await view.findByText("1.2 KB", { exact: false });
    fireEvent.click(view.getAllByRole("button", { name: "Delete" })[0] as HTMLButtonElement);
    const confirm = view.getAllByRole("button", { name: "Delete" });
    expect(confirm.length).toBe(1);
    fireEvent.click(confirm[0] as HTMLButtonElement);
    expect(await view.findByText("This archive is no longer in the backups folder.")).toBeTruthy();
    // The recovery screen's sentence — way-back instruction included — never renders here.
    expect(view.queryByText('This file is no longer in the backups folder. Press "Back" — the list of backups refreshes.')).toBeNull();

    // The busy staging on the kept row: the section's followable sentence.
    archiveRestoreRefusal = "busy";
    fireEvent.click((await view.findAllByRole("button", { name: "Restore" }))[0] as HTMLButtonElement);
    const restoreConfirm = view.getAllByRole("button", { name: "Restore" });
    expect(restoreConfirm.length).toBe(1);
    fireEvent.click(restoreConfirm[0] as HTMLButtonElement);
    expect(await view.findByText("Another restore is already being prepared. Wait a moment and try again.")).toBeTruthy();
    expect(view.queryByText('Another restore is already being prepared. Wait a moment and press "Back".')).toBeNull();
    // The list stays under the sentence — the retry the sentence names is on it.
    expect(view.getByText("1.2 KB", { exact: false })).toBeTruthy();
    view.unmount();
  });

  test("RU: the vanished archive and the busy staging draw the section's sentences with no way-back instruction", async () => {
    await setLocale("ru");
    archivesAnswer = ARCHIVES;
    archiveDeleteRefusal = "not_found";
    const view = render(<LocaleProvider initialLocale="ru"><DataSettingsSection /></LocaleProvider>);
    await view.findByText("1.2 KB", { exact: false });
    fireEvent.click(view.getAllByRole("button", { name: "Удалить" })[0] as HTMLButtonElement);
    const confirm = view.getAllByRole("button", { name: "Удалить" });
    expect(confirm.length).toBe(1);
    fireEvent.click(confirm[0] as HTMLButtonElement);
    expect(await view.findByText("Этого архива больше нет в папке бэкапов.")).toBeTruthy();
    expect(view.queryByText("Этого файла больше нет в папке backups. Нажмите «Назад» — список копий обновится.")).toBeNull();

    archiveRestoreRefusal = "busy";
    fireEvent.click((await view.findAllByRole("button", { name: "Восстановить" }))[0] as HTMLButtonElement);
    const restoreConfirm = view.getAllByRole("button", { name: "Восстановить" });
    expect(restoreConfirm.length).toBe(1);
    fireEvent.click(restoreConfirm[0] as HTMLButtonElement);
    expect(await view.findByText("Другое восстановление уже готовится. Подождите немного и попробуйте снова.")).toBeTruthy();
    expect(view.queryByText("Другое восстановление уже готовится. Подождите немного и нажмите «Назад».")).toBeNull();
    expect(view.getByText("1.2 KB", { exact: false })).toBeTruthy();
    view.unmount();
  });

  test("the days field's accessible name says what it is for, EN and RU", async () => {
    await setLocale("en");
    const en = render(<LocaleProvider initialLocale="en"><DataSettingsSection /></LocaleProvider>);
    expect(await en.findByRole("textbox", { name: "Delete prompt traces older than this many days" })).toBeTruthy();
    en.unmount();

    await setLocale("ru");
    const ru = render(<LocaleProvider initialLocale="ru"><DataSettingsSection /></LocaleProvider>);
    expect(await ru.findByRole("textbox", { name: "Удалить трассировки промптов старше этого числа дней" })).toBeTruthy();
    ru.unmount();
  });
});

describe("the restart wait and the recorded outcome", () => {
  // RV-0 + RV-0b: while the staged notice is up the open page asks /health
  // exactly the way the loading placeholder does — every second — plus the
  // one distinction the placeholder can never have: the OLD server answers
  // ok through its whole exit grace (1.5 s after the restore answer), so a
  // 200 counts only when the recorded outcome it carries differs from the
  // one the page read right after staging. A network error, a plain 503 and
  // an unchanged record keep waiting; a changed record, a 503 carrying
  // `recovery` and a 500 reload ONCE; unmount stops the wait.

  /** Arms the poll under fake timers: click the armed confirm and drain the
   *  staging chain — the notice up, the post-staging record read, the first
   *  poll scheduled under the fake clock. */
  async function armRestartPoll(view: ReturnType<typeof render>, confirm: HTMLButtonElement): Promise<void> {
    fireEvent.click(confirm);
    await act(async () => {
      await drainMicrotasks();
    });
    expect(view.getByText("settings_data_restore_staged_title")).toBeTruthy();
  }

  /** One poll step on the fake clock: advance past the delay and drain the
   *  answer's chain before the next assertion reads the state. */
  async function pollOnce(): Promise<void> {
    await act(async () => {
      jest.advanceTimersByTime(RESTART_POLL_DELAY_MS);
      await drainMicrotasks();
    });
  }

  // The RV-0 pin, rewritten to the RV-0b rule — the SAME boundary (the
  // staged notice polls /health like the loading placeholder and reloads
  // once when Vibe Tavern is back), the new answer set.
  test("the staged notice polls /health: a 503 keeps asking; the first ok with the unchanged record does not reload", async () => {
    const reloadSpy = spyOn(window.location, "reload").mockImplementation(() => {});
    try {
      healthScript = [startingHealth(), okHealth(), okHealth()];
      restoreStatusReply = statusRecord(RESTORE_OUTCOME);
      const view = render(<DataSettingsSection />);
      const confirm = await stageRestoreToConfirm(view);
      jest.useFakeTimers();
      try {
        await armRestartPoll(view, confirm);

        // Poll 1 — the start's plain 503: waiting, no reload.
        await pollOnce();
        expect(healthCalls).toBe(1);
        expect(reloadSpy).not.toHaveBeenCalled();

        // Poll 2 — the OLD server's ok (the exit grace) with the record
        // unchanged: still no reload.
        await pollOnce();
        expect(healthCalls).toBe(2);
        expect(reloadSpy).not.toHaveBeenCalled();

        // Poll 3 still runs — the page keeps waiting.
        await pollOnce();
        expect(healthCalls).toBe(3);
        expect(reloadSpy).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    } finally {
      reloadSpy.mockRestore();
    }
  });

  test("an ok answer with a changed record reloads exactly once; a later answer does not reload again", async () => {
    const reloadSpy = spyOn(window.location, "reload").mockImplementation(() => {});
    try {
      healthScript = [okHealth(), okHealth()];
      restoreStatusReply = statusRecord(RESTORE_OUTCOME);
      const view = render(<DataSettingsSection />);
      const confirm = await stageRestoreToConfirm(view);
      jest.useFakeTimers();
      try {
        await armRestartPoll(view, confirm);

        // Poll 1 — the exit grace's ok, record unchanged: no reload.
        await pollOnce();
        expect(healthCalls).toBe(1);
        expect(reloadSpy).not.toHaveBeenCalled();

        // The route now answers the swap's record (nonce and finishedAt
        // differ) — what a restart that applied THIS restore serves.
        restoreStatusReply = statusRecord(RECORD_SWAPPED);

        // Poll 2 — the changed record: reload.
        await pollOnce();
        expect(healthCalls).toBe(2);
        expect(reloadSpy).toHaveBeenCalledTimes(1);

        // The reload owns the page from here: no further answer is asked
        // and no second reload fires.
        await act(async () => {
          jest.advanceTimersByTime(60_000);
        });
        expect(healthCalls).toBe(2);
        expect(reloadSpy).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    } finally {
      reloadSpy.mockRestore();
    }
  });

  test("a record absent after staging and present later is a change — one reload", async () => {
    const reloadSpy = spyOn(window.location, "reload").mockImplementation(() => {});
    try {
      healthScript = [okHealth()];
      restoreStatusReply = statusRecord(null);
      const view = render(<DataSettingsSection />);
      const confirm = await stageRestoreToConfirm(view);
      jest.useFakeTimers();
      try {
        await armRestartPoll(view, confirm);
        // The route starts answering the swap's record.
        restoreStatusReply = statusRecord(RECORD_SWAPPED);

        // The post-staging read found no record; the poll's read finds the
        // swap's — the reload fires on the FIRST poll, exactly once.
        await pollOnce();
        expect(healthCalls).toBe(1);
        expect(reloadSpy).toHaveBeenCalledTimes(1);
        await act(async () => {
          jest.advanceTimersByTime(60_000);
        });
        expect(reloadSpy).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    } finally {
      reloadSpy.mockRestore();
    }
  });

  test("a failed status read on an ok answer is not a change — the page keeps waiting", async () => {
    const reloadSpy = spyOn(window.location, "reload").mockImplementation(() => {});
    try {
      healthScript = [okHealth(), okHealth()];
      restoreStatusReply = statusRecord(RESTORE_OUTCOME);
      const view = render(<DataSettingsSection />);
      const confirm = await stageRestoreToConfirm(view);
      jest.useFakeTimers();
      try {
        await armRestartPoll(view, confirm);
        // The route goes down for the status read: every poll's record read
        // fails (null).
        restoreStatusReply = statusFailed();

        // Both polls' record reads fail (null): never a change, never a
        // reload, and the poll keeps running.
        await pollOnce();
        expect(healthCalls).toBe(1);
        expect(reloadSpy).not.toHaveBeenCalled();
        await pollOnce();
        expect(healthCalls).toBe(2);
        expect(reloadSpy).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    } finally {
      reloadSpy.mockRestore();
    }
  });

  test("a 503 whose body carries recovery reloads", async () => {
    const reloadSpy = spyOn(window.location, "reload").mockImplementation(() => {});
    try {
      healthScript = [startingHealth(), recoveryHealth()];
      const view = render(<DataSettingsSection />);
      const confirm = await stageRestoreToConfirm(view);
      jest.useFakeTimers();
      try {
        await armRestartPoll(view, confirm);

        // The plain starting 503 keeps waiting; the recovery screen's 503
        // (the start is over, 503 forever) is the return — reload.
        await pollOnce();
        expect(healthCalls).toBe(1);
        expect(reloadSpy).not.toHaveBeenCalled();
        await pollOnce();
        expect(healthCalls).toBe(2);
        expect(reloadSpy).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    } finally {
      reloadSpy.mockRestore();
    }
  });

  test("a 500 of any content type reloads — the error page tells the person what to do", async () => {
    const reloadSpy = spyOn(window.location, "reload").mockImplementation(() => {});
    try {
      healthScript = [errorPageHealth()];
      const view = render(<DataSettingsSection />);
      const confirm = await stageRestoreToConfirm(view);
      jest.useFakeTimers();
      try {
        await armRestartPoll(view, confirm);
        await pollOnce();
        expect(healthCalls).toBe(1);
        expect(reloadSpy).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    } finally {
      reloadSpy.mockRestore();
    }
  });

  test("a network error and a plain starting 503 keep the page waiting — no reload, polling continues", async () => {
    const reloadSpy = spyOn(window.location, "reload").mockImplementation(() => {});
    try {
      healthScript = [downHealth(), startingHealth()];
      const view = render(<DataSettingsSection />);
      const confirm = await stageRestoreToConfirm(view);
      jest.useFakeTimers();
      try {
        await armRestartPoll(view, confirm);

        // Poll 1 — the process is down (the fetch rejects): waiting.
        await pollOnce();
        expect(healthCalls).toBe(1);
        expect(reloadSpy).not.toHaveBeenCalled();

        // Poll 2 — the start's plain 503: waiting.
        await pollOnce();
        expect(healthCalls).toBe(2);
        expect(reloadSpy).not.toHaveBeenCalled();

        // Poll 3 still runs (the script is dry — the fetch parks, the
        // in-flight answer never resolving is exactly the down state).
        await pollOnce();
        expect(healthCalls).toBe(3);
        expect(reloadSpy).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    } finally {
      reloadSpy.mockRestore();
    }
  });

  test("unmount stops the wait: an answer that resolves after unmount never reloads, and no further poll is scheduled", async () => {
    const reloadSpy = spyOn(window.location, "reload").mockImplementation(() => {});
    try {
      // The poll's fetch parks; the released answer carries a PRESENT record
      // over a null post-staging read — a change that WOULD reload a page
      // still mounted.
      healthScript = [];
      restoreStatusReply = statusRecord(null);
      const view = render(<DataSettingsSection />);
      const confirm = await stageRestoreToConfirm(view);
      jest.useFakeTimers();
      try {
        await armRestartPoll(view, confirm);
        await act(async () => {
          jest.advanceTimersByTime(RESTART_POLL_DELAY_MS);
        });
        expect(healthCalls).toBe(1);
        expect(releaseHealth).not.toBeNull();

        // The user leaves the section while the answer is in flight.
        view.unmount();
        // The route now answers the swap's record — what the in-flight
        // answer's read would find.
        restoreStatusReply = statusRecord(RECORD_SWAPPED);
        await act(async () => {
          releaseHealth?.(okHealth());
          await drainMicrotasks();
        });
        expect(reloadSpy).not.toHaveBeenCalled();

        // No further poll was scheduled: the clock can run out entirely.
        await act(async () => {
          jest.advanceTimersByTime(60_000);
        });
        expect(healthCalls).toBe(1);
        expect(reloadSpy).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    } finally {
      reloadSpy.mockRestore();
    }
  });

  test("the Data section shows the outcome the restart recorded, with its detail line", async () => {
    // The fixture's reason is the incomplete-recovery one (RV-12 gave it its
    // own "did not finish" sentence); the boundary is unchanged: the failed
    // outcome renders ITS sentence with the server's detail line under it.
    restoreStatusAnswer = { ...RESTORE_OUTCOME, status: "failed", reason: "recovery_incomplete", detail: "a data file was held by another program" };
    const view = render(<DataSettingsSection />);
    expect(await view.findByText("settings_data_restore_outcome_incomplete")).toBeTruthy();
    expect(view.queryByText("settings_data_restore_outcome_failed")).toBeNull();
    // The server's own technical line rides under the sentence — the section's
    // refusal idiom (the mapped sentence, the technical line under it).
    expect(view.getByText("a data file was held by another program")).toBeTruthy();

    // An applied outcome gets its own sentence.
    view.unmount();
    restoreStatusAnswer = RESTORE_OUTCOME;
    const applied = render(<DataSettingsSection />);
    expect(await applied.findByText("settings_data_restore_outcome_applied")).toBeTruthy();

    // No record — no notice at all (a fresh install or a never-restored one).
    applied.unmount();
    restoreStatusAnswer = null;
    const empty = render(<DataSettingsSection />);
    expect(await empty.findByText("settings_data_usage_block")).toBeTruthy();
    expect(empty.queryByText("settings_data_restore_outcome_applied")).toBeNull();
    expect(empty.queryByText("settings_data_restore_outcome_failed")).toBeNull();
    expect(empty.queryByText("settings_data_restore_outcome_rolled_back")).toBeNull();
  });
});

describe("the outcome notice's counts and drift (RV-12)", () => {
  // RV-11's accounting rides an APPLIED merge outcome; RV-12 renders it in
  // plain words. Raw-key mode asserts WHICH part sentences render — every
  // zero part is omitted, every non-zero one present; the real EN/RU
  // sentences with their numbers are pinned in the describe below.
  const ACCOUNTING_SEVERAL = {
    conflictPolicy: "keep-both",
    applied: { inserted: 3, overwritten: 1, keptBoth: 2 },
    skippedEntities: { chats: 1 },
    skippedRows: { lorebook_entries: 2 },
    skippedJsonDocuments: { "experience_visuals.payload": 2 },
    promotedDependents: { characters: 1 },
    restoredTraceRows: {},
    lostDependentRows: { prompt_traces: 4 },
    missingFileItems: [{ root: "themes", id: "sunset" }],
    fileItems: { inserted: 1, overwritten: 0, keptBoth: 1, total: 2 },
  };

  /** One count everywhere it is measured — the singular side of the pins. */
  const ACCOUNTING_ONE = {
    conflictPolicy: "keep-current",
    applied: { inserted: 1, overwritten: 0, keptBoth: 1 },
    skippedEntities: {},
    skippedRows: { lorebook_entries: 1 },
    skippedJsonDocuments: {},
    promotedDependents: {},
    restoredTraceRows: {},
    lostDependentRows: {},
    missingFileItems: [],
    fileItems: { inserted: 1, overwritten: 0, keptBoth: 0, total: 1 },
  };

  test("an applied merge renders every non-zero accounting part", async () => {
    restoreStatusAnswer = { ...RESTORE_OUTCOME, mode: "merge", mergeAccounting: ACCOUNTING_SEVERAL };
    const view = render(<DataSettingsSection />);
    // BR-13: an applied MERGE takes the merge title — nothing was restarted.
    expect(await view.findByText("settings_data_restore_outcome_applied_merge")).toBeTruthy();
    expect(view.queryByText("settings_data_restore_outcome_applied")).toBeNull();
    expect(view.getByText("settings_data_restore_outcome_counts_added")).toBeTruthy();
    expect(view.getByText("settings_data_restore_outcome_counts_replaced")).toBeTruthy();
    expect(view.getByText("settings_data_restore_outcome_counts_kept_both")).toBeTruthy();
    expect(view.getByText("settings_data_restore_outcome_counts_files")).toBeTruthy();
    // The skip groups sum into one sentence (entities + rows).
    expect(view.getByText("settings_data_restore_outcome_counts_skipped")).toBeTruthy();
    expect(view.getByText("settings_data_restore_outcome_counts_kept_as_is")).toBeTruthy();
    expect(view.getByText("settings_data_restore_outcome_counts_not_carried")).toBeTruthy();
    expect(view.getByText("settings_data_restore_outcome_counts_missing_files")).toBeTruthy();
    // The swap-mechanics line belongs to records WITHOUT an accounting.
    expect(view.queryByText("settings_data_restore_outcome_counts_swapped")).toBeNull();
  });

  test("an applied merge with single counts renders the same parts; zero parts render none", async () => {
    restoreStatusAnswer = { ...RESTORE_OUTCOME, mode: "merge", mergeAccounting: ACCOUNTING_ONE };
    const view = render(<DataSettingsSection />);
    expect(await view.findByText("settings_data_restore_outcome_counts_added")).toBeTruthy();
    expect(view.getByText("settings_data_restore_outcome_counts_kept_both")).toBeTruthy();
    expect(view.getByText("settings_data_restore_outcome_counts_files")).toBeTruthy();
    expect(view.getByText("settings_data_restore_outcome_counts_skipped")).toBeTruthy();
    // Zero: nothing replaced, nothing carried verbatim, nothing lost, no
    // missing file references.
    expect(view.queryByText("settings_data_restore_outcome_counts_replaced")).toBeNull();
    expect(view.queryByText("settings_data_restore_outcome_counts_kept_as_is")).toBeNull();
    expect(view.queryByText("settings_data_restore_outcome_counts_not_carried")).toBeNull();
    expect(view.queryByText("settings_data_restore_outcome_counts_missing_files")).toBeNull();
  });

  test("an old applied record without an accounting shows the swap count only", async () => {
    restoreStatusAnswer = { ...RESTORE_OUTCOME, mode: "replace", appliedCount: 4 };
    const view = render(<DataSettingsSection />);
    expect(await view.findByText("settings_data_restore_outcome_applied")).toBeTruthy();
    expect(view.getByText("settings_data_restore_outcome_counts_swapped")).toBeTruthy();
    expect(view.queryByText("settings_data_restore_outcome_counts_added")).toBeNull();
    expect(view.queryByText("settings_data_restore_outcome_counts_files")).toBeNull();
  });

  test("rolled-back and failed records render no counts — their restores put nothing in place", async () => {
    restoreStatusAnswer = { ...RESTORE_OUTCOME, status: "rolled-back", reason: "swap_failed", appliedCount: 0 };
    const view = render(<DataSettingsSection />);
    expect(await view.findByText("settings_data_restore_outcome_rolled_back")).toBeTruthy();
    expect(view.queryByText("settings_data_restore_outcome_counts_swapped")).toBeNull();
    expect(view.queryByText("settings_data_restore_outcome_counts_added")).toBeNull();

    view.unmount();
    restoreStatusAnswer = { ...RESTORE_OUTCOME, status: "failed", reason: "swap_failed", appliedCount: 0 };
    const failed = render(<DataSettingsSection />);
    expect(await failed.findByText("settings_data_restore_outcome_failed")).toBeTruthy();
    expect(failed.queryByText("settings_data_restore_outcome_counts_swapped")).toBeNull();
    expect(failed.queryByText("settings_data_restore_outcome_counts_added")).toBeNull();
  });

  test("the record's drift reasons render their sentences beside the counts", async () => {
    restoreStatusAnswer = {
      ...RESTORE_OUTCOME,
      mode: "merge",
      mergeAccounting: { ...ACCOUNTING_SEVERAL, previewDrift: ["library_changed_during_staging", "library_changed_after_copy"] },
    };
    const view = render(<DataSettingsSection />);
    expect(await view.findByText("settings_data_restore_outcome_drift_during_staging")).toBeTruthy();
    expect(view.getByText("settings_data_restore_outcome_drift_after_copy")).toBeTruthy();
    // The drift alone must not lose the counts.
    expect(view.getByText("settings_data_restore_outcome_counts_added")).toBeTruthy();
  });

  test("a replace (or rolled-back) record with the changed-after-copy fact says so", async () => {
    // The applied replace shows its swap count beside the drift sentence; a
    // rolled-back record — nothing put in place — shows the drift alone.
    restoreStatusAnswer = { ...RESTORE_OUTCOME, libraryChangedAfterCopy: true as const };
    const view = render(<DataSettingsSection />);
    expect(await view.findByText("settings_data_restore_outcome_applied")).toBeTruthy();
    expect(view.getByText("settings_data_restore_outcome_drift_after_copy")).toBeTruthy();
    expect(view.getByText("settings_data_restore_outcome_counts_swapped")).toBeTruthy();
    expect(view.queryByText("settings_data_restore_outcome_counts_added")).toBeNull();

    view.unmount();
    restoreStatusAnswer = {
      ...RESTORE_OUTCOME,
      status: "rolled-back",
      reason: "swap_failed",
      appliedCount: 0,
      libraryChangedAfterCopy: true as const,
    };
    const rolled = render(<DataSettingsSection />);
    expect(await rolled.findByText("settings_data_restore_outcome_rolled_back")).toBeTruthy();
    expect(rolled.getByText("settings_data_restore_outcome_drift_after_copy")).toBeTruthy();
    expect(rolled.queryByText("settings_data_restore_outcome_counts_swapped")).toBeNull();
    expect(rolled.queryByText("settings_data_restore_outcome_counts_added")).toBeNull();
  });

  test("a failed restore with recovery_incomplete shows the incomplete sentence", async () => {
    restoreStatusAnswer = { ...RESTORE_OUTCOME, status: "failed", reason: "recovery_incomplete", detail: null };
    const view = render(<DataSettingsSection />);
    expect(await view.findByText("settings_data_restore_outcome_incomplete")).toBeTruthy();
    expect(view.queryByText("settings_data_restore_outcome_failed")).toBeNull();
    // A failed restore for any other reason keeps the failed sentence.
    view.unmount();
    restoreStatusAnswer = { ...RESTORE_OUTCOME, status: "failed", reason: "swap_failed", detail: null };
    const other = render(<DataSettingsSection />);
    expect(await other.findByText("settings_data_restore_outcome_failed")).toBeTruthy();
    expect(other.queryByText("settings_data_restore_outcome_incomplete")).toBeNull();
  });
});

describe("the forced start's warning (OF-6)", () => {
  test("a record with the start-anyway reason renders its own warning sentence, not the failed one", async () => {
    const detail =
      "a replaced folder (replaced-2026-12-13T07-38-35-826Z) stands in backups/ with no recorded applied restore naming it (the damaged marker file was set aside as pending-restore.json.set-aside-2026-12-13T07-40-00-000Z in backups; the start was made anyway by the user's explicit choice)";
    restoreStatusAnswer = { ...RESTORE_OUTCOME, status: "failed", reason: "damaged_marker_start_anyway", detail, appliedCount: 0 };
    const view = render(<DataSettingsSection />);
    expect(await view.findByText("settings_data_restore_outcome_started_over_damaged_marker")).toBeTruthy();
    expect(view.queryByText("settings_data_restore_outcome_failed")).toBeNull();
    expect(view.queryByText("settings_data_restore_outcome_incomplete")).toBeNull();
    // The technical line rides under the sentence — the unexplained material
    // and where the damaged marker went.
    expect(view.getByText(detail)).toBeTruthy();
    // Nothing was swapped into place — the forced start moved nothing.
    expect(view.queryByText("settings_data_restore_outcome_counts_swapped")).toBeNull();
  });

  test("the failed and incomplete sentences keep their reasons — the warning does not swallow them", async () => {
    restoreStatusAnswer = { ...RESTORE_OUTCOME, status: "failed", reason: "recovery_incomplete", detail: null, appliedCount: 0 };
    const view = render(<DataSettingsSection />);
    expect(await view.findByText("settings_data_restore_outcome_incomplete")).toBeTruthy();
    expect(view.queryByText("settings_data_restore_outcome_started_over_damaged_marker")).toBeNull();
    view.unmount();
    restoreStatusAnswer = { ...RESTORE_OUTCOME, status: "failed", reason: "corrupt_marker", detail: null, appliedCount: 0 };
    const failed = render(<DataSettingsSection />);
    expect(await failed.findByText("settings_data_restore_outcome_failed")).toBeTruthy();
    expect(failed.queryByText("settings_data_restore_outcome_started_over_damaged_marker")).toBeNull();
  });
});

describe("the outcome notice's sentences, English and Russian (RV-12)", () => {
  // The plural sentences with their true numbers, resolved through the REAL
  // bundled resources — the raw-key tests above pin which parts render, these
  // pin what the user actually reads for one and several counts, in both
  // locales (R13: the file restores the i18n state in afterAll).
  const ACCOUNTING_SEVERAL = {
    conflictPolicy: "keep-both",
    applied: { inserted: 3, overwritten: 1, keptBoth: 2 },
    skippedEntities: { chats: 1 },
    skippedRows: { lorebook_entries: 2 },
    skippedJsonDocuments: {},
    promotedDependents: {},
    restoredTraceRows: {},
    lostDependentRows: { prompt_traces: 4 },
    missingFileItems: [{ root: "themes", id: "sunset" }],
    fileItems: { inserted: 1, overwritten: 0, keptBoth: 1, total: 2 },
  };

  const ACCOUNTING_ONE = {
    conflictPolicy: "keep-current",
    applied: { inserted: 1, overwritten: 0, keptBoth: 1 },
    skippedEntities: {},
    skippedRows: {},
    skippedJsonDocuments: {},
    promotedDependents: {},
    restoredTraceRows: {},
    lostDependentRows: {},
    missingFileItems: [],
    fileItems: { inserted: 0, overwritten: 0, keptBoth: 0, total: 0 },
  };

  /** The shared i18next's language for the render (the once-only initI18n is
   *  already done at module scope; a switch goes through changeLanguage). */
  async function setLocale(locale: "en" | "ru"): Promise<void> {
    await act(async () => {
      await i18next.changeLanguage(locale);
    });
  }

  test("EN renders the applied merge's counts for one and several", async () => {
    await setLocale("en");
    restoreStatusAnswer = { ...RESTORE_OUTCOME, mode: "merge", mergeAccounting: ACCOUNTING_SEVERAL };
    const view = render(<LocaleProvider initialLocale="en"><DataSettingsSection /></LocaleProvider>);
    // BR-13: the applied merge's own title — the data is in place, nothing
    // was restarted.
    expect(await view.findByText("The backup is merged — the data is in place, nothing was restarted.")).toBeTruthy();
    expect(view.getByText("Added 3 from the backup.")).toBeTruthy();
    expect(view.getByText("Replaced 1 with the backup's version.")).toBeTruthy();
    expect(view.getByText("Kept both sides of 2 conflicts.")).toBeTruthy();
    expect(view.getByText("Themes and skills applied: 2.")).toBeTruthy();
    expect(view.getByText("Skipped (could not be merged in): 3.")).toBeTruthy();
    expect(view.getByText("Removed with the replaced data and not in the backup: 4.")).toBeTruthy();
    expect(view.getByText("References to files missing from both copies: 1.")).toBeTruthy();

    view.unmount();
    restoreStatusAnswer = { ...RESTORE_OUTCOME, mode: "merge", mergeAccounting: ACCOUNTING_ONE };
    const one = render(<LocaleProvider initialLocale="en"><DataSettingsSection /></LocaleProvider>);
    expect(await one.findByText("Added 1 from the backup.")).toBeTruthy();
    expect(one.getByText("Kept both sides of 1 conflict.")).toBeTruthy();
    expect(one.queryByText("Replaced 1 with the backup's version.")).toBeNull();
    // The file-only roots carried nothing — no file line.
    expect(one.queryByText("Themes and skills applied: 1.")).toBeNull();
  });

  test("RU renders the applied merge's counts for one and several", async () => {
    await setLocale("ru");
    restoreStatusAnswer = { ...RESTORE_OUTCOME, mode: "merge", mergeAccounting: ACCOUNTING_SEVERAL };
    const view = render(<LocaleProvider initialLocale="ru"><DataSettingsSection /></LocaleProvider>);
    // BR-13: the applied merge's own title — nothing was restarted.
    expect(await view.findByText("Слияние выполнено — данные на месте, ничего не перезапускалось.")).toBeTruthy();
    expect(view.getByText("Добавлено из копии: 3.")).toBeTruthy();
    expect(view.getByText("Заменено версией из копии: 1.")).toBeTruthy();
    expect(view.getByText("Сохранены обе стороны конфликтов: 2.")).toBeTruthy();
    expect(view.getByText("Тем и навыков перенесено: 2.")).toBeTruthy();
    expect(view.getByText("Пропущено (не удалось объединить): 3.")).toBeTruthy();
    expect(view.getByText("Удалено вместе с заменённым, а в копии этого нет: 4.")).toBeTruthy();
    expect(view.getByText("Ссылок на файлы, которых нет ни в одной копии: 1.")).toBeTruthy();

    view.unmount();
    restoreStatusAnswer = { ...RESTORE_OUTCOME, mode: "merge", mergeAccounting: ACCOUNTING_ONE };
    const one = render(<LocaleProvider initialLocale="ru"><DataSettingsSection /></LocaleProvider>);
    expect(await one.findByText("Добавлено из копии: 1.")).toBeTruthy();
    expect(one.getByText("Сохранены обе стороны конфликта: 1.")).toBeTruthy();
    expect(one.queryByText("Заменено версией из копии: 1.")).toBeNull();
  });

  test("rolled-back and failed say their sentences without any numbers, EN and RU", async () => {
    await setLocale("en");
    restoreStatusAnswer = { ...RESTORE_OUTCOME, status: "rolled-back", reason: "swap_failed", appliedCount: 0 };
    const view = render(<LocaleProvider initialLocale="en"><DataSettingsSection /></LocaleProvider>);
    expect(await view.findByText("The restore did not go through — your data was not touched.")).toBeTruthy();
    expect(view.queryByText("Added 3 from the backup.")).toBeNull();
    view.unmount();

    await setLocale("ru");
    restoreStatusAnswer = { ...RESTORE_OUTCOME, status: "failed", reason: "recovery_incomplete", appliedCount: 0 };
    const ru = render(<LocaleProvider initialLocale="ru"><DataSettingsSection /></LocaleProvider>);
    expect(await ru.findByText("Восстановление не завершилось — при следующем запуске Vibe Tavern завершит его или отменит.")).toBeTruthy();
    expect(ru.queryByText("Добавлено из копии: 3.")).toBeNull();
  });

  test("the forced start's warning names the may-have-reached truth, EN and RU (OF-6)", async () => {
    await setLocale("en");
    restoreStatusAnswer = { ...RESTORE_OUTCOME, status: "failed", reason: "damaged_marker_start_anyway", detail: null, appliedCount: 0 };
    const en = render(<LocaleProvider initialLocale="en"><DataSettingsSection /></LocaleProvider>);
    expect(await en.findByText("The replacement may have reached the database — check your data.")).toBeTruthy();
    en.unmount();

    await setLocale("ru");
    restoreStatusAnswer = { ...RESTORE_OUTCOME, status: "failed", reason: "damaged_marker_start_anyway", detail: null, appliedCount: 0 };
    const ru = render(<LocaleProvider initialLocale="ru"><DataSettingsSection /></LocaleProvider>);
    expect(await ru.findByText("Замена могла дойти до базы — проверьте данные.")).toBeTruthy();
  });
});

describe("trace cleanup", () => {
  test.each([200, 500])("a canceled loading preview stays closed after a late %i", async (status) => {
    parkNextCleanupPreview = true;
    const view = render(<DataSettingsSection />);
    fireEvent.click(await view.findByRole("button", { name: "settings_data_cleanup_all" }));
    await view.findByRole("button", { name: "cancel" });
    fireEvent.click(view.getByRole("button", { name: "cancel" }));
    expect(view.queryByRole("dialog")).toBeNull();
    await act(async () => {
      releaseCleanupPreview?.(Response.json(CLEANUP_PREVIEW, { status }));
      await drainMicrotasks();
    });
    expect(view.queryByRole("dialog")).toBeNull();
    expect(cleanupBodies).toEqual([]);
  });

  test("after cancel and reopen, the latest preview supplies the scope and token even if the old preview finishes last", async () => {
    parkNextCleanupPreview = true;
    const view = render(<DataSettingsSection />);
    fireEvent.click(await view.findByRole("button", { name: "settings_data_cleanup_all" }));
    fireEvent.click(await view.findByRole("button", { name: "cancel" }));
    // OF-11: the older-than row's button opens its preview - the row's own
    // name, no bare delete any more.
    fireEvent.click(view.getByRole("button", { name: "settings_data_cleanup_older" }));
    await view.findByText("settings_data_cleanup_traces_count");
    await act(async () => {
      releaseCleanupPreview?.();
      await drainMicrotasks();
    });
    expect(view.getByText("settings_data_cleanup_confirm_older_title")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "delete" }));
    await waitFor(() => expect(cleanupBodies).toEqual([
      JSON.stringify({ scope: { scope: "olderThan", olderThanDays: 30 }, previewToken: "cleanup-token-older" }),
    ]));
  });

  test("delete-all previews first, confirms with the numbers, runs, and refreshes the usage bars", async () => {
    const view = render(<DataSettingsSection />);
    // OF-10: expanded, the report reads once — the refresh after the cleanup
    // below is the second ask.
    fireEvent.click(view.getByRole("button", { name: "settings_data_usage_block" }));
    fireEvent.click(await view.findByRole("button", { name: "settings_data_cleanup_all" }));
    // The dry run rides the query string; the confirm shows its facts.
    expect(requests.some((entry) => entry.includes("/api/storage/traces/cleanup/preview?scope=all"))).toBe(true);
    expect(await view.findByText("settings_data_cleanup_confirm_all_title")).toBeTruthy();
    expect(view.getByText("settings_data_cleanup_traces_count")).toBeTruthy();
    expect(view.getByText("settings_data_cleanup_confirm_freed")).toBeTruthy();
    // The deferred chunk bytes ride their own sentence.
    expect(view.getByText("settings_data_cleanup_confirm_deferred")).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "delete" }));
    await waitFor(() => {
      expect(requests.some((entry) => entry === "POST /api/storage/traces/cleanup")).toBe(true);
    });
    // The section's usage bars re-read the report after the cleanup.
    await waitFor(() => expect(usageCalls).toBe(2));
  });

  // OF-11: the two action rows share one form — the action's button first,
  // its parameter after it — so the older-than action is the row's BUTTON
  // (its own label, not a bare "delete" trailing the unit word one word-gap
  // later), and the block's rows keep the sibling blocks' spacing (gap-2;
  // the old gap-1 + mt-1 put the two actions four pixels apart).
  test("the two action rows share one form: the action's button first, its parameter after it (OF-11)", async () => {
    const view = render(<DataSettingsSection />);
    const olderButton = await view.findByRole("button", { name: "settings_data_cleanup_older" });
    // The button leads its row; the parameter — the days stepper, then the
    // unit word — follows it in document order.
    const row = olderButton.parentElement as HTMLElement;
    expect(row.children[0]).toBe(olderButton);
    const stepperWrapper = row.children[1] as HTMLElement;
    expect(stepperWrapper.querySelector("input")?.getAttribute("aria-label")).toBe("settings_data_cleanup_days_aria");
    expect(row.children[2]?.textContent).toBe("settings_data_cleanup_days");
    // No delete-labeled button stands in the rows outside an open confirm.
    expect(view.queryByRole("button", { name: "delete" })).toBeNull();
    // The block's rows sit on the sibling blocks' spacing: exactly gap-2 on
    // the block, no extra offset on the first action row.
    const block = row.parentElement as HTMLElement;
    expect(block.className.split(/\s+/).filter((token) => token.startsWith("gap-"))).toEqual(["gap-2"]);
    const allRow = view.getByRole("button", { name: "settings_data_cleanup_all" }).parentElement as HTMLElement;
    expect(allRow.className.split(/\s+/).some((token) => token.startsWith("mt-"))).toBe(false);
  });

  test("the older-than action carries the days in its preview query", async () => {
    const view = render(<DataSettingsSection />);
    // OF-11: the older-than action carries its own label — the row's button.
    fireEvent.click(view.getByRole("button", { name: "settings_data_cleanup_older" }));
    expect(await view.findByText("settings_data_cleanup_confirm_older_title")).toBeTruthy();
    expect(requests.some((entry) => entry.includes("scope=olderThan&olderThanDays=30"))).toBe(true);
  });

  // RV-14: the run posts the confirmed scope WITH the preview's token; a set
  // changed under the confirm comes back as the named `preview_stale` 409 —
  // the block then opens a REFRESHED preview for a fresh confirmation, and
  // the reconfirmed run goes through.
  test("a set changed under the confirm is refused stale; the refreshed preview re-binds the run", async () => {
    cleanupStaleRunsLeft = 1;
    const view = render(<DataSettingsSection />);
    // OF-10: expanded, the report reads once — the refresh after the run
    // below is the second ask.
    fireEvent.click(view.getByRole("button", { name: "settings_data_usage_block" }));
    fireEvent.click(await view.findByRole("button", { name: "settings_data_cleanup_all" }));
    expect(await view.findByText("settings_data_cleanup_confirm_all_title")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "delete" }));
    // The refused run's body carried the scope AND the preview's token.
    await waitFor(() => expect(cleanupBodies.length).toBe(1));
    expect(cleanupBodies[0]).toBe(JSON.stringify({ scope: { scope: "all" }, previewToken: "cleanup-token-1" }));
    // The stale refusal re-opens a refreshed preview: a SECOND preview ask,
    // and the confirm comes back with the numbers ready again.
    await view.findByText("settings_data_cleanup_traces_count");
    expect(requests.filter((entry) => entry.includes("/api/storage/traces/cleanup/preview?scope=all")).length).toBe(2);
    // The reconfirmed run is bound to the refreshed token and goes through.
    fireEvent.click(view.getByRole("button", { name: "delete" }));
    await waitFor(() => expect(cleanupBodies.length).toBe(2));
    expect(cleanupBodies[1]).toBe(JSON.stringify({ scope: { scope: "all" }, previewToken: "cleanup-token-1" }));
    // The section's usage bars re-read the report after the completed run.
    await waitFor(() => expect(usageCalls).toBe(2));
  });

  // FIX-V1 (finding 1, live defect): the days input rendered 14 px wide — the
  // wrapper's `w-20` (80 px) is consumed by the NumberInput primitive's own
  // chrome (two w-8 stepper buttons = 64 px + a 1 px border on each side),
  // leaving 14 px for an input whose value "30" needs 20 px, so the user read
  // "3". The pin is the COMPOSED class arithmetic, not a bare class name: the
  // wrapper class parsed from the rendered DOM must leave the input at least
  // four digits at the measured ~10 px/digit (tabular-nums) plus the input's
  // own px-1 padding. If the primitive's chrome changes, this budget must be
  // re-derived — that is the pin's job.
  test("the days input's wrapper leaves room for the full four-digit value in the composed class budget", async () => {
    const view = render(<DataSettingsSection />);
    const input = (await view.findByLabelText("settings_data_cleanup_days_aria")) as HTMLInputElement;
    const wrapper = input.parentElement as HTMLElement;
    const widthClass = /(?:^|\s)w-(\d+)(?:\s|$)/.exec(wrapper.className);
    expect(widthClass).toBeTruthy();
    const wrapperPx = Number(widthClass?.[1]) * 4;
    // The primitive's fixed chrome: two w-8 stepper buttons + 1 px border per side.
    const inputPx = wrapperPx - 2 * 32 - 2;
    // "30" measured 20 px wide live (~10 px/digit); four digits + px-1 padding must fit.
    expect(inputPx - 8).toBeGreaterThanOrEqual(4 * 10);
  });

  // OF-5: the days input's accessible name says what the field is FOR — the
  // old one was the bare unit word the visible row already carries
  // ("days" / "30 days"), which names nothing on its own.
  test("the days field carries the descriptive accessible name", async () => {
    const view = render(<DataSettingsSection />);
    const input = (await view.findByLabelText("settings_data_cleanup_days_aria")) as HTMLInputElement;
    expect(input.tagName).toBe("INPUT");
    // The old count-only name no longer names the input; the visible unit
    // word stays as the row's text beside the field.
    expect(view.queryByLabelText("settings_data_cleanup_days")).toBeNull();
    expect(view.getByText("settings_data_cleanup_days")).toBeTruthy();
  });

  // OF-5: the confirm's delete WAITS for the preview — disabled while the dry
  // run is in flight (a confirm without its numbers did nothing silently),
  // enabled once the numbers arrive.
  test("the confirm's delete waits for the preview: disabled while it loads, enabled when the numbers arrive", async () => {
    parkNextCleanupPreview = true;
    const view = render(<DataSettingsSection />);
    fireEvent.click(view.getByRole("button", { name: "settings_data_cleanup_older" }));
    // The confirm is open while the dry run is still parked in flight.
    expect(await view.findByText("settings_data_usage_loading")).toBeTruthy();
    const confirm = view.getByRole("button", { name: "delete" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    releaseCleanupPreview?.();
    expect(await view.findByText("settings_data_cleanup_traces_count")).toBeTruthy();
    expect((view.getByRole("button", { name: "delete" }) as HTMLButtonElement).disabled).toBe(false);
  });

  // OF-8: the waiting delete must LOOK disabled, not only be disabled — the
  // dimming utilities (PromptModal's footer-primary idiom) ride the shared
  // confirm's primary constants. The look's full class string is pinned in
  // the shared modal's own test; here the section pins it in its two
  // waiting states — while the preview loads, and after a failed preview.
  test("the confirm's delete shows its disabled look while the preview loads (OF-8)", async () => {
    parkNextCleanupPreview = true;
    const view = render(<DataSettingsSection />);
    fireEvent.click(view.getByRole("button", { name: "settings_data_cleanup_older" }));
    expect(await view.findByText("settings_data_usage_loading")).toBeTruthy();
    const confirm = view.getByRole("button", { name: "delete" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(confirm.className).toContain("disabled:opacity-40");
    expect(confirm.className).toContain("disabled:cursor-not-allowed");
    releaseCleanupPreview?.();
    // The look is the disabled state's own: once the numbers arrive the
    // confirm goes back to its ready face (the dimming utilities stay in the
    // class string — they only take effect while disabled).
    expect(await view.findByText("settings_data_cleanup_traces_count")).toBeTruthy();
    expect((view.getByRole("button", { name: "delete" }) as HTMLButtonElement).disabled).toBe(false);
  });

  test("after a failed preview the confirm's delete no longer looks ready to press (OF-8)", async () => {
    failNextCleanupPreview = true;
    const view = render(<DataSettingsSection />);
    fireEvent.click(view.getByRole("button", { name: "settings_data_cleanup_older" }));
    // The failed preview's error body stands in place of the numbers — and
    // the confirm keeps its disabled look: nothing to confirm, cancel and
    // reopen.
    expect(await view.findByText("settings_data_cleanup_failed")).toBeTruthy();
    const confirm = view.getByRole("button", { name: "delete" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(confirm.className).toContain("disabled:opacity-40");
    expect(confirm.className).toContain("disabled:cursor-not-allowed");
  });
});

describe("the preparation's steps display (OF-13)", () => {
  // The server's progress record (the wire answer the mock carries): the
  // validating preview (the mode still null — nothing is confirmed), the
  // staging facts with the mode named, and the staged completion the poll
  // turns into the restart notice. The step list with each entry's state IS
  // the server's — the display renders it as it arrives. (BR-13c removed the
  // repeated step flag and the second-pass sentences with it.)
  const PROGRESS_VALIDATING = {
    active: true,
    staged: false,
    operation: "upload",
    mode: null,
    phase: "validating",
    elapsedMs: 65_000,
    steps: [
      { step: "extract", state: "running", share: null },
      { step: "checks", state: "waiting", share: null },
      { step: "database", state: "waiting", share: null },
      { step: "merge-analysis", state: "waiting", share: null },
    ],
  };
  const PROGRESS_STAGING = {
    active: true,
    staged: false,
    operation: "upload",
    mode: "replace",
    phase: "staging",
    elapsedMs: 125_000,
    steps: [
      { step: "extract", state: "done", share: null },
      { step: "checks", state: "done", share: null },
      { step: "database", state: "done", share: null },
      { step: "restore-point", state: "running", share: null },
      { step: "retention", state: "waiting", share: null },
      { step: "marker", state: "waiting", share: null },
    ],
  };
  /** The staging's restore-point step counting through its packing loop. The
   *  numbers are five digits on purpose (OF-13 round 3 — the owner's live
   *  defect read five bare digits in a row): bare digits and the language's
   *  grouped form differ, so the sentence test below pins the grouping, not
   *  just the sentence. */
  const SHARE_DONE = 12_345;
  const SHARE_TOTAL = 67_890;
  const PROGRESS_WITH_SHARE = {
    ...PROGRESS_STAGING,
    steps: PROGRESS_STAGING.steps.map((entry) => (entry.step === "restore-point" ? { ...entry, share: { done: SHARE_DONE, total: SHARE_TOTAL } } : entry)),
  };
  /** The round-4 records: small totals ON PURPOSE. A five-digit total cannot
   *  see a plural regression — every form of the sentence reads the same
   *  there (that is how 7b1e8f980 shipped green). A total of 21 takes the
   *  Russian one-form's ending, a total of 1 the English one's noun; the
   *  grouped string count that commit handed the translation read the base
   *  key's form instead. */
  const withShare = (done: number, total: number) => ({
    ...PROGRESS_STAGING,
    steps: PROGRESS_STAGING.steps.map((entry) => (entry.step === "restore-point" ? { ...entry, share: { done, total } } : entry)),
  });
  const PROGRESS_SHARE_TOTAL_21 = withShare(20, 21);
  const PROGRESS_SHARE_TOTAL_1 = withShare(0, 1);
  const PROGRESS_STAGED = { active: false, staged: true, operation: null, mode: null, phase: null, elapsedMs: null, steps: [] };

  test("a preview validation draws the running time and the list alone — no lead, no next, no stop", async () => {
    parkNextValidate = true;
    progressAnswer = PROGRESS_VALIDATING;
    const view = render(<DataSettingsSection />);
    // Pick → the upload settles → the validating phase (the validate POST
    // parked, so the phase stands for the assertions).
    fireEvent.click(await view.findByRole("button", { name: "settings_data_restore_pick" }));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [pickedFile()] } });
    expect(await view.findByText("settings_data_restore_uploading")).toBeTruthy();

    // The section's poll answers the record: the spinner line with the
    // running time, and the validation's step list under it.
    await waitFor(() => expect(view.getByText("settings_data_restore_step_extracting")).toBeTruthy(), { timeout: 3000 });
    expect(view.getByRole("timer")).toBeTruthy();
    // A closed page loses its preview and a finished validation shows a
    // question — nothing here may promise that the page can be closed or
    // that the application will close.
    expect(view.queryByText("settings_data_restore_progress_lead")).toBeNull();
    expect(view.queryByText("settings_data_restore_progress_next")).toBeNull();
    expect(view.queryByText("settings_data_restore_progress_stop")).toBeNull();
    // The time's label is the validation's own (item 7b).
    expect(view.getByRole("timer").getAttribute("aria-label")).toBe("settings_data_restore_progress_validation_elapsed_aria");
    // This page drives the wait (the block's display hold) — the midway
    // panel at the top stands down.
    expect(view.queryByText("restore_progress_title")).toBeNull();
    // The old busy sentence with its promise of a couple of minutes is no
    // longer drawn here.
    expect(view.queryByText("recovery_staging")).toBeNull();

    // Released, the preview takes the phase's place (the refusal-free path).
    await act(async () => {
      releaseValidate?.();
      await drainMicrotasks();
    });
    expect(await view.findByText("settings_data_restore_preview_title_versioned")).toBeTruthy();
  });

  test("a staging draws the lead, the list in the server's order, and the two sentences — the busy sentence is gone", async () => {
    parkNextRestore = true;
    progressAnswer = PROGRESS_STAGING;
    const view = render(<DataSettingsSection />);
    const confirm = await stageRestoreToConfirm(view);
    fireEvent.click(confirm);
    // The spinner line with the running time, the lead above the list.
    await waitFor(() => expect(view.getByRole("timer")).toBeTruthy(), { timeout: 3000 });
    expect(view.getByText("settings_data_restore_progress_lead")).toBeTruthy();
    expect(view.getByRole("timer").getAttribute("aria-label")).toBe("settings_data_restore_progress_elapsed_aria");
    // The list in the record's order; no old busy sentence anywhere.
    expect(view.getByText("settings_data_restore_step_restore_point")).toBeTruthy();
    expect(view.queryByText("recovery_staging")).toBeNull();
    // The two sentences under the list: what happens when the preparation
    // completes, and what a stop before the end does.
    expect(view.getByText("settings_data_restore_progress_next")).toBeTruthy();
    expect(view.getByText("settings_data_restore_progress_stop")).toBeTruthy();
    // This page drives the wait — no midway panel.
    expect(view.queryByText("restore_progress_title")).toBeNull();

    // Released, the staging's own answer brings the restart notice — the
    // same non-dismissable swap, with the record's staged fact unneeded.
    await act(async () => {
      releaseRestore?.();
      await drainMicrotasks();
    });
    expect(await view.findByText("settings_data_restore_staged_title")).toBeTruthy();
  });

  test("the list is drawn in the server's order with done, running and waiting marked", async () => {
    progressAnswer = PROGRESS_STAGING;
    const view = render(<DataSettingsSection />);
    await waitFor(() => expect(view.getByText("settings_data_restore_step_restore_point")).toBeTruthy(), { timeout: 3000 });

    // The live region's list, read top to bottom: the validation's three
    // steps, the restore point running, retention and marker waiting — the
    // record's order, nothing re-derived here.
    const listText = document.querySelector("[aria-live='polite'] ol")?.textContent ?? "";
    const order = [
      "settings_data_restore_step_extracting",
      "settings_data_restore_step_checking",
      "settings_data_restore_step_database",
      "settings_data_restore_step_restore_point",
      "settings_data_restore_step_retention",
      "settings_data_restore_step_marker",
    ].map((key) => listText.indexOf(key));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);

    // The states carry their words for assistive technology: three done,
    // one running, no word on the waiting entries.
    expect(view.getAllByText("settings_data_restore_step_done_aria")).toHaveLength(3);
    expect(view.getAllByText("settings_data_restore_step_running_aria")).toHaveLength(1);
    // The running step is in normal text; the rest are dimmed.
    const runningRow = view.getByText("settings_data_restore_step_restore_point").closest("span");
    expect(runningRow?.className).toContain("text-t1");
    const doneRow = view.getByText("settings_data_restore_step_extracting").closest("span");
    expect(doneRow?.className).toContain("text-t3");
    // A finished step carries its check.
    expect(doneRow?.parentElement?.querySelector("svg")).not.toBeNull();
    // The share renders only where the record carries one — this record's
    // restore-point step counts nothing yet.
    expect(view.queryByText("settings_data_restore_progress_files")).toBeNull();
  });

  test("the share renders on the counted running step alone", async () => {
    progressAnswer = PROGRESS_WITH_SHARE;
    const view = render(<DataSettingsSection />);
    await waitFor(() => expect(view.getByText("settings_data_restore_step_restore_point")).toBeTruthy(), { timeout: 3000 });
    // The share rides the RUNNING step's row (raw key here — the numbers
    // are pinned in the EN/RU sentence test below); no other row, no share
    // outside the list.
    const listText = document.querySelector("[aria-live='polite'] ol")?.textContent ?? "";
    expect(listText).toContain("settings_data_restore_progress_files");
    const bodyText = document.body.textContent ?? "";
    expect(bodyText.indexOf("settings_data_restore_progress_files")).toBe(bodyText.lastIndexOf("settings_data_restore_progress_files"));
    // The share sits INSIDE the live region (it rides the running step's
    // row) but is not announced: it changes many times a second while the
    // loop counts, and the running step is announced ONCE per step — the
    // element carries aria-hidden, the step's sentence and its state word
    // stay announced.
    const share = view.getByText("settings_data_restore_progress_files");
    expect(share.getAttribute("aria-hidden")).toBe("true");
    expect(view.getByText("settings_data_restore_step_restore_point").getAttribute("aria-hidden")).toBeNull();
    expect(view.getByText("settings_data_restore_step_running_aria").getAttribute("aria-hidden")).toBeNull();
  });

  test("the running time moves every second between answers and is set right by them", async () => {
    // The record's base is two minutes — the first poll's answer sets the
    // readout to it; then the route parks (a real server would keep
    // answering, each answer setting the time right again): what moves the
    // readout between two answers is the display's own one-second ticker.
    // (The exact first readout is not pinned — under load the assertion can
    // land past the first second's boundary; the MECHANISM is the pin.)
    progressAnswer = { ...PROGRESS_STAGING, elapsedMs: 120_000 };
    parkProgressAfterFirst = true;
    const view = render(<DataSettingsSection />);
    await waitFor(() => expect(view.getByRole("timer")).toBeTruthy(), { timeout: 3000 });
    const before = view.getByRole("timer").textContent;
    expect(before).toMatch(/^\d{2,}:\d{2}$/);
    // The production interval is the real 1 s (the OF-13 deviation: fake
    // timers hang RTL's waitFor in this environment); the wait is the
    // resolved state at the real clock, with the generous bound.
    await waitFor(
      () => {
        expect(view.getByRole("timer").textContent).not.toBe(before);
      },
      { timeout: 3000 },
    );
  });

  test("a page opened while a preparation runs shows the same display, and its completion flips to the notice", async () => {
    progressAnswer = PROGRESS_STAGING;
    // The route answers the running record ONCE (the display's frame) and
    // parks the next ask — the completion below releases it (the running
    // time pin's shape).
    parkProgressAfterFirst = true;
    const view = render(<DataSettingsSection />);
    // Before the first poll: nothing (the panel is the poll's answer, never
    // a guess).
    expect(view.queryByText("restore_progress_title")).toBeNull();
    // The poll fires on the real clock: the midway panel at the top shows
    // the same display the confirming page draws — the panel's first line
    // is the display's time line, and the panel has NO title of its own
    // (its lead already opens the staging; a title would say it twice).
    await waitFor(() => expect(view.getByRole("timer")).toBeTruthy(), { timeout: 3000 });
    expect(view.queryByText("restore_progress_title")).toBeNull();
    expect(view.getByText("settings_data_restore_step_restore_point")).toBeTruthy();
    expect(view.getByText("settings_data_restore_progress_lead")).toBeTruthy();
    // The section's own blocks stay around it (nothing is swapped out for a
    // running preparation — only the completion does that).
    expect(view.getByText("settings_data_restore_block")).toBeTruthy();

    // The completion: the staged fact flips THIS page to the restart
    // notice, exactly like the page that confirmed the restore — and the
    // panel is gone with it. The flip rides the poll's NEXT answer — the
    // very ask the route parks — so the parked ask IS the completion the
    // component awaits: flip the answer, release the ask, and the flip
    // lands with no timing in its path at all (the old shape awaited it
    // through `findByText`, whose 1 s default bound equals the poll's own
    // production interval — zero margin by construction, and the full
    // suite's eight-worker load pushed the flip past the bound and lost
    // the race).
    await waitFor(() => expect(releaseProgress).not.toBeNull(), { timeout: 3000 });
    progressAnswer = PROGRESS_STAGED;
    await act(async () => {
      releaseProgress?.();
      await drainMicrotasks();
    });
    expect(view.getByText("settings_data_restore_staged_title")).toBeTruthy();
    expect(view.queryByText("restore_progress_title")).toBeNull();
    // The notice's own /health wait took the page over: the poll keeps
    // asking (the answer script is dry, so the ask parks — the healthCalls
    // count is the fact). The poll's interval is the production 1 s, so the
    // wait is the resolved state at the real clock, with the generous bound.
    await waitFor(() => expect(healthCalls).toBe(1), { timeout: 3000 });
  });

  test("the archives list's busy staging draws the display; the midway panel stands down", async () => {
    archivesAnswer = [ARCHIVES[0]];
    parkNextArchiveRestore = true;
    progressAnswer = { ...PROGRESS_STAGING, operation: "archive-list", mode: "replace" };
    const view = render(<DataSettingsSection />);
    const restoreButtons = await view.findAllByRole("button", { name: "recovery_restore_choose" });
    fireEvent.click(restoreButtons[0] as HTMLButtonElement);
    const confirm = view.getAllByRole("button", { name: "recovery_restore_choose" });
    expect(confirm.length).toBe(1);
    fireEvent.click(confirm[0] as HTMLButtonElement);
    // The live display in place of the old busy sentence.
    await waitFor(() => expect(view.getByRole("timer")).toBeTruthy(), { timeout: 3000 });
    await waitFor(() => expect(view.getByText("settings_data_restore_step_restore_point")).toBeTruthy(), { timeout: 3000 });
    expect(view.queryByText("recovery_staging")).toBeNull();
    // This page drives the wait — no midway panel.
    expect(view.queryByText("restore_progress_title")).toBeNull();
    // Released, the notice takes over.
    await act(async () => {
      releaseArchiveRestore?.();
      await drainMicrotasks();
    });
    expect(await view.findByText("settings_data_restore_staged_title")).toBeTruthy();
  });

  test("the section's progress poll stops asking when the section unmounts", async () => {
    progressAnswer = PROGRESS_STAGING;
    const view = render(<DataSettingsSection />);
    // Two settled answers prove the poll is running (the interval is the
    // real 1 s — the resolved state at the real clock).
    await waitFor(() => expect(progressCalls).toBeGreaterThanOrEqual(2), { timeout: 4000 });
    view.unmount();
    // The inverse observation: watch a full interval (plus a margin) and
    // assert no further ask lands — the unmount stopped the asking.
    const atUnmount = progressCalls;
    const deadline = Date.now() + 1800;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(progressCalls).toBe(atUnmount);
  });

  test("the preparation's sentences are the owner's to read, English and Russian", async () => {
    progressAnswer = PROGRESS_WITH_SHARE;
    await act(async () => {
      await i18next.changeLanguage("en");
    });
    const en = render(
      <LocaleProvider initialLocale="en">
        <DataSettingsSection />
      </LocaleProvider>,
    );
    // The panel draws no title of its own — its first line is the display's
    // time line, the lead under it opens the staging (a title would repeat
    // the lead's opening words twice); the lead's arrival is the panel's.
    // The lead, the running step with its share, and the two sentences
    // under the list — the copy file's EN drafts verbatim.
    await waitFor(() => expect(en.getByText("Preparing the restore — it runs in the application itself; the page can be closed and the phone locked.")).toBeTruthy(), { timeout: 3000 });
    expect(en.queryByText("Preparing the restore…")).toBeNull();
    expect(en.getByText("Writing the restore point")).toBeTruthy();
    // The share's two numbers carry the interface language's digit grouping —
    // the expected sentence is built from the locale file's OWN `_other`
    // value (a numeric 67890 lands in the other-form) with the SAME formatter
    // the display formats with, for the SAME numbers (no hand-written
    // separator, no hand-written ending).
    expect(en.getByText(shareSentence(enLocale["settings_data_restore_progress_files_other"], SHARE_DONE, SHARE_TOTAL, "en"), { normalizer: (text) => text })).toBeTruthy();
    expect(en.getByText("When everything is ready, Vibe Tavern closes by itself — start it again, and the restore applies.")).toBeTruthy();
    expect(en.getByText("If you stop now, nothing is applied — the data stays as it is.")).toBeTruthy();
    en.unmount();

    await act(async () => {
      await i18next.changeLanguage("ru");
    });
    const ru = render(
      <LocaleProvider initialLocale="ru">
        <DataSettingsSection />
      </LocaleProvider>,
    );
    await waitFor(() => expect(ru.getByText("Готовлю восстановление — это идёт в самом приложении, страницу можно закрыть, а телефон заблокировать.")).toBeTruthy(), { timeout: 3000 });
    expect(ru.queryByText("Готовлю восстановление…")).toBeNull();
    expect(ru.getByText("Создаю точку восстановления")).toBeTruthy();
    // The Russian groups the way the Russian formatter groups (the no-break
    // space between the digit groups) — same formatter, same numbers; a
    // numeric 67890 lands in the many-form, and the needle takes the
    // file's own `_many` value. The identity normalizer keeps the comparison
    // raw: RTL's default matcher collapses whitespace on the ELEMENT side
    // only, which would erase the no-break spaces from the rendered sentence
    // while the needle keeps them — the raw comparison pins that the DOM
    // carries exactly the separator the formatter produces.
    expect(ru.getByText(shareSentence(ruLocale["settings_data_restore_progress_files_many"], SHARE_DONE, SHARE_TOTAL, "ru"), { normalizer: (text) => text })).toBeTruthy();
    expect(ru.getByText("Когда всё будет готово, Vibe Tavern закроется сам — запустите его заново, и восстановление применится.")).toBeTruthy();
    expect(ru.getByText("Если остановить сейчас, ничего не применится — данные останутся как есть.")).toBeTruthy();
    ru.unmount();
  });

  test("the share's count stays a number — the plural ending follows it, the grouped spelling rides {total} (OF-13 round 4)", async () => {
    // 7b1e8f980 handed the translation the GROUPED STRING as the count — and
    // a string count never selects a plural form in i18next: the base key
    // read after 21 in Russian and after 1 in English. The count goes back
    // to being a NUMBER (it alone chooses the form); the grouped spelling of
    // the total travels in its own `{total}` interpolation variable. Both
    // needles here are red on that commit and green now.
    progressAnswer = PROGRESS_SHARE_TOTAL_21;
    await act(async () => {
      await i18next.changeLanguage("ru");
    });
    const ru = render(
      <LocaleProvider initialLocale="ru">
        <DataSettingsSection />
      </LocaleProvider>,
    );
    // A total of 21 takes the Russian one-form: the needle is the locale
    // file's own `_one` value (ending and all) over the grouped numbers.
    const ruNeedle = shareSentence(ruLocale["settings_data_restore_progress_files_one"], 20, 21, "ru");
    await waitFor(() => expect(ru.getByText(ruNeedle, { normalizer: (text) => text })).toBeTruthy(), { timeout: 3000 });
    ru.unmount();

    progressAnswer = PROGRESS_SHARE_TOTAL_1;
    await act(async () => {
      await i18next.changeLanguage("en");
    });
    const en = render(
      <LocaleProvider initialLocale="en">
        <DataSettingsSection />
      </LocaleProvider>,
    );
    // A total of 1 takes the English one-form's noun ("file") — the string
    // count of 7b1e8f980 read the base key's plural noun instead.
    const enNeedle = shareSentence(enLocale["settings_data_restore_progress_files_one"], 0, 1, "en");
    await waitFor(() => expect(en.getByText(enNeedle, { normalizer: (text) => text })).toBeTruthy(), { timeout: 3000 });
    en.unmount();
  });
});
