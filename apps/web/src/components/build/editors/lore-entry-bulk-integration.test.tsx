import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { useDomEnv } from "../../../../test/dom-env.js";
import { wireLorebook, wireLoreEntry } from "../../../../test/wire-fixtures.js";
import type { LoreEntryRecord } from "../../../api/types.js";

// Contract: the real editor, accordion, form and RPC client operate on a
// synthetic transport. A parked PATCH is the terminal event for save ordering;
// the independently constructed IDs and stored rows are the oracle.
useDomEnv();
const { render, fireEvent, waitFor, within, act } = await import("@testing-library/react");
const { LorebookEditor } = await import("./LorebookEditor.js");
const { TooltipProvider } = await import("../../shared/Tooltip.js");
const originalFetch = globalThis.fetch;
const originalWidth = window.innerWidth;

type Call = { method: string; path: string; body: Record<string, unknown> | null };
let rows: LoreEntryRecord[];
let calls: Call[];
let patchGate: Promise<Response> | null;
let releasePatch: ((response: Response) => void) | null;
let bulkHandler: ((body: Record<string, unknown>) => Promise<Response> | Response) | null;
let patchObserved: (() => void) | null;
const books = [
  { ...wireLorebook(), id: "book-a", name: "Atlas", enabled: false },
  { ...wireLorebook(), id: "book-b", name: "Other", enabled: true },
];
function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}
function done(ids: string[]) {
  return json({ status: "done", result: { results: ids.map((id) => ({ id, outcome: "applied" })), counts: { applied: ids.length, unchanged: 0, alreadyAbsent: 0, failed: 0 } } });
}
beforeEach(() => {
  sessionStorage.clear();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024, writable: true });
  rows = Array.from({ length: 205 }, (_, i) => ({ ...wireLoreEntry(),
    id: `entry-${i}`, lorebookId: "book-a", title: i < 20 ? `Match ${i}` : `Hidden ${i}`,
    keys: i % 2 === 0 ? ["chosen"] : ["other"], content: "", enabled: true,
  }));
  rows.push({ ...wireLoreEntry(), id: "other-entry", lorebookId: "book-b", title: "Other entry", enabled: true });
  calls = [];
  patchGate = null;
  releasePatch = null;
  bulkHandler = null;
  patchObserved = null;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const urlPath = new URL(raw, "http://localhost").pathname;
    const path = urlPath.slice(urlPath.indexOf("/api/"));
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const text = typeof init?.body === "string" ? init.body : input instanceof Request ? await input.clone().text() : "";
    const body = text ? JSON.parse(text) as Record<string, unknown> : null;
    calls.push({ method, path, body });
    if (path === "/api/lorebooks/all") return json(books);
    const entries = path.match(/^\/api\/lorebooks\/([^/]+)\/entries$/);
    if (entries && method === "GET") return json(rows.filter((row) => row.lorebookId === entries[1]));
    if (path.endsWith("/links")) return json([]);
    const patch = path.match(/^\/api\/lorebooks\/([^/]+)\/entries\/([^/]+)$/);
    if (patch && method === "PATCH") {
      patchObserved?.();
      if (patchGate) return patchGate;
      const index = rows.findIndex((row) => row.id === patch[2]);
      rows[index] = { ...rows[index]!, ...body };
      return json(rows[index]);
    }
    if (path.endsWith("/entries/bulk") && method === "POST") {
      if (body?.lorebookId !== "book-a") throw new Error("Wrong bulk scope");
      if (bulkHandler) return bulkHandler(body);
      const ids = body?.entryIds as string[];
      if (body?.action === "delete") rows = rows.filter((row) => !ids.includes(row.id));
      else rows = rows.map((row) => ids.includes(row.id) ? { ...row, enabled: body?.enabled === true } : row);
      return done(ids);
    }
    return json([]);
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth, writable: true });
});

