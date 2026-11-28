import type { SidechatQuoteInput } from "../../lib/sidechat-quote.js";
import { useT } from "../../i18n/context.js";
import { Ic } from "./icons.js";
import type { useMessageQuoteSelection } from "./use-message-quote-selection.js";

/** Anchored at the selected body by its source adapter, with the same compact
 * reachable action on desktop and touch. No portal/focus trap/native-menu hook;
 * the snapshot is already frozen before opening a hidden destination pane.
 * At 360px/UI20/RU the label wraps inside the message's available width. */
export function MessageQuoteAction({ selection, onQuote }: {
  selection: ReturnType<typeof useMessageQuoteSelection>;
  onQuote: (quote: SidechatQuoteInput) => void;
}) {
  const { t } = useT();
  if (selection.candidate === null) return null;
  return <div className="my-1 flex min-w-0 justify-end" data-quote-exclude>
    <button ref={selection.actionRef} type="button" onPointerDown={selection.armAction}
      className="flex min-h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-md border border-border bg-s3 px-2.5 py-1 text-left font-ui text-[calc(var(--ui-fs)-3px)] text-t2 transition-colors hover:bg-s2 hover:text-t1"
      onClick={() => { const quote = selection.take(); if (quote !== null) onQuote(quote); }}>
      <span className="shrink-0 text-accent-t"><Ic.sidechatDiscuss /></span>
      <span>{t("sidechat_quote_selection")}</span>
    </button>
  </div>;
}
