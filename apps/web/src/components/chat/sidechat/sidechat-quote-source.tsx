import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { SIDECHAT_AGENT_KIND } from "../../../api/agent-kind-served-modes.js";
import { useT } from "../../../i18n/context.js";
import { captureSidechatQuoteDestination, routeSidechatSelectionQuote } from "../../../lib/agent-host-navigation.js";
import { getAgentHost } from "../../../lib/agent-host-registry.js";
import type { SidechatQuoteSource as QuoteSource } from "../../../lib/sidechat-quote.js";
import { useSidechatQuoteStore } from "../../../stores/sidechat-quote-store.js";
import { MessageQuoteAction } from "../../shared/MessageQuoteAction.js";
import { useMessageQuoteSelection } from "../../shared/use-message-quote-selection.js";
import "./sidechat-host.js";

/** A supported, completed rendered body ONLY; attachments, reasoning, tools,
 * editors and hidden neighbors stay outside. The adapter supplies its actual
 * persisted version and a synchronous last-moment source-authority check. */
export function SidechatQuoteSource({ source, label, version, isCurrent, children }: {
  source: QuoteSource;
  label: string;
  version: object;
  isCurrent: () => boolean;
  children: ReactNode;
}) {
  const { t } = useT();
  const bodyRef = useRef<HTMLDivElement>(null);
  const scope = useSidechatQuoteStore((state) => state.scope);
  const ownership = getAgentHost(SIDECHAT_AGENT_KIND).sessionLifecycle?.ownership;
  if (ownership === undefined) throw new Error("Sidechat quote sources require session ownership.");
  const revision = useSyncExternalStore(ownership.subscribe, ownership.getSnapshot, ownership.getSnapshot);
  const sequence = useRef(0), operation = useRef(0);
  const lifetime = useMemo(() => ({ active: false }), [revision, version, label]);
  // Referential authority invalidates A-B-A even if source IDs/text/label are
  // again equal. No selection survives a source, owner or actual session change.
  const authority = useMemo(() => ({ destination: captureSidechatQuoteDestination(), sequence: ++sequence.current }), [scope, lifetime]);
  type Feedback = { lifetime: typeof lifetime; scope: typeof scope; reason: "unavailable" | "scope" | "too-long" | "navigation" };
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  useLayoutEffect(() => {
    lifetime.active = true;
    return () => { lifetime.active = false; };
  }, [lifetime]);
  const visibleFeedback = feedback?.lifetime === lifetime && feedback.scope === scope ? feedback.reason : null;
  const selection = useMessageQuoteSelection({ bodyRef, eligible: true,
    scopeKey: String(authority.sequence), source, label });
  return <div className="min-w-0">
    <div ref={bodyRef} data-quote-body>{children}</div>
    <MessageQuoteAction selection={selection} onQuote={(quote) => {
      const token = ++operation.current;
      if (!isCurrent()) { setFeedback({ lifetime, scope, reason: "scope" }); return; }
      const destination = authority.destination;
      if (destination === null) { setFeedback({ lifetime, scope, reason: "unavailable" }); return; }
      const pending = routeSidechatSelectionQuote(destination, quote);
      // Staging may itself establish the unresolved scope. Feedback belongs
      // to that exact scope, never to a later real session or another action.
      const stagedScope = useSidechatQuoteStore.getState().scope;
      void pending.then((result) => {
        if (!lifetime.active || operation.current !== token || ownership.getSnapshot() !== revision
          || useSidechatQuoteStore.getState().scope !== stagedScope || !isCurrent()) return;
        setFeedback(result.ok ? null : { lifetime, scope: stagedScope,
          reason: result.reason === "too-long" || result.reason === "scope" || result.reason === "navigation" ? result.reason : "unavailable" });
      });
    }} />
    {visibleFeedback !== null && <p role="status" aria-live="polite" data-quote-exclude
      className="my-1 break-words font-ui text-[calc(var(--ui-fs)-3px)] text-danger-text">
      {visibleFeedback === "too-long" ? t("sidechat_quote_too_long") : visibleFeedback === "navigation" ? t("sidechat_quote_navigation_failed")
        : visibleFeedback === "scope" ? t("sidechat_quote_source_changed") : t("sidechat_quote_unavailable")}
    </p>}
  </div>;
}
