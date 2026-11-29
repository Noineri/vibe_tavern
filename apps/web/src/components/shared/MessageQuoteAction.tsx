import * as Popper from "@radix-ui/react-popper";
import { createPortal } from "react-dom";
import type { SidechatQuoteInput } from "../../lib/sidechat-quote.js";
import { useT } from "../../i18n/context.js";
import { Ic } from "./icons.js";
import { getModalPortal } from "./modal-helpers.js";
import type { useMessageQuoteSelection } from "./use-message-quote-selection.js";

/** One floating action beside the selected text, never at the message footer.
 * Base Popper provides scrolling/collision geometry without a dialog, autofocus
 * or a Tab loop; the native selection and ordinary focus navigation stay native.
 * The snapshot is frozen before opening a hidden destination pane. */
export function MessageQuoteAction({ selection, onQuote }: {
  selection: ReturnType<typeof useMessageQuoteSelection>;
  onQuote: (quote: SidechatQuoteInput) => void;
}) {
  const { t } = useT();
  if (selection.candidate === null) return null;
  return <Popper.Root>
    <Popper.Anchor virtualRef={selection.anchorRef} />
    {createPortal(<Popper.Content side="bottom" align="end" sideOffset={8} collisionPadding={12}
      className="z-[301] max-w-[calc(100vw-24px)] outline-none" data-quote-exclude>
      <button ref={selection.actionRef} type="button" onPointerDown={selection.armAction}
        className="flex min-h-10 max-w-full cursor-pointer items-center gap-1.5 rounded-md border border-border bg-s3 px-2.5 py-1 text-left font-ui text-[calc(var(--ui-fs)-3px)] text-t2 shadow-lg transition-colors hover:bg-s2 hover:text-t1 md:min-h-7"
        onClick={() => { const quote = selection.take(); if (quote !== null) onQuote(quote); }}>
        <span className="shrink-0 text-accent-t"><Ic.sidechatDiscuss /></span>
        <span>{t("sidechat_quote_selection")}</span>
      </button>
    </Popper.Content>, getModalPortal() ?? document.body)}
  </Popper.Root>;
}
