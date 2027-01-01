import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { useDomEnv } from "../../../../test/dom-env.js";
import { wireLoreEntry } from "../../../../test/wire-fixtures.js";
import type { LoreEntryRecord } from "../../../api/types.js";
import type { TFunc } from "../../../i18n/locale-helpers.js";

// Contract: verifies the shared role options helper, the role-editor keyboard
// contract, and the exact localized counts/conflict/ambiguous toasts emitted by
// `useLoreEntryBulkActions` on `setRole` using a recording `t` prop (no global
// i18n initialization needed).
useDomEnv();

const realSonner = { ...(await import("sonner")) };
const toastSuccess = mock();
const toastError = mock();
const toastWarning = mock();
const toastInfo = mock();

mock.module("sonner", () => ({
  ...realSonner,
  toast: {
    ...realSonner.toast,
    success: toastSuccess,
    error: toastError,
    warning: toastWarning,
    info: toastInfo,
  },
}));

let render: typeof import("@testing-library/react").render;
let fireEvent: typeof import("@testing-library/react").fireEvent;
let waitFor: typeof import("@testing-library/react").waitFor;
let within: typeof import("@testing-library/react").within;
let TooltipProvider: typeof import("../../shared/Tooltip.js").TooltipProvider;
let useLoreEntryBulkActions: typeof import("./lore-entry-bulk-actions.js").useLoreEntryBulkActions;
let getLoreEntryRoleLabel: typeof import("./lore-entry-role-options.js").getLoreEntryRoleLabel;
let getLoreEntryRoleOptions: typeof import("./lore-entry-role-options.js").getLoreEntryRoleOptions;

const originalFetch = globalThis.fetch;