async function openBook() {
  const ui = render(<TooltipProvider><LorebookEditor characterId="char" chatId={null} personaId={null} /></TooltipProvider>);
  fireEvent.click(ui.getByText("lorebooks_card_title"));
  fireEvent.animationEnd(ui.getByText("lorebooks_card_title"));
  await waitFor(() => expect(calls.map((call) => call.path)).toContain("/api/lorebooks/all"));
  await waitFor(() => expect(ui.getByText("Atlas")).toBeTruthy());
  fireEvent.click(ui.getByText("Atlas"));
  await waitFor(() => expect(ui.getByText("Match 0")).toBeTruthy());
  return ui;
}

async function filterAndSelect(ui: Awaited<ReturnType<typeof openBook>>) {
  fireEvent.click(ui.getByText("lore_search_toggle"));
  fireEvent.change(ui.getByPlaceholderText("search_name_placeholder"), { target: { value: "Match" } });
  const key = ui.getByPlaceholderText("lore_search_keys_placeholder");
  fireEvent.change(key, { target: { value: "chosen" } });
  fireEvent.keyDown(key, { key: "Enter" });
  fireEvent.click(ui.getByRole("button", { name: "bulk_selection_enter_entries_aria" }));
  fireEvent.click(ui.getByRole("checkbox", { name: "bulk_selection_select_all" }));
}

