/**
 * vibe-md-tooltip-lane — the thin custom scrollbar lane for the CodeMirror
 * macro-autocomplete tooltip.
 *
 * Boundary under test: the REAL lane controller + real DOM (happy-dom), with
 * fake scroll metrics via Object.defineProperties — happy-dom computes no
 * layout, the same fake-overflow precedent as AgentBufferReviewEditor.test.tsx
 * and scroll-area.test.tsx. The visual budgets (5px lane, 3px thumb, hover
 * expansion, drag latch, phone hiding) are NOT re-tested here: they live once
 * in styles.css keyed on the [data-scroll-area]/[data-scroll-track] attributes
 * this controller emits, and scroll-area.test.tsx pins that stylesheet
 * contract for the shared primitive this mirrors.
 */
import { describe, expect, it } from "bun:test";
import { useDomEnv } from "../../../../test/dom-env.js";

useDomEnv();

const { autocompleteTooltipNativeHide, autocompleteTooltipThinLane, attachTooltipLane } = await import("./vibe-md-tooltip-lane.js");
const { EditorView } = await import("@codemirror/view");
const { fireEvent, waitFor } = await import("@testing-library/react");

/** One animation frame — the controller coalesces updates into rAF passes. */
const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

interface FakeMetrics {
  clientHeight: number;
  scrollHeight: number;
  scrollTop?: number;
}

/** happy-dom computes no layout; pin the list scroller's metrics explicitly. */
function fakeMetrics(el: HTMLElement, metrics: FakeMetrics) {
  let scrollTop = metrics.scrollTop ?? 0;
  Object.defineProperties(el, {
    clientHeight: { configurable: true, get: () => metrics.clientHeight },
    scrollHeight: { configurable: true, get: () => metrics.scrollHeight },
    scrollTop: { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } },
  });
  return {
    setScrollHeight(scrollHeight: number) {
      Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => scrollHeight });
    },
  };
}

function makeTooltip(rows = 12) {
  const tooltip = document.createElement("div");
  tooltip.className = "cm-tooltip cm-tooltip-autocomplete";
  const list = document.createElement("ul");
  for (let i = 0; i < rows; i++) {
    const li = document.createElement("li");
    li.textContent = `{{macro_${i}}}`;
    list.appendChild(li);
  }
  tooltip.appendChild(list);
  document.body.appendChild(tooltip);
  return { tooltip, list };
}

const laneOf = (root: ParentNode) => root.querySelector<HTMLElement>("[data-scroll-track]");

