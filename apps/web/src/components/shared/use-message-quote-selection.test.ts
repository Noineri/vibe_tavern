import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test";
import { createElement, useRef } from "react";
import { useDomEnv } from "../../../test/dom-env.js";
import { useMessageQuoteSelection } from "./use-message-quote-selection.js";
import type { SidechatQuoteSource } from "../../lib/sidechat-quote.js";

// L1: 1 relative imports/no paths; 2 document Selection cleared afterEach and
// listener/observer teardown exercised; range geometry spies restore after each
// case and afterAll; no env/registry/i18n patches;
// 3 real synchronous Selection + settled observer assertions, no sleeps; 4 no
// OS/path/order assumptions; 5 real hook/browser DOM seam, no mock.module;
// 6 snapshots/terminal cleanup, not transient frames; 7 no DB/provider/heavy IO.
useDomEnv({ failOnNetwork: true });
const { act, fireEvent, render, waitFor } = await import("@testing-library/react");
const geometryRestores: Array<() => void> = [];
function restoreGeometry() { for (const restore of geometryRestores.splice(0)) restore(); }
afterEach(() => { restoreGeometry(); act(() => document.getSelection()?.removeAllRanges()); });
afterAll(() => { restoreGeometry(); act(() => document.getSelection()?.removeAllRanges()); });
function mockRangeRects(getRects: (range: Range) => DOMRect[]) {
  const spy = spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
    const rects = getRects(this);
    return Object.assign(rects, { item: (index: number) => rects[index] ?? null });
  });
  geometryRestores.push(() => spy.mockRestore());
}
const source: SidechatQuoteSource = { kind: "rp", chatId: "chat", branchId: "branch", messageId: "message", variantId: "v2" };
function fixture() {
  let selection!: ReturnType<typeof useMessageQuoteSelection>;
  interface Props { eligible: boolean; scopeKey: string; source: SidechatQuoteSource; label: string; hidden?: boolean }
  const initial: Props = { eligible: true, scopeKey: "owner/session/generation-1", source, label: "Speaker / variant 2" };
  function Fixture(props: Props) {
    const body = useRef<HTMLDivElement>(null);
    selection = useMessageQuoteSelection({ bodyRef: body, ...props });
    return createElement("div", null,
      createElement("div", { hidden: props.hidden }, createElement("div", { ref: body, "data-testid": "body" },
        createElement("p", { "data-testid": "first" }, "First visible ", createElement("em", null, "selection"), " tail"),
        createElement("p", { "data-testid": "second" }, "Second paragraph"),
        createElement("button", { "data-testid": "copy" }, "Copy code"),
        createElement("div", { "data-quote-exclude": "", "data-testid": "attachment" }, "Attachment text"),
        createElement("textarea", { "data-testid": "editor", defaultValue: "Editor text" }))),
      createElement("button", { ref: selection.actionRef, onPointerDown: selection.armAction, "data-testid": "action" }, "Quote"),
      createElement("p", { "data-testid": "other" }, "Another message"), createElement("input", { "data-testid": "outside" }));
  }
  const view = render(createElement(Fixture, initial));
  let props = initial;
  return { ...view, state: () => selection,
    rerenderWith: (next: Partial<Props>) => { props = { ...props, ...next }; view.rerender(createElement(Fixture, props)); } };
}
function select(start: Node, end = start, from = 0, to = end.textContent?.length ?? 0) {
  act(() => {
    const selection = document.getSelection()!; selection.removeAllRanges();
    const range = document.createRange(); range.setStart(start, from); range.setEnd(end, to); selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
}
function textOf(node: HTMLElement): Text {
  const first = node.firstChild;
  if (!(first instanceof Text)) throw new Error("Fixture needs a text node"); return first;
}
it("anchors to the last visible selection fragment and rereads geometry without rewriting its frozen value", () => {
  const rects = [new DOMRect(10, 20, 120, 18), new DOMRect(10, 40, 180, 18), new DOMRect(10, window.innerHeight + 40, 160, 18)];
  mockRangeRects(() => rects);
  const h = fixture(); select(textOf(h.getByTestId("first")), undefined, 6, 10);
  const frozen = h.state().candidate; const anchor = h.state().anchorRef.current;
  expect(anchor?.contextElement).toBe(h.getByTestId("body"));
  expect(anchor?.getBoundingClientRect()).toBe(rects[1]);
  rects[1] = new DOMRect(20, 60, 180, 18);
  expect(anchor?.getBoundingClientRect()).toBe(rects[1]); expect(h.state().candidate).toBe(frozen);
  act(() => { h.state().take(); }); expect(h.state().anchorRef.current).toBeNull();
});
it("a new selection of identical text replaces its virtual anchor rather than sticking to the old occurrence", () => {
  mockRangeRects((range) => [new DOMRect(range.startOffset * 10, 40, 10, 18)]);
  const h = fixture(); const text = textOf(h.getByTestId("first"));
  const first = text.data.indexOf("i"); const next = text.data.lastIndexOf("i"); expect(next).toBeGreaterThan(first);
  select(text, text, first, first + 1); const old = h.state().anchorRef.current;
  expect(old?.getBoundingClientRect().x).toBe(first * 10);
  select(text, text, next, next + 1);
  expect(h.state().candidate?.text).toBe("i"); expect(h.state().anchorRef.current).not.toBe(old);
  expect(h.state().anchorRef.current?.getBoundingClientRect().x).toBe(next * 10);
});
it("captures exactly Selection.toString across inline nodes/paragraphs, with frozen source and label", () => {
  const h = fixture(); const first = h.getByTestId("first"); const second = h.getByTestId("second");
  select(textOf(first), textOf(second), 6, 6);
  const expected = document.getSelection()!.toString();
  expect(h.state().candidate?.text).toBe(expected); expect(expected).not.toBe(h.getByTestId("body").textContent);
  expect(h.state().candidate?.source).toEqual(source); expect(h.state().candidate?.label).toBe("Speaker / variant 2");
  expect(Object.isFrozen(h.state().candidate)).toBe(true);
});
it.each(["mouse", "keyboard", "touch"] as const)("%s completion exposes the same snapshot without preventing native input/copy", (kind) => {
  const h = fixture(); select(textOf(h.getByTestId("first")), undefined, 2, 8);
  const event = new Event(kind === "mouse" ? "pointerup" : kind === "touch" ? "touchend" : "keyup", { bubbles: true, cancelable: true });
  act(() => { h.getByTestId("body").dispatchEvent(event); }); expect(event.defaultPrevented).toBe(false);
  const copy = new KeyboardEvent("keydown", { key: "c", ctrlKey: true, bubbles: true, cancelable: true });
  h.getByTestId("body").dispatchEvent(copy); expect(copy.defaultPrevented).toBe(false);
  expect(h.state().candidate?.text).toBe("rst vi");
});
it("rejects collapsed, whitespace-only, outside/cross-message and multiple ranges without whole-body fallback", () => {
  const h = fixture(); const first = textOf(h.getByTestId("first"));
  for (const [a, b, start, end] of [[first, first, 2, 2], [first, first, 5, 6],
    [first, textOf(h.getByTestId("other")), 2, 5], [textOf(h.getByTestId("other")), textOf(h.getByTestId("other")), 0, 5]] as const) {
    select(a, b, start, end); expect(h.state().candidate).toBeNull(); expect(h.state().take()).toBeNull();
  }
});
it.each(["copy", "attachment", "editor"])("rejects control/excluded selection in %s and any range crossing it", (id) => {
  const h = fixture(); const element = h.getByTestId(id);
  if (element.firstChild instanceof Text) { select(element.firstChild); expect(h.state().candidate).toBeNull(); }
  select(textOf(h.getByTestId("first")), textOf(h.getByTestId("other")), 1, 3);
  expect(h.state().candidate).toBeNull();
});
it("rejects an otherwise valid range spanning an excluded element inside the SAME body", () => {
  const h = fixture(); const body = h.getByTestId("body");
  act(() => {
    const range = document.createRange(); range.setStart(body, 0); range.setEnd(body, body.childNodes.length);
    document.getSelection()!.removeAllRanges(); document.getSelection()!.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  expect(h.state().candidate).toBeNull();
});
it("refuses hidden/unfinished bodies, but a completed body remains available during an unrelated active turn", () => {
  const h = fixture(); const first = textOf(h.getByTestId("first")); select(first, first, 0, 5);
  expect(h.state().candidate?.text).toBe("First");
  h.rerenderWith({ eligible: false }); expect(h.state().candidate).toBeNull();
  select(first, first, 0, 5); expect(h.state().candidate).toBeNull();
  h.rerenderWith({ eligible: true, hidden: true }); select(first, first, 0, 5); expect(h.state().candidate).toBeNull();
  h.rerenderWith({ hidden: false }); select(first, first, 0, 5); expect(h.state().candidate?.text).toBe("First");
});
it("captures before action pointer focus collapses selection, without preventDefault, and consumes once", () => {
  const h = fixture(); const first = textOf(h.getByTestId("first")); select(first, first, 0, 5);
  const event = new PointerEvent("pointerdown", { bubbles: true, cancelable: true });
  h.getByTestId("action").dispatchEvent(event); expect(event.defaultPrevented).toBe(false);
  act(() => { document.getSelection()!.removeAllRanges(); document.dispatchEvent(new Event("selectionchange")); });
  const taken: { value: ReturnType<typeof h.state>["candidate"] } = { value: null };
  act(() => { taken.value = h.state().take(); });
  expect(taken.value?.text).toBe("First"); expect(h.state().candidate).toBeNull(); expect(h.state().take()).toBeNull();
});
it("keyboard Tab focus on the action retains the captured value; unrelated focus clears it", () => {
  const h = fixture(); const first = textOf(h.getByTestId("first")); select(first, first, 0, 5);
  act(() => { h.getByTestId("action").focus(); document.getSelection()!.removeAllRanges(); document.dispatchEvent(new Event("selectionchange")); });
  expect(h.state().candidate?.text).toBe("First");
  act(() => { h.getByTestId("outside").focus(); }); expect(h.state().candidate).toBeNull();
  select(first, first, 0, 5);
  expect(h.state().candidate).toBeNull(); // An input focus cannot resurrect unrelated browser text selection.
});
it.each(["scope", "source", "label"] as const)("%s A-B-A permanently refuses a captured callback", (change) => {
  const h = fixture(); const first = textOf(h.getByTestId("first")); select(first, first, 0, 5); const old = h.state().take;
  const next = change === "scope" ? { scopeKey: "other" } : change === "label" ? { label: "Renamed" } : { source: { ...source, variantId: "v3" } };
  h.rerenderWith(next); h.rerenderWith({ scopeKey: "owner/session/generation-1", source, label: "Speaker / variant 2" });
  expect(old()).toBeNull(); expect(h.state().candidate).toBeNull();
});
it("refuses Firefox-style multiple ranges, without keeping a partial first-range quote", () => {
  const h = fixture(); const first = textOf(h.getByTestId("first")); select(first, first, 0, 5);
  const selection = document.getSelection()!;
  const original = Object.getOwnPropertyDescriptor(selection, "rangeCount");
  // happy-dom supports one range; this T2 DOM port supplies Firefox's >1 case.
  Object.defineProperty(selection, "rangeCount", { configurable: true, value: 2 });
  try {
    act(() => document.dispatchEvent(new Event("selectionchange")));
    expect(h.state().candidate).toBeNull(); expect(h.state().take()).toBeNull();
  } finally {
    if (original) Object.defineProperty(selection, "rangeCount", original);
    else Reflect.deleteProperty(selection, "rangeCount");
  }
});
it("an immediate action after source mutation refuses even before the observer callback runs", () => {
  const h = fixture(); const first = textOf(h.getByTestId("first")); select(first, first, 0, 5);
  act(() => { first.data = "Changed"; expect(h.state().take()).toBeNull(); });
});
it("source mutation and unmount invalidate unused snapshots and detach document listeners", async () => {
  const h = fixture(); const first = textOf(h.getByTestId("first")); select(first, first, 0, 5);
  act(() => { first.data = "Changed source"; });
  await waitFor(() => expect(h.state().candidate).toBeNull());
  select(first, first, 0, 5); const take = h.state().take; h.unmount();
  expect(take()).toBeNull();
  document.dispatchEvent(new Event("selectionchange")); document.dispatchEvent(new Event("pointerup"));
  expect(take()).toBeNull();
});
