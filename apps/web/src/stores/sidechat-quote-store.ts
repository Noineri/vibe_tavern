import { create } from "zustand";
import { createSidechatQuote, validateSidechatQuoteContent, type SidechatQuote, type SidechatQuoteInput } from "../lib/sidechat-quote.js";

export interface SidechatQuoteScope {
  readonly ownerKey: string;
  readonly threadId: string | null;
  readonly generation: number;
}
export interface SidechatQuoteDispatch {
  readonly id: string;
  readonly scope: SidechatQuoteScope;
  readonly quoteIds: readonly string[];
  readonly content: string;
}
export type SidechatQuoteDelivery = Readonly<{ status: "sending" | "unconfirmed"; dispatch: SidechatQuoteDispatch }>;
type Refusal = { ok: false; reason: "scope" | "empty" | "too-long" | "waiting" | "busy" | "unconfirmed" };
export type SidechatQuoteRefusalReason = Refusal["reason"];
export interface SidechatQuoteState {
  scope: SidechatQuoteScope | null;
  quotes: readonly SidechatQuote[];
  delivery: SidechatQuoteDelivery | null;
  /** Only null -> actual session within the SAME open-owner intent binds
   * unresolved selections. Every other actual owner/session change clears. */
  activate: (ownerKey: string, threadId: string | null) => SidechatQuoteScope;
  stage: (scope: SidechatQuoteScope, input: SidechatQuoteInput, typedText?: string) => { ok: true; quote: SidechatQuote } | Refusal;
  remove: (scope: SidechatQuoteScope, id: string) => boolean;
  clear: (scope: SidechatQuoteScope) => boolean;
  beginDispatch: (scope: SidechatQuoteScope, typedText: string) => { ok: true; dispatch: SidechatQuoteDispatch } | Refusal;
  confirmSaved: (dispatch: SidechatQuoteDispatch, messageId: string) => boolean;
  /** Only a PROVEN pre-save refusal may release a sending batch. */
  refuse: (dispatch: SidechatQuoteDispatch) => boolean;
  markUnknown: (dispatch: SidechatQuoteDispatch) => boolean;
}
/** Sending/unknown IDs belong to a frozen previous input, not the next draft.
 * One classification serves both the staging budget and preview statuses. */
export function getSidechatQuoteDraftState(state: Pick<SidechatQuoteState, "quotes" | "delivery">) {
  const delivery = state.delivery;
  const captured = new Set(delivery?.dispatch.quoteIds);
  const statusOf = (id: string): SidechatQuoteDelivery["status"] | "pending" =>
    delivery !== null && captured.has(id) ? delivery.status : "pending";
  return { statusOf, pending: delivery === null ? state.quotes : state.quotes.filter(quote => statusOf(quote.id) === "pending") };
}
const EMPTY_QUOTES: readonly SidechatQuote[] = Object.freeze([]);

/** Session-local, one active destination, no persistence or unbounded per-owner
 * text map. UI remounts do not clear it; callers synchronize actual ownership.
 * Each dispatch freezes ONE content string/ID batch under a synchronous lock.
 * Its lifetime ends on receipt/refusal/scope change, not assistant completion. */
export function createSidechatQuoteStore() {
  let generation = 0, sequence = 0;
  return create<SidechatQuoteState>((set, get) => {
    const owns = (scope: SidechatQuoteScope) => get().scope === scope;
    const ownsDispatch = (dispatch: SidechatQuoteDispatch) => owns(dispatch.scope) && get().delivery?.dispatch === dispatch;
    return {
      scope: null, quotes: EMPTY_QUOTES, delivery: null,
      activate: (ownerKey, threadId) => {
        const previous = get().scope;
        if (previous?.ownerKey === ownerKey && previous.threadId === threadId) return previous;
        const bind = previous?.ownerKey === ownerKey && previous.threadId === null && threadId !== null;
        const scope = Object.freeze({ ownerKey, threadId, generation: bind ? previous.generation : ++generation });
        set(bind ? { scope } : { scope, quotes: EMPTY_QUOTES, delivery: null });
        return scope;
      },
      stage: (scope, input, typedText = "") => {
        if (!owns(scope)) return { ok: false, reason: "scope" };
        if (input.text.trim() === "") return { ok: false, reason: "empty" };
        const quote = createSidechatQuote(`quote_${scope.generation}_${++sequence}`, input);
        const result = validateSidechatQuoteContent([...getSidechatQuoteDraftState(get()).pending, quote], typedText);
        if (!result.ok) return result;
        set({ quotes: [...get().quotes, quote] });
        return { ok: true, quote };
      },
      remove: (scope, id) => {
        if (!owns(scope) || !get().quotes.some(quote => quote.id === id)) return false;
        set({ quotes: get().quotes.filter(quote => quote.id !== id) }); return true;
      },
      clear: (scope) => {
        if (!owns(scope)) return false;
        set({ scope: null, quotes: EMPTY_QUOTES, delivery: null }); return true;
      },
      beginDispatch: (scope, typedText) => {
        if (!owns(scope)) return { ok: false, reason: "scope" };
        if (scope.threadId === null) return { ok: false, reason: "waiting" };
        const { quotes, delivery } = get();
        if (delivery !== null) return { ok: false, reason: delivery.status === "sending" ? "busy" : "unconfirmed" };
        const result = validateSidechatQuoteContent(quotes, typedText);
        if (!result.ok) return result;
        const dispatch = Object.freeze({ id: `dispatch_${scope.generation}_${++sequence}`, scope,
          quoteIds: Object.freeze(quotes.map(quote => quote.id)), content: result.content });
        set({ delivery: { status: "sending", dispatch } });
        return { ok: true, dispatch };
      },
      confirmSaved: (dispatch, messageId) => {
        if (messageId.trim() === "" || !ownsDispatch(dispatch)) return false;
        const ids = new Set(dispatch.quoteIds);
        set({ quotes: get().quotes.filter(quote => !ids.has(quote.id)), delivery: null }); return true;
      },
      refuse: (dispatch) => {
        if (!ownsDispatch(dispatch) || get().delivery?.status !== "sending") return false;
        set({ delivery: null }); return true;
      },
      markUnknown: (dispatch) => {
        if (!ownsDispatch(dispatch)) return false;
        set({ delivery: { status: "unconfirmed", dispatch } }); return true;
      },
    };
  });
}
export const useSidechatQuoteStore = createSidechatQuoteStore();
