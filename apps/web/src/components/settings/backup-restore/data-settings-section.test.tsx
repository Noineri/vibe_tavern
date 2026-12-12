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
 * like the loading placeholder: 503 keeps asking, a 200 reloads once) and
 * the recorded outcome notice the section shows after the reload.
 */

import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { useDomEnv } from "../../../../test/dom-env.js";

useDomEnv({ failOnNetwork: true });

const { render, fireEvent, waitFor } = await import("@testing-library/react");
const { DataSettingsSection, registerDataSettingsSection } = await import("./data-settings-section.js");
const { SettingsModal } = await import("../../modals/SettingsModal.js");
const { TooltipProvider } = await import("../../shared/Tooltip.js");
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
  },
  {
    name: "pre-restore-2026-12-02T00-00-00-000Z.vtbackup",
    size: 4567,
    modifiedAt: "2026-12-02T00:00:00.000Z",
    archivedAt: "2026-12-02T00:00:00.000Z",
    kind: "pre-restore",
  },
];

const CLEANUP_PREVIEW = { scope: "all", traceCount: 3, estimatedFreeableBytes: 30_000, deferredChunkBytes: 500 };

let requests: string[];
let usageCalls: number;
let archivesAnswer: readonly { name: string; size: number; modifiedAt: string; archivedAt: string; kind: string }[] = [];
/** The list's per-request direct-local fact (RV-0) — flipped by the remote tests. */
let archivesDirectLocal = true;
/** The validate route's answer — flipped to a remote or zero-conflict preview per test. */
let validateAnswer: Record<string, unknown> = PREVIEW;
/** The restore-status route's answer — the recorded outcome after a restart. */
let restoreStatusAnswer: unknown = null;
/** GET /health's status while the staged notice polls it (503 = still starting). */
let healthStatus = 503;
let healthCalls = 0;
/** The bodies the section actually PUT on the wire — the router records them. */
let backupBodies: unknown[] = [];
let restoreBodies: unknown[] = [];
/** When set, the next chunk POST parks until the test releases it — the mid-upload frame the progress assertions read. */
let parkNextChunk = false;
let releaseChunk: (() => void) | null = null;
let restoreStagedAnswer: Record<string, unknown> = { restartRequired: true, name: "auto-2026-12-01T00-00-00-000Z.vtbackup", kind: "db-only", createdAt: null };

function reply(payload: unknown): Response {
  return Response.json(payload);
}

