/**
 * DestructiveConfirmModal tests (SC-21).
 *
 * The first describe is a characterization pin of the app's only
 * three-button-capable confirm, written BEFORE the calm-tone prop landed:
 * single-action default, dual-action variant, and the shell renderer. It
 * proves the destructive default stayed byte-identical after the SC-21 edit.
 * The second describe pins the calm tone (accent primary, neutral
 * secondary) the fork confirm uses.
 *
 * SU-11/P item 1 (owner's answer of 2026-12-07): the panel fits a phone — the
 * fixed widths carry the viewport clamp (`w-[min(380px,calc(100vw-32px))]`,
 * the repository's idiom), the panel height is bounded, and the title and
 * body scroll INSIDE the shared `ScrollArea` while the button row stays
 * fixed below it. The width expectations changed WITH the constants (the
 * owner-approved fix); every other pinned boundary — the complete panel
 * class string per renderer, the button order, the tones — is unchanged.
 *
 * OF-8: the disabled primary LOOKS disabled — the dimming utilities
 * (`disabled:cursor-not-allowed disabled:opacity-40`, PromptModal's footer
 * primary verbatim) landed on both primary constants, and the two primary
 * pins moved with them (the same expectations-move-with-the-constants
 * precedent). The characterization below pins the disabled look itself.
 *
 * Portal note: `Modal` renders through Radix `Dialog.Portal`, so the panel
 * lives under `document.body`, not the RTL `container` — all queries go
 * through `baseElement` (the render-bound queries, never global `screen`).
 */
import { describe, expect, mock, test } from "bun:test";

import { useDomEnv } from "../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../test/i18n-context-seam.js";

useDomEnv();

const { render, fireEvent } = await import("@testing-library/react");

installI18nContextSeam();

const { DestructiveConfirmModal, ShellDestructiveConfirmModal } = await import("./destructive-confirm-modal.js");
const { useCharacterStore } = await import("../../stores/character-store.js");

// SU-11/P item 1: the fixed width carries the viewport clamp (16px margin on
// each side) and the panel height is bounded to the viewport; the panel is a
// flex column whose scroll region shrinks and whose button row stays fixed.
const PANEL_SINGLE = "w-[min(380px,calc(100vw-32px))] max-h-[calc(100dvh-32px)] flex flex-col rounded-lg border border-border bg-surface p-7 text-center shadow-xl";
const PANEL_DUAL = "w-[min(440px,calc(100vw-32px))] max-h-[calc(100dvh-32px)] flex flex-col rounded-lg border border-border bg-surface p-7 text-center shadow-xl";
const ROW_EXPLICIT = "flex flex-wrap justify-center gap-2.5";
const ROW_SHELL_SINGLE = "flex justify-center gap-2.5";
// The calm-secondary now composes from the shared core (SECONDARY_OUTLINE_CORE
// + the footer's own specifics) — same utility set as before, core-first join
// order (cn is join-only; order is incidental, the SET is the boundary).
// Behavior change (FIXED_FONT_SIZE_AUDIT_REPORT verdict, step 2): the four
// button constants were `text-[12.5px]`, step 2 moved them onto the ladder.
// Behavior change (FIXED_FONT_SIZE_AUDIT_REPORT diagnosis 6): was
// `text-[calc(var(--ui-fs)-1.5px)]` → now `text-[calc(var(--ui-fs)-1px)]` —
// ladder offsets are whole pixels only (rounded toward the base).
const CANCEL_BTN = "cursor-pointer rounded-md border border-border bg-transparent font-ui transition-colors h-8 px-3.5 text-[calc(var(--ui-fs)-1px)] text-t3 duration-150 hover:text-t1";
const PRIMARY_DESTRUCTIVE_BTN = "h-8 cursor-pointer rounded-md border-0 bg-danger px-[18px] font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-on-danger transition-[filter] duration-100 hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40";
const SECONDARY_DESTRUCTIVE_BTN = "h-8 cursor-pointer rounded-md border border-danger bg-transparent px-3.5 font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-danger transition-colors duration-150 hover:bg-danger/10";
const PRIMARY_CALM_BTN = "h-8 cursor-pointer rounded-md border-0 bg-accent px-[18px] font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-on-accent transition-[filter] duration-100 hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40";

