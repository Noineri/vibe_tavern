/**
 * BR-13e's live-merge pins (DATA_BACKUP_RESTORE_PLAN, "Follow-up: Merge
 * without a restart", item 5 `BR-13e`): the page brings itself back after a
 * merge and promises no restart for one — while a replace's flow stays
 * exactly as it was. A NEW file beside `data-settings-section.test.tsx` on
 * purpose: that file is over the size cap, and the ratchet's only remedy is
 * extraction (common rules §4).
 *
 * What is pinned here, one describe per boundary:
 * - the confirm dialog per mode: the merge body names the blocked interface
 *   and no restart; the remote line is the merge's when the confirmation
 *   came from another device; the replace's body and remote restart warning
 *   are unchanged;
 * - the step display per mode (the component directly): a merge record
 *   draws the merge lead and the merge sentence under the list with the
 *   merge's own stop sentence; a replace record draws today's lead,
 *   closing sentence and stop sentence;
 * - the API seam's `restoreBackupUpload`: `restartRequired: false` →
 *   `applied`, `true` → `staged`, anything else → refused as untrustworthy;
 * - the section on an `applied` answer: the return mark and exactly one
 *   reload — and the ended-merge rule's second trigger never reloads again
 *   (the once guard);
 * - the section's ended-merge rule: an active merge record that is no
 *   longer active with a changed outcome marks and reloads once; an
 *   unchanged outcome reloads nothing; a record turning `staged` is the
 *   replace's completion and never reloads by this rule;
 * - the block's deciding window: a merge request that ends without an
 *   answer keeps the wait display while the polled record is still active,
 *   and fails with its sentence after one poll interval when nothing
 *   landed;
 * - the outcome notice: an applied merge takes the merge title, names its
 *   failed files with the count, and a replace record renders as before;
 * - the two refusal codes' sentences (`merge_while_busy`,
 *   `restore_merge_in_progress`).
 *
 * The harness is the section test file's (L1): real section/store, fetch the
 * only external boundary (restored per test and after the file), raw-key
 * assertions (no LocaleProvider — `t()` answers the key), the production
 * one-second poll interval on the real clock with resolved-state waits (the
 * OF-13 deviation: fake timers hang RTL's waitFor here). sessionStorage is
 * cleared per test so the return-mark pins read their own run's mark.
 */

import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { useDomEnv } from "../../../../test/dom-env.js";

useDomEnv({ failOnNetwork: true });

const { render, fireEvent, waitFor } = await import("@testing-library/react");
const { DataSettingsSection } = await import("./data-settings-section.js");
const { RestoreProgressDetail } = await import("./restore-progress.js");
const { restoreBackupUpload } = await import("../../../api/backup-api.js");
const { backupRefusalKey } = await import("../../../api/backup-refusal-key.js");
const { RESTORE_RETURN_KEY } = await import("./restore-return-mark.js");

// ── Fixtures ─────────────────────────────────────────────────────────────────

const PREVIEW = {
  vtVersion: "1.5.1",
  createdAt: "2026-12-01T00:00:00.000Z",
  entityCounts: { characters: 2, chats: 1 },
  mergeAnalysis: {
    characters: { new: 1, identical: 1, conflict: 0 },
    chats: { new: 0, identical: 0, conflict: 2 },
  },
  secretsIncluded: false,
  tracesIncluded: false,
  droppedEntries: [],
  directLocal: true,
};

/** The recorded outcome of a landed live merge (BR-13c's shape): applied,
 *  mode merge, the accounting present, no restart happened. */
const MERGE_OUTCOME = {
  resultVersion: 1,
  status: "applied",
  mode: "merge",
  nonce: "nonce-live-merge",
  restorePoint: "pre-restore-2026-12-22T00-00-00-000Z.vtbackup",
  reason: null,
  detail: null,
  movedAsideDir: null,
  appliedCount: 0,
  finishedAt: "2026-12-22T00:30:00.000Z",
  mergeAccounting: {
    conflictPolicy: "keep-current",
    applied: { inserted: 2, overwritten: 0, keptBoth: 0 },
    skippedEntities: {},
    skippedRows: {},
    skippedJsonDocuments: {},
    promotedDependents: {},
    restoredTraceRows: {},
    lostDependentRows: {},
    missingFileItems: [],
    fileItems: { inserted: 0, overwritten: 0, keptBoth: 0, total: 0 },
  },
};

