/**
 * L1: (1) relative imports, no filesystem; (2) captured quote store,
 * matchMedia, native Selection and the local EN/RU fixture restored beforeEach
 * and afterAll; no registry reset, global fetch patch or real i18n init;
 * (3) async act + resolved DOM states, no sleeps; (4) explicit media-query
 * external port, no OS/file-order assumptions; (5) real quote store, Radix,
 * BottomSheet and ScrollArea, approved house i18n seam using bundled tables;
 * (6) actual full text, source/scope identity, delivery and remove behavior;
 * (7) no DB, migrations, builds, filesystem or generation/provider setup.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useDomEnv } from "../../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../../test/i18n-context-seam.js";
import en from "../../../i18n/locales/en.json";
import ru from "../../../i18n/locales/ru.json";
import { useSidechatQuoteStore, type SidechatQuoteScope } from "../../../stores/sidechat-quote-store.js";
import { getModalPortal } from "../modal-helpers.js";

useDomEnv({ failOnNetwork: true });
let locale: "en" | "ru" = "en";
installI18nContextSeam({ custom: { t: (key, opts) => {
  const template = (locale === "ru" ? ru : en)[key] ?? key;
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => String(opts?.[name] ?? `{${name}}`));
} } });
const { act, cleanup, fireEvent, render, waitFor, within } = await import("@testing-library/react");
const { SidechatQuoteDrafts } = await import("./SidechatQuoteDrafts.js");
const original = useSidechatQuoteStore.getState(), matchMedia = window.matchMedia;
let mobile = false;
const media = new Map<string, MediaQueryList>();
function restore() {
  window.matchMedia = matchMedia; useSidechatQuoteStore.setState(original, true);
  document.getSelection()?.removeAllRanges(); locale = "en"; mobile = false; media.clear();
}
beforeEach(() => {
  restore(); useSidechatQuoteStore.setState({ scope: null, quotes: [], delivery: null });
  window.matchMedia = (query) => {
    const previous = media.get(query); if (previous) return previous;
    const next = Object.assign(new EventTarget(), { get matches() { return query.includes("max-width") && mobile; },
      media: query, onchange: null, addListener() {}, removeListener() {} });
    Object.defineProperty(next, "matches", { get: () => query.includes("max-width") && mobile });
    media.set(query, next); return next;
  };
});
afterEach(() => { cleanup(); act(restore); });
afterAll(restore);
function resize(next: boolean) { act(() => { mobile = next; for (const item of media.values()) item.dispatchEvent(new Event("change")); }); }
function scope(threadId: string | null = "t1") { return useSidechatQuoteStore.getState().activate("chat:one:b1", threadId); }
function stage(destination: SidechatQuoteScope, text = "Exact selected fragment", label = "Archer · variant 2") {
  const result = useSidechatQuoteStore.getState().stage(destination, { text, label,
    source: { kind: "rp", chatId: "one", branchId: "b1", messageId: "m1", variantId: "v7" } });
  if (!result.ok) throw new Error(`Fixture quote refused: ${result.reason}`); return result.quote;
}
function dispatch(destination: SidechatQuoteScope) {
  const result = useSidechatQuoteStore.getState().beginDispatch(destination, "Question");
  if (!result.ok) throw new Error(`Fixture dispatch refused: ${result.reason}`); return result.dispatch;
}
async function mount(destination: SidechatQuoteScope, props: { answeringAsk?: boolean; isSending?: boolean } = {}) {
  let view: ReturnType<typeof render> | undefined;
  await act(async () => { view = render(<SidechatQuoteDrafts scope={destination} {...props} />); });
  if (!view) throw new Error("Expected committed preview"); return view;
}
async function click(element: HTMLElement) { await act(async () => { fireEvent.click(element); }); }
const openName = (label = "Archer · variant 2") => `Inspect quote: ${label}`;
const removeName = (label = "Archer · variant 2") => `Remove quote: ${label}`;

it("renders nothing without a current scoped quote or delivery and never retargets a stale scope", async () => {
  const destination = scope(), view = await mount(destination); expect(view.container.textContent).toBe("");
  act(() => { stage(destination); }); expect(view.getByRole("button", { name: openName() })).toBeDefined();
  act(() => { useSidechatQuoteStore.getState().activate("other", "t2"); }); expect(view.container.textContent).toBe("");
});
it("insertion order, separate explicit duplicates and per-quote removal preserve the other exact objects", async () => {
  const destination = scope(), one = stage(destination), two = stage(destination), three = stage(destination, "Third", "Assistant");
  const view = await mount(destination);
  expect([...view.container.querySelectorAll("[data-quote-id]")].map((node) => node.getAttribute("data-quote-id"))).toEqual([one.id, two.id, three.id]);
  await click(view.getAllByRole("button", { name: removeName() })[0]!);
  expect(useSidechatQuoteStore.getState().quotes).toEqual([two, three]);
  expect(useSidechatQuoteStore.getState().quotes[0]).toBe(two);
});
for (const phone of [false, true]) describe(`full quote inspector (${phone ? "phone sheet" : "desktop popover"})`, () => {
  const text = "  literal **bold** [link](https://example.invalid) <img src=x> <script>bad()</script>\r\n\n> not markup\t🙂e\u0301  ";
  it("opens from the labeled action, renders full literal whitespace and frozen label, and closes without removal", async () => {
    mobile = phone; const destination = scope(), saved = stage(destination, text), view = await mount(destination);
    await click(view.getByRole("button", { name: openName() }));
    const dialog = await view.findByRole("dialog", { name: "Quote" }), body = within(dialog).getByTestId("sidechat-quote-text");
    expect(body.textContent).toBe(text); expect(body.tagName).toBe("BLOCKQUOTE");
    expect(dialog.querySelector("a,img,script,code,pre")).toBeNull();
    expect(within(dialog).getByText(saved.label)).toBeDefined(); expect(within(dialog).getByText("Source frozen when selected.")).toBeDefined();
    expect(dialog.closest("[data-sheet-appearance]") !== null).toBe(phone);
    const copy = new KeyboardEvent("keydown", { key: "c", ctrlKey: true, bubbles: true, cancelable: true }); body.dispatchEvent(copy);
    expect(copy.defaultPrevented).toBe(false);
    await click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(view.queryByRole("dialog")).toBeNull()); expect(useSidechatQuoteStore.getState().quotes[0]).toBe(saved);
  });
  it("preview length does not cap the full selection and inspector removal removes only that quote", async () => {
    mobile = phone; const destination = scope(), long = "long paragraph ".repeat(500), saved = stage(destination, long), later = stage(destination, "Later", "User");
    const view = await mount(destination); await click(view.getByRole("button", { name: openName() }));
    const dialog = await view.findByRole("dialog", { name: "Quote" }); expect(within(dialog).getByTestId("sidechat-quote-text").textContent).toBe(long);
    await click(within(dialog).getByRole("button", { name: removeName() }));
    await waitFor(() => expect(view.queryByRole("dialog")).toBeNull()); expect(useSidechatQuoteStore.getState().quotes).toEqual([later]);
    expect(useSidechatQuoteStore.getState().quotes.some((quote) => quote.id === saved.id)).toBe(false);
  });
  it("Escape closes without consuming the quote or intercepting ordinary selection", async () => {
    mobile = phone; const destination = scope(), saved = stage(destination), view = await mount(destination);
    await click(view.getByRole("button", { name: openName() })); const dialog = await view.findByRole("dialog", { name: "Quote" });
    const range = document.createRange(); range.selectNodeContents(within(dialog).getByTestId("sidechat-quote-text"));
    document.getSelection()?.removeAllRanges(); document.getSelection()?.addRange(range);
    const selected = document.getSelection()?.toString(); expect(selected).toBe(saved.text);
    await act(async () => { fireEvent.keyDown(dialog, { key: "Escape" }); });
    await waitFor(() => expect(view.queryByRole("dialog")).toBeNull()); expect(useSidechatQuoteStore.getState().quotes[0]).toBe(saved);
  });
});
it("same-session remount and breakpoint change retain the exact full snapshot and its inspection", async () => {
  const destination = scope(), saved = stage(destination), view = await mount(destination);
  await click(view.getByRole("button", { name: openName() })); await view.findByRole("dialog", { name: "Quote" });
  await act(async () => { resize(true); });
  const sheet = await view.findByRole("dialog", { name: "Quote" }); expect(sheet.closest("[data-sheet-appearance]")).not.toBeNull();
  expect(within(sheet).getByTestId("sidechat-quote-text").textContent).toBe(saved.text);
  const ownSheetPortal = getModalPortal(); expect(ownSheetPortal?.getAttribute("data-overlay-portal")).toBe("bottom-sheet");
  await act(async () => { resize(false); }); expect(ownSheetPortal?.isConnected).toBe(false);
  const popover = await view.findByRole("dialog", { name: "Quote" }); expect(popover.closest("[data-sheet-appearance]")).toBeNull();
  expect(within(popover).getByTestId("sidechat-quote-text").textContent).toBe(saved.text);
  view.unmount(); expect(useSidechatQuoteStore.getState().quotes[0]).toBe(saved);
  const remounted = await mount(useSidechatQuoteStore.getState().activate(destination.ownerKey, "t1"));
  expect(remounted.getByRole("button", { name: openName() })).toBeDefined(); expect(useSidechatQuoteStore.getState().quotes[0]).toBe(saved);
});
it("waiting for an actual session and pending ask/turn are explicit without dispatching or consuming", async () => {
  const destination = scope(null), saved = stage(destination), view = await mount(destination, { answeringAsk: true });
  expect(view.getByText("Quotes are for your next message, not this answer.")).toBeDefined();
  expect(view.getByText("Quotes are waiting for a sidechat session.")).toBeDefined();
  view.rerender(<SidechatQuoteDrafts scope={destination} isSending />);
  expect(view.getByText("New quotes are for your next message.")).toBeDefined();
  expect(useSidechatQuoteStore.getState().quotes[0]).toBe(saved); expect(useSidechatQuoteStore.getState().delivery).toBeNull();
});
it("in-flight and unconfirmed badges apply only to the frozen dispatched batch, not newer selections", async () => {
  const destination = scope(), saved = stage(destination), sent = dispatch(destination), later = stage(destination, "Next", "User"), view = await mount(destination, { isSending: true });
  expect(view.container.querySelector(`[data-quote-id="${saved.id}"]`)?.getAttribute("data-quote-state")).toBe("sending");
  expect(view.container.querySelector(`[data-quote-id="${later.id}"]`)?.getAttribute("data-quote-state")).toBe("pending");
  expect(view.getByText("New quotes are for your next message.")).toBeDefined();
  act(() => { useSidechatQuoteStore.getState().markUnknown(sent); });
  expect(view.container.querySelector(`[data-quote-id="${saved.id}"]`)?.getAttribute("data-quote-state")).toBe("unconfirmed");
  expect(view.getByText("Delivery is unconfirmed. Check history before sending again.")).toBeDefined();
  expect(useSidechatQuoteStore.getState().delivery?.dispatch).toBe(sent);
});
it("a captured in-flight batch is not mislabeled as part of a pending ask's future draft", async () => {
  const destination = scope(); stage(destination); dispatch(destination);
  const view = await mount(destination, { answeringAsk: true });
  expect(view.queryByText("Quotes are for your next message, not this answer.")).toBeNull();
  expect(view.getByText("Sending")).toBeDefined();
});
it("an empty sending preview is absent but keeps the immutable dispatch and becomes explicit if delivery turns unknown", async () => {
  const destination = scope(); stage(destination); const sent = dispatch(destination), view = await mount(destination);
  await click(view.getByRole("button", { name: removeName() }));
  expect(view.queryByRole("group", { name: "Quotes" })).toBeNull();
  expect(useSidechatQuoteStore.getState().delivery?.dispatch).toBe(sent);
  act(() => { useSidechatQuoteStore.getState().markUnknown(sent); });
  expect(view.getByText("Delivery is unconfirmed. Check history before sending again.")).toBeDefined();
});
it("removing unknown draft quotes does not silently unlock resubmit, hide uncertainty or alter wire content", async () => {
  const destination = scope(), saved = stage(destination), sent = dispatch(destination); useSidechatQuoteStore.getState().markUnknown(sent);
  const view = await mount(destination); await click(view.getByRole("button", { name: removeName() }));
  expect(useSidechatQuoteStore.getState().quotes).toHaveLength(0); expect(useSidechatQuoteStore.getState().delivery?.dispatch).toBe(sent);
  expect(sent.quoteIds).toEqual([saved.id]); expect(sent.content).toContain("Question");
  expect(view.getByText("Delivery is unconfirmed. Check history before sending again.")).toBeDefined();
  expect(useSidechatQuoteStore.getState().beginDispatch(destination, "Question")).toEqual({ ok: false, reason: "unconfirmed" });
});
it("the actual saved receipt removes only the dispatched preview and closes its inspector, preserving the newer quote", async () => {
  const destination = scope(); stage(destination); const sent = dispatch(destination), later = stage(destination, "New", "User"), view = await mount(destination);
  await click(view.getByRole("button", { name: openName() })); await view.findByRole("dialog", { name: "Quote" });
  act(() => { useSidechatQuoteStore.getState().confirmSaved(sent, "saved-user-row"); });
  await waitFor(() => expect(view.queryByRole("dialog")).toBeNull()); expect(useSidechatQuoteStore.getState().quotes).toEqual([later]);
});
it("owner/session A-B-A never reopens an old inspector or lets its old removal target the successor", async () => {
  const destination = scope(); stage(destination); const view = await mount(destination);
  await click(view.getByRole("button", { name: openName() })); const old = view.getByRole("dialog", { name: "Quote" });
  const remove = within(old).getByRole("button", { name: removeName() });
  let successor: SidechatQuoteScope | undefined;
  await act(async () => { useSidechatQuoteStore.getState().activate("other", "t2"); successor = scope(); stage(successor); fireEvent.click(remove); });
  expect(view.queryByRole("dialog")).toBeNull(); expect(useSidechatQuoteStore.getState().quotes).toHaveLength(1);
  if (!successor) throw new Error("Expected successor scope"); view.rerender(<SidechatQuoteDrafts scope={successor} />);
  expect(view.queryByRole("dialog")).toBeNull(); expect(view.getByRole("button", { name: openName() })).toBeDefined();
});
it("bundled Russian UI wraps authored copy while the original frozen source label stays unchanged", async () => {
  locale = "ru"; mobile = true; const destination = scope(), saved = stage(destination), view = await mount(destination, { answeringAsk: true });
  expect(view.getByText("Цитаты ждут следующего сообщения и не входят в этот ответ.")).toBeDefined();
  await click(view.getByRole("button", { name: `Просмотреть цитату: ${saved.label}` }));
  const dialog = await view.findByRole("dialog", { name: "Цитата" });
  expect(within(dialog).getByText(saved.label)).toBeDefined(); expect(within(dialog).getByText("Источник зафиксирован при выделении.")).toBeDefined();
  expect(within(dialog).getByTestId("sidechat-quote-text").textContent).toBe(saved.text);
  expect(dialog.querySelector(".truncate")).toBeNull();
});
