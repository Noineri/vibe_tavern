import { EditorView, ViewPlugin } from "@codemirror/view";
import type { Extension } from "@codemirror/state";

/**
 * vibe-md-tooltip-lane — the shared thin scrollbar lane for the CodeMirror
 * macro-autocomplete tooltip (companion of `vibe-md-macros.ts`).
 *
 * WHY THIS EXISTS: the React `MacroAutocomplete` popup rides the shared
 * `ScrollArea` (f975e80b5), but the Vibe MD editor's completion tooltip is
 * CodeMirror-owned DOM — @codemirror/autocomplete creates and repositions the
 * `.cm-tooltip.cm-tooltip-autocomplete > ul` element itself, and its own base
 * theme gives that list `overflow-y: auto` with a `maxHeight`. On desktop the
 * host stylesheet keeps NO global native-chrome fallback (only the ≤768px /
 * touch phone policy hides it), so that list shows a native OS scrollbar —
 * the exact defect the owner reported on this panel.
 *
 * The fix mirrors the `experience-frame-micro-scrollbar.ts` precedent (the
 * vanilla re-implementation of the lane contract for DOM a React primitive
 * cannot wrap): a ViewPlugin watches the editor DOM for the tooltip, hides
 * the list's native chrome through a scoped base theme, and mounts ONE
 * overlay lane as a direct child of the tooltip root.
 *
 * NO visual budget is defined here — the lane emits the same
 * `[data-scroll-area="thin"]` / `[data-scroll-track]` / `[data-scroll-thumb]`
 * attributes the shared `ScrollArea` emits, so the one derivation home in
 * `styles.css` styles it: 5px invisible grab lane, 3px `--border2` thumb
 * expanding to 5px on hover/drag (`@media (hover: hover)`), paint-only
 * geometry, reduced-motion transitionless, and the phone policy block hides
 * `[data-scroll-area] > [data-scroll-track]` at ≤768px / touch — which is why
 * the lane MUST stay a direct child of the root carrying `data-scroll-area`.
 * The thumb uses the same `rounded-full bg-border2 ms-auto` classes as the
 * React `ScrollTrack` (Tailwind's scanner sees them there; the emitted DOM is
 * identical). One deviation, named: positioning is inline here — Base UI
 * absolutely positions its own Scrollbar, nothing positions ours.
 */

/** The autocomplete tooltip selector shared with @codemirror/autocomplete. */
export const AUTOCOMPLETE_TOOLTIP_SELECTOR = ".cm-tooltip.cm-tooltip-autocomplete";

/**
 * Native-chrome hiding for the list, both engines always paired (the styles.css
 * CNR-8r rule: Firefox 153+ also accepts WebKit selectors, so selector support
 * no longer identifies the engine). Exported for the pin test only.
 */
export const autocompleteTooltipNativeHide: Record<string, Record<string, string>> = {
  [`${AUTOCOMPLETE_TOOLTIP_SELECTOR} > ul`]: { scrollbarWidth: "none" },
  [`${AUTOCOMPLETE_TOOLTIP_SELECTOR} > ul::-webkit-scrollbar`]: { display: "none" },
};

/** Shortest draggable thumb (px) — the micro-scrollbar contract's floor. */
const MIN_THUMB = 20;

export interface TooltipLaneHandle {
  readonly tooltip: HTMLElement;
  readonly list: HTMLElement;
  /** Re-read the list metrics and re-mount/un-mount the lane. */
  refresh(): void;
  /** Remove the lane, listeners and the data-scroll-area marker. */
  detach(): void;
}

/**
 * Mount the thin lane on one autocomplete tooltip. The lane rides INSIDE the
 * tooltip (CodeMirror repositions the tooltip element; the lane follows), its
 * geometry recomputed from the list's live metrics in coalesced rAF passes.
 * Exported for the controller's pin test; the editor integration below is the
 * only production caller.
 */