/** The unchanged variant of the merge outcome — the same finishedAt and
 *  nonce, exactly what `restoreRecordChanged` reads as "the record the page
 *  already read" (the refused-or-failed merge's page must stand down). */
const MERGE_OUTCOME_UNCHANGED = { ...MERGE_OUTCOME };

/** A replace's recorded outcome (the swap's shape) — the unchanged pins. */
const REPLACE_OUTCOME = {
  resultVersion: 1,
  status: "applied",
  mode: "replace",
  nonce: "nonce-replace",
  restorePoint: "pre-restore-2026-12-02T00-00-00-000Z.vtbackup",
  reason: null,
  detail: null,
  movedAsideDir: "replaced-2026-12-02T00-00-00-000Z",
  appliedCount: 4,
  finishedAt: "2026-12-02T00:10:00.000Z",
};

/** A live merge's active progress record — the steps the server declares
 *  for the live apply (the validation's four, the restore point, retention,
 *  the merge itself, the arranging), the merge step running. `as const`:
 *  the display's prop is the wire snapshot's literal unions. */
const PROGRESS_MERGE_ACTIVE = {
  active: true,
  staged: false,
  operation: "upload",
  mode: "merge",
  phase: "staging",
  elapsedMs: 5_000,
  steps: [
    { step: "extract", state: "done", share: null },
    { step: "checks", state: "done", share: null },
    { step: "database", state: "done", share: null },
    { step: "merge-analysis", state: "done", share: null },
    { step: "restore-point", state: "done", share: null },
    { step: "retention", state: "done", share: null },
    { step: "merge", state: "running", share: null },
    { step: "media-ops", state: "waiting", share: null },
  ],
} as const;

/** A replace's active staging record — today's display, unchanged. */
const PROGRESS_REPLACE_ACTIVE = {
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
} as const;

const PROGRESS_INACTIVE = { active: false, staged: false, operation: null, mode: null, phase: null, elapsedMs: null, steps: [] } as const;
const PROGRESS_STAGED = { active: false, staged: true, operation: null, mode: null, phase: null, elapsedMs: null, steps: [] } as const;

// ── The fetch seam's mock (the section test file's shape, trimmed to what
//    these flows touch) ───────────────────────────────────────────────────────

const originalFetch = globalThis.fetch;

let previewAnswer: Record<string, unknown> = PREVIEW;
let progressAnswer: Record<string, unknown> = PROGRESS_INACTIVE;
let progressCalls = 0;
let restoreStatusAnswer: unknown = null;
type StatusReply = () => Response;
let restoreStatusReply: StatusReply = () => reply(restoreStatusAnswer);
/** The restore POST's scripted answers, popped per request; a factory may
 *  THROW — that is the request dying without an answer (the deciding
 *  window's transport failure). An empty script parks the request. */
type RestoreReply = () => Response;
let restoreScript: RestoreReply[] = [];
let restoreBodies: unknown[] = [];
let uploadCounter = 0;

function reply(payload: unknown): Response {
  return Response.json(payload);
}

/** Drain the confirm→seam→state promise chain (the section test file's
 *  helper): one queued microtask per turn, never a timer. */
async function drainMicrotasks(): Promise<void> {
  for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
}

/** The pick → upload → preview drive, ending at the Restore button. */
async function driveToRestoreButton(view: ReturnType<typeof render>): Promise<void> {
  fireEvent.click(await view.findByRole("button", { name: "settings_data_restore_pick" }));
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [pickedFile()] } });
  await view.findByText("settings_data_restore_preview_title_versioned");
}

function pickedFile(): File {
  return new File([new Uint8Array(1024).fill(7)], "backup.vtbackup");
}

