import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { memo, useState } from "react";
import { useDomEnv } from "../../../test/dom-env.js";
import { ResizableSidePane } from "../shared/resizable-side-pane.js";
import { DesktopSidebarLayoutProvider, RpSidebarLayout, useDesktopSidebarLayout } from "./rp-sidebar-layout.js";
import { useSidebarDisplayStore } from "../../stores/sidebar-display-store.js";
import { useNavigationStore } from "../../stores/index.js";
import { useSnapshotStore } from "../../stores/snapshot-store.js";
import { LocaleProvider } from "../../i18n/context.js";
import { i18next, initI18n } from "../../i18n/i18n.js";
import russian from "../../i18n/locales/ru.json";

// The separator-name test switches the real i18n to Russian; the language is
// restored in afterAll so the worker's next file inherits no translation (R13).
const originalLanguage = i18next.language;
afterAll(async () => {
  if (i18next.isInitialized) await i18next.changeLanguage(originalLanguage || "en");
});

useDomEnv();
let render: typeof import("@testing-library/react").render;
let fireEvent: typeof import("@testing-library/react").fireEvent;
let act: typeof import("@testing-library/react").act;
beforeAll(async () => { ({ render, fireEvent, act } = await import("@testing-library/react")); });
beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("vt.sidechat.width", "400");
  useNavigationStore.setState({ sidebarCollapsed: false });
  useSidebarDisplayStore.setState({ preferredWidth: 430 });
});