describe("LorebookEditor entry bulk actions", () => {
  it("filters 205 rows, cancels and applies both flags and deletion only to the selected IDs across reload", async () => {
    const ui = await openBook();
    await filterAndSelect(ui);
    fireEvent.click(ui.getByRole("checkbox", { name: "Match 0" }));
    const expected = Array.from({ length: 9 }, (_, i) => `entry-${2 * (i + 1)}`);
    expect(ui.getByRole("checkbox", { name: "bulk_selection_select_all" }).getAttribute("aria-checked")).toBe("mixed");
    fireEvent.click(ui.getByRole("button", { name: "delete" }));
    fireEvent.click(within(ui.getByRole("dialog")).getByText("cancel"));
    expect(calls.filter((call) => call.method !== "GET")).toHaveLength(0);

    fireEvent.click(ui.getByRole("button", { name: "bulk_action_disable" }));
    await waitFor(() => expect(calls.filter((call) => call.path.endsWith("/entries/bulk"))).toHaveLength(1));
    expect(calls.find((call) => call.path.endsWith("/entries/bulk"))?.body).toEqual({ lorebookId: "book-a", action: "disable", enabled: false, entryIds: expected });
    await waitFor(() => expect(ui.getByRole("checkbox", { name: "bulk_selection_select_all" }).getAttribute("aria-checked")).toBe("false"));
    expect(rows.filter((row) => !row.enabled).map((row) => row.id)).toEqual(expected);
    expect(books[0]?.enabled).toBe(false);

    fireEvent.click(ui.getByRole("checkbox", { name: "bulk_selection_select_all" }));
    fireEvent.click(ui.getByRole("checkbox", { name: "Match 0" }));
    fireEvent.click(ui.getByRole("button", { name: "bulk_action_enable" }));
    await waitFor(() => expect(calls.filter((call) => call.path.endsWith("/entries/bulk"))).toHaveLength(2));
    expect(calls.filter((call) => call.path.endsWith("/entries/bulk"))[1]?.body).toEqual({ lorebookId: "book-a", action: "enable", enabled: true, entryIds: expected });
    await waitFor(() => expect(ui.getByRole("checkbox", { name: "bulk_selection_select_all" }).getAttribute("aria-checked")).toBe("false"));
    expect(rows.every((row) => row.enabled)).toBe(true);

    fireEvent.click(ui.getByRole("checkbox", { name: "bulk_selection_select_all" }));
    fireEvent.click(ui.getByRole("checkbox", { name: "Match 0" }));
    fireEvent.click(ui.getByRole("button", { name: "delete" }));
    fireEvent.click(within(ui.getByRole("dialog")).getByText("delete"));
    await waitFor(() => expect(calls.filter((call) => call.path.endsWith("/entries/bulk"))).toHaveLength(3));
    expect(calls.filter((call) => call.path.endsWith("/entries/bulk"))[2]?.body).toEqual({ lorebookId: "book-a", action: "delete", entryIds: expected });
    await waitFor(() => expect(rows).toHaveLength(197));
    expect(rows.some((row) => row.id === "entry-0")).toBe(true);
    expect(rows.some((row) => row.id === "entry-200")).toBe(true);
    expect(rows.some((row) => row.id === "other-entry")).toBe(true);
    expect(books[0]?.enabled).toBe(false);
    ui.unmount();
    sessionStorage.clear();
    const reloaded = await openBook();
    expect(reloaded.queryByText("Match 2")).toBeNull();
    expect(reloaded.getByText("Match 0")).toBeTruthy();
  });

  it("selects all 205 stable IDs, including rows beyond the viewport", async () => {
    const ui = await openBook();
    fireEvent.click(ui.getByRole("button", { name: "bulk_selection_enter_entries_aria" }));
    fireEvent.click(ui.getByRole("checkbox", { name: "bulk_selection_select_all" }));
    fireEvent.click(ui.getByRole("button", { name: "bulk_action_disable" }));
    await waitFor(() => expect(calls.filter((call) => call.path.endsWith("/entries/bulk"))).toHaveLength(1));
    expect(calls.find((call) => call.path.endsWith("/entries/bulk"))?.body).toEqual({
      lorebookId: "book-a", action: "disable", enabled: false,
      entryIds: Array.from({ length: 205 }, (_, i) => `entry-${i}`),
    });
    expect(rows.find((row) => row.id === "other-entry")?.enabled).toBe(true);
  });

  for (const width of [1024, 375]) {
    it(`aligns the master and row checkbox in the ${width}px layout`, async () => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: width, writable: true });
      const ui = await openBook();
      fireEvent.click(ui.getByRole("button", { name: "bulk_selection_enter_entries_aria" }));
      const bar = ui.getByRole("group", { name: "bulk_entry_selection_label" });
      // Card border (1px) + card content px-3.5 (14px) = 15px;
      // the shared bar's appended important left inset must equal it.
      expect(bar.firstElementChild?.className).toContain("!pl-[15px]");
      const row = ui.container.querySelector('[data-lore-entry-id="entry-0"]');
      expect(row?.className).toContain("border");
      expect(row?.querySelector('[role="checkbox"]')?.parentElement?.parentElement?.className).toContain("px-3.5");
    });
  }

  it("clears selection when the entry filter changes", async () => {
    const ui = await openBook();
    await filterAndSelect(ui);
    expect(ui.getByRole("checkbox", { name: "bulk_selection_deselect_all" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.change(ui.getByPlaceholderText("search_name_placeholder"), { target: { value: "Hidden" } });
    expect(ui.getByRole("checkbox", { name: "bulk_selection_select_all" }).getAttribute("aria-checked")).toBe("false");
    expect((ui.getByRole("button", { name: "bulk_action_disable" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("reconciles partial results once and keeps only failed IDs selected", async () => {
    bulkHandler = (body) => {
      const ids = body.entryIds as string[];
      rows = rows.map((row) => row.id === ids[0] ? { ...row, enabled: false } : row);
      return json({ status: "done", result: { results: ids.map((id, i) => i === 0 ? { id, outcome: "applied" } : { id, outcome: "failed", reason: "internal" }), counts: { applied: 1, unchanged: 0, alreadyAbsent: 0, failed: ids.length - 1 } } });
    };
    const ui = await openBook();
    await filterAndSelect(ui);
    const reads = calls.filter((call) => call.path === "/api/lorebooks/book-a/entries").length;
    fireEvent.click(ui.getByRole("button", { name: "bulk_action_disable" }));
    await waitFor(() => expect(calls.filter((call) => call.path === "/api/lorebooks/book-a/entries")).toHaveLength(reads + 1));
    await waitFor(() => expect(ui.getByRole("checkbox", { name: "Match 0" }).getAttribute("aria-checked")).toBe("false"));
    expect(ui.getByRole("checkbox", { name: "Match 2" }).getAttribute("aria-checked")).toBe("true");
    expect(calls.filter((call) => call.path.endsWith("/entries/bulk"))).toHaveLength(1);
  });

  it("rereads an ambiguous write once without retry and retains unresolved selection", async () => {
    bulkHandler = () => {
      rows = rows.map((row) => row.id === "entry-0" ? { ...row, enabled: false } : row);
      throw new Error("lost response");
    };
    const ui = await openBook();
    await filterAndSelect(ui);
    const reads = calls.filter((call) => call.path === "/api/lorebooks/book-a/entries").length;
    fireEvent.click(ui.getByRole("button", { name: "bulk_action_disable" }));
    await waitFor(() => expect(calls.filter((call) => call.path === "/api/lorebooks/book-a/entries")).toHaveLength(reads + 1));
    await waitFor(() => expect(ui.getByRole("checkbox", { name: "Match 0" }).getAttribute("aria-checked")).toBe("false"));
    expect(ui.getByRole("checkbox", { name: "Match 2" }).getAttribute("aria-checked")).toBe("true");
    expect(calls.filter((call) => call.path.endsWith("/entries/bulk"))).toHaveLength(1);
  });

  it("does not replace a newly opened book when a parked bulk response settles", async () => {
    let release: ((response: Response) => void) | undefined;
    bulkHandler = () => new Promise<Response>((resolve) => { release = resolve; });
    const ui = await openBook();
    await filterAndSelect(ui);
    fireEvent.click(ui.getByRole("button", { name: "bulk_action_disable" }));
    await waitFor(() => expect(release).toBeDefined());
    fireEvent.click(ui.getByText("Other"));
    fireEvent.click(await ui.findByText("Other entry"));
    const title = await ui.findByPlaceholderText("lore_entry_title") as HTMLInputElement;
    expect(title.value).toBe("Other entry");
    const ids = Array.from({ length: 10 }, (_, i) => `entry-${i * 2}`);
    await act(async () => { release!(done(ids)); });
    expect((ui.getByPlaceholderText("lore_entry_title") as HTMLInputElement).value).toBe("Other entry");
    expect(calls.filter((call) => call.path.endsWith("/entries/bulk"))).toHaveLength(1);
  });

  it("reconciles an accordion remounted while its bulk write is parked", async () => {
    let release: ((response: Response) => void) | undefined;
    bulkHandler = () => new Promise<Response>((resolve) => { release = resolve; });
    const ui = await openBook();
    await filterAndSelect(ui);
    fireEvent.click(ui.getByRole("button", { name: "bulk_action_disable" }));
    await waitFor(() => expect(release).toBeDefined());
    fireEvent.click(ui.getByText("Other"));
    fireEvent.click(await ui.findByText("Other entry"));
    await ui.findByPlaceholderText("lore_entry_title");
    const back = ui.getByTestId("autosave-indicator").parentElement?.firstElementChild;
    if (!back) throw new Error("Entry back control missing");
    fireEvent.click(back);
    await ui.findByText("Match 0");
    fireEvent.click(ui.getByText("Match 0"));
    expect(ui.queryByPlaceholderText("lore_entry_title")).toBeNull();
    expect(ui.getByText("bulk_failure_busy")).toBeTruthy();
    const ids = Array.from({ length: 10 }, (_, i) => `entry-${i * 2}`);
    rows = rows.map((row) => ids.includes(row.id) ? { ...row, enabled: false } : row);
    await act(async () => { release!(done(ids)); });
    await waitFor(() => {
      const row = ui.container.querySelector('[data-lore-entry-id="entry-0"]');
      expect(row?.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
    });
    expect(calls.filter((call) => call.path.endsWith("/entries/bulk"))).toHaveLength(1);
  });

  it("waits for an in-flight row switch before the opposite bulk flag", async () => {
    patchGate = new Promise<Response>((resolve) => { releasePatch = resolve; });
    const ui = await openBook();
    const row = ui.container.querySelector('[data-lore-entry-id="entry-0"]');
    if (!row) throw new Error("First entry missing");
    fireEvent.click(within(row as HTMLElement).getByRole("switch"));
    await waitFor(() => expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(1));
    await filterAndSelect(ui);
    await act(async () => { fireEvent.click(ui.getByRole("button", { name: "bulk_action_enable" })); });
    expect(calls.filter((call) => call.path.endsWith("/entries/bulk"))).toHaveLength(0);
    rows = rows.map((item) => item.id === "entry-0" ? { ...item, enabled: false } : item);
    await act(async () => { releasePatch!(json(rows.find((item) => item.id === "entry-0"))); });
    await waitFor(() => expect(calls.filter((call) => call.path.endsWith("/entries/bulk"))).toHaveLength(1));
    await waitFor(() => expect(rows.find((item) => item.id === "entry-0")?.enabled).toBe(true));
    await waitFor(() => expect(ui.container.querySelector('[data-lore-entry-id="entry-0"] [role="switch"]')?.getAttribute("aria-checked")).toBe("true"));
  });

  it("retries a settled failed timed save on ordinary Back", async () => {
    patchGate = Promise.resolve(json({ error: "failed" }, 500));
    const firstPatch = new Promise<void>((resolve) => { patchObserved = resolve; });
    const ui = await openBook();
    fireEvent.click(ui.getByText("Match 0"));
    fireEvent.change(await ui.findByPlaceholderText("lore_entry_title"), { target: { value: "Edited title" } });
    await act(async () => { await firstPatch; });
    await waitFor(() => expect(ui.getByTestId("autosave-indicator").getAttribute("data-state")).toBe("error"));
    expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(1);
    patchGate = null;
    const back = ui.getByTestId("autosave-indicator").parentElement?.firstElementChild;
    if (!back) throw new Error("Entry back control missing");
    fireEvent.click(back);
    await waitFor(() => expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(2));
    expect(rows.find((item) => item.id === "entry-0")?.title).toBe("Edited title");
  });

  for (const fail of [false, true]) {
    it(`waits for the outgoing entry PATCH before bulk and ${fail ? "stops on save failure" : "proceeds on save success"}`, async () => {
      patchGate = new Promise<Response>((resolve) => { releasePatch = resolve; });
      const ui = await openBook();
      fireEvent.click(ui.getByText("Match 0"));
      const title = await ui.findByPlaceholderText("lore_entry_title");
      fireEvent.change(title, { target: { value: "Match edited" } });
      const indicator = ui.getByTestId("autosave-indicator");
      const back = indicator.parentElement?.firstElementChild;
      if (!back) throw new Error("Entry back control missing");
      fireEvent.click(back);
      await waitFor(() => expect(calls.some((call) => call.method === "PATCH")).toBe(true));
      await filterAndSelect(ui);
      await act(async () => { fireEvent.click(ui.getByRole("button", { name: "bulk_action_disable" })); });
      expect(calls.filter((call) => call.path.endsWith("/entries/bulk"))).toHaveLength(0);
      if (!releasePatch) throw new Error("PATCH gate not armed");
      await act(async () => {
        if (!fail) rows = rows.map((row) => row.id === "entry-0" ? { ...row, title: "Match edited" } : row);
        releasePatch!(fail ? json({ error: "save failed" }, 500) : json(rows.find((row) => row.id === "entry-0")));
      });
      expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(1);
      if (fail) {
        await waitFor(() => expect(ui.getByText("bulk_entry_save_failed")).toBeTruthy());
        expect(calls.filter((call) => call.path.endsWith("/entries/bulk"))).toHaveLength(0);
        fireEvent.click(ui.getByText("Match 0"));
        expect((await ui.findByPlaceholderText("lore_entry_title") as HTMLInputElement).value).toBe("Match edited");
      } else {
        await waitFor(() => expect(calls.filter((call) => call.path.endsWith("/entries/bulk"))).toHaveLength(1));
        expect(rows.find((row) => row.id === "entry-0")?.title).toBe("Match edited");
        expect(rows.find((row) => row.id === "entry-0")?.enabled).toBe(false);
      }
    });
  }
});
