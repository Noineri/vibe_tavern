import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { useCallback, useRef } from "react";
import { useDomEnv } from "../../../test/dom-env.js";
import type { ScrollMetrics } from "../../lib/stick-to-bottom.js";
import { jumpToMessage, type MessageJumpOptions } from "./message-jump.js";

useDomEnv();

const nativeResizeObserver = globalThis.ResizeObserver;

class ControlledResizeObserver implements ResizeObserver {
  static instances: ControlledResizeObserver[] = [];

  readonly callback: ResizeObserverCallback;
  target: Element | null = null;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    ControlledResizeObserver.instances.push(this);
  }

  observe(target: Element): void {
    this.target = target;
  }

  unobserve(target: Element): void {
    if (this.target === target) this.target = null;
  }

  disconnect(): void {
    this.target = null;
  }

  notify(): void {
    this.callback([], this);
  }
}

globalThis.ResizeObserver = ControlledResizeObserver;

let useStickToBottom: typeof import("./use-stick-to-bottom.js").useStickToBottom;
let render: typeof import("@testing-library/react").render;
let act: typeof import("@testing-library/react").act;
let waitFor: typeof import("@testing-library/react").waitFor;
let fireEvent: typeof import("@testing-library/react").fireEvent;

beforeAll(async () => {
  ({ render, fireEvent, act, waitFor } = await import("@testing-library/react"));
  ({ useStickToBottom } = await import("./use-stick-to-bottom.js"));
});

beforeEach(() => {
  globalThis.ResizeObserver = ControlledResizeObserver;
  ControlledResizeObserver.instances = [];
});

afterAll(() => {
  globalThis.ResizeObserver = nativeResizeObserver;
});

interface HarnessProps {
  metrics: ScrollMetrics;
  resetKey: string;
  suppressFollow?: boolean;
  targetOffset?: number;
  targetId?: string;
  jumpIndex?: number;
  virtualizer?: MessageJumpOptions["virtualizer"];
  retainPrependThroughLayout?: boolean;
  jumpNavigation?: MessageJumpOptions["navigation"];
  onScrollIntent?: () => void;
  onLand?: MessageJumpOptions["onLand"];
}

function Harness({ metrics, resetKey, suppressFollow = false, targetOffset = 200, targetId = "row-150", jumpIndex = 150, virtualizer = null, retainPrependThroughLayout = false, jumpNavigation, onScrollIntent, onLand }: HarnessProps) {
  const { scrollerRef, stableTailRef, pinned, scrollToBottom, revealStart, beginExplicitNavigation, beginPrependAnchor } = useStickToBottom(resetKey, suppressFollow, { onScrollIntent });
  const targetRef = useRef<HTMLDivElement>(null);
  const scrollerElement = useRef<HTMLDivElement | null>(null);
  const finishRef = useRef<(() => void) | undefined>(undefined);
  const anchorFinishRef = useRef<(() => void) | undefined>(undefined);
  const attachScroller = useCallback((node: HTMLDivElement | null) => {
    scrollerElement.current = node;
    if (node) {
      node.getBoundingClientRect = () => new DOMRect(0, 20, 320, metrics.clientHeight);
      Object.defineProperties(node, {
        scrollTop: {
          configurable: true,
          get: () => metrics.scrollTop,
          set: (value: number) => { metrics.scrollTop = value; },
        },
        scrollHeight: {
          configurable: true,
          get: () => metrics.scrollHeight,
        },
        clientHeight: {
          configurable: true,
          get: () => metrics.clientHeight,
        },
      });
    }
    scrollerRef(node);
  }, [metrics, scrollerRef]);

  return (
    <>
      <div ref={attachScroller} data-testid="scroller">
        <div ref={stableTailRef} data-testid="stable-tail" />
        <div ref={(node) => {
          targetRef.current = node;
          if (node) node.getBoundingClientRect = () => new DOMRect(0, 20 + targetOffset - metrics.scrollTop, 320, 200);
        }} data-testid="reading-target" data-scroller-message-id={targetId} />
      </div>
      <output data-testid="pinned">{String(pinned)}</output>
      <button type="button" onClick={scrollToBottom}>bottom</button>
      <button type="button" onClick={() => { if (targetRef.current) finishRef.current = revealStart(targetRef.current); }}>reveal</button>
      <button type="button" onClick={() => finishRef.current?.()}>finish</button>
      <button type="button" onClick={() => { finishRef.current = beginExplicitNavigation(); }}>jump</button>
      <button type="button" onClick={() => { anchorFinishRef.current = beginPrependAnchor(retainPrependThroughLayout); }}>anchor</button>
      <button type="button" onClick={() => anchorFinishRef.current?.()}>anchor-restore</button>
      <button type="button" onClick={() => jumpToMessage({
        index: jumpIndex, displayIds: Array.from({ length: 200 }, (_, i) => `row-${i}`),
        stableTailStartIndex: 100, scroller: scrollerElement.current, virtualizer, beginExplicitNavigation,
        navigation: jumpNavigation, onLand,
      })}>jump-row</button>
    </>
  );
}

function observerFor(testId: string): ControlledResizeObserver {
  const observer = ControlledResizeObserver.instances.find(
    (candidate) => candidate.target?.getAttribute("data-testid") === testId,
  );
  if (!observer) throw new Error(`No ResizeObserver found for ${testId}`);
  return observer;
}