describe("vibe-md-tooltip-lane — native tooltip scrollbar → shared thin lane", () => {
  it("hides the list's native chrome through the editor base theme", () => {
    // The theme object is what ships: camelCase style-mod keys (style-mod
    // emits them as kebab-case CSS text). Pinning the selectors guards the
    // rules against silent removal — both engines' rules are always paired.
    expect(autocompleteTooltipNativeHide[".cm-tooltip.cm-tooltip-autocomplete > ul"]).toEqual({ scrollbarWidth: "none" });
    expect(autocompleteTooltipNativeHide[".cm-tooltip.cm-tooltip-autocomplete > ul::-webkit-scrollbar"]).toEqual({ display: "none" });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView({ extensions: [autocompleteTooltipThinLane()], parent: host, doc: "" });
    try {
      const mounted = [...document.querySelectorAll("style")]
        .map((style) => style.textContent ?? "")
        .some((text) => text.includes(".cm-tooltip.cm-tooltip-autocomplete > ul") && text.includes("scrollbar-width: none") && text.includes("> ul::-webkit-scrollbar"));
      expect(mounted, "the base theme rules must reach the document stylesheet").toBe(true);
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("mounts exactly one vertical thin lane on the overflowing list", async () => {
    const { tooltip, list } = makeTooltip();
    fakeMetrics(list, { clientHeight: 240, scrollHeight: 800 });
    try {
      const handle = attachTooltipLane(tooltip, list);
      await nextFrame();

      expect(tooltip.getAttribute("data-scroll-area")).toBe("thin");
      const lane = laneOf(tooltip);
      expect(lane, "the lane must be a direct child of the tooltip root (phone policy hides `[data-scroll-area] > [data-scroll-track]`)").not.toBeNull();
      expect(tooltip.querySelectorAll("[data-scroll-track]")).toHaveLength(1);
      expect(lane?.getAttribute("data-orientation")).toBe("vertical");
      expect(lane?.className).toContain("z-10");
      expect(lane?.className).toContain("flex");
      // The track spans the list's height inside the tooltip.
      expect(lane?.style.position).toBe("absolute");
      const thumb = lane?.querySelector<HTMLElement>("[data-scroll-thumb]");
      expect(thumb?.className).toContain("bg-border2");
      expect(thumb?.className).toContain("ms-auto");
      // 240px track over an 800px list: thumb 72px at rest, at the top.
      expect(thumb?.style.height).toBe("72px");
      expect(thumb?.style.top).toBe("0px");

      handle.detach();
      expect(laneOf(tooltip)).toBeNull();
      expect(tooltip.getAttribute("data-scroll-area")).toBeNull();
    } finally {
      tooltip.remove();
    }
  });

  it("keeps no lane without overflow and re-mounts it when the list grows", async () => {
    const { tooltip, list } = makeTooltip(3);
    const metrics = fakeMetrics(list, { clientHeight: 240, scrollHeight: 240 });
    try {
      const handle = attachTooltipLane(tooltip, list);
      await nextFrame();
      expect(laneOf(tooltip)).toBeNull();

      metrics.setScrollHeight(4000);
      handle.refresh();
      await nextFrame();
      const lane = laneOf(tooltip);
      expect(lane).not.toBeNull();
      // A 4000px list would size the thumb at 14px — the 20px draggable floor wins.
      expect(lane?.querySelector<HTMLElement>("[data-scroll-thumb]")?.style.height).toBe("20px");

      metrics.setScrollHeight(240);
      handle.refresh();
      await nextFrame();
      expect(laneOf(tooltip)).toBeNull();
      handle.detach();
    } finally {
      tooltip.remove();
    }
  });

  it("follows list scrolling", async () => {
    const { tooltip, list } = makeTooltip();
    fakeMetrics(list, { clientHeight: 240, scrollHeight: 800 });
    try {
      const handle = attachTooltipLane(tooltip, list);
      await nextFrame();
      list.scrollTop = 280;
      fireEvent.scroll(list);
      await nextFrame();
      const thumb = laneOf(tooltip)?.querySelector<HTMLElement>("[data-scroll-thumb]");
      // Half the scrollable range (280/560) → the 72px thumb sits at 84px.
      expect(thumb?.style.top).toBe("84px");
      handle.detach();
    } finally {
      tooltip.remove();
    }
  });

  it("drags the list through the lane and holds the drag latch until release", async () => {
    const { tooltip, list } = makeTooltip();
    fakeMetrics(list, { clientHeight: 240, scrollHeight: 800 });
    try {
      const handle = attachTooltipLane(tooltip, list);
      await nextFrame();
      const lane = laneOf(tooltip)!;
      expect(lane.hasAttribute("data-dragging")).toBe(false);

      fireEvent.pointerDown(lane, { button: 2, pointerId: 1 });
      expect(lane.hasAttribute("data-dragging")).toBe(false);
      fireEvent.pointerDown(lane, { button: 0, pointerId: 1, clientY: 120 });
      expect(lane.hasAttribute("data-dragging")).toBe(true);

      // The 168px travel span (240 track − 72 thumb) over the 560px range:
      // 84px of pointer travel scrolls 280px.
      fireEvent.pointerMove(lane, { pointerId: 1, clientY: 204 });
      expect(list.scrollTop).toBe(280);

      fireEvent.pointerCancel(lane, { pointerId: 1 });
      expect(lane.hasAttribute("data-dragging")).toBe(false);
      handle.detach();
    } finally {
      tooltip.remove();
    }
  });

  it("wires the lane automatically while the CodeMirror tooltip lives inside the editor", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView({ extensions: [autocompleteTooltipThinLane()], parent: host, doc: "" });
    try {
      const { tooltip: first, list: firstList } = makeTooltip();
      fakeMetrics(firstList, { clientHeight: 240, scrollHeight: 800 });
      view.dom.appendChild(first);
      await waitFor(() => expect(laneOf(first)).not.toBeNull());
      expect(first.getAttribute("data-scroll-area")).toBe("thin");

      // A replaced list element (CM re-renders the option list) re-wires.
      const second = document.createElement("ul");
      fakeMetrics(second, { clientHeight: 240, scrollHeight: 900 });
      first.replaceChild(second, firstList);
      // The rewire recomputes from the new list: 240/900 × 240 = 64px thumb.
      await waitFor(() => expect(laneOf(first)?.querySelector<HTMLElement>("[data-scroll-thumb]")?.style.height).toBe("64px"));
      expect(first.querySelectorAll("[data-scroll-track]")).toHaveLength(1);
      expect(laneOf(first)?.parentElement).toBe(first);

      first.remove();
      await waitFor(() => expect(first.getAttribute("data-scroll-area")).toBeNull());
      expect(first.getAttribute("data-scroll-area")).toBeNull();

      const { tooltip: second2, list: second2List } = makeTooltip();
      fakeMetrics(second2List, { clientHeight: 240, scrollHeight: 700 });
      view.dom.appendChild(second2);
      await waitFor(() => expect(laneOf(second2)).not.toBeNull());
      expect(document.querySelectorAll("[data-scroll-track]").length).toBeGreaterThanOrEqual(1);
    } finally {
      view.destroy();
      host.remove();
    }
  });
});