function panelOf(baseElement: HTMLElement, title: string): HTMLElement {
  const titleEl = Array.from(baseElement.querySelectorAll("div")).find((d) => d.textContent === title);
  if (!titleEl) throw new Error(`confirm title "${title}" missing`);
  // SU-11/P: the title lives INSIDE the shared ScrollArea (the body scrolls
  // with its title); the styled panel is the scroll region's parent.
  const scroll = titleEl.closest("[data-scroll-area]");
  if (!scroll) throw new Error("confirm scroll region missing");
  const panel = scroll.parentElement;
  if (!panel) throw new Error("confirm panel missing");
  return panel as HTMLElement;
}

function buttonsOf(panel: HTMLElement): HTMLElement[] {
  return Array.from(panel.querySelectorAll("button")) as HTMLElement[];
}

describe("DestructiveConfirmModal characterization (destructive default)", () => {
  test("single-action renders the viewport-clamped 380px panel with cancel + danger primary", () => {
    const view = render(
      <DestructiveConfirmModal
        title="t-title"
        body="t-body"
        confirmLabel="t-confirm"
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    const panel = panelOf(view.baseElement as HTMLElement, "t-title");
    expect(panel.getAttribute("class")).toBe(PANEL_SINGLE);
    const row = buttonsOf(panel)[0]?.parentElement;
    expect(row?.getAttribute("class")).toBe(ROW_EXPLICIT);
    const buttons = buttonsOf(panel);
    expect(buttons).toHaveLength(2);
    expect(buttons[0]?.textContent).toBe("cancel");
    expect(buttons[0]?.getAttribute("class")).toBe(CANCEL_BTN);
    expect(buttons[1]?.textContent).toBe("t-confirm");
    expect(buttons[1]?.getAttribute("class")).toBe(PRIMARY_DESTRUCTIVE_BTN);
    view.unmount();
  });

  test("dual-action renders the viewport-clamped 440px panel with [cancel][danger-outline secondary][danger primary] order", () => {
    const view = render(
      <DestructiveConfirmModal
        title="t-title"
        body="t-body"
        confirmLabel="t-confirm"
        secondaryLabel="t-secondary"
        onSecondary={() => {}}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    const panel = panelOf(view.baseElement as HTMLElement, "t-title");
    expect(panel.getAttribute("class")).toBe(PANEL_DUAL);
    const buttons = buttonsOf(panel);
    expect(buttons).toHaveLength(3);
    expect(buttons.map((b) => b.textContent)).toEqual(["cancel", "t-secondary", "t-confirm"]);
    expect(buttons[0]?.getAttribute("class")).toBe(CANCEL_BTN);
    expect(buttons[1]?.getAttribute("class")).toBe(SECONDARY_DESTRUCTIVE_BTN);
    expect(buttons[2]?.getAttribute("class")).toBe(PRIMARY_DESTRUCTIVE_BTN);
    view.unmount();
  });

  test("shell renderer opens from confirmDestroy with the single-action chrome and closes on either button", () => {
    const onConfirm = mock();
    useCharacterStore.getState().setConfirmDestroy({
      title: "t-title",
      // A string IS a ReactNode — the erased cast was pure noise (the 7a drop).
      body: "t-body",
      confirmLabel: "t-confirm",
      onConfirm: () => void onConfirm(),
    });
    const view = render(<ShellDestructiveConfirmModal />);
    const panel = panelOf(view.baseElement as HTMLElement, "t-title");
    expect(panel.getAttribute("class")).toBe(PANEL_SINGLE);
    const row = buttonsOf(panel)[0]?.parentElement;
    expect(row?.getAttribute("class")).toBe(ROW_SHELL_SINGLE);
    const buttons = buttonsOf(panel);
    expect(buttons).toHaveLength(2);
    expect(buttons[0]?.getAttribute("class")).toBe(CANCEL_BTN);
    expect(buttons[1]?.getAttribute("class")).toBe(PRIMARY_DESTRUCTIVE_BTN);

    fireEvent.click(buttons[1] as HTMLElement);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(useCharacterStore.getState().confirmDestroy).toBeNull();
    view.unmount();
  });

  test("shell cancel closes without firing onConfirm", () => {
    const onConfirm = mock();
    useCharacterStore.getState().setConfirmDestroy({
      title: "t-title",
      // A string IS a ReactNode — the erased cast was pure noise (the 7a drop).
      body: "t-body",
      confirmLabel: "t-confirm",
      onConfirm: () => void onConfirm(),
    });
    const view = render(<ShellDestructiveConfirmModal />);
    const panel = panelOf(view.baseElement as HTMLElement, "t-title");
    fireEvent.click(buttonsOf(panel)[0] as HTMLElement);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(useCharacterStore.getState().confirmDestroy).toBeNull();
    view.unmount();
  });
});

describe("DestructiveConfirmModal calm tone (SC-21 fork confirm)", () => {
  test("explicit triple: accent primary, neutral secondary (Cancel chrome verbatim), viewport-clamped 440px panel", () => {
    const view = render(
      <DestructiveConfirmModal
        title="t-title"
        body="t-body"
        confirmLabel="t-with"
        secondaryLabel="t-plain"
        onSecondary={() => {}}
        onConfirm={() => {}}
        onCancel={() => {}}
        tone="calm"
      />,
    );
    const panel = panelOf(view.baseElement as HTMLElement, "t-title");
    expect(panel.getAttribute("class")).toBe(PANEL_DUAL);
    const buttons = buttonsOf(panel);
    expect(buttons).toHaveLength(3);
    expect(buttons.map((b) => b.textContent)).toEqual(["cancel", "t-plain", "t-with"]);
    expect(buttons[0]?.getAttribute("class")).toBe(CANCEL_BTN);
    expect(buttons[1]?.getAttribute("class")).toBe(CANCEL_BTN);
    expect(buttons[2]?.getAttribute("class")).toBe(PRIMARY_CALM_BTN);
    view.unmount();
  });

  test("shell triple: same chrome, wrapped row, secondary closes + fires onSecondary only", () => {
    const onConfirm = mock();
    const onSecondary = mock();
    useCharacterStore.getState().setConfirmDestroy({
      title: "t-title",
      // A string IS a ReactNode — the erased cast was pure noise (the 7a drop).
      body: "t-body",
      confirmLabel: "t-with",
      secondaryLabel: "t-plain",
      onSecondary: () => void onSecondary(),
      onConfirm: () => void onConfirm(),
      tone: "calm",
    });
    const view = render(<ShellDestructiveConfirmModal />);
    const panel = panelOf(view.baseElement as HTMLElement, "t-title");
    expect(panel.getAttribute("class")).toBe(PANEL_DUAL);
    const row = buttonsOf(panel)[0]?.parentElement;
    expect(row?.getAttribute("class")).toBe(ROW_EXPLICIT);
    const buttons = buttonsOf(panel);
    expect(buttons[2]?.getAttribute("class")).toBe(PRIMARY_CALM_BTN);
    expect(buttons[1]?.getAttribute("class")).toBe(CANCEL_BTN);

    fireEvent.click(buttons[1] as HTMLElement);
    expect(onSecondary).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(useCharacterStore.getState().confirmDestroy).toBeNull();
    view.unmount();
  });

  test("calm buttons never truncate: no truncate/line-clamp on the row or buttons", () => {
    const view = render(
      <DestructiveConfirmModal
        title="t-title"
        body="t-body"
        confirmLabel="t-with-sidechat-label"
        secondaryLabel="t-plain-label"
        onSecondary={() => {}}
        onConfirm={() => {}}
        onCancel={() => {}}
        tone="calm"
      />,
    );
    const panel = panelOf(view.baseElement as HTMLElement, "t-title");
    const row = buttonsOf(panel)[0]?.parentElement;
    for (const el of [row, ...buttonsOf(panel)]) {
      const cls = el?.getAttribute("class") ?? "";
      expect(cls).not.toContain("truncate");
      expect(cls).not.toContain("line-clamp");
    }
    view.unmount();
  });
});

// OF-5: a caller whose confirm must WAIT for the state the user is about to
// confirm (the trace cleanup's preview still loading) disables the primary
// button — a confirm without its numbers did nothing silently. Omitted stays
// enabled: every existing caller keeps the old behavior.
describe("DestructiveConfirmModal confirmDisabled (OF-5)", () => {
  test("confirmDisabled disables only the primary confirm; the cancel stays live; omitted stays enabled", () => {
    const view = render(
      <DestructiveConfirmModal
        title="t-title"
        body="t-body"
        confirmLabel="t-confirm"
        onConfirm={() => {}}
        onCancel={() => {}}
        confirmDisabled
      />,
    );
    const buttons = buttonsOf(panelOf(view.baseElement as HTMLElement, "t-title"));
    expect(buttons).toHaveLength(2);
    expect((buttons[0] as HTMLButtonElement).disabled).toBe(false);
    expect((buttons[1] as HTMLButtonElement).disabled).toBe(true);
    view.unmount();

    const enabled = render(
      <DestructiveConfirmModal
        title="t-title"
        body="t-body"
        confirmLabel="t-confirm"
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    const enabledButtons = buttonsOf(panelOf(enabled.baseElement as HTMLElement, "t-title"));
    expect((enabledButtons[1] as HTMLButtonElement).disabled).toBe(false);
    enabled.unmount();
  });
});

// OF-8 characterization first: with confirmDisabled set, the primary's class
// string was the plain constant — the disabled state had NO look of its own
// (the button stopped working but kept its ready-to-press face). That pin
// held BEFORE the dimming utilities landed (run green against the unmodified
// source); OF-8 appended them to the constants and the pin moved with them
// (the SU-11/P precedent: expectations change WITH the constants). The
// utilities are PromptModal's footer-primary dimming verbatim.
describe("DestructiveConfirmModal disabled look (OF-8)", () => {
  test("the disabled primary carries the dimming utilities — destructive and calm tones", () => {
    const view = render(
      <DestructiveConfirmModal
        title="t-title"
        body="t-body"
        confirmLabel="t-confirm"
        onConfirm={() => {}}
        onCancel={() => {}}
        confirmDisabled
      />,
    );
    const buttons = buttonsOf(panelOf(view.baseElement as HTMLElement, "t-title"));
    expect((buttons[1] as HTMLButtonElement).disabled).toBe(true);
    expect(buttons[1]?.getAttribute("class")).toBe(
      "h-8 cursor-pointer rounded-md border-0 bg-danger px-[18px] font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-on-danger transition-[filter] duration-100 hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40",
    );
    view.unmount();

    const calm = render(
      <DestructiveConfirmModal
        title="t-title"
        body="t-body"
        confirmLabel="t-confirm"
        onConfirm={() => {}}
        onCancel={() => {}}
        confirmDisabled
        tone="calm"
      />,
    );
    const calmButtons = buttonsOf(panelOf(calm.baseElement as HTMLElement, "t-title"));
    expect((calmButtons[1] as HTMLButtonElement).disabled).toBe(true);
    expect(calmButtons[1]?.getAttribute("class")).toBe(
      "h-8 cursor-pointer rounded-md border-0 bg-accent px-[18px] font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-on-accent transition-[filter] duration-100 hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40",
    );
    calm.unmount();
  });
});

// SU-11/P item 1 — the phone-safe panel structure, pinned for BOTH renderers.
// happy-dom cannot measure a layout, so these are structure and class pins:
// what the DOM carries is the viewport clamp on the panel's width, the
// viewport bound on its height, the shared ScrollArea owning the title and
// the body, and the button row sitting OUTSIDE that region.
describe("DestructiveConfirmModal phone-safe panel (SU-11/P item 1)", () => {
  test("props renderer: the panel carries the width clamp and the height bound, single and dual", () => {
    const single = render(
      <DestructiveConfirmModal
        title="t-title"
        body="t-body"
        confirmLabel="t-confirm"
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    const singlePanel = panelOf(single.baseElement as HTMLElement, "t-title");
    const singleCls = singlePanel.getAttribute("class") ?? "";
    expect(singleCls).toContain("w-[min(380px,calc(100vw-32px))]");
    expect(singleCls).toContain("max-h-[calc(100dvh-32px)]");
    single.unmount();

    const dual = render(
      <DestructiveConfirmModal
        title="t-title"
        body="t-body"
        confirmLabel="t-confirm"
        secondaryLabel="t-secondary"
        onSecondary={() => {}}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    const dualPanel = panelOf(dual.baseElement as HTMLElement, "t-title");
    const dualCls = dualPanel.getAttribute("class") ?? "";
    expect(dualCls).toContain("w-[min(440px,calc(100vw-32px))]");
    expect(dualCls).toContain("max-h-[calc(100dvh-32px)]");
    dual.unmount();
  });

  test("props renderer: title and body sit inside the scroll region, the button row outside it", () => {
    const view = render(
      <DestructiveConfirmModal
        title="t-title"
        body="t-body"
        confirmLabel="t-confirm"
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    const panel = panelOf(view.baseElement as HTMLElement, "t-title");
    const scroll = panel.querySelector("[data-scroll-area]");
    expect(scroll).toBeTruthy();
    const titleEl = Array.from(panel.querySelectorAll("div")).find((d) => d.textContent === "t-title");
    const bodyEl = Array.from(panel.querySelectorAll("div")).find((d) => d.textContent === "t-body");
    expect(titleEl?.closest("[data-scroll-area]")).toBe(scroll);
    expect(bodyEl?.closest("[data-scroll-area]")).toBe(scroll);
    // The row (the first button's parent) is a direct child of the panel,
    // outside the scroll region.
    const row = buttonsOf(panel)[0]?.parentElement;
    expect(row?.parentElement).toBe(panel);
    expect(row?.closest("[data-scroll-area]")).toBeNull();
    view.unmount();
  });

  test("shell renderer: the same clamp, the same region split", () => {
    useCharacterStore.getState().setConfirmDestroy({
      title: "t-title",
      body: "t-body",
      confirmLabel: "t-confirm",
      onConfirm: () => {},
    });
    const view = render(<ShellDestructiveConfirmModal />);
    const panel = panelOf(view.baseElement as HTMLElement, "t-title");
    const cls = panel.getAttribute("class") ?? "";
    expect(cls).toContain("w-[min(380px,calc(100vw-32px))]");
    expect(cls).toContain("max-h-[calc(100dvh-32px)]");
    const scroll = panel.querySelector("[data-scroll-area]");
    expect(scroll).toBeTruthy();
    const titleEl = Array.from(panel.querySelectorAll("div")).find((d) => d.textContent === "t-title");
    const bodyEl = Array.from(panel.querySelectorAll("div")).find((d) => d.textContent === "t-body");
    expect(titleEl?.closest("[data-scroll-area]")).toBe(scroll);
    expect(bodyEl?.closest("[data-scroll-area]")).toBe(scroll);
    const row = buttonsOf(panel)[0]?.parentElement;
    expect(row?.parentElement).toBe(panel);
    expect(row?.closest("[data-scroll-area]")).toBeNull();
    view.unmount();
    // Leave the store as the test found it — no dangling confirmation.
    useCharacterStore.getState().setConfirmDestroy(null);
  });

  test("shell renderer, dual-action: the 440px clamp and the region split too", () => {
    useCharacterStore.getState().setConfirmDestroy({
      title: "t-title",
      body: "t-body",
      confirmLabel: "t-confirm",
      secondaryLabel: "t-secondary",
      onSecondary: () => {},
      onConfirm: () => {},
    });
    const view = render(<ShellDestructiveConfirmModal />);
    const panel = panelOf(view.baseElement as HTMLElement, "t-title");
    const cls = panel.getAttribute("class") ?? "";
    expect(cls).toContain("w-[min(440px,calc(100vw-32px))]");
    expect(cls).toContain("max-h-[calc(100dvh-32px)]");
    const row = buttonsOf(panel)[0]?.parentElement;
    expect(row?.closest("[data-scroll-area]")).toBeNull();
    view.unmount();
    // Leave the store as the test found it — no dangling confirmation.
    useCharacterStore.getState().setConfirmDestroy(null);
  });

  // SU-12/B item 5: the body sits inside a vertical scroll region, so an
  // unbreakable run — a long path in a server's message — used to be clipped
  // sideways. Title and body wrap anywhere they must.
  test("title and body carry break-words (an unbreakable run wraps instead of clipping sideways)", () => {
    const view = render(
      <DestructiveConfirmModal
        title="t-title"
        body="t-body"
        confirmLabel="t-confirm"
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    const panel = panelOf(view.baseElement as HTMLElement, "t-title");
    const titleEl = Array.from(panel.querySelectorAll("div")).find((d) => d.textContent === "t-title");
    const bodyEl = Array.from(panel.querySelectorAll("div")).find((d) => d.textContent === "t-body");
    expect(titleEl?.className).toContain("break-words");
    expect(bodyEl?.className).toContain("break-words");
    view.unmount();
  });
});