beforeAll(async () => {
  ({ render, fireEvent, waitFor, within } = await import("@testing-library/react"));
  ({ TooltipProvider } = await import("../../shared/Tooltip.js"));
  ({ useLoreEntryBulkActions } = await import("./lore-entry-bulk-actions.js"));
  ({ getLoreEntryRoleLabel, getLoreEntryRoleOptions } = await import("./lore-entry-role-options.js"));
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

const recordingT: TFunc = (key, opts) => (opts ? `${key}:${JSON.stringify(opts)}` : key);

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeEntries(count: number): LoreEntryRecord[] {
  return Array.from({ length: count }, (_, i) => ({
    ...wireLoreEntry(),
    id: `e-${i}`,
    lorebookId: "lb-1",
    title: `Entry ${i}`,
    role: i === 0 ? "system" : "user",
    enabled: true,
  }));
}

describe("lore-entry-role-options", () => {
  it("returns the three roles in order and preserves unknown legacy roles verbatim", () => {
    expect(getLoreEntryRoleOptions(recordingT)).toEqual([
      { value: "system", label: "lore_role_system" },
      { value: "user", label: "lore_role_user" },
      { value: "assistant", label: "lore_role_assistant" },
    ]);
    expect(getLoreEntryRoleLabel("assistant", recordingT)).toBe("lore_role_assistant");
    expect(getLoreEntryRoleLabel("legacy-custom", recordingT)).toBe("legacy-custom");
  });
});

describe("useLoreEntryBulkActions setRole summaries", () => {
  let responder: (body: Record<string, unknown>) => Response | Promise<Response>;
  let liveRows: LoreEntryRecord[];

  beforeEach(() => {
    mock.clearAllMocks();
    liveRows = makeEntries(4);
    responder = () => {
      throw new Error("responder not set");
    };
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const path = new URL(raw, "http://localhost").pathname;
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      if (path.endsWith("/entries") && method === "GET") return json(liveRows);
      if (path.endsWith("/entries/bulk") && method === "POST") {
        const text = typeof init?.body === "string" ? init.body : "";
        return responder(text ? (JSON.parse(text) as Record<string, unknown>) : {});
      }
      return json([]);
    }) as typeof fetch;
  });

  function Harness({ entries }: { entries: LoreEntryRecord[] }) {
    const bulk = useLoreEntryBulkActions({
      bookId: "lb-1",
      bookName: "Atlas",
      filterKey: "[]",
      entries,
      isMobile: false,
      externalBusy: false,
      onBusyChange: () => {},
      t: recordingT,
      beforeBulk: async () => ({ ok: true, release: () => {} }),
      reconcile: () => {},
      setEntries: () => {},
    });
    return <TooltipProvider>{bulk.ui}</TooltipProvider>;
  }

  it("reports changed, unchanged, already absent, failed counts and localized failure reason", async () => {
    responder = () =>
      json({
        status: "done",
        result: {
          results: [
            { id: "e-0", outcome: "applied" },
            { id: "e-1", outcome: "unchanged" },
            { id: "e-2", outcome: "already-absent" },
            { id: "e-3", outcome: "failed", reason: "constraint" },
          ],
          counts: { applied: 1, unchanged: 1, alreadyAbsent: 1, failed: 1 },
        },
      });

    const ui = render(<Harness entries={liveRows} />);
    fireEvent.click(ui.getByRole("button", { name: "bulk_selection_enter_entries_aria" }));
    fireEvent.click(ui.getByRole("checkbox", { name: "bulk_selection_select_all" }));
    fireEvent.click(ui.getByRole("button", { name: "bulk_action_change_role" }));
    const form = ui.getByRole("form", { name: "bulk_action_change_role" });
    // First radio receives focus without auto-selecting a role.
    const firstRadio = within(form).getByRole("radio", { name: "lore_role_system" });
    expect(document.activeElement).toBe(firstRadio);
    expect(firstRadio.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(within(form).getByRole("radio", { name: "lore_role_user" }));
    fireEvent.click(within(form).getByRole("button", { name: "bulk_entry_role_apply" }));

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(toastError).toHaveBeenCalledWith(
      'bulk_entry_role_result_summary:{"role":"lore_role_user","applied":1,"unchanged":1,"absent":1,"failed":1} bulk_failure_constraint',
    );
  });

  it("prefixes chunk-1 counts before a chunk-2 conflict code and hides raw detail", async () => {
    liveRows = makeEntries(260);
    let callNum = 0;
    responder = (body) => {
      callNum += 1;
      const ids = body.entryIds as string[];
      if (callNum === 1) {
        return json({
          status: "done",
          result: {
            results: ids.map((id, i) => ({ id, outcome: i === 0 ? "applied" : "unchanged" })),
            counts: { applied: 1, unchanged: ids.length - 1, alreadyAbsent: 0, failed: 0 },
          },
        });
      }
      return json({ status: "conflict", conflict: "busy", detail: "RAW_SECRET_DETAIL" });
    };

    const ui = render(<Harness entries={liveRows} />);
    fireEvent.click(ui.getByRole("button", { name: "bulk_selection_enter_entries_aria" }));
    fireEvent.click(ui.getByRole("checkbox", { name: "bulk_selection_select_all" }));
    fireEvent.click(ui.getByRole("button", { name: "bulk_action_change_role" }));
    const form = ui.getByRole("form", { name: "bulk_action_change_role" });
    fireEvent.click(within(form).getByRole("radio", { name: "lore_role_user" }));
    fireEvent.click(within(form).getByRole("button", { name: "bulk_entry_role_apply" }));

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    const msg = toastError.mock.calls[0]?.[0] as string;
    expect(msg).toBe(
      'bulk_entry_role_result_summary:{"role":"lore_role_user","applied":1,"unchanged":255,"absent":0,"failed":0} bulk_conflict_busy',
    );
    expect(msg).not.toContain("RAW_SECRET_DETAIL");
  });

  it("prefixes chunk-1 counts before the ambiguous reread warning on chunk-2 failure", async () => {
    liveRows = makeEntries(260).map((row) =>
      ["e-256", "e-257", "e-258", "e-259"].includes(row.id)
        ? { ...row, role: "system" }
        : row,
    );
    let callNum = 0;
    responder = (body) => {
      callNum += 1;
      const ids = body.entryIds as string[];
      if (callNum === 1) {
        return json({
          status: "done",
          result: {
            results: ids.map((id) => ({ id, outcome: "applied" })),
            counts: { applied: ids.length, unchanged: 0, alreadyAbsent: 0, failed: 0 },
          },
        });
      }
      throw new Error("dropped");
    };

    const ui = render(<Harness entries={liveRows} />);
    fireEvent.click(ui.getByRole("button", { name: "bulk_selection_enter_entries_aria" }));
    fireEvent.click(ui.getByRole("checkbox", { name: "bulk_selection_select_all" }));
    fireEvent.click(ui.getByRole("button", { name: "bulk_action_change_role" }));
    const form = ui.getByRole("form", { name: "bulk_action_change_role" });
    fireEvent.click(within(form).getByRole("radio", { name: "lore_role_user" }));
    fireEvent.click(within(form).getByRole("button", { name: "bulk_entry_role_apply" }));

    await waitFor(() => expect(toastWarning).toHaveBeenCalledTimes(1));
    expect(toastWarning).toHaveBeenCalledWith(
      'bulk_entry_role_result_summary:{"role":"lore_role_user","applied":256,"unchanged":0,"absent":0,"failed":0} bulk_result_ambiguous:{"n":4}',
    );
  });
});
