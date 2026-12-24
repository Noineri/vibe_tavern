/**
 * BR-12c's interface pin — the restore preview's chats row shows what the
 * backup adds to existing chats ("Adds to existing") and tells a branch
 * conflict from a chat-wide one ("Branch conflicts" / "Conflicts of title or
 * chat settings"); every other root keeps its plain "In conflict" chip, and
 * the policy radios show exactly when something is in conflict. A NEW file
 * beside `data-settings-section.test.tsx` on purpose: that file is over the
 * size cap, and the ratchet's only remedy is extraction (common rules §4).
 *
 * The harness is `data-settings-section-branch-anchor.test.tsx`'s (the
 * section test files' L1): real section, the only external boundary fetched
 * (restored per test and after the file), REAL i18n, EN — the chips' labels
 * only exist in a live instance. The i18n state is restored in `afterAll`
 * of this same file.
 */

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { useDomEnv } from "../../../../test/dom-env.js";

useDomEnv({ failOnNetwork: true });

const { render, fireEvent } = await import("@testing-library/react");
const { DataSettingsSection } = await import("./data-settings-section.js");
const { i18next, initI18n } = await import("../../../i18n/i18n.js");
const { LocaleProvider } = await import("../../../i18n/context.js");

// Real i18n, EN — the chips' labels only exist in a live instance.
const originalLanguage = i18next.language;
initI18n("en");
afterAll(async () => {
  if (i18next.isInitialized) await i18next.changeLanguage(originalLanguage || "en");
});

// ── Fixtures ─────────────────────────────────────────────────────────────────

type Counts = { readonly new: number; readonly identical: number; readonly conflict: number; readonly added?: number; readonly branchConflicts?: number; readonly chatWideConflicts?: number };

/** A chats-only preview: the entity counts answer one chat, the analysis
 *  carries exactly the chats entry the test names. */
const previewOf = (chats: Counts, other?: Record<string, Counts>) => ({
  vtVersion: "1.5.1",
  createdAt: "2026-12-01T00:00:00.000Z",
  entityCounts: { chats: 1, ...(other ? { characters: Object.values(other)[0]?.new ?? 0 } : {}) },
  mergeAnalysis: { chats, ...other },
  secretsIncluded: false,
  tracesIncluded: false,
  droppedEntries: [],
  directLocal: true,
});

const CHATS_ADDED = previewOf({ new: 0, identical: 0, conflict: 0, added: 2, branchConflicts: 0, chatWideConflicts: 0 });
const CHATS_BRANCH = previewOf({ new: 0, identical: 0, conflict: 1, added: 0, branchConflicts: 1, chatWideConflicts: 0 });
const CHATS_CHAT_WIDE = previewOf({ new: 0, identical: 0, conflict: 1, added: 0, branchConflicts: 0, chatWideConflicts: 2 });
const CHATS_BOTH = previewOf({ new: 0, identical: 0, conflict: 2, added: 0, branchConflicts: 2, chatWideConflicts: 1 });
const OTHER_ROOT_CONFLICT = previewOf({ new: 0, identical: 0, conflict: 0, added: 0, branchConflicts: 0, chatWideConflicts: 0 }, { characters: { new: 0, identical: 0, conflict: 1 } });

const PROGRESS_INACTIVE = { active: false, staged: false, operation: null, mode: null, phase: null, elapsedMs: null, steps: [] } as const;

function reply(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
}

let preview: unknown = CHATS_ADDED;

const originalFetch = globalThis.fetch;

beforeEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (method === "GET" && url === "/api/backup/restore/status") return reply(null);
    if (method === "GET" && url === "/api/backup/restore/progress") return reply(PROGRESS_INACTIVE);
    if (method === "POST" && url === "/api/backup/upload") return reply({ uploadId: "upload-1" });
    if (method === "POST" && url.startsWith("/api/backup/upload/") && url.includes("/chunk")) return reply({ stagedBytes: 1024 });
    if (method === "POST" && url.startsWith("/api/backup/upload/") && url.endsWith("/complete")) {
      return reply({ uploadId: "upload", size: 1024, sha256: "a".repeat(64) });
    }
    if (method === "POST" && url.includes("/api/backup/upload/validate")) return reply(preview);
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

/** The pick → upload → preview drive, ending at the preview's chips (the
 *  "Chats" label renders twice — the entity count and the analysis row). */
async function driveToPreview(view: ReturnType<typeof render>): Promise<void> {
  fireEvent.click(await view.findByRole("button", { name: /Select a file/ }));
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File([new Uint8Array(1024).fill(7)], "backup.vtbackup")] } });
  await view.findAllByText("Chats");
}

const POLICY_PROMPT = "One choice for all conflicts:";

describe("the restore preview's chats row (BR-12c)", () => {
  test("what the backup adds shows as its own chip and no policy is asked", async () => {
    preview = CHATS_ADDED;
    const view = render(
      <LocaleProvider initialLocale="en">
        <DataSettingsSection />
      </LocaleProvider>,
    );
    await driveToPreview(view);
    expect(view.getByText("Adds to existing · 2")).toBeTruthy();
    // Nothing is in conflict — the radios stay hidden.
    expect(view.queryByText(POLICY_PROMPT)).toBeNull();
    expect(view.queryByText("In conflict · 2")).toBeNull();
  });

  test("a branch conflict shows its own chip and asks for the policy", async () => {
    preview = CHATS_BRANCH;
    const view = render(
      <LocaleProvider initialLocale="en">
        <DataSettingsSection />
      </LocaleProvider>,
    );
    await driveToPreview(view);
    expect(view.getByText("Branch conflicts · 1")).toBeTruthy();
    // The chat-wide chip must not leak into a branch-only conflict.
    expect(view.queryByText("Conflicts of title or chat settings · 1")).toBeNull();
    expect(view.queryByText(POLICY_PROMPT)).toBeTruthy();
  });

  test("a chat-wide conflict shows its own chip and asks for the policy", async () => {
    preview = CHATS_CHAT_WIDE;
    const view = render(
      <LocaleProvider initialLocale="en">
        <DataSettingsSection />
      </LocaleProvider>,
    );
    await driveToPreview(view);
    expect(view.getByText("Conflicts of title or chat settings · 2")).toBeTruthy();
    expect(view.queryByText("Branch conflicts · 2")).toBeNull();
    expect(view.queryByText(POLICY_PROMPT)).toBeTruthy();
  });

  test("a chat that is both counts in both chips", async () => {
    preview = CHATS_BOTH;
    const view = render(
      <LocaleProvider initialLocale="en">
        <DataSettingsSection />
      </LocaleProvider>,
    );
    await driveToPreview(view);
    expect(view.getByText("Branch conflicts · 2")).toBeTruthy();
    expect(view.getByText("Conflicts of title or chat settings · 1")).toBeTruthy();
    expect(view.queryByText(POLICY_PROMPT)).toBeTruthy();
  });

  test("another root keeps its plain In conflict chip", async () => {
    preview = OTHER_ROOT_CONFLICT;
    const view = render(
      <LocaleProvider initialLocale="en">
        <DataSettingsSection />
      </LocaleProvider>,
    );
    await driveToPreview(view);
    expect(view.getByText("In conflict · 1")).toBeTruthy();
    expect(view.queryByText("Branch conflicts · 1")).toBeNull();
    expect(view.queryByText(POLICY_PROMPT)).toBeTruthy();
  });
});