function Panes({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const layout = useDesktopSidebarLayout();
  if (!layout) throw new Error("Missing desktop sidebar layout");
  return <>
    <ResizableSidePane open defaultWidth={430} minWidth={220} resizeEdge="right" managedWidth={layout.left} panelTestId="left" resizeHandleTestId="left-handle">left</ResizableSidePane>
    <button onClick={onToggle}>toggle</button>
    <ResizableSidePane open={open} defaultWidth={400} minWidth={320} resizeEdge="left" managedWidth={layout.right} panelTestId="right" slideTestId="slide" resizeHandleTestId="right-handle">right</ResizableSidePane>
  </>;
}

function Fixture({ width = 1080, themeWidth = 430 }: { width?: number; themeWidth?: number }) {
  const [open, setOpen] = useState(true);
  return <DesktopSidebarLayoutProvider shellWidth={width} viewportWidth={width} themeWidth={themeWidth} rightOpen={open}>
    <Panes open={open} onToggle={() => setOpen(!open)} />
  </DesktopSidebarLayoutProvider>;
}

describe("desktop sidebar shell", () => {
  it("keeps the right footprint until the close slide settles", () => {
    const view = render(<Fixture />);
    expect(view.getByTestId("left").style.width).toBe("430px");
    expect(view.getByTestId("right").style.width).toBe("330px");
    fireEvent.click(view.getByText("toggle"));
    expect(view.getByTestId("right").style.width).toBe("330px");
    const transition = new Event("transitionend", { bubbles: true }) as Event & { propertyName: string };
    transition.propertyName = "transform";
    act(() => { view.getByTestId("slide").dispatchEvent(transition); });
    expect(view.queryByTestId("right")).toBeNull();
    expect(view.getByTestId("left").style.width).toBe("430px");
  });

  it("shrinks the right first, temporarily uses the strip, and restores preferences", () => {
    const view = render(<Fixture width={1280} />);
    expect(view.getByTestId("left").style.width).toBe("430px");
    expect(view.getByTestId("right").style.width).toBe("400px");
    view.rerender(<Fixture width={1000} />);
    expect(view.getByTestId("left").style.width).toBe("360px");
    expect(view.getByTestId("right").style.width).toBe("320px");
    view.rerender(<Fixture width={769} />);
    expect(view.getByTestId("left").style.width).toBe("54px");
    expect(view.getByTestId("left-handle").hidden).toBe(true);
    expect(useNavigationStore.getState().sidebarCollapsed).toBe(false);
    expect(useSidebarDisplayStore.getState().preferredWidth).toBe(430);
    expect(localStorage.getItem("vt.sidechat.width")).toBe("400");
    view.rerender(<Fixture width={1280} />);
    expect(view.getByTestId("left").style.width).toBe("430px");
    expect(view.getByTestId("right").style.width).toBe("400px");
  });

  it("resets a stored narrow width to the implicit RP default without storing it", () => {
    useSidebarDisplayStore.setState({ preferredWidth: 248 });
    const view = render(<Fixture width={1280} themeWidth={248} />);
    expect(view.getByTestId("left").style.width).toBe("248px");
    fireEvent.keyDown(view.getByTestId("left-handle"), { key: "Enter" });
    expect(useSidebarDisplayStore.getState().preferredWidth).toBeNull();
    expect(view.getByTestId("left").style.width).toBe("300px");
  });

  it("keeps focus and commits explicit keyboard changes to each preference", () => {
    const view = render(<Fixture width={1280} />);
    const leftHandle = view.getByTestId("left-handle");
    leftHandle.focus();
    fireEvent.keyDown(leftHandle, { key: "ArrowRight" });
    expect(document.activeElement).toBe(leftHandle);
    expect(useSidebarDisplayStore.getState().preferredWidth).toBe(440);
    const rightHandle = view.getByTestId("right-handle");
    rightHandle.focus();
    fireEvent.keyDown(rightHandle, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(rightHandle);
    expect(localStorage.getItem("vt.sidechat.width")).toBe("410");
  });

  it("ignores a stale close transition after reopening", () => {
    const view = render(<Fixture width={1000} />);
    fireEvent.click(view.getByText("toggle"));
    fireEvent.click(view.getByText("toggle"));
    const transition = new Event("transitionend", { bubbles: true }) as Event & { propertyName: string };
    transition.propertyName = "transform";
    act(() => { view.getByTestId("slide").dispatchEvent(transition); });
    expect(view.getByTestId("right").style.width).toBe("320px");
    expect(view.getByTestId("left").style.width).toBe("360px");
  });

  it("keeps child state when management is disabled and enabled", () => {
    function Content() {
      const layout = useDesktopSidebarLayout();
      return <><span>{layout ? "managed" : "unmanaged"}</span><input aria-label="draft" /></>;
    }
    function Frame({ enabled }: { enabled: boolean }) {
      return <DesktopSidebarLayoutProvider shellWidth={1000} viewportWidth={1000} themeWidth={430} rightOpen={false} enabled={enabled}>
        <Content />
      </DesktopSidebarLayoutProvider>;
    }
    const view = render(<Frame enabled />);
    const draft = view.getByLabelText("draft") as HTMLInputElement;
    fireEvent.change(draft, { target: { value: "draft text" } });
    view.rerender(<Frame enabled={false} />);
    expect(view.getByText("unmanaged")).toBeDefined();
    expect(view.getByLabelText("draft")).toBe(draft);
    expect(draft.value).toBe("draft text");
    view.rerender(<Frame enabled />);
    expect(view.getByText("managed")).toBeDefined();
    expect(view.getByLabelText("draft")).toBe(draft);
  });

  it("measures the shell and updates its allocation on resize", () => {
    const originalObserver = globalThis.ResizeObserver;
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    let measuredWidth = 1000;
    let notifyResize: (() => void) | undefined;
    globalThis.ResizeObserver = class implements ResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        notifyResize = () => callback([], this);
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
    HTMLElement.prototype.getBoundingClientRect = () => DOMRect.fromRect({ width: measuredWidth });
    useNavigationStore.setState({ mode: "play" });
    useSnapshotStore.setState({ activeChat: null, activeBranch: null });
    function Probe() {
      const layout = useDesktopSidebarLayout();
      return <span data-testid="measured-width">{layout?.left.width}</span>;
    }
    try {
      const view = render(<RpSidebarLayout theme="test"><Probe /></RpSidebarLayout>);
      expect(view.getByTestId("measured-width").textContent).toBe("430");
      measuredWidth = 600;
      act(() => { notifyResize?.(); });
      expect(view.getByTestId("measured-width").textContent).toBe("280");
    } finally {
      globalThis.ResizeObserver = originalObserver;
      HTMLElement.prototype.getBoundingClientRect = originalRect;
    }
  });

  it("localizes the default separator name", async () => {
    initI18n("ru");
    await i18next.changeLanguage("ru");
    try {
      const view = render(<LocaleProvider initialLocale="ru">
        <ResizableSidePane open storageKey="test.localized.pane" defaultWidth={400} minWidth={320} resizeEdge="left">content</ResizableSidePane>
      </LocaleProvider>);
      expect(view.getByRole("separator", { name: russian.resize_pane_label })).toBeDefined();
    } finally {
      await i18next.changeLanguage("en");
    }
  });

  it("does not invalidate pane consumers when the parent renders unchanged", () => {
    let renders = 0;
    const Probe = memo(function Probe() {
      useDesktopSidebarLayout();
      renders += 1;
      return null;
    });
    function Frame() {
      return <DesktopSidebarLayoutProvider shellWidth={1000} viewportWidth={1000} themeWidth={430} rightOpen={false}>
        <Probe />
      </DesktopSidebarLayoutProvider>;
    }
    const view = render(<Frame />);
    const baseline = renders;
    view.rerender(<Frame />);
    expect(renders).toBe(baseline);
  });
});