beforeEach(() => {
  globalThis.fetch = originalFetch;
  window.sessionStorage.removeItem(RESTORE_RETURN_KEY);
  previewAnswer = PREVIEW;
  progressAnswer = PROGRESS_INACTIVE;
  progressCalls = 0;
  restoreStatusAnswer = null;
  restoreStatusReply = () => reply(restoreStatusAnswer);
  restoreScript = [];
  restoreBodies = [];
  uploadCounter = 0;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (method === "GET" && url === "/api/backup/restore/status") return restoreStatusReply();
    if (method === "GET" && url === "/api/backup/restore/progress") {
      progressCalls += 1;
      return reply(progressAnswer);
    }
    if (method === "POST" && url === "/api/backup/upload") {
      uploadCounter += 1;
      return reply({ uploadId: `upload-${uploadCounter}` });
    }
    if (method === "POST" && url.startsWith("/api/backup/upload/") && url.includes("/chunk")) return reply({ stagedBytes: 1024 });
    if (method === "POST" && url.startsWith("/api/backup/upload/") && url.endsWith("/complete")) {
      return reply({ uploadId: "upload", size: 1024, sha256: "a".repeat(64) });
    }
    if (method === "POST" && url.includes("/api/backup/upload/validate")) return reply(previewAnswer);
    if (method === "POST" && url === "/api/backup/restore") {
      restoreBodies.push(init?.body);
      const next = restoreScript.shift();
      if (next !== undefined) return next();
      // The script is dry: park the request forever — an unanswered
      // in-flight staging is the deciding window's other half; no test
      // here releases one deliberately.
      return new Promise<Response>(() => {});
    }
    if (method === "GET" && url === "/api/backup/archives") return reply({ archives: [], directLocal: true });
    if (method === "GET" && url === "/api/backup/prior-installs") return reply({ priorInstalls: [] });
    if (method === "GET" && url === "/health") {
      // The staged notice's wait parks — these pins never script a restart;
      // a parked ask is the down state, and unmount cancels the poll.
      return new Promise<Response>(() => {});
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  }, { preconnect: () => {} });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

// ── The confirm dialog per mode ──────────────────────────────────────────────

describe("the confirm dialog per mode (BR-13)", () => {
  test("a merge's body promises no restart; its remote line names the blocked interface", async () => {
    previewAnswer = { ...PREVIEW, directLocal: false };
    const view = render(<DataSettingsSection />);
    await driveToRestoreButton(view);

    fireEvent.click(view.getByRole("button", { name: "recovery_restore_choose" }));
    // The merge body says the merge runs and nothing restarts; the remote
    // line is the merge's — the replace's restart warning must not leak in.
    expect(view.getByText("settings_data_restore_confirm_merge_body")).toBeTruthy();
    expect(view.getByText("settings_data_restore_confirm_remote_merge_body")).toBeTruthy();
    expect(view.queryByText("settings_data_restore_confirm_remote_body")).toBeNull();
  });

  test("a replace's confirm is unchanged: the closing body and the restart warning", async () => {
    previewAnswer = { ...PREVIEW, directLocal: false };
    const view = render(<DataSettingsSection />);
    await driveToRestoreButton(view);

    // The merge confirm is open from the default mode — close it, switch to
    // replace, open again.
    fireEvent.click(view.getByRole("button", { name: "recovery_restore_choose" }));
    fireEvent.click(view.getAllByRole("button", { name: "cancel" })[0] as HTMLButtonElement);
    await waitFor(() => expect(view.queryByText("settings_data_restore_confirm_merge_body")).toBeNull());
    fireEvent.click(view.getByText("import_replace"));
    fireEvent.click(view.getByRole("button", { name: "recovery_restore_choose" }));

    expect(view.getByText("settings_data_restore_confirm_replace_body")).toBeTruthy();
    expect(view.getByText("settings_data_restore_confirm_remote_body")).toBeTruthy();
    expect(view.queryByText("settings_data_restore_confirm_remote_merge_body")).toBeNull();
  });
});

// ── The step display per mode ────────────────────────────────────────────────

describe("the step display per mode (BR-13)", () => {
  test("a merge record draws the merge lead, the merge sentence and the merge's stop — never the replace's sentences", () => {
    const view = render(<RestoreProgressDetail progress={PROGRESS_MERGE_ACTIVE} />);
    expect(view.getByText("settings_data_restore_progress_lead_merge")).toBeTruthy();
    expect(view.getByText("settings_data_restore_progress_next_merge")).toBeTruthy();
    // The merge's own stop sentence: closing the page does not stop a
    // merge — the replace's stop sentence must not leak in.
    expect(view.getByText("settings_data_restore_progress_stop_merge")).toBeTruthy();
    expect(view.queryByText("settings_data_restore_progress_stop")).toBeNull();
    expect(view.queryByText("settings_data_restore_progress_lead")).toBeNull();
    expect(view.queryByText("settings_data_restore_progress_next")).toBeNull();
  });

  test("a replace record's display is unchanged: today's lead and closing sentence", () => {
    const view = render(<RestoreProgressDetail progress={PROGRESS_REPLACE_ACTIVE} />);
    expect(view.getByText("settings_data_restore_progress_lead")).toBeTruthy();
    expect(view.getByText("settings_data_restore_progress_next")).toBeTruthy();
    expect(view.getByText("settings_data_restore_progress_stop")).toBeTruthy();
    expect(view.queryByText("settings_data_restore_progress_lead_merge")).toBeNull();
    expect(view.queryByText("settings_data_restore_progress_next_merge")).toBeNull();
    expect(view.queryByText("settings_data_restore_progress_stop_merge")).toBeNull();
  });
});

// ── The API seam's answer reading ────────────────────────────────────────────

describe("restoreBackupUpload reads the 200 body's restartRequired (BR-13)", () => {
  function mockRestoreAnswer(answer: () => Response | never): void {
    globalThis.fetch = Object.assign(async () => answer(), { preconnect: () => {} }) as typeof fetch;
  }

  test("restartRequired false — the live merge landed: applied", async () => {
    mockRestoreAnswer(() => reply({ restartRequired: false }));
    expect(await restoreBackupUpload({ uploadId: "u", mode: "merge", conflictPolicy: "keep-current" })).toEqual({ kind: "applied" });
  });

  test("restartRequired true — the replace staged: staged", async () => {
    mockRestoreAnswer(() => reply({ restartRequired: true }));
    expect(await restoreBackupUpload({ uploadId: "u", mode: "replace" })).toEqual({ kind: "staged" });
  });

  test("anything else on a 200 — refused as an untrustworthy body", async () => {
    mockRestoreAnswer(() => reply({}));
    expect(await restoreBackupUpload({ uploadId: "u", mode: "merge" })).toEqual({
      kind: "refused",
      facts: { status: 200, code: null, message: null, detail: null },
    });

    mockRestoreAnswer(() => reply({ restartRequired: "certainly" }));
    expect(await restoreBackupUpload({ uploadId: "u", mode: "replace" })).toEqual({
      kind: "refused",
      facts: { status: 200, code: null, message: null, detail: null },
    });

    mockRestoreAnswer(() => new Response("<html>gateway</html>", { status: 200 }));
    expect(await restoreBackupUpload({ uploadId: "u", mode: "merge" })).toEqual({
      kind: "refused",
      facts: { status: 200, code: null, message: null, detail: null },
    });
  });
});

// ── The section on an applied answer ─────────────────────────────────────────

describe("the section on an applied merge answer (BR-13)", () => {
  test("the applied answer marks the return and reloads exactly once; a second trigger never reloads again", async () => {
    const reloadSpy = spyOn(window.location, "reload").mockImplementation(() => {});
    try {
      const view = render(<DataSettingsSection />);
      await driveToRestoreButton(view);
      // The merge confirm stages nothing — the answer is `applied`.
      restoreScript = [() => reply({ restartRequired: false })];
      fireEvent.click(view.getByRole("button", { name: "recovery_restore_choose" }));
      const confirm = view.getAllByRole("button", { name: "recovery_restore_choose" });
      expect(confirm.length).toBe(1);
      fireEvent.click(confirm[0] as HTMLButtonElement);

      await waitFor(() => expect(reloadSpy).toHaveBeenCalledTimes(1), { timeout: 3000 });
      // The return mark is set: the boot consume reopens this section.
      expect(window.sessionStorage.getItem(RESTORE_RETURN_KEY)).toBe("1");
      // The restart notice is the replace's flow — never shown for a merge.
      expect(view.queryByText("settings_data_restore_staged_title")).toBeNull();

      // A second trigger — the ended-merge rule over the same page (the
      // merge's record goes inactive with a changed outcome) — must not
      // reload again: the reload happens ONCE per page.
      progressAnswer = PROGRESS_MERGE_ACTIVE;
      await waitFor(() => expect(view.getByText("settings_data_restore_progress_lead_merge")).toBeTruthy(), { timeout: 3000 });
      progressAnswer = PROGRESS_INACTIVE;
      restoreStatusReply = () => reply(MERGE_OUTCOME);
      // The rule needs the inactive record's poll plus its decision; one
      // more settled poll proves the reload count stayed at one.
      await waitFor(() => expect(progressCalls >= 3).toBe(true), { timeout: 6000 });
      await drainMicrotasks();
      expect(reloadSpy).toHaveBeenCalledTimes(1);
      expect(window.sessionStorage.getItem(RESTORE_RETURN_KEY)).toBe("1");
    } finally {
      reloadSpy.mockRestore();
    }
  });
});

// ── The section's ended-merge rule ───────────────────────────────────────────

describe("the section's ended-merge rule (BR-13)", () => {
  test("an active merge record that is no longer active with a changed outcome marks the return and reloads once", async () => {
    const reloadSpy = spyOn(window.location, "reload").mockImplementation(() => {});
    try {
      // The mount read answers nothing — the merge this page did not
      // confirm lands later, and the record's arrival IS the change.
      const view = render(<DataSettingsSection />);
      progressAnswer = PROGRESS_MERGE_ACTIVE;
      await waitFor(() => expect(view.getByText("settings_data_restore_progress_lead_merge")).toBeTruthy(), { timeout: 3000 });

      // The merge ends: the record is no longer active, the outcome changed.
      progressAnswer = PROGRESS_INACTIVE;
      restoreStatusReply = () => reply(MERGE_OUTCOME);

      await waitFor(() => expect(reloadSpy).toHaveBeenCalledTimes(1), { timeout: 4000 });
      expect(window.sessionStorage.getItem(RESTORE_RETURN_KEY)).toBe("1");
      expect(view.queryByText("settings_data_restore_staged_title")).toBeNull();

      // The reload owns the page — the spent rule never reloads again.
      await waitFor(() => expect(progressCalls >= 3).toBe(true), { timeout: 6000 });
      expect(reloadSpy).toHaveBeenCalledTimes(1);
    } finally {
      reloadSpy.mockRestore();
    }
  });

  test("an unchanged outcome reloads nothing — the page stands down", async () => {
    const reloadSpy = spyOn(window.location, "reload").mockImplementation(() => {});
    try {
      // The mount read finds the merge's record ALREADY there (this page
      // read it on mount); a merge ending with the same record changed
      // nothing — a refused or failed merge's page must keep its refusal.
      restoreStatusReply = () => reply(MERGE_OUTCOME_UNCHANGED);
      const view = render(<DataSettingsSection />);
      progressAnswer = PROGRESS_MERGE_ACTIVE;
      await waitFor(() => expect(view.getByText("settings_data_restore_progress_lead_merge")).toBeTruthy(), { timeout: 3000 });

      progressAnswer = PROGRESS_INACTIVE;
      // The rule's decision needs the inactive record's poll; one more
      // settled poll after it proves nothing reloaded.
      await waitFor(() => expect(progressCalls >= 3).toBe(true), { timeout: 6000 });
      await drainMicrotasks();
      expect(reloadSpy).not.toHaveBeenCalled();
      expect(window.sessionStorage.getItem(RESTORE_RETURN_KEY)).toBeNull();
    } finally {
      reloadSpy.mockRestore();
    }
  });

  test("a record that turns staged is the replace's completion — the notice shows, this rule never reloads", async () => {
    const reloadSpy = spyOn(window.location, "reload").mockImplementation(() => {});
    try {
      const view = render(<DataSettingsSection />);
      progressAnswer = PROGRESS_REPLACE_ACTIVE;
      await waitFor(() => expect(view.getByText("settings_data_restore_progress_lead")).toBeTruthy(), { timeout: 3000 });

      // The replace's staged fact flips this page to the restart notice —
      // the /health wait's own law, never the merge rule's reload. (The
      // staged notice marks the tab for the return by its own RV-12 law —
      // the replace's flow, unchanged; the merge rule adds no reload here.)
      progressAnswer = PROGRESS_STAGED;
      // The staged flip lands on the NEXT one-second poll tick (the
      // component's real-clock law, RESTART_POLL_INTERVAL_MS), so this wait
      // takes the file's resolved-state budget like its eleven siblings:
      // the bare findByText default (1000ms) is shorter than one full tick
      // plus its settle and lost that race in the full gate (round 1).
      await waitFor(() => expect(view.getByText("settings_data_restore_staged_title")).toBeTruthy(), { timeout: 3000 });
      expect(reloadSpy).not.toHaveBeenCalled();
    } finally {
      reloadSpy.mockRestore();
    }
  });
});

// ── The block's deciding window ──────────────────────────────────────────────

describe("a merge request that ends without an answer (BR-13)", () => {
  test("the wait display stands while the record is active; the sentence shows after the interval when nothing landed", async () => {
    const reloadSpy = spyOn(window.location, "reload").mockImplementation(() => {});
    try {
      const view = render(<DataSettingsSection />);
      await driveToRestoreButton(view);
      // The merge still runs server-side while this request's answer died.
      progressAnswer = PROGRESS_MERGE_ACTIVE;
      // The transport dies: no answer at all.
      restoreScript = [
        (): Response => {
          throw new TypeError("the connection is down");
        },
      ];
      fireEvent.click(view.getByRole("button", { name: "recovery_restore_choose" }));
      const confirm = view.getAllByRole("button", { name: "recovery_restore_choose" });
      expect(confirm.length).toBe(1);
      fireEvent.click(confirm[0] as HTMLButtonElement);

      // The polled record says the merge is still active: the wait display
      // stands — the merge lead, no failure, no reload.
      await waitFor(() => expect(view.getByText("settings_data_restore_progress_lead_merge")).toBeTruthy(), { timeout: 3000 });
      expect(view.queryByText("settings_data_restore_fail_generic")).toBeNull();
      expect(reloadSpy).not.toHaveBeenCalled();

      // The merge ends without landing (the outcome stays absent — nothing
      // changed): one poll interval after the record settles, the block
      // concludes and the refusal's sentence shows.
      progressAnswer = PROGRESS_INACTIVE;
      await waitFor(() => expect(view.getByText("settings_data_restore_fail_generic")).toBeTruthy(), { timeout: 6000 });
      // The section's rule stood down with it — unchanged outcome, no reload.
      expect(reloadSpy).not.toHaveBeenCalled();
    } finally {
      reloadSpy.mockRestore();
    }
  });
});

// ── The outcome notice per mode ──────────────────────────────────────────────

describe("the outcome notice per mode (BR-13)", () => {
  test("an applied merge takes the merge title and names its failed files with the count", async () => {
    restoreStatusAnswer = {
      ...MERGE_OUTCOME,
      failedFiles: [
        { name: "themes/sunset/theme.json", reason: "the volume refused the write" },
        { name: "skills/greet/skill.md", reason: "the volume refused the write" },
      ],
    };
    const view = render(<DataSettingsSection />);
    expect(await view.findByText("settings_data_restore_outcome_applied_merge")).toBeTruthy();
    expect(view.queryByText("settings_data_restore_outcome_applied")).toBeNull();
    expect(view.getByText("settings_data_restore_outcome_files_failed_merge")).toBeTruthy();

    // Every operation landed: no files sentence.
    view.unmount();
    restoreStatusAnswer = MERGE_OUTCOME;
    const clean = render(<DataSettingsSection />);
    expect(await clean.findByText("settings_data_restore_outcome_applied_merge")).toBeTruthy();
    expect(clean.queryByText("settings_data_restore_outcome_files_failed_merge")).toBeNull();
  });

  test("a replace record renders as before — the applied title, the swap count, no merge sentences", async () => {
    restoreStatusAnswer = REPLACE_OUTCOME;
    const view = render(<DataSettingsSection />);
    expect(await view.findByText("settings_data_restore_outcome_applied")).toBeTruthy();
    expect(view.getByText("settings_data_restore_outcome_counts_swapped")).toBeTruthy();
    expect(view.queryByText("settings_data_restore_outcome_applied_merge")).toBeNull();
    expect(view.queryByText("settings_data_restore_outcome_files_failed_merge")).toBeNull();
  });
});

// ── The refusal sentences ────────────────────────────────────────────────────

describe("the live merge's refusal sentences (BR-13)", () => {
  test("a merge refused on a busy server draws its own sentence", () => {
    expect(backupRefusalKey({ status: 409, code: "merge_while_busy" })).toBe("settings_data_restore_fail_merge_while_busy");
  });

  test("a write refused while a live merge applies draws its own sentence", () => {
    expect(backupRefusalKey({ status: 503, code: "restore_merge_in_progress" })).toBe("settings_data_restore_fail_merge_in_progress");
  });
});
