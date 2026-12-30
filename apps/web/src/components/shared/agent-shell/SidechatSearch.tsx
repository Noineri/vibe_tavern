import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Virtuoso } from "react-virtuoso";
import type { SidechatSearchResult } from "@vibe-tavern/api-contracts";
import { useT, type TFunc } from "../../../i18n/context.js";
import { cn } from "../../../lib/cn.js";
import { isTextComposing } from "../../../lib/is-text-composing.js";
import { SearchInput } from "../SearchInput.js";
import { ScrollArea } from "../scroll-area.js";
import { Icons } from "../icons.js";
import type { useSidechatSearch } from "./use-sidechat-search.js";

type Search = ReturnType<typeof useSidechatSearch>;
const actionCls = "flex min-h-7 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-border bg-s3 px-2.5 font-ui text-[calc(var(--ui-fs)-3px)] text-t2 transition-colors hover:bg-s2 hover:text-t1 disabled:cursor-default disabled:opacity-50";
const iconCls = "flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-t3 transition-colors hover:bg-s2 hover:text-t1";

/** Exact plain-text snippet; overlapping UTF-16 ranges become one mark.
 * Never interpret server snippets as HTML or Markdown. */
function snippetText(hit: SidechatSearchResult): ReactNode[] {
  const merged: { start: number; end: number }[] = [];
  for (const range of [...hit.matches].sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  const parts: ReactNode[] = [];
  let offset = 0;
  for (const range of merged) {
    parts.push(hit.snippet.slice(offset, range.start));
    parts.push(<mark key={range.start} className="rounded-sm bg-accent-dim text-accent-t">{hit.snippet.slice(range.start, range.end)}</mark>);
    offset = range.end;
  }
  parts.push(hit.snippet.slice(offset));
  return parts;
}
function hint(search: Search, t: TFunc): string | null {
  if (search.phase === "unavailable") return t("sidechat_search_unavailable");
  if (search.phase === "waiting") return t("sidechat_search_waiting");
  if (!search.validation.ok && !search.composing) {
    switch (search.validation.error) {
      case "empty": return t("sidechat_search_help");
      case "too-short": return t("sidechat_search_too_short");
      case "too-long": return t("sidechat_search_too_long");
      case "empty-phrase": return t("sidechat_search_empty_phrase");
      case "unterminated-quote": return t("sidechat_search_unterminated_quote");
      case "quote-boundary": return t("sidechat_search_quote_boundary");
    }
  }
  if (search.phase === "stale") return t("sidechat_search_stale");
  if (search.phase === "loading" || search.phase === "debouncing") return t("sidechat_search_loading");
  if (search.phase === "ready") {
    if (!search.scanComplete) return t("sidechat_search_incomplete");
    if (search.results.length === 0) return t("sidechat_search_empty");
  }
  return null;
}
function revealHint(search: Search, t: TFunc): string | null {
  switch (search.reveal?.status) {
    case "loading": case "ready": return t("sidechat_search_revealing");
    case "revealed": return t("sidechat_search_revealed");
    case "missing": return t("sidechat_search_missing");
    case "changed": case "stale": return t("sidechat_search_changed");
    case "failure": return t("sidechat_search_reveal_error");
    default: return null;
  }
}

/** SQC-6: one inline panel on desktop and phone, matching the approved mockup.
 * The shared viewport is the only result scroll owner; Virtuoso mounts a window
 * over explicitly accumulated metadata. No automatic continuation or body cache.
 * 360px budget: 16px outer + 28px close + 6px gap leaves 310px for SearchInput;
 * result labels wrap and footer actions wrap separately from the count. */
export function SidechatSearch({ search, onClose }: { search: Search; onClose: () => void }) {
  const { t, locale } = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const hintId = useId();
  useLayoutEffect(() => { inputRef.current?.focus(); }, []);
  const invalid = !search.validation.ok && search.validation.error !== "empty" && !search.composing;
  const status = hint(search, t);
  const reveal = revealHint(search, t);
  const busy = search.phase === "loading" || search.phase === "debouncing" || search.loadingMore;
  const canActivate = search.phase === "ready" && !search.composing;
  return (
    <section aria-label={t("sidechat_search_title")} className="flex min-h-0 max-h-[45%] shrink flex-col gap-1.5 overflow-hidden border-b border-border bg-surface px-2 py-2"
      onKeyDown={(event) => {
        if (isTextComposing(event) || search.composing) return;
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); }
      }}>
      <div className="flex shrink-0 items-center gap-1.5">
        <SearchInput ref={inputRef} className={cn("min-w-0 flex-1", invalid && "!border-danger")}
          aria-label={t("sidechat_search_title")} aria-describedby={hintId} aria-invalid={invalid}
          placeholder={t("sidechat_search_placeholder")} value={search.query}
          onChange={(event) => search.setQuery(event.target.value)}
          onCompositionStart={() => search.setComposing(true)} onCompositionEnd={() => search.setComposing(false)}
          onKeyDown={(event) => {
            if (isTextComposing(event) || search.composing) return;
            if (event.key === "Enter") {
              event.preventDefault(); event.stopPropagation();
              if (canActivate && search.results[0]) search.selectHit(search.results[0]);
            } else if (event.key === "ArrowDown") {
              const first = viewport?.querySelector<HTMLButtonElement>("[data-message-id]:not(:disabled)");
              if (first) { event.preventDefault(); first.focus(); }
            }
          }}
          trailing={search.query !== "" && <button type="button" aria-label={t("sidechat_search_clear")} className={iconCls}
            onClick={() => { search.setQuery(""); inputRef.current?.focus(); }}><Icons.Close className="h-3.5 w-3.5" /></button>} />
        <button type="button" aria-label={t("sidechat_search_close")} className={iconCls} onClick={onClose}>
          <Icons.Close className="h-3.5 w-3.5" />
        </button>
      </div>
      <ScrollArea scrollbarSize="thin" className={cn("min-h-0 flex-1", search.results.length > 0 && "basis-40")}
        viewportProps={{ ref: setViewport, "aria-label": t("sidechat_search_results") }}>
      <div id={hintId} role="status" aria-live="polite" className="shrink-0 break-words font-ui text-[calc(var(--ui-fs)-3px)] text-t3">
        {status && <p className={invalid ? "text-danger-text" : undefined}>{status}</p>}
        {search.error && <p className="break-words text-danger-text">{search.error}</p>}
        {search.moreError && <p className="break-words text-danger-text">{search.moreError}</p>}
        {reveal && <p>{reveal}</p>}
        {search.reveal?.status === "failure" && <p className="break-words text-danger-text">{search.reveal.error}</p>}
      </div>
        {viewport && search.results.length > 0 && <Virtuoso customScrollParent={viewport} data={search.results} defaultItemHeight={80} overscan={160}
          computeItemKey={(_index, hit) => hit.messageId} itemContent={(_index, hit) => (
            <button type="button" data-testid="sidechat-search-hit" data-message-id={hit.messageId}
              disabled={!canActivate} aria-pressed={search.reveal?.messageId === hit.messageId}
              className={cn("mb-1 block w-full min-w-0 cursor-pointer rounded-lg border border-border bg-s2 px-2.5 py-2 text-left transition-colors hover:border-border2 hover:bg-s3 disabled:cursor-default disabled:opacity-60",
                search.reveal?.messageId === hit.messageId && "!border-accent/30 !bg-accent-dim")}
              onClick={() => search.selectHit(hit)}>
              <span className="flex flex-wrap gap-x-2 font-ui text-[calc(var(--ui-fs)-4px)] text-t3">
                <span>{t(hit.role === "user" ? "sidechat_search_role_user" : "sidechat_search_role_assistant")}</span>
                <time dateTime={hit.createdAt}>{new Date(hit.createdAt).toLocaleString(locale)}</time>
              </span>
              <span className="mt-1 block whitespace-pre-wrap break-words font-ui text-[calc(var(--ui-fs)-2px)] leading-relaxed text-t2 [overflow-wrap:anywhere]">{snippetText(hit)}</span>
            </button>
          )} />}
      </ScrollArea>
      {(search.results.length > 0 || search.hasMore || search.phase === "error" || search.phase === "stale") &&
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 font-ui text-[calc(var(--ui-fs)-3px)] text-t3">
          <span>{t("sidechat_search_count", { count: search.results.length })}</span>
          {search.phase === "stale" ? <button type="button" className={actionCls} onClick={search.refresh}>{t("sidechat_search_refresh")}</button>
            : search.phase === "error" ? <button type="button" className={actionCls} onClick={search.retry}>{t("agent_retry")}</button>
            : search.hasMore && <button type="button" className={actionCls} disabled={busy || search.composing || search.phase !== "ready"}
              onClick={search.loadMore}>{t(search.loadingMore ? "sidechat_search_loading" : search.moreError ? "agent_retry" : "sidechat_search_continue")}</button>}
        </div>}
    </section>
  );
}
