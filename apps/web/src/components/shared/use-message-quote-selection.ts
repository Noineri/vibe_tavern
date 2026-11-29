import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { SidechatQuoteInput, SidechatQuoteSource } from "../../lib/sidechat-quote.js";

export interface MessageQuoteSelectionArgs {
  bodyRef: RefObject<HTMLElement | null>;
  eligible: boolean;
  /** Actual destination owner/session/generation, not just a reusable thread ID. */
  scopeKey: string;
  source: SidechatQuoteSource;
  label: string;
}
const EXCLUDED = 'button,input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="button"],img,picture,video,audio,svg,[data-quote-exclude],[hidden],[inert],[aria-hidden="true"]';
function visibleBody(body: HTMLElement | null): body is HTMLElement {
  if (!body?.isConnected || body.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
  for (let node: HTMLElement | null = body; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
  }
  return true;
}
function changesVisibleText(record: MutationRecord): boolean {
  if (record.type === "attributes") return false;
  const element = record.target instanceof Element ? record.target : record.target.parentElement;
  return !element?.closest(EXCLUDED);
}
function selectedRange(body: HTMLElement): { text: string; range: Range } | null {
  const selection = body.ownerDocument.getSelection();
  if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (range.collapsed || !body.contains(range.startContainer) || !body.contains(range.endContainer)) return null;
  for (const element of body.querySelectorAll(EXCLUDED)) if (range.intersectsNode(element)) return null;
  const text = selection.toString();
  return text.trim() === "" ? null : { text, range };
}
/** A long selection may end off-screen: prefer its last visible line, never
 * the containing message/footer. Re-measure the native range on layout changes. */
function selectionAnchorRect(range: Range): DOMRect {
  const rects = Array.from(range.getClientRects());
  const view = range.startContainer.ownerDocument?.defaultView;
  const visible = rects.filter((rect) => !view || (rect.bottom >= 0 && rect.top <= view.innerHeight && rect.right >= 0 && rect.left <= view.innerWidth));
  return visible.at(-1) ?? rects.at(-1) ?? range.getBoundingClientRect();
}

/** ONE explicit rendered body, never raw Markdown or an implicit full message.
 * The short-lived candidate contains only copied values. Native selection,
 * long-press handles, clipboard and Tab retain their default browser behavior.
 * Actual persisted/completed eligibility is supplied by each source adapter. */
export function useMessageQuoteSelection({ bodyRef, eligible, scopeKey, source, label }: MessageQuoteSelectionArgs) {
  const sourceKey = JSON.stringify(source);
  const authority = useMemo(() => ({ eligible, scopeKey, label, source: Object.freeze({ ...source }) }), [eligible, scopeKey, label, sourceKey]);
  const currentRef = useRef(authority);
  currentRef.current = authority;
  const activeRef = useRef<typeof authority | null>(null);
  const actionRef = useRef<HTMLButtonElement>(null);
  const armedRef = useRef(false);
  const consumedRef = useRef(false);
  type Candidate = {
    authority: typeof authority; value: SidechatQuoteInput; range: Range;
    anchor: { contextElement: HTMLElement; getBoundingClientRect: () => DOMRect };
  };
  const candidateRef = useRef<Candidate | null>(null);
  const [candidate, setCandidate] = useState<Candidate | null>(null);
  const clear = () => {
    armedRef.current = false;
    if (candidateRef.current === null) return;
    candidateRef.current = null; setCandidate(null);
  };
  const refreshRef = useRef<() => void>(() => {});
  const mutationRef = useRef<MutationObserver | null>(null);
  useLayoutEffect(() => {
    activeRef.current = authority;
    candidateRef.current = null; setCandidate(null); armedRef.current = false;
    const body = bodyRef.current;
    if (!body) return () => { activeRef.current = null; };
    const doc = body.ownerDocument;
    const refresh = () => {
      if (activeRef.current !== authority || currentRef.current !== authority || !authority.eligible || !visibleBody(body)) { clear(); return; }
      const focus = doc.activeElement;
      if (focus instanceof Element && focus.matches('input,textarea,select,[contenteditable="true"]') && !body.contains(focus)) { clear(); return; }
      const selected = selectedRange(body);
      if (selected === null) {
        consumedRef.current = false;
        if (!armedRef.current && !actionRef.current?.contains(doc.activeElement)) clear();
        return;
      }
      if (consumedRef.current) return;
      const { text, range } = selected;
      const previous = candidateRef.current;
      if (previous?.authority === authority && previous.value.text === text
        && previous.range.startContainer === range.startContainer && previous.range.startOffset === range.startOffset
        && previous.range.endContainer === range.endContainer && previous.range.endOffset === range.endOffset) return;
      const capturedRange = range.cloneRange();
      const next = { authority, value: Object.freeze({ text, label: authority.label, source: authority.source }), range: capturedRange,
        anchor: { contextElement: body, getBoundingClientRect: () => selectionAnchorRect(capturedRange) } };
      candidateRef.current = next; setCandidate(next);
    };
    refreshRef.current = refresh;
    const focus = (event: FocusEvent) => {
      if (event.target instanceof Node && !body.contains(event.target) && !actionRef.current?.contains(event.target)) clear();
    };
    const pointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !actionRef.current?.contains(event.target)) {
        if (body.contains(event.target)) consumedRef.current = false;
        clear();
      }
    };
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === "Escape" && candidateRef.current?.authority === authority) {
        consumedRef.current = true; clear();
      }
      if (event.shiftKey && /^(Arrow|Home|End|Page)/.test(event.key)) consumedRef.current = false;
    };
    doc.addEventListener("selectionchange", refresh);
    doc.addEventListener("pointerup", refresh);
    doc.addEventListener("touchend", refresh, { passive: true });
    doc.addEventListener("keyup", refresh);
    doc.addEventListener("keydown", keyboard);
    doc.addEventListener("focusin", focus);
    doc.addEventListener("pointerdown", pointer);
    doc.addEventListener("pointercancel", clear);
    const observer = new MutationObserver((records) => {
      if (!visibleBody(body) || records.some(changesVisibleText)) clear();
    });
    mutationRef.current = observer;
    observer.observe(body, { subtree: true, childList: true, characterData: true, attributes: true });
    for (let ancestor = body.parentElement; ancestor; ancestor = ancestor.parentElement) {
      observer.observe(ancestor, { attributes: true, attributeFilter: ["hidden", "inert", "aria-hidden", "style", "class"] });
    }
    return () => {
      if (activeRef.current === authority) activeRef.current = null;
      // The native range can remain selected across an authority change.
      // Neither keyup nor copy is fresh selection intent for that old range.
      if (candidateRef.current !== null) consumedRef.current = true;
      candidateRef.current = null; armedRef.current = false;
      observer.disconnect();
      if (mutationRef.current === observer) mutationRef.current = null;
      doc.removeEventListener("selectionchange", refresh); doc.removeEventListener("pointerup", refresh);
      doc.removeEventListener("touchend", refresh); doc.removeEventListener("keyup", refresh); doc.removeEventListener("keydown", keyboard);
      doc.removeEventListener("focusin", focus); doc.removeEventListener("pointerdown", pointer); doc.removeEventListener("pointercancel", clear);
    };
  }, [authority, bodyRef]);
  const visibleCandidate = candidate?.authority === authority && eligible ? candidate : null;
  const anchorRef = useMemo(() => ({ current: visibleCandidate?.anchor ?? null }), [visibleCandidate]);
  return {
    candidate: visibleCandidate?.value ?? null,
    anchorRef,
    actionRef,
    armAction: () => { refreshRef.current(); armedRef.current = candidateRef.current !== null; },
    take: (): SidechatQuoteInput | null => {
      const saved = candidateRef.current;
      if (!saved || saved.authority !== authority || currentRef.current !== authority || activeRef.current !== authority || !eligible || !visibleBody(bodyRef.current)) return null;
      if (mutationRef.current?.takeRecords().some(changesVisibleText)) { clear(); return null; }
      const value = saved.value; consumedRef.current = true; clear(); return value;
    },
    clear,
  };
}