beforeEach(() => {
  globalThis.fetch = originalFetch;
  useModalStore.setState(initialStore, true);
  useBootstrapStore.setState(initialBootstrap, true);
  requests = [];
  usageCalls = 0;
  archivesAnswer = [];
  archivesDirectLocal = true;
  validateAnswer = PREVIEW;
  restoreStatusAnswer = null;
  healthStatus = 503;
  healthCalls = 0;
  backupBodies = [];
  restoreBodies = [];
  parkNextChunk = false;
  releaseChunk = null;
  restoreStagedAnswer = { restartRequired: true, name: ARCHIVES[0]?.name, kind: "db-only", createdAt: null };
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    requests.push(`${method} ${url}`);
    if (method === "GET" && url.includes("/api/storage/usage")) { usageCalls += 1; return reply(USAGE); }
    if (method === "GET" && url.includes("/api/storage/traces/cleanup/preview")) return reply(CLEANUP_PREVIEW);
    if (method === "POST" && url.includes("/api/storage/traces/cleanup")) {
      return reply({ ...CLEANUP_PREVIEW, deletedTraceCount: 3, vacuumed: true });
    }
    if (method === "POST" && url === "/api/backup") {
      backupBodies.push(init?.body);
      return new Response(new Uint8Array([0x50, 0x4b]), {
        status: 200,
        headers: { "Content-Type": "application/zip", "Content-Disposition": 'attachment; filename="vibe-tavern-1.vtbackup"' },
      });
    }
    if (method === "POST" && url === "/api/backup/upload") return reply({ uploadId: "upload-1" });
    if (method === "POST" && url.includes("/api/backup/upload/upload-1/chunk")) {
      if (parkNextChunk) {
        parkNextChunk = false;
        await new Promise<void>((resolve) => { releaseChunk = resolve; });
      }
      return reply({ stagedBytes: 1024 });
    }
    if (method === "POST" && url.includes("/api/backup/upload/upload-1/complete")) {
      return reply({ uploadId: "upload-1", size: 1024, sha256: "a".repeat(64) });
    }
    if (method === "POST" && url.includes("/api/backup/upload/validate")) return reply(validateAnswer);
    if (method === "POST" && url === "/api/backup/restore") {
      restoreBodies.push(init?.body);
      return reply({ restartRequired: true });
    }
    if (method === "POST" && url === "/api/backup/archives/restore") return reply(restoreStagedAnswer);
    if (method === "GET" && url === "/api/backup/archives") return reply({ archives: archivesAnswer, directLocal: archivesDirectLocal });
    if (method === "GET" && url === "/api/backup/restore/status") return reply(restoreStatusAnswer);
    if (method === "GET" && url === "/health") {
      healthCalls += 1;
      return new Response(JSON.stringify({ ok: healthStatus === 200, service: "vibe-tavern-api" }), {
        status: healthStatus,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
    if (method === "DELETE" && url.startsWith("/api/backup/archives/")) return reply({ deleted: true });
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
});

function cleanupSections() {
  for (const section of initialSections) registerSettingsSection(section);
}

/** The bytes of a small .vtbackup file for the pick → upload flow. */
function pickedFile(): File {
  return new File([new Uint8Array(1024).fill(7)], "backup.vtbackup");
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
    expect(await view.findByText("settings_data_usage_database")).toBeTruthy();
    // The header number is the groups' sum (1533 → "1.5 KB"), not the
    // fixture's 4096-byte on-disk trio ("4 KB" appears nowhere in the block).
    expect(view.getByText("1.5 KB")).toBeTruthy();
    expect(view.queryByText("4 KB")).toBeNull();
    // The on-disk size rides its own sentence under the group bars.
    expect(view.getByText("settings_data_usage_db_file_on_disk")).toBeTruthy();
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
    // the Radix radio group (the recovery dialog's engine).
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
    // The merge confirm is the merge body — and the confirm stages the merge.
    expect(view.getByText("settings_data_restore_confirm_merge_body")).toBeTruthy();
    const confirm = view.getAllByRole("button", { name: "recovery_restore_choose" });
    expect(confirm.length).toBe(1);
    fireEvent.click(confirm[0] as HTMLButtonElement);

    expect(await view.findByText("settings_data_restore_staged_title")).toBeTruthy();
    // THE pin: the chosen policy, not a constant and not undefined, is on the wire.
    expect(restoreBodies).toEqual([JSON.stringify({ uploadId: "upload-1", mode: "merge", conflictPolicy: "keep-both" })]);
  });

  test("the default conflict policy rides the POST when the user does not touch the radios", async () => {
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
    expect(await view.findByText("settings_data_restore_staged_title")).toBeTruthy();
    expect(restoreBodies).toEqual([JSON.stringify({ uploadId: "upload-1", mode: "merge", conflictPolicy: "keep-current" })]);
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
    expect(await view.findByText("settings_data_restore_staged_title")).toBeTruthy();

    // THE pin: the default rides the wire even with no conflicts on screen.
    expect(restoreBodies).toEqual([JSON.stringify({ uploadId: "upload-1", mode: "merge", conflictPolicy: "keep-current" })]);
    const { backupRestoreRequestSchema } = await import("@vibe-tavern/api-contracts");
    const parsed = backupRestoreRequestSchema.safeParse(JSON.parse(String(restoreBodies[0])));
    expect(parsed.success).toBe(true);
  });

  // RV-0: a restore confirmed from another device warns, in the confirm,
  // that Vibe Tavern will close and must be started again on the device it
  // runs on (the owner's remote-boundary decision of 2026-12-12).
  test("a restore confirmed from another device carries the restart warning in the confirm", async () => {
    validateAnswer = { ...PREVIEW, directLocal: false };
    const view = render(<DataSettingsSection />);
    fireEvent.click(await view.findByRole("button", { name: "settings_data_restore_pick" }));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [pickedFile()] } });
    await view.findByText("settings_data_restore_preview_title_versioned");

    fireEvent.click(view.getByRole("button", { name: "recovery_restore_choose" }));
    expect(view.getByText("settings_data_restore_confirm_merge_body")).toBeTruthy();
    expect(view.getByText("settings_data_restore_confirm_remote_body")).toBeTruthy();
  });

  test("a direct-local restore's confirm carries no restart warning", async () => {
    const view = render(<DataSettingsSection />);
    fireEvent.click(await view.findByRole("button", { name: "settings_data_restore_pick" }));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [pickedFile()] } });
    await view.findByText("settings_data_restore_preview_title_versioned");

    fireEvent.click(view.getByRole("button", { name: "recovery_restore_choose" }));
    expect(view.getByText("settings_data_restore_confirm_merge_body")).toBeTruthy();
    expect(view.queryByText("settings_data_restore_confirm_remote_body")).toBeNull();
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

