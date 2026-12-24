/**
 * BR-12a's interface pin — a merge refused over a kept branch's lost anchor
 * (`merge_branch_anchor_lost`) renders its sentence WITH the branch's label:
 * the Data section's first refusal sentence with a named fact, interpolated
 * the way the files-failed outcome carries `{count}`. A NEW file beside
 * `data-settings-section.test.tsx` on purpose: that file is over the size
 * cap, and the ratchet's only remedy is extraction (common rules §4).
 *
 * The harness is `data-settings-section-live-merge.test.tsx`'s (the section
 * test file's L1): real section, the only external boundary fetched (restored
 * per test and after the file). The one deliberate deviation from that
 * harness: REAL i18n, EN — the raw-key assertions of the sibling files
 * cannot see an interpolation, and this pin's whole point is the label
 * landing inside the sentence. The i18n state is restored in `afterAll` of
 * this same file (the quota-details test's pattern).
 */

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { useDomEnv } from "../../../../test/dom-env.js";

useDomEnv({ failOnNetwork: true });

const { render, fireEvent } = await import("@testing-library/react");
const { DataSettingsSection } = await import("./data-settings-section.js");
const { i18next, initI18n } = await import("../../../i18n/i18n.js");
const { LocaleProvider } = await import("../../../i18n/context.js");

// Real i18n, EN — the sentence's interpolation only exists in a live instance.
const originalLanguage = i18next.language;
initI18n("en");
afterAll(async () => {
  if (i18next.isInitialized) await i18next.changeLanguage(originalLanguage || "en");
});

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

const PROGRESS_INACTIVE = { active: false, staged: false, operation: null, mode: null, phase: null, elapsedMs: null, steps: [] } as const;

/** The anchor refusal's wire shape — the server's named 422: the stable
 *  code, the kept branch's label in the details, the engine's message. */
const ANCHOR_REFUSAL_BODY = {
  error: {
    message: "The merge was not started: a branch that exists only here forks from a message the backup's version of its branch does not have.",
    details: { reason: "merge_branch_anchor_lost", branch: "local child" },
  },
};

/** The sentence the section renders for the anchor refusal — verbatim, with
 *  the branch's label interpolated (the packet's EN text). */
const ANCHOR_SENTENCE =
  'The merge was not started: the branch "local child" forks from a message the backup\'s version of its branch does not have. Choose "Keep both" to leave everything as it is, or delete that branch first.';

const MERGE_SENTENCE = "The merge could not be completed — nothing was changed. Try again.";

function reply(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
}

let restoreScript: (() => Response)[] = [];
let uploadCounter = 0;

const originalFetch = globalThis.fetch;

beforeEach(() => {
  globalThis.fetch = originalFetch;
  restoreScript = [];
  uploadCounter = 0;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (method === "GET" && url === "/api/backup/restore/status") return reply(null);
    if (method === "GET" && url === "/api/backup/restore/progress") return reply(PROGRESS_INACTIVE);
    if (method === "POST" && url === "/api/backup/upload") {
      uploadCounter += 1;
      return reply({ uploadId: `upload-${uploadCounter}` });
    }
    if (method === "POST" && url.startsWith("/api/backup/upload/") && url.includes("/chunk")) return reply({ stagedBytes: 1024 });
    if (method === "POST" && url.startsWith("/api/backup/upload/") && url.endsWith("/complete")) {
      return reply({ uploadId: "upload", size: 1024, sha256: "a".repeat(64) });
    }
    if (method === "POST" && url.includes("/api/backup/upload/validate")) return reply(PREVIEW);
    if (method === "POST" && url === "/api/backup/restore") {
      const next = restoreScript.shift();
      if (next !== undefined) return next();
      return new Promise<Response>(() => {});
    }
    if (method === "GET" && url === "/api/backup/archives") return reply({ archives: [], directLocal: true });
    if (method === "GET" && url === "/api/backup/prior-installs") return reply({ priorInstalls: [] });
    if (method === "GET" && url === "/health") return new Promise<Response>(() => {});
    throw new Error(`Unexpected request: ${method} ${url}`);
  }, { preconnect: () => {} });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

/** The pick → upload → preview drive, ending at the preview's Restore
 *  button (the real EN labels — this file's i18n is live). */
async function driveToRestoreButton(view: ReturnType<typeof render>): Promise<void> {
  fireEvent.click(await view.findByRole("button", { name: /Select a file/ }));
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File([new Uint8Array(1024).fill(7)], "backup.vtbackup")] } });
  await view.findByText(/Vibe Tavern 1\.5\.1/);
}

describe("the anchor refusal's rendered sentence (BR-12a)", () => {
  test("a merge refused over a kept branch's lost anchor names the branch inside the sentence", async () => {
    restoreScript = [(): Response => reply(ANCHOR_REFUSAL_BODY, 422)];
    const view = render(
      <LocaleProvider initialLocale="en">
        <DataSettingsSection />
      </LocaleProvider>,
    );
    await driveToRestoreButton(view);
    // The preview's Restore opens the confirm; the confirm's Restore fires
    // the merge (the live-merge harness's drive).
    fireEvent.click(view.getByRole("button", { name: "Restore" }));
    const confirm = view.getAllByRole("button", { name: "Restore" });
    expect(confirm.length).toBe(1);
    fireEvent.click(confirm[0] as HTMLButtonElement);

    // The refusal's sentence — the branch's label interpolated in, the two
    // ways out named.
    expect(await view.findByText(ANCHOR_SENTENCE)).toBeTruthy();
  });

  test("a plainly failed merge renders its own sentence with no label in it", async () => {
    restoreScript = [(): Response => reply({ error: { message: "the engine refused", details: { reason: "merge_apply_failed" } } }, 422)];
    const view = render(
      <LocaleProvider initialLocale="en">
        <DataSettingsSection />
      </LocaleProvider>,
    );
    await driveToRestoreButton(view);
    fireEvent.click(view.getByRole("button", { name: "Restore" }));
    const confirm = view.getAllByRole("button", { name: "Restore" });
    expect(confirm.length).toBe(1);
    fireEvent.click(confirm[0] as HTMLButtonElement);

    expect(await view.findByText(MERGE_SENTENCE)).toBeTruthy();
    // The anchor sentence with a label must not leak into another code's
    // rendering.
    expect(view.queryByText(ANCHOR_SENTENCE)).toBeNull();
  });
});