export function attachTooltipLane(tooltip: HTMLElement, list: HTMLElement): TooltipLaneHandle {
  const lane = document.createElement("div");
  lane.setAttribute("data-scroll-track", "");
  lane.setAttribute("data-orientation", "vertical");
  lane.className = "z-10 flex cursor-default select-none";
  // Inline positioning — the one named deviation from the React ScrollTrack
  // (Base UI positions its Scrollbar; nothing positions a hand-mounted lane).
  // Inset against the tooltip's padding box: the lane spans the list.
  lane.style.position = "absolute";
  lane.style.top = "0";
  lane.style.right = "0";
  lane.style.bottom = "0";
  // Touch drags stay on the lane instead of scrolling past it.
  lane.style.touchAction = "none";
  const thumb = document.createElement("div");
  thumb.setAttribute("data-scroll-thumb", "");
  thumb.className = "rounded-full bg-border2 ms-auto";
  lane.appendChild(thumb);
  tooltip.setAttribute("data-scroll-area", "thin");

  let mounted = false;
  let raf = 0;
  const drag: { pointerId: number | null; startY: number; startPos: number; span: number } = {
    pointerId: null, startY: 0, startPos: 0, span: 1,
  };

  const paint = () => {
    raf = 0;
    const full = list.scrollHeight;
    const len = list.clientHeight;
    if (!(full - len > 1)) {
      if (mounted) {
        lane.remove();
        mounted = false;
      }
      return;
    }
    if (!mounted) {
      tooltip.appendChild(lane);
      mounted = true;
    }
    // The track spans the list's height (the tooltip border adds 2px; below
    // thumb-resolution). Derived from the list so tests can pin it without
    // layout — happy-dom computes no offset heights.
    const track = len;
    let thumbPx = Math.round(len / full * track);
    if (thumbPx < MIN_THUMB) thumbPx = MIN_THUMB;
    else if (thumbPx > track) thumbPx = track;
    const max = full - len;
    const frac = max > 0 ? Math.min(1, Math.max(0, list.scrollTop / max)) : 0;
    thumb.style.height = `${thumbPx}px`;
    thumb.style.top = `${Math.round(frac * (track - thumbPx))}px`;
    drag.span = Math.max(1, track - thumbPx);
  };
  const schedule = () => {
    if (!raf) raf = requestAnimationFrame(paint);
  };
  const refresh = () => {
    schedule();
  };

  const onPointerDown = (event: PointerEvent) => {
    // Contact pointers report button 0 on down; a non-zero button is a
    // secondary-mouse press the grab lane ignores.
    if (event.button !== 0) return;
    drag.pointerId = event.pointerId;
    drag.startY = event.clientY;
    drag.startPos = list.scrollTop;
    lane.setPointerCapture(event.pointerId);
    lane.setAttribute("data-dragging", "");
    event.preventDefault();
  };
  const onPointerMove = (event: PointerEvent) => {
    if (drag.pointerId === null || event.pointerId !== drag.pointerId) return;
    const max = list.scrollHeight - list.clientHeight;
    const delta = (event.clientY - drag.startY) / drag.span * max;
    list.scrollTop = Math.max(0, Math.min(max, drag.startPos + delta));
  };
  const releasePointer = (event: PointerEvent) => {
    if (drag.pointerId === null || event.pointerId !== drag.pointerId) return;
    drag.pointerId = null;
    lane.removeAttribute("data-dragging");
    if (lane.hasPointerCapture(event.pointerId)) lane.releasePointerCapture(event.pointerId);
  };
  lane.addEventListener("pointerdown", onPointerDown);
  lane.addEventListener("pointermove", onPointerMove);
  lane.addEventListener("pointerup", releasePointer);
  lane.addEventListener("pointercancel", releasePointer);

  list.addEventListener("scroll", refresh, { passive: true });
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(refresh) : null;
  observer?.observe(list);

  refresh();
  return {
    tooltip,
    list,
    refresh,
    detach() {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      lane.remove();
      mounted = false;
      list.removeEventListener("scroll", refresh);
      observer?.disconnect();
      lane.removeEventListener("pointerdown", onPointerDown);
      lane.removeEventListener("pointermove", onPointerMove);
      lane.removeEventListener("pointerup", releasePointer);
      lane.removeEventListener("pointercancel", releasePointer);
      tooltip.removeAttribute("data-scroll-area");
    },
  };
}

/**
 * Watches the editor's DOM for the autocomplete tooltip and keeps exactly one
 * lane wired to it. A MutationObserver (childList, subtree) — the same
 * technique the frame micro-scrollbar uses — because the tooltip's lifecycle
 * (mount, option-list replacement, unmount, repositioning) is entirely
 * CodeMirror's: there is no extension hook for tooltip DOM changes. The
 * observer fires on every document edit too, but the handler is one
 * `querySelector` + identity check — microseconds.
 */
const lanePlugin = ViewPlugin.fromClass(class TooltipLaneObserver {
  private handle: TooltipLaneHandle | null = null;
  private readonly observer: MutationObserver;

  constructor(private readonly view: EditorView) {
    this.observer = new MutationObserver(() => this.sync());
    this.observer.observe(view.dom, { childList: true, subtree: true });
    this.sync();
  }

  destroy() {
    this.observer.disconnect();
    this.handle?.detach();
    this.handle = null;
  }

  private sync() {
    const tooltip = this.view.dom.querySelector<HTMLElement>(AUTOCOMPLETE_TOOLTIP_SELECTOR);
    if (!tooltip) {
      this.handle?.detach();
      this.handle = null;
      return;
    }
    const list = tooltip.querySelector<HTMLElement>(":scope > ul");
    if (this.handle && this.handle.tooltip === tooltip && this.handle.list === list) {
      this.handle.refresh();
      return;
    }
    this.handle?.detach();
    this.handle = list ? attachTooltipLane(tooltip, list) : null;
  }
});

/**
 * The full lane extension: native-chrome hiding (scoped base theme) + the
 * tooltip lane controller. Composed into `macroAutocomplete()` — the one
 * CodeMirror autocomplete surface in the app.
 */
export function autocompleteTooltipThinLane(): Extension[] {
  return [EditorView.baseTheme(autocompleteTooltipNativeHide), lanePlugin];
}
