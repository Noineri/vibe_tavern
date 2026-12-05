import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { brandId, type ChatId } from "@vibe-tavern/domain";
import { useDomEnv } from "../../../test/dom-env.js";
import { useSnapshotStore } from "../../stores/snapshot-store.js";
import { useBootstrapStore } from "../../stores/api-actions/bootstrap-actions.js";
import { wireBranch } from "../../../test/wire-fixtures.js";

useDomEnv();
const originalFetch = globalThis.fetch;
const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
const originalSnapshot = useSnapshotStore.getState();
const originalBootstrap = useBootstrapStore.getState();
const presetKeys = ["vt.memory.range-preset.first", "vt.memory.range-preset.second"];
const originalPresets = presetKeys.map((key) => localStorage.getItem(key));
const chatId = brandId<ChatId>("chat-1");
const branch = wireBranch();
const summary = {
  id: "entry", chatId, branchId: branch.id, label: "Saved chapter", content: "Saved draft",
  summarizedFrom: 1, summarizedTo: 110, includeInContext: true, excludeSummarized: true,
  source: "manual", sortOrder: 0, contentHash: null, createdAt: "2026-11-01", updatedAt: "2026-11-01",
};
const props = {
  isOpen: true, activeChatId: chatId, onClose: () => {},
  providers: [{ id: "provider", name: "Provider", defaultModel: "summary-model", isActive: true }],
  contextWindow: { used: 37, limit: 100 }, currentSummary: "", messageCount: 121,
  onSummarize: async () => "", onSaveSummary: async () => "",
};
let act: typeof import("@testing-library/react").act;
let fireEvent: typeof import("@testing-library/react").fireEvent;
let render: typeof import("@testing-library/react").render;
let waitFor: typeof import("@testing-library/react").waitFor;
let ContextMemoryModal: typeof import("./ContextMemoryModal.js").ContextMemoryModal;
let TooltipProvider: typeof import("../shared/Tooltip.js").TooltipProvider;

beforeAll(async () => {
  ({ act, fireEvent, render, waitFor } = await import("@testing-library/react"));
  ({ ContextMemoryModal } = await import("./ContextMemoryModal.js"));
  ({ TooltipProvider } = await import("../shared/Tooltip.js"));
});

function restore() {
  globalThis.fetch = originalFetch;
  if (originalMatchMedia) Object.defineProperty(window, "matchMedia", originalMatchMedia);
  else Reflect.deleteProperty(window, "matchMedia");
  useSnapshotStore.setState(originalSnapshot, true);
  useBootstrapStore.setState(originalBootstrap, true);
  presetKeys.forEach((key, index) => {
    const previous = originalPresets[index];
    if (previous == null) localStorage.removeItem(key); else localStorage.setItem(key, previous);
  });
}
function setMobile(mobile: boolean) {
  window.matchMedia = (query) => ({
    matches: mobile && query === "(max-width: 768px)", media: query, onchange: null,
    addEventListener: () => undefined, removeEventListener: () => undefined,
    addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false,
  });
}
beforeEach(() => {
  restore();
  presetKeys.forEach((key) => localStorage.removeItem(key));
  setMobile(false);
  useSnapshotStore.setState({ activeBranch: branch, messagesById: {}, messageOrder: [] });
  useBootstrapStore.setState({ data: null });
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const pathname = new URL(input instanceof Request ? input.url : String(input), "http://localhost").pathname;
    if (!init?.method || init.method === "GET") {
      if (pathname.endsWith("/summaries")) return Response.json([summary]);
      if (pathname.endsWith("/summaries/generate")) return Response.json(null);
    }
    throw new Error(`Unexpected Memory request: ${init?.method} ${pathname}`);
  }, { preconnect: originalFetch.preconnect });
});
afterAll(restore);

function Harness({ isOpen = true }: { isOpen?: boolean }) {
  return <TooltipProvider><ContextMemoryModal {...props} isOpen={isOpen} /></TooltipProvider>;
}

async function openModal(mobile = false) {
  setMobile(mobile);
  const view = render(<Harness />);
  await waitFor(() => expect(view.getByTestId("summary-row-entry")).toBeTruthy());
  return view;
}

function draft(view: ReturnType<typeof render>): HTMLTextAreaElement {
  const field = view.getByPlaceholderText("summary_placeholder_short");
  if (!(field instanceof HTMLTextAreaElement)) throw new Error("Expected the summary textarea");
  return field;
}