describe("useStickToBottom", () => {
  it("an exact abort cancels a parked search jump without moving or re-pinning", () => {
    const metrics = { scrollTop: 0, scrollHeight: 2000, clientHeight: 400 };
    const controller = new AbortController();
    let complete: (() => void) | undefined;
    let lands = 0;
    const view = render(<Harness metrics={metrics} resetKey="abort-jump" jumpIndex={4} targetId="row-4"
      jumpNavigation={{ signal: controller.signal, keepDetached: true }} onLand={() => lands++}
      virtualizer={{ scrollIntoView: (options) => { complete = options.done; } }} />);
    fireEvent.click(view.getByRole("button", { name: "jump-row" }));
    expect(view.getByTestId("pinned").textContent).toBe("false");
    act(() => controller.abort());
    act(() => complete?.());
    expect(metrics.scrollTop).toBe(1600);
    expect(lands).toBe(0);
    act(() => observerFor("stable-tail").notify());
    expect(view.getByTestId("pinned").textContent).toBe("false");
  });

  it("an already aborted jump dispatches no virtualizer work and keeps the original pin", () => {
    const controller = new AbortController(); controller.abort();
    let calls = 0;
    const view = render(<Harness metrics={{ scrollTop: 0, scrollHeight: 2000, clientHeight: 400 }} resetKey="pre-abort"
      jumpIndex={4} jumpNavigation={{ signal: controller.signal, keepDetached: true }}
      virtualizer={{ scrollIntoView: () => { calls++; } }} />);
    fireEvent.click(view.getByRole("button", { name: "jump-row" }));
    expect(calls).toBe(0);
    expect(view.getByTestId("pinned").textContent).toBe("true");
  });

  it("aborting a predecessor cannot cancel its successor or authorize the old completion", () => {
    const metrics = { scrollTop: 0, scrollHeight: 2000, clientHeight: 400 };
    const old = new AbortController(); const next = new AbortController();
    const completions: (() => void)[] = [];
    let lands = 0;
    const virtualizer: NonNullable<MessageJumpOptions["virtualizer"]> = { scrollIntoView: (options) => { if (options.done) completions.push(options.done); } };
    const content = (signal: AbortSignal) => <Harness metrics={metrics} resetKey="successor" jumpIndex={4} targetId="row-4"
      jumpNavigation={{ signal, keepDetached: true }} virtualizer={virtualizer} onLand={() => lands++} />;
    const view = render(content(old.signal));
    fireEvent.click(view.getByRole("button", { name: "jump-row" }));
    view.rerender(content(next.signal));
    fireEvent.click(view.getByRole("button", { name: "jump-row" }));
    act(() => { old.abort(); completions[0]?.(); });
    expect(metrics.scrollTop).toBe(1600);
    expect(lands).toBe(0);
    act(() => completions[1]?.());
    expect(metrics.scrollTop).toBe(200);
    expect(lands).toBe(1);
    expect(view.getByTestId("pinned").textContent).toBe("false");
  });

  it("a current-target veto runs before alignment and never substitutes another mounted row", () => {
    const metrics = { scrollTop: 0, scrollHeight: 2000, clientHeight: 400 };
    let complete: (() => void) | undefined;
    let current = true; let checks = 0; let lands = 0;
    const view = render(<Harness metrics={metrics} resetKey="veto" jumpIndex={4} targetId="row-4"
      jumpNavigation={{ keepDetached: true, acceptTarget: (target) => { checks++; expect(target.dataset.scrollerMessageId).toBe("row-4"); return current; } }}
      virtualizer={{ scrollIntoView: (options) => { complete = options.done; } }} onLand={() => lands++} />);
    fireEvent.click(view.getByRole("button", { name: "jump-row" }));
    current = false;
    act(() => complete?.());
    expect(checks).toBe(1);
    expect(lands).toBe(0);
    expect(metrics.scrollTop).toBe(1600);
    expect(view.getByTestId("pinned").textContent).toBe("false");
  });

  it("search landing stays detached at the real bottom through growth, resize and virtual scroll corrections", () => {
    const metrics = { scrollTop: 0, scrollHeight: 2000, clientHeight: 400 };
    const view = render(<Harness metrics={metrics} resetKey="retained-search" targetOffset={1600} jumpNavigation={{ keepDetached: true }} />);
    const viewport = view.getByTestId("scroller");
    fireEvent.click(view.getByRole("button", { name: "jump-row" }));
    expect(metrics.scrollTop).toBe(1600);
    expect(view.getByTestId("pinned").textContent).toBe("false");
    act(() => { observerFor("stable-tail").notify(); observerFor("scroller").notify(); });
    fireEvent.scroll(viewport);
    expect(view.getByTestId("pinned").textContent).toBe("false");
    metrics.scrollHeight = 2200;
    act(() => observerFor("stable-tail").notify());
    expect(metrics.scrollTop).toBe(1600);
    fireEvent.wheel(viewport, { deltaY: 100 });
    metrics.scrollTop = 1800; fireEvent.scroll(viewport);
    expect(view.getByTestId("pinned").textContent).toBe("true");
    metrics.scrollHeight = 2300;
    act(() => observerFor("stable-tail").notify());
    expect(metrics.scrollTop).toBe(1900);
  });

  it.each(["wheel", "touch", "keyboard", "pointer"] as const)("%s reading notifies the adapter and cancels pending alignment", (input) => {
    const metrics = { scrollTop: 0, scrollHeight: 2000, clientHeight: 400 };
    let complete: (() => void) | undefined;
    let intents = 0; let lands = 0;
    const view = render(<Harness metrics={metrics} resetKey={`reader-${input}`} jumpIndex={4} targetId="row-4"
      jumpNavigation={{ keepDetached: true }} onScrollIntent={() => intents++} onLand={() => lands++}
      virtualizer={{ scrollIntoView: (options) => { complete = options.done; } }} />);
    const viewport = view.getByTestId("scroller");
    fireEvent.click(view.getByRole("button", { name: "jump-row" }));
    if (input === "wheel") fireEvent.wheel(viewport, { deltaY: -100 });
    else if (input === "touch") fireEvent.touchMove(viewport);
    else if (input === "keyboard") fireEvent.keyDown(viewport, { key: "PageUp" });
    else fireEvent.pointerDown(viewport, { button: 0 });
    metrics.scrollTop = 100; fireEvent.scroll(viewport);
    act(() => complete?.());
    expect(intents).toBe(1);
    expect(lands).toBe(0);
    expect(metrics.scrollTop).toBe(100);
  });

  it("button keyboard input is not reader navigation, while an explicit bottom return ends retained detachment", () => {
    let intents = 0;
    const view = render(<Harness metrics={{ scrollTop: 0, scrollHeight: 2000, clientHeight: 400 }} resetKey="button-intent"
      targetOffset={1600} jumpNavigation={{ keepDetached: true }} onScrollIntent={() => intents++} />);
    fireEvent.click(view.getByRole("button", { name: "jump-row" }));
    fireEvent.keyDown(view.getByRole("button", { name: "finish" }), { key: "PageUp" });
    expect(intents).toBe(0);
    expect(view.getByTestId("pinned").textContent).toBe("false");
    fireEvent.click(view.getByRole("button", { name: "bottom" }));
    expect(view.getByTestId("pinned").textContent).toBe("true");
  });

  it("a settled seek without its exact keyed row reports unavailable, not a nearest-row landing", () => {
    let unavailable = 0; let lands = 0;
    const metrics = { scrollTop: 0, scrollHeight: 2000, clientHeight: 400 };
    const view = render(<Harness metrics={metrics} resetKey="unmounted-target" targetId="other-row"
      jumpNavigation={{ keepDetached: true, onUnavailable: () => unavailable++ }} onLand={() => lands++} />);
    fireEvent.click(view.getByRole("button", { name: "jump-row" }));
    expect(unavailable).toBe(1);
    expect(lands).toBe(0);
    expect(metrics.scrollTop).toBe(1600);
  });

  it("reader cancellation also vetoes a late virtualizer recalculation before any second seek", () => {
    const locations: Parameters<NonNullable<MessageJumpOptions["virtualizer"]>["scrollIntoView"]>[0][] = [];
    const view = render(<Harness metrics={{ scrollTop: 0, scrollHeight: 2000, clientHeight: 400 }} resetKey="late-calculation"
      jumpIndex={4} targetId="row-4" jumpNavigation={{ keepDetached: true }}
      virtualizer={{ scrollIntoView: (location) => { locations.push(location); } }} />);
    fireEvent.click(view.getByRole("button", { name: "jump-row" }));
    const params = { itemBottom: 240, itemTop: 200, viewportBottom: 400, viewportTop: 0, locationParams: { index: 4 } };
    expect(locations[0]?.calculateViewLocation?.(params)).toEqual({ index: 4, align: "start", behavior: "auto" });
    fireEvent.wheel(view.getByTestId("scroller"), { deltaY: -100 });
    expect(locations[0]?.calculateViewLocation?.(params)).toBeNull();
  });

  it("a cancellable seek uses the controller once and never starts Virtuoso's uncancellable index retries", () => {
    const metrics = { scrollTop: 0, scrollHeight: 2000, clientHeight: 400 };
    const controller = new AbortController();
    const locations: Parameters<NonNullable<MessageJumpOptions["virtualizer"]>["scrollIntoView"]>[0][] = [];
    const view = render(<Harness metrics={metrics} resetKey="one-shot-seek" jumpIndex={4} targetId="row-4"
      jumpNavigation={{ signal: controller.signal, keepDetached: true, waitForMount: true }}
      virtualizer={{ scrollIntoView: (location) => { locations.push(location); } }} />);
    fireEvent.click(view.getByRole("button", { name: "jump-row" }));
    const params = { itemBottom: 240, itemTop: 200, viewportBottom: 2000, viewportTop: 1600, locationParams: { index: 4 } };
    expect(locations[0]?.calculateViewLocation?.(params)).toBeNull();
    expect(metrics.scrollTop).toBe(200);
    act(() => controller.abort());
    expect(locations[0]?.calculateViewLocation?.({ ...params, itemTop: 600 })).toBeNull();
    expect(metrics.scrollTop).toBe(200);
  });

  it("landing uses the current variable-height row measurement, not the earlier seek estimate", () => {
    const metrics = { scrollTop: 0, scrollHeight: 2000, clientHeight: 400 };
    const done: (() => void)[] = [];
    const virtualizer: NonNullable<MessageJumpOptions["virtualizer"]> = { scrollIntoView: (location) => { if (location.done) done.push(location.done); } };
    const content = (targetOffset: number) => <Harness metrics={metrics} resetKey="variable-height" targetOffset={targetOffset}
      jumpIndex={4} targetId="row-4" virtualizer={virtualizer} jumpNavigation={{ keepDetached: true }} />;
    const view = render(content(200));
    fireEvent.click(view.getByRole("button", { name: "jump-row" }));
    view.rerender(content(600));
    act(() => done[0]?.());
    expect(metrics.scrollTop).toBe(600);
    expect(view.getByTestId("pinned").textContent).toBe("false");
  });

  it.each([false, true])("keyed-mount settlement waits through the DOM commit and honors abort=%s", async (abort) => {
    const metrics = { scrollTop: 0, scrollHeight: 2000, clientHeight: 400 };
    const controller = new AbortController();
    let lands = 0; let unavailable = 0;
    const options = { signal: controller.signal, keepDetached: true, waitForMount: true, onUnavailable: () => unavailable++ };
    const content = (targetId: string) => <Harness metrics={metrics} resetKey="mount-wait" targetId={targetId}
      jumpNavigation={options} onLand={() => lands++} />;
    const view = render(content("not-the-target"));
    fireEvent.click(view.getByRole("button", { name: "jump-row" }));
    expect(metrics.scrollTop).toBe(1600);
    expect(lands).toBe(0);
    expect(unavailable).toBe(0);
    if (abort) act(() => controller.abort());
    view.rerender(content("row-150"));
    if (!abort) await waitFor(() => expect(lands).toBe(1));
    else await act(async () => {});
    expect(lands).toBe(abort ? 0 : 1);
    expect(metrics.scrollTop).toBe(abort ? 1600 : 200);
    expect(view.getByTestId("pinned").textContent).toBe("false");
    act(() => controller.abort());
  });

  it("retains an opted-in prepend anchor through delayed virtual measurements until reader intent", () => {
    const metrics = { scrollTop: 0, scrollHeight: 2000, clientHeight: 400 };
    const view = render(<Harness metrics={metrics} resetKey="delayed-prepend" retainPrependThroughLayout />);
    const viewport = view.getByTestId("scroller");
    fireEvent.wheel(viewport, { deltaY: -100 });
    metrics.scrollTop = 100;
    fireEvent.scroll(viewport);
    fireEvent.click(view.getByRole("button", { name: "anchor" }));
    fireEvent.click(view.getByRole("button", { name: "anchor-restore" }));
    view.rerender(<Harness metrics={metrics} resetKey="delayed-prepend" targetOffset={300} retainPrependThroughLayout />);
    act(() => observerFor("stable-tail").notify());
    expect(metrics.scrollTop).toBe(200);
    view.rerender(<Harness metrics={metrics} resetKey="delayed-prepend" targetOffset={450} retainPrependThroughLayout />);
    act(() => observerFor("stable-tail").notify());
    expect(metrics.scrollTop).toBe(350);
    // A later virtualizer-owned native correction is not reader intent.
    metrics.scrollTop = 500;
    fireEvent.scroll(viewport);
    expect(metrics.scrollTop).toBe(350);
    fireEvent.wheel(viewport, { deltaY: -12 });
    metrics.scrollTop = 338;
    fireEvent.scroll(viewport);
    view.rerender(<Harness metrics={metrics} resetKey="delayed-prepend" targetOffset={500} retainPrependThroughLayout />);
    act(() => observerFor("stable-tail").notify());
    expect(metrics.scrollTop).toBe(338);
    expect(view.getByTestId("pinned").textContent).toBe("false");
  });
  it.each(["wheel", "touch", "keyboard", "pointer"] as const)("releases on the first 1px %s frame and retains continuous reading through layout and growth", (input) => {
    const metrics = { scrollTop: 0, scrollHeight: 1000, clientHeight: 400 };
    const view = render(<Harness metrics={metrics} resetKey="release" />);
    const viewport = view.getByTestId("scroller");
    if (input === "wheel") fireEvent.wheel(viewport, { deltaY: -12 });
    if (input === "touch") fireEvent.touchMove(viewport);
    if (input === "keyboard") fireEvent.keyDown(viewport, { key: "ArrowUp" });
    if (input === "pointer") fireEvent.pointerDown(viewport, { button: 0 });
    // A no-movement frame must not consume a held drag/gesture.
    fireEvent.scroll(viewport);
    metrics.scrollTop = 599;
    fireEvent.scroll(viewport);
    expect(view.getByTestId("pinned").textContent).toBe("false");
    act(() => observerFor("stable-tail").notify());
    expect(metrics.scrollTop).toBe(599);
    metrics.scrollTop = 590;
    fireEvent.scroll(viewport);
    metrics.scrollHeight = 1200;
    act(() => observerFor("stable-tail").notify());
    expect(metrics.scrollTop).toBe(590);
    expect(view.getByTestId("pinned").textContent).toBe("false");
    // Continuation toward the bottom reclaims the existing geometry policy.
    metrics.scrollTop = 799;
    fireEvent.scroll(viewport);
    expect(view.getByTestId("pinned").textContent).toBe("true");
    metrics.scrollHeight = 1300;
    act(() => observerFor("stable-tail").notify());
    expect(metrics.scrollTop).toBe(900);
  });

  it("bottom jump and reset revoke old gesture permission and still reject restoration", () => {
    const metrics = { scrollTop: 0, scrollHeight: 1000, clientHeight: 400 };
    const view = render(<Harness metrics={metrics} resetKey="a" />);
    const viewport = view.getByTestId("scroller");
    fireEvent.wheel(viewport, { deltaY: -12 });
    fireEvent.click(view.getByText("bottom"));
    metrics.scrollTop = 500;
    fireEvent.scroll(viewport);
    expect(metrics.scrollTop).toBe(600);
    fireEvent.touchMove(viewport);
    view.rerender(<Harness metrics={metrics} resetKey="b" />);
    metrics.scrollTop = 599;
    fireEvent.scroll(viewport);
    expect(metrics.scrollTop).toBe(600);
  });

  it("manual input drops a stale pin when stationary geometry is already outside the bottom band", () => {
    const metrics = { scrollTop: 0, scrollHeight: 1000, clientHeight: 400 };
    const view = render(<Harness metrics={metrics} resetKey="stale-geometry" />);
    metrics.scrollHeight = 1200;
    const viewport = view.getByTestId("scroller");
    fireEvent.wheel(viewport, { deltaY: -12 });
    fireEvent.scroll(viewport);
    expect(metrics.scrollTop).toBe(600);
    expect(view.getByTestId("pinned").textContent).toBe("false");
    act(() => observerFor("stable-tail").notify());
    expect(metrics.scrollTop).toBe(600);
  });

  it.each(["pointerUp", "pointerCancel"] as const)("a %s without displacement does not leave following suspended", (end) => {
    const metrics = { scrollTop: 0, scrollHeight: 1000, clientHeight: 400 };
    const view = render(<Harness metrics={metrics} resetKey="no-drag" />);
    const viewport = view.getByTestId("scroller");
    fireEvent.pointerDown(viewport, { button: 0, pointerId: 5 });
    metrics.scrollHeight = 1100;
    act(() => observerFor("stable-tail").notify());
    fireEvent[end](document, { button: 0, pointerId: 5 });
    expect(metrics.scrollTop).toBe(700);
    expect(view.getByTestId("pinned").textContent).toBe("true");
    metrics.scrollTop = 500;
    fireEvent.scroll(viewport);
    expect(metrics.scrollTop).toBe(700);
  });

  it("disconnects observers and native follow listeners on unmount", () => {
    const metrics = { scrollTop: 0, scrollHeight: 1000, clientHeight: 400 };
    const view = render(<Harness metrics={metrics} resetKey="cleanup" />);
    const viewport = view.getByTestId("scroller");
    const observers = [...ControlledResizeObserver.instances];
    expect(observers.some((observer) => observer.target === viewport)).toBe(true);
    view.unmount();
    expect(observers.every((observer) => observer.target === null)).toBe(true);
    metrics.scrollTop = 200;
    fireEvent.scroll(viewport);
    expect(metrics.scrollTop).toBe(200);
  });

  it("tail jumps align a scoped row through the controller without the virtualizer", () => {
    const metrics = { scrollTop: 0, scrollHeight: 1000, clientHeight: 400 };
    const view = render(<Harness metrics={metrics} resetKey="chat-1" />);
    fireEvent.click(view.getByText("jump-row"));
    expect(metrics.scrollTop).toBe(200);
    expect(view.getByTestId("pinned").textContent).toBe("false");
  });

  it("AFP-2: a virtualizer seek receives the array index, not inverse render coordinates", () => {
    // Exact-version Virtuoso source clamps imperative indexes against the
    // data length. The real nonzero-firstItemIndex core test pins the inverse
    // boundary; this preserves the original helper/virtualizer/pin boundary.
    const metrics = { scrollTop: 0, scrollHeight: 1000, clientHeight: 400 };
    let requestedIndex: number | undefined;
    const virtualizer: NonNullable<MessageJumpOptions["virtualizer"]> = {
      scrollIntoView(location) {
        if (typeof location === "number" || !("index" in location)) throw new Error("Expected indexed location");
        requestedIndex = location.index;
      },
    };
    const view = render(
      <Harness metrics={metrics} resetKey="chat-1" jumpIndex={12} targetId="row-12" virtualizer={virtualizer} />,
    );
    fireEvent.click(view.getByText("jump-row"));
    expect(requestedIndex).toBe(12);
    expect(view.getByTestId("pinned").textContent).toBe("false");
  });

  it("virtualized jumps stay detached until the virtualizer completion and align on landing", () => {
    const metrics = { scrollTop: 0, scrollHeight: 1000, clientHeight: 400 };
    let done: (() => void) | undefined;
    const virtualizer: NonNullable<MessageJumpOptions["virtualizer"]> = {
      scrollIntoView(location) {
        if (typeof location === "number" || !("index" in location)) throw new Error("Expected indexed location");
        expect(location.index).toBe(12);
        expect(location.behavior).toBe("auto");
        expect(location.align).toBe("start");
        done = location.done;
      },
    };
    const view = render(<Harness metrics={metrics} resetKey="chat-1" jumpIndex={12} targetId="row-12" virtualizer={virtualizer} />);
    fireEvent.click(view.getByText("jump-row"));
    expect(view.getByTestId("pinned").textContent).toBe("false");
    expect(metrics.scrollTop).toBe(600);
    metrics.scrollHeight = 1200;
    act(() => { observerFor("stable-tail").notify(); });
    expect(metrics.scrollTop).toBe(600);
    expect(done).toBeDefined();
    act(() => { done!(); });
    expect(metrics.scrollTop).toBe(200);
    expect(view.getByTestId("pinned").textContent).toBe("false");
    fireEvent.click(view.getByText("jump-row"));
    fireEvent.wheel(view.getByTestId("scroller"), { deltaY: -100 });
    metrics.scrollTop = 350;
    fireEvent.scroll(view.getByTestId("scroller"));
    act(() => { done!(); });
    expect(metrics.scrollTop).toBe(350);
  });

  it("explicit jumps stay detached through layout and settle at the real position", () => {
    const metrics = { scrollTop: 0, scrollHeight: 1000, clientHeight: 400 };
    const view = render(<Harness metrics={metrics} resetKey="chat-1" />);
    fireEvent.click(view.getByText("jump"));
    expect(view.getByTestId("pinned").textContent).toBe("false");
    metrics.scrollTop = 600;
    act(() => { observerFor("stable-tail").notify(); });
    fireEvent.scroll(view.getByTestId("scroller"));
    expect(view.getByTestId("pinned").textContent).toBe("false");
    metrics.scrollTop = 200;
    fireEvent.click(view.getByText("finish"));
    expect(view.getByTestId("pinned").textContent).toBe("false");
    fireEvent.click(view.getByText("jump"));
    metrics.scrollTop = 600;
    fireEvent.click(view.getByText("finish"));
    expect(view.getByTestId("pinned").textContent).toBe("true");
    metrics.scrollHeight = 1200;
    act(() => { observerFor("stable-tail").notify(); });
    expect(metrics.scrollTop).toBe(800);
  });

  it("bottom navigation and reset invalidate pending jump completions", () => {
    const metrics = { scrollTop: 0, scrollHeight: 1000, clientHeight: 400 };
    const view = render(<Harness metrics={metrics} resetKey="chat-1" />);
    fireEvent.click(view.getByText("jump"));
    fireEvent.click(view.getByText("bottom"));
    fireEvent.click(view.getByText("finish"));
    expect(view.getByTestId("pinned").textContent).toBe("true");
    fireEvent.click(view.getByText("jump"));
    view.rerender(<Harness metrics={metrics} resetKey="chat-2" />);
    fireEvent.click(view.getByText("finish"));
    expect(metrics.scrollTop).toBe(600);
    expect(view.getByTestId("pinned").textContent).toBe("true");
  });

  it("reveals a variant start and rejects bottom-follow throughout its height transition", () => {
    const metrics: ScrollMetrics = { scrollTop: 0, scrollHeight: 1000, clientHeight: 400 };
    const view = render(<Harness metrics={metrics} resetKey="chat-1" />);
    fireEvent.click(view.getByText("reveal"));
    expect(metrics.scrollTop).toBe(200);
    expect(view.getByTestId("pinned").textContent).toBe("false");
    metrics.scrollHeight = 1600;
    act(() => { observerFor("stable-tail").notify(); });
    fireEvent.scroll(view.getByTestId("scroller"));
    expect(metrics.scrollTop).toBe(200);
    fireEvent.click(view.getByText("finish"));
    expect(view.getByTestId("pinned").textContent).toBe("false");
  });

  it("does not move an already visible start when a short variant grows into a long one", () => {
    const metrics: ScrollMetrics = { scrollTop: 0, scrollHeight: 1000, clientHeight: 400 };
    const view = render(<Harness metrics={metrics} resetKey="chat-1" targetOffset={800} />);
    fireEvent.click(view.getByText("reveal"));
    expect(metrics.scrollTop).toBe(600);
    metrics.scrollHeight = 1800;
    act(() => { observerFor("stable-tail").notify(); });
    fireEvent.click(view.getByText("finish"));
    expect(metrics.scrollTop).toBe(600);
    expect(view.getByTestId("pinned").textContent).toBe("false");
  });

  it("reconciles the real pin after landing on a short variant and follows later growth normally", () => {
    const metrics: ScrollMetrics = { scrollTop: 0, scrollHeight: 1000, clientHeight: 400 };
    const view = render(<Harness metrics={metrics} resetKey="chat-1" />);
    fireEvent.click(view.getByText("reveal"));
    metrics.scrollHeight = 600;
    act(() => { observerFor("stable-tail").notify(); });
    expect(view.getByTestId("pinned").textContent).toBe("false");
    fireEvent.click(view.getByText("finish"));
    expect(view.getByTestId("pinned").textContent).toBe("true");
    metrics.scrollHeight = 1000;
    act(() => { observerFor("stable-tail").notify(); });
    expect(metrics.scrollTop).toBe(600);
  });

  it("new user intent or a chat reset cancels an old navigation completion", () => {
    const metrics: ScrollMetrics = { scrollTop: 0, scrollHeight: 1000, clientHeight: 400 };
    const view = render(<Harness metrics={metrics} resetKey="chat-1" />);
    fireEvent.click(view.getByText("reveal"));
    fireEvent.wheel(view.getByTestId("scroller"), { deltaY: -100 });
    metrics.scrollTop = 350;
    fireEvent.scroll(view.getByTestId("scroller"));
    fireEvent.click(view.getByText("finish"));
    expect(metrics.scrollTop).toBe(350);
    fireEvent.click(view.getByText("reveal"));
    view.rerender(<Harness metrics={metrics} resetKey="chat-2" />);
    fireEvent.click(view.getByText("finish"));
    expect(metrics.scrollTop).toBe(600);
    expect(view.getByTestId("pinned").textContent).toBe("true");
  });

  it("follows content growth only while pinned", () => {
    const metrics: ScrollMetrics = { scrollTop: 0, scrollHeight: 1000, clientHeight: 400 };
    const { getByTestId } = render(<Harness metrics={metrics} resetKey="chat-1:branch-1" />);
    const scroller = getByTestId("scroller");

    expect(metrics.scrollTop).toBe(600);
    metrics.scrollHeight = 1200;
    observerFor("stable-tail").notify();
    expect(metrics.scrollTop).toBe(800);

    fireEvent.wheel(scroller, { deltaY: -200 });
    metrics.scrollTop = 300;
    fireEvent.scroll(scroller);
    expect(getByTestId("pinned").textContent).toBe("false");

    metrics.scrollHeight = 1400;
    observerFor("stable-tail").notify();
    expect(metrics.scrollTop).toBe(300);
  });

  it("re-pins on explicit bottom navigation and list reset", () => {
    const metrics: ScrollMetrics = { scrollTop: 0, scrollHeight: 1000, clientHeight: 400 };
    const { getByTestId, getByText, rerender } = render(
      <Harness metrics={metrics} resetKey="chat-1:branch-1" />,
    );
    const scroller = getByTestId("scroller");

    fireEvent.wheel(scroller, { deltaY: -200 });
    metrics.scrollTop = 200;
    fireEvent.scroll(scroller);
    expect(getByTestId("pinned").textContent).toBe("false");

    fireEvent.click(getByText("bottom"));
    expect(metrics.scrollTop).toBe(600);
    expect(getByTestId("pinned").textContent).toBe("true");

    fireEvent.wheel(scroller, { deltaY: -200 });
    metrics.scrollTop = 100;
    fireEvent.scroll(scroller);
    metrics.scrollHeight = 1600;
    rerender(<Harness metrics={metrics} resetKey="chat-2:branch-9" />);
    expect(metrics.scrollTop).toBe(1200);
    expect(getByTestId("pinned").textContent).toBe("true");
  });

  it("keeps the bottom across viewport resizes without moving detached readers", () => {
    const metrics: ScrollMetrics = { scrollTop: 0, scrollHeight: 1000, clientHeight: 400 };
    const { getByTestId } = render(<Harness metrics={metrics} resetKey="chat-1:branch-1" />);
    const scroller = getByTestId("scroller");

    metrics.clientHeight = 300;
    observerFor("scroller").notify();
    expect(metrics.scrollTop).toBe(700);

    fireEvent.wheel(scroller, { deltaY: -200 });
    metrics.scrollTop = 200;
    fireEvent.scroll(scroller);
    metrics.clientHeight = 250;
    observerFor("scroller").notify();
    expect(metrics.scrollTop).toBe(200);
    expect(getByTestId("pinned").textContent).toBe("false");
  });

  it("rejects a browser-restored intermediate scroll position until the user scrolls", () => {
    const metrics: ScrollMetrics = { scrollTop: 0, scrollHeight: 1000, clientHeight: 400 };
    const { getByTestId } = render(<Harness metrics={metrics} resetKey="chat-1:branch-1" />);
    const scroller = getByTestId("scroller");

    fireEvent.wheel(scroller, { deltaY: 200 });
    metrics.scrollTop = 180;
    fireEvent.scroll(scroller);
    expect(metrics.scrollTop).toBe(600);
    expect(getByTestId("pinned").textContent).toBe("true");

    fireEvent.wheel(scroller, { deltaY: -200 });
    metrics.scrollTop = 250;
    fireEvent.scroll(scroller);
    expect(metrics.scrollTop).toBe(250);
    expect(getByTestId("pinned").textContent).toBe("false");
  });

  it("IF-4b follow-up: suppressFollow leaves a pinned reader in place and drops the pin when the bottom leaves reach", () => {
    const metrics: ScrollMetrics = { scrollTop: 0, scrollHeight: 1000, clientHeight: 400 };
    const { getByTestId, getByText, rerender } = render(
      <Harness metrics={metrics} resetKey="chat-1:branch-1" suppressFollow />,
    );
    expect(metrics.scrollTop).toBe(600);
    expect(getByTestId("pinned").textContent).toBe("true");

    // Suppressed growth: the position must NOT follow the new bottom. The
    // notify fires the reconcile outside React's act scope — wrap it so the
    // pin state settles before the read.
    metrics.scrollHeight = 1200;
    act(() => { observerFor("stable-tail").notify(); });
    expect(metrics.scrollTop).toBe(600);
    // The bottom is now 800 — out of reach → the pin drops (the "to the
    // end" button surfaces instead of a yank).
    expect(getByTestId("pinned").textContent).toBe("false");

    // Unsuspended: the next growth follows the bottom again once re-pinned.
    rerender(<Harness metrics={metrics} resetKey="chat-1:branch-1" />);
    fireEvent.click(getByText("bottom"));
    metrics.scrollHeight = 1400;
    act(() => { observerFor("stable-tail").notify(); });
    expect(metrics.scrollTop).toBe(1000);
  });

  // ─── AFP-2: the prepend anchor (paged history loading above a reader) ───

  it("a prepend anchor restores the first visible row's offset without claiming the pin", () => {
    const metrics = { scrollTop: 300, scrollHeight: 1000, clientHeight: 400 };
    const view = render(<Harness metrics={metrics} resetKey="chat-1:branch-1" targetOffset={200} />);

    // A detached reader: their visual anchor row sits partially above the fold
    // (viewport top 20, row top -80 — the first row whose bottom is visible).
    fireEvent.wheel(view.getByTestId("scroller"), { deltaY: -100 });
    metrics.scrollTop = 300;
    fireEvent.scroll(view.getByTestId("scroller"));
    expect(view.getByTestId("pinned").textContent).toBe("false");

    // The paged feed captures the anchor, then older history lands ABOVE:
    // the row moves 500px down visually and the content grows by 500.
    fireEvent.click(view.getByText("anchor"));
    metrics.scrollHeight = 1500;
    view.rerender(<Harness metrics={metrics} resetKey="chat-1:branch-1" targetOffset={700} />);
    expect(metrics.scrollTop).toBe(300);

    // The restore realigns the captured row to its captured viewport offset
    // (+500) — without following the new bottom (1100) or flipping the pin.
    fireEvent.click(view.getByText("anchor-restore"));
    expect(metrics.scrollTop).toBe(800);
    expect(view.getByTestId("pinned").textContent).toBe("false");
  });

  it("user scroll intent after the capture cancels the pending anchor", () => {
    const metrics = { scrollTop: 300, scrollHeight: 1000, clientHeight: 400 };
    const view = render(<Harness metrics={metrics} resetKey="chat-1:branch-1" targetOffset={200} />);
    fireEvent.wheel(view.getByTestId("scroller"), { deltaY: -100 });
    metrics.scrollTop = 350;
    fireEvent.scroll(view.getByTestId("scroller"));
    expect(view.getByTestId("pinned").textContent).toBe("false");

    fireEvent.click(view.getByText("anchor"));
    // The reader scrolls again after the capture — their newer intent wins.
    metrics.scrollHeight = 1500;
    metrics.scrollTop = 350;
    view.rerender(<Harness metrics={metrics} resetKey="chat-1:branch-1" targetOffset={700} />);
    fireEvent.wheel(view.getByTestId("scroller"), { deltaY: -100 });
    fireEvent.scroll(view.getByTestId("scroller"));
    fireEvent.click(view.getByText("anchor-restore"));
    expect(metrics.scrollTop).toBe(350);
  });

  it("an anchor whose row left the loaded range leaves the position alone", () => {
    const metrics = { scrollTop: 300, scrollHeight: 1000, clientHeight: 400 };
    const view = render(<Harness metrics={metrics} resetKey="chat-1:branch-1" targetOffset={200} targetId="row-150" />);
    fireEvent.wheel(view.getByTestId("scroller"), { deltaY: -100 });
    metrics.scrollTop = 300;
    fireEvent.scroll(view.getByTestId("scroller"));
    expect(view.getByTestId("pinned").textContent).toBe("false");

    fireEvent.click(view.getByText("anchor"));
    // The captured row unmounted (history window moved on); a different row
    // now carries the slot's id attribute.
    metrics.scrollHeight = 1500;
    view.rerender(<Harness metrics={metrics} resetKey="chat-1:branch-1" targetOffset={700} targetId="row-40" />);
    fireEvent.click(view.getByText("anchor-restore"));
    expect(metrics.scrollTop).toBe(300);
  });

  it("a reset key change drops a pending anchor along with the rest of the navigation state", () => {
    const metrics = { scrollTop: 300, scrollHeight: 1000, clientHeight: 400 };
    const view = render(<Harness metrics={metrics} resetKey="chat-1:branch-1" targetOffset={200} />);
    fireEvent.wheel(view.getByTestId("scroller"), { deltaY: -100 });
    metrics.scrollTop = 300;
    fireEvent.scroll(view.getByTestId("scroller"));
    expect(view.getByTestId("pinned").textContent).toBe("false");

    fireEvent.click(view.getByText("anchor"));
    metrics.scrollHeight = 1500;
    view.rerender(<Harness metrics={metrics} resetKey="chat-2:branch-1" targetOffset={700} />);
    // The reset re-pins to the new bottom; the stale anchor restore no-ops.
    expect(metrics.scrollTop).toBe(1100);
    fireEvent.click(view.getByText("anchor-restore"));
    expect(metrics.scrollTop).toBe(1100);
    expect(view.getByTestId("pinned").textContent).toBe("true");
  });
});
