/**
 * Approved SQC mockup correspondence: attached-strip quote icon + frozen
 * source + capped identification excerpt + independent remove; desktop
 * Radix inspector / mobile BottomSheet use ONE literal-text body.
 * Source/note/text share a bounded thin ScrollArea; footer actions stay
 * reachable even with an exceptionally long source label. Only the actual
 * blockquote has a semantic left rule, never status/chip decoration.
 * 360px pane: desktop px-4 / mobile px-1.5 leave 328px / 348px.
 * Subtract 14px chip chrome + 28px remove + 4px gap: 282px / 302px open
 * action. The shared icon is 11px; source wraps, excerpt alone ellipsizes.
 */
import { useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { useIsMobile } from "../../../hooks/use-mobile.js";
import { useT } from "../../../i18n/context.js";
import type { SidechatQuote } from "../../../lib/sidechat-quote.js";
import { useSidechatQuoteStore, type SidechatQuoteScope } from "../../../stores/sidechat-quote-store.js";
import { BottomSheet } from "../BottomSheet.js";
import { Icons as Ic } from "../icons.js";
import { useOverlayPortalSession } from "../modal-helpers.js";
import { ScrollArea } from "../scroll-area.js";
import { cn } from "../../../lib/cn.js";

export function SidechatQuoteDrafts({ scope, answeringAsk = false, isSending = false }: {
  scope: SidechatQuoteScope | null;
  answeringAsk?: boolean;
  isSending?: boolean;
}) {
  const { t } = useT(), mobile = useIsMobile();
  const { portalContainer, capturePortalSession } = useOverlayPortalSession();
  const activeScope = useSidechatQuoteStore((s) => s.scope);
  const quotes = useSidechatQuoteStore((s) => s.quotes);
  const delivery = useSidechatQuoteStore((s) => s.delivery);
  // Retain only UI identity, not another body/source snapshot.
  const [opened, setOpened] = useState<{ scope: SidechatQuoteScope; id: string } | null>(null);
  if (scope === null || activeScope !== scope || (quotes.length === 0 && delivery?.status !== "unconfirmed")) return null;
  const batch = new Set(delivery?.dispatch.quoteIds ?? []);
  const hasPending = quotes.some((quote) => !batch.has(quote.id));
  const changeOpen = (id: string, open: boolean) => {
    if (useSidechatQuoteStore.getState().scope !== scope) return;
    // Capture the parent BEFORE opening either shell. Re-resolving during a
    // phone -> desktop render can target our own about-to-unmount sheet.
    if (open && (opened?.scope !== scope || !quotes.some((quote) => quote.id === opened.id))) capturePortalSession();
    setOpened((current) => open ? { scope, id } : current?.scope === scope && current.id === id ? null : current);
  };
  const remove = (id: string) => {
    if (useSidechatQuoteStore.getState().scope !== scope) return;
    useSidechatQuoteStore.getState().remove(scope, id); changeOpen(id, false);
  };
  const noteCls = "w-full min-w-0 break-words font-ui text-[calc(var(--ui-fs)-3px)]";
  return <div role="group" aria-label={t("sidechat_quote_drafts")} className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
    {scope.threadId === null && <p className={cn(noteCls, "text-t3")}>{t("sidechat_quote_waiting_session")}</p>}
    {hasPending && answeringAsk && <p className={cn(noteCls, "text-t3")}>{t("sidechat_quote_next_answer")}</p>}
    {hasPending && !answeringAsk && isSending && <p className={cn(noteCls, "text-t3")}>{t("sidechat_quote_next_turn")}</p>}
    {delivery?.status === "unconfirmed" && <p role="status" className={cn(noteCls, "flex items-start gap-1.5 rounded-md border border-warning/30 bg-warning/5 p-2 text-warning-text")}>
      <span aria-hidden className="shrink-0"><Ic.alert /></span><span>{t("sidechat_quote_unconfirmed")}</span>
    </p>}
    {quotes.map((quote) => {
      const state = delivery !== null && batch.has(quote.id) ? delivery.status : "pending";
      const open = opened?.scope === scope && opened.id === quote.id;
      const body = open && <QuoteInspector quote={quote} mobile={mobile} onClose={() => changeOpen(quote.id, false)} onRemove={() => remove(quote.id)} />;
      return <div key={quote.id} data-quote-id={quote.id} data-quote-state={state}
        className={cn("flex min-w-0 max-w-full items-center gap-1 rounded-lg border py-1 pl-[7px] pr-[5px] font-ui text-[calc(var(--ui-fs)-3px)] text-t2 transition-colors hover:bg-s3",
          state === "unconfirmed" ? "border-warning/35 bg-warning/5" : "border-border2 bg-s2")}>
        <Popover.Root open={open} onOpenChange={(next) => changeOpen(quote.id, next)}>
          <Popover.Trigger asChild>
            <button type="button" aria-label={t("sidechat_quote_inspect", { source: quote.label })}
              className="flex min-h-7 min-w-0 flex-1 cursor-pointer flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-md text-left hover:text-t1">
              <span aria-hidden className={cn("shrink-0", state === "unconfirmed" ? "text-warning-text" : "text-accent-t")}><Ic.sidechatDiscuss /></span>
              <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{quote.label}</span>
              <span className="min-w-0 max-w-[185px] flex-[1_1_8rem] truncate italic text-t2">{quote.text}</span>
              {state !== "pending" && <span className="text-[calc(var(--ui-fs)-4px)] text-t3">{t(state === "sending" ? "sidechat_quote_sending" : "sidechat_quote_unconfirmed_short")}</span>}
            </button>
          </Popover.Trigger>
          {!mobile && open && <Popover.Portal container={portalContainer}>
            <Popover.Content side="top" align="start" sideOffset={6} collisionPadding={12} aria-label={t("sidechat_quote_preview")}
              className="glass-blur z-[220] flex max-h-[min(70vh,var(--radix-popover-content-available-height))] w-[min(420px,calc(100vw-2rem))] flex-col overflow-hidden rounded-xl border border-border2 bg-glass-bg p-3 shadow-[0_12px_28px_rgba(0,0,0,0.45)] outline-none">
              {body}
            </Popover.Content>
          </Popover.Portal>}
        </Popover.Root>
        {mobile && open && <BottomSheet open onClose={() => changeOpen(quote.id, false)} title={t("sidechat_quote_preview")}>{body}</BottomSheet>}
        <button type="button" aria-label={t("sidechat_quote_remove_source", { source: quote.label })} onClick={() => remove(quote.id)}
          className="flex min-h-7 min-w-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-t3 transition-colors hover:bg-s3 hover:text-danger-text"><Ic.close /></button>
      </div>;
    })}
  </div>;
}

function QuoteInspector({ quote, mobile, onClose, onRemove }: {
  quote: SidechatQuote; mobile: boolean; onClose: () => void; onRemove: () => void;
}) {
  const { t } = useT();
  return <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col gap-2", mobile && "max-h-[65dvh] px-5 pb-5")}>
    <ScrollArea scrollbarSize="thin" className="min-h-0 max-h-[min(45vh,320px)] flex-1">
      <div className="mb-2 flex min-w-0 items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="font-ui text-[calc(var(--ui-fs)-2px)] font-semibold text-t1 [overflow-wrap:anywhere]">{quote.label}</h3>
          <p className="mt-0.5 break-words font-ui text-[calc(var(--ui-fs)-3px)] text-t3">{t("sidechat_quote_frozen")}</p>
        </div>
        {!mobile && <button type="button" aria-label={t("sidechat_quote_close")} onClick={onClose}
          className="flex min-h-7 min-w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-t3 hover:bg-s3 hover:text-t1"><Ic.close /></button>}
      </div>
      <blockquote data-testid="sidechat-quote-text" className="m-0 whitespace-pre-wrap rounded-r-md border-l-2 border-accent bg-bg/80 py-2 pl-3 pr-2 font-ui text-[calc(var(--ui-fs)-2px)] leading-relaxed text-msg-t1 [overflow-wrap:anywhere]">{quote.text}</blockquote>
    </ScrollArea>
    <div className={cn("flex shrink-0 justify-between gap-2", mobile ? "flex-col items-stretch" : "flex-wrap items-center")}>
      <button type="button" aria-label={t("sidechat_quote_remove_source", { source: quote.label })} onClick={onRemove}
        className={cn("cursor-pointer rounded-md px-2.5 py-1 text-left font-ui text-[calc(var(--ui-fs)-3px)] text-danger-text transition-colors hover:bg-danger/10", mobile ? "min-h-10" : "min-h-7")}>
        {t("sidechat_quote_remove")}
      </button>
      <button type="button" onClick={onClose} className={cn("flex cursor-pointer items-center justify-center rounded-md border border-border bg-s3 px-2.5 py-1 font-ui text-[calc(var(--ui-fs)-3px)] text-t2 transition-colors hover:bg-s2 hover:text-t1", mobile ? "min-h-10" : "min-h-7")}>
        {t("close")}
      </button>
    </div>
  </div>;
}