describe("automatic backups", () => {
  test("the list renders both archive kinds; the delete confirms and re-reads the list", async () => {
    archivesAnswer = ARCHIVES;
    const view = render(<DataSettingsSection />);
    // The rows show identity + date + size (the name itself surfaces in the
    // delete confirm's title); the sizes are the archive file's bytes.
    expect(await view.findByText("1.2 KB", { exact: false })).toBeTruthy();
    expect(view.getByText("4.5 KB", { exact: false })).toBeTruthy();
    // The recovery dialog's identity lines by kind.
    expect(view.getByText("recovery_backup_pre_restore")).toBeTruthy();
    expect(view.getByText("recovery_backup_db_only")).toBeTruthy();

    // The FIRST delete button is the archives block's (the cleanup block's
    // older-than action carries the same label later in the DOM).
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

describe("the restart wait and the recorded outcome", () => {
  // RV-0: while the staged notice is up the open page asks /health exactly the
  // way the loading placeholder does — every second; a network error and the
  // start's 503 both mean "not back yet"; a 200 means Vibe Tavern is serving
  // again and the page reloads ONCE into it.
  test("the staged notice polls /health: a 503 keeps asking, a 200 reloads once", async () => {
    const reloadSpy = spyOn(window.location, "reload").mockImplementation(() => {});
    try {
      const view = render(<DataSettingsSection />);
      fireEvent.click(await view.findByRole("button", { name: "settings_data_restore_pick" }));
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;
      fireEvent.change(input, { target: { files: [pickedFile()] } });
      await view.findByText("settings_data_restore_preview_title_versioned");
      fireEvent.click(view.getByText("import_replace"));
      fireEvent.click(view.getByRole("button", { name: "recovery_restore_choose" }));
      const confirm = view.getAllByRole("button", { name: "recovery_restore_choose" });
      expect(confirm.length).toBe(1);
      fireEvent.click(confirm[0] as HTMLButtonElement);
      expect(await view.findByText("settings_data_restore_staged_title")).toBeTruthy();

      // The server is gone (the start's 503): the page keeps asking.
      await waitFor(() => expect(healthCalls).toBeGreaterThanOrEqual(2), { timeout: 5000 });
      expect(reloadSpy).not.toHaveBeenCalled();

      // The server answers: exactly one reload.
      healthStatus = 200;
      await waitFor(() => expect(reloadSpy).toHaveBeenCalledTimes(1), { timeout: 5000 });
    } finally {
      reloadSpy.mockRestore();
    }
  });

  test("the Data section shows the outcome the restart recorded, with its detail line", async () => {
    restoreStatusAnswer = { ...RESTORE_OUTCOME, status: "failed", reason: "recovery_incomplete", detail: "a data file was held by another program" };
    const view = render(<DataSettingsSection />);
    expect(await view.findByText("settings_data_restore_outcome_failed")).toBeTruthy();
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
    expect(await empty.findByText("settings_data_usage_database")).toBeTruthy();
    expect(empty.queryByText("settings_data_restore_outcome_applied")).toBeNull();
    expect(empty.queryByText("settings_data_restore_outcome_failed")).toBeNull();
    expect(empty.queryByText("settings_data_restore_outcome_rolled_back")).toBeNull();
  });
});

describe("trace cleanup", () => {
  test("delete-all previews first, confirms with the numbers, runs, and refreshes the usage bars", async () => {
    const view = render(<DataSettingsSection />);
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

  test("the older-than action carries the days in its preview query", async () => {
    const view = render(<DataSettingsSection />);
    const olderButtons = view.getAllByRole("button", { name: "delete" });
    // The first "delete" button in the cleanup block is the older-than action;
    // delete-all carries its own label.
    fireEvent.click(olderButtons[0] as HTMLButtonElement);
    expect(await view.findByText("settings_data_cleanup_confirm_older_title")).toBeTruthy();
    expect(requests.some((entry) => entry.includes("scope=olderThan&olderThanDays=30"))).toBe(true);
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
    const input = (await view.findByLabelText("settings_data_cleanup_days")) as HTMLInputElement;
    const wrapper = input.parentElement as HTMLElement;
    const widthClass = /(?:^|\s)w-(\d+)(?:\s|$)/.exec(wrapper.className);
    expect(widthClass).toBeTruthy();
    const wrapperPx = Number(widthClass?.[1]) * 4;
    // The primitive's fixed chrome: two w-8 stepper buttons + 1 px border per side.
    const inputPx = wrapperPx - 2 * 32 - 2;
    // "30" measured 20 px wide live (~10 px/digit); four digits + px-1 padding must fit.
    expect(inputPx - 8).toBeGreaterThanOrEqual(4 * 10);
  });
});