test("moves connection and automatic settings without replacing the dialog or discarding the draft", async () => {
  const view = await openModal();
  const dialog = view.getByRole("dialog");
  const textarea = draft(view);
  fireEvent.change(textarea, { target: { value: "Unsaved change" } });
  const docked = view.getByRole("button", { name: "summary_generate_range" });
  expect(textarea.closest("[data-scroll-viewport]")).not.toBeNull();
  expect(docked.closest("[data-scroll-viewport]")).toBeNull();
  expect(view.queryByRole("switch", { name: "summary_auto_toggle" })).toBeNull();
  await act(async () => { fireEvent.click(view.getByRole("radio", { name: "tweaks_title" })); });
  expect(view.getByRole("dialog")).toBe(dialog);
  expect(view.getByRole("switch", { name: "summary_use_chat_model" })).toBeTruthy();
  expect(view.getByRole("button", { name: "ai_advanced_settings" })).toBeTruthy();
  expect(view.getByRole("switch", { name: "summary_auto_toggle" })).toBeTruthy();
  expect(view.queryByRole("button", { name: "summary_generate_range" })).toBeNull();
  expect(view.getByTestId("summary-row-entry")).toBeTruthy();
  expect(view.getByText("37 / 100t (37%)")).toBeTruthy();
  await act(async () => { fireEvent.click(view.getByRole("radio", { name: "memory_tab_summary" })); });
  expect(draft(view).value).toBe("Unsaved change");
});

test("range presets count from the selected start, clamp at the available end, and persist edited sizes", async () => {
  const view = await openModal();
  const start = () => view.getByTestId("range-start-input");
  const end = () => view.getByTestId("range-end-input");
  const setStart = (value: string) => fireEvent.change(start(), { target: { value } });
  const selectPreset = (index: number) => fireEvent.click(view.getAllByRole("button", { name: "summary_range_preset_count" })[index]!);
  setStart("2");
  selectPreset(0);
  expect(start().getAttribute("value")).toBe("2");
  expect(end().getAttribute("value")).toBe("51");
  selectPreset(1);
  expect(end().getAttribute("value")).toBe("101");
  await act(async () => { fireEvent.click(view.getByRole("radio", { name: "tweaks_title" })); });
  const first = view.getByLabelText("summary_range_preset_first");
  expect(first.getAttribute("value")).toBe("50");
  expect(view.getByLabelText("summary_range_preset_second").getAttribute("value")).toBe("100");
  await act(async () => {
    fireEvent.change(first, { target: { value: "75" } });
    fireEvent.blur(first);
    fireEvent.click(view.getByRole("radio", { name: "memory_tab_summary" }));
  });
  selectPreset(0);
  expect(end().getAttribute("value")).toBe("76");
  setStart("70");
  selectPreset(0);
  expect(start().getAttribute("value")).toBe("70");
  expect(end().getAttribute("value")).toBe("120");
  view.unmount();
  const reopened = await openModal();
  await act(async () => { fireEvent.click(reopened.getByRole("radio", { name: "tweaks_title" })); });
  expect(reopened.getByLabelText("summary_range_preset_first").getAttribute("value")).toBe("75");
  expect(reopened.getByLabelText("summary_range_preset_second").getAttribute("value")).toBe("100");
});

test("phone Settings is reachable from the main header and Summary keeps archive drill-down", async () => {
  const view = await openModal(true);
  const dialog = view.getByRole("dialog");
  expect(view.queryByPlaceholderText("summary_placeholder_short")).toBeNull();
  await act(async () => { fireEvent.click(view.getByRole("radio", { name: "tweaks_title" })); });
  expect(view.getByRole("dialog")).toBe(dialog);
  expect(view.getByRole("switch", { name: "summary_auto_toggle" })).toBeTruthy();
  expect(view.queryByTestId("summary-row-entry")).toBeNull();
  await act(async () => { fireEvent.click(view.getByRole("radio", { name: "memory_tab_summary" })); });
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "master_detail_open" })); });
  expect(draft(view).value).toBe("Saved draft");
  expect(view.getByRole("button", { name: "summary_generate_range" }).closest("[data-scroll-viewport]")).toBeNull();
  expect(view.queryByRole("radio", { name: "tweaks_title" })).toBeNull();
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "back" })); });
  expect(view.getByTestId("summary-row-entry")).toBeTruthy();
});
