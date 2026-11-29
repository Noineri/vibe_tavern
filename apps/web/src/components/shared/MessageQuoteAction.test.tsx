import { afterAll, afterEach, expect, it, mock } from "bun:test";
import { useRef } from "react";
import { useDomEnv } from "../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../test/i18n-context-seam.js";
import { MessageQuoteAction } from "./MessageQuoteAction.js";
import { useMessageQuoteSelection } from "./use-message-quote-selection.js";

// L1: 1 relative imports/no fs; 2 shared safe i18n seam, Selection cleared after
// each test; no global/env/registry changes; 3 real deterministic DOM selection,
// no sleeps/timeouts; 4 OS-independent; 5 real hook/action, local callback only;
// 6 stable captured-value/action states; 7 no DB/provider/expensive setup.
useDomEnv({ failOnNetwork: true });
installI18nContextSeam();
const { act, fireEvent, render, waitFor } = await import("@testing-library/react");
afterEach(() => { act(() => document.getSelection()?.removeAllRanges()); });
afterAll(() => { act(() => document.getSelection()?.removeAllRanges()); });
function fixture(eligible = true) {
  const onQuote = mock(() => {});
  function Fixture() {
    const body = useRef<HTMLParagraphElement>(null);
    const selection = useMessageQuoteSelection({ bodyRef: body, eligible, scopeKey: "owner/thread/generation",
      source: { kind: "sidechat", threadId: "thread", messageId: "persisted" }, label: "Original assistant" });
    return <><p ref={body} data-testid="body">First selected fragment, not the whole message.</p>
      <MessageQuoteAction selection={selection} onQuote={onQuote} /><textarea aria-label="Draft" defaultValue="Kept draft" /></>;
  }
  const view = render(<Fixture />);
  function select() {
    act(() => {
      const range = document.createRange(); range.setStart(view.getByTestId("body").firstChild!, 6); range.setEnd(view.getByTestId("body").firstChild!, 23);
      const selection = document.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
  }
  return { ...view, select, onQuote };
}
it("has no action without an explicit nonempty selection and never falls back to the whole body", () => {
  const h = fixture(); expect(h.queryByRole("button", { name: "sidechat_quote_selection" })).toBeNull(); expect(h.onQuote).not.toHaveBeenCalled();
});
it.each(["pointer", "keyboard"] as const)("%s activation passes exactly the frozen fragment once, before focus loss", (mode) => {
  const h = fixture(); h.select(); const action = h.getByRole("button", { name: "sidechat_quote_selection" });
  if (mode === "pointer") fireEvent.pointerDown(action);
  else act(() => action.focus());
  act(() => { document.getSelection()!.removeAllRanges(); document.dispatchEvent(new Event("selectionchange")); });
  fireEvent.click(action); fireEvent.click(action);
  fireEvent.keyUp(document.body, { key: "Enter" });
  expect(h.onQuote).toHaveBeenCalledTimes(1);
  expect(h.onQuote).toHaveBeenCalledWith({ text: "selected fragment", label: "Original assistant", source: { kind: "sidechat", threadId: "thread", messageId: "persisted" } });
  expect(h.queryByRole("button", { name: "sidechat_quote_selection" })).toBeNull();
  expect(h.getByRole("textbox", { name: "Draft" }).textContent).toBe("Kept draft");
});
it("consumption does not recreate an action on keyboard release/native copy; a new explicit selection may quote again", () => {
  const h = fixture(); h.select(); const action = h.getByRole("button", { name: "sidechat_quote_selection" });
  act(() => action.focus()); fireEvent.click(action);
  fireEvent.keyUp(document.body, { key: "Enter" }); fireEvent.keyUp(document.body, { key: "c", ctrlKey: true });
  expect(h.queryByRole("button", { name: "sidechat_quote_selection" })).toBeNull();
  expect(h.onQuote).toHaveBeenCalledTimes(1);
  fireEvent.pointerDown(h.getByTestId("body")); h.select();
  expect(h.getByRole("button", { name: "sidechat_quote_selection" })).toBeDefined();
});
it("floats outside message layout without stealing focus, collapsing selection or replacing the native menu", async () => {
  const h = fixture(); const body = h.getByTestId("body");
  body.tabIndex = 0; act(() => body.focus()); h.select();
  const selected = document.getSelection()!.toString();
  await waitFor(() => {
    const action = h.getByRole("button", { name: "sidechat_quote_selection" });
    expect(h.container.contains(action)).toBe(false);
    expect(action.closest("[data-radix-popper-content-wrapper]")?.getAttribute("style")).toContain("position: fixed");
    expect(document.activeElement).toBe(body);
  });
  expect(document.getSelection()!.toString()).toBe(selected);
  const nativeMenu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  body.dispatchEvent(nativeMenu); expect(nativeMenu.defaultPrevented).toBe(false);
  const action = h.getByRole("button", { name: "sidechat_quote_selection" });
  expect(action.closest('[role="dialog"]')).toBeNull();
  act(() => action.focus());
  const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
  action.dispatchEvent(tab); expect(tab.defaultPrevented).toBe(false);
  expect(h.onQuote).not.toHaveBeenCalled();
});
it("Escape dismisses the floating action without reviving it on release or native copy", async () => {
  const h = fixture(); h.select(); const selected = document.getSelection()!.toString();
  fireEvent.keyDown(h.getByRole("button", { name: "sidechat_quote_selection" }), { key: "Escape" });
  await waitFor(() => expect(h.queryByRole("button", { name: "sidechat_quote_selection" })).toBeNull());
  fireEvent.keyUp(document.body, { key: "Escape" }); fireEvent.keyUp(document.body, { key: "c", ctrlKey: true });
  expect(h.queryByRole("button", { name: "sidechat_quote_selection" })).toBeNull();
  expect(document.getSelection()!.toString()).toBe(selected); expect(h.onQuote).not.toHaveBeenCalled();
  fireEvent.pointerDown(h.getByTestId("body")); h.select();
  expect(h.getByRole("button", { name: "sidechat_quote_selection" })).toBeDefined();
});
it("an unfinished body exposes no action, including after selection and touch completion", () => {
  const h = fixture(false); h.select(); fireEvent.touchEnd(h.getByTestId("body"));
  expect(h.queryByRole("button", { name: "sidechat_quote_selection" })).toBeNull(); expect(h.onQuote).not.toHaveBeenCalled();
});
