/**
 * The trace cleanup (BR-10, plan wave 7.1 + wave 6): Delete all and
 * Delete older than [30] days — the plan's two scopes, the days count in a
 * NumberInput (default 30, the plan's own default; capped at the schema's
 * own `STORAGE_TRACE_CLEANUP_MAX_DAYS`, so the input can never author the
 * out-of-range day count the server refuses — RV-14). The space to be freed
 * is shown FIRST: each button opens the dry-run preview (`GET …/preview`)
 * and the destructive confirm carries its numbers — the traces count and
 * the freed bytes, plus the deferred chunk bytes when trace-storage v2 is
 * still repairing legacy refs (the preview never claims those as freeable
 * now). The run posts the confirmed scope TOGETHER WITH the preview's
 * `previewToken` (RV-14): the server deletes exactly the set the user saw,
 * and a set changed under the confirm comes back as the named
 * `preview_stale` refusal — the block toasts the stale sentence and opens a
 * REFRESHED preview for a fresh confirmation. The run's answer distinguishes
 * a committed deletion from a failed compaction (RV-14): a failed VACUUM is
 * a warning toast that names both facts, never a silent success. And the
 * done-toast's freed number is what the run really released (OF-2): a chunk
 * reclamation that lost a part shows the honest bytes with the failure
 * mark, never the preview's plan. Either way the section's usage bars
 * refresh (`onChanged`).
 *
 * OF-11 (owner 2026-12-16): the two action rows share one form — the
 * action's button first, its parameter after it — "Delete all", then
 * "Delete older than", the stepper and "days"; the words stand, only their
 * places move. The stepper stays the shared NumberInput as it is (the same
 * control among the image generation settings), and the rows keep the
 * sibling blocks' gap-2 spacing.
 */
import { useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useT } from "../../../i18n/context.js";
import { STORAGE_TRACE_CLEANUP_MAX_DAYS, type StorageTraceCleanupScope } from "@vibe-tavern/api-contracts";
import { previewTraceCleanup, runTraceCleanup } from "../../../api/backup-api.js";
import { formatBytes } from "../../../lib/format-bytes.js";
import { DestructiveConfirmModal } from "../../shared/destructive-confirm-modal.js";
import { NumberInput } from "../../shared/NumberInput.js";
import { compactActionCls } from "./section-chrome.js";

const DEFAULT_DAYS = 30;

/** A pending confirm: the scope chosen, the dry run answering its numbers
 *  and the token that binds the confirmation to exactly this set. */
type Pending =
  | { readonly kind: "previewing"; readonly scope: StorageTraceCleanupScope }
  | {
      readonly kind: "ready";
      readonly scope: StorageTraceCleanupScope;
      readonly previewToken: string;
      readonly traceCount: number;
      readonly freeableBytes: number;
      readonly deferredChunkBytes: number;
    }
  | { readonly kind: "failed"; readonly scope: StorageTraceCleanupScope };

export function TraceCleanupBlock({ onChanged }: { onChanged: () => void }) {
  const { t } = useT();
  const [days, setDays] = useState(DEFAULT_DAYS);
  const [pending, setPending] = useState<Pending | null>(null);
  const [running, setRunning] = useState(false);
  const previewAttempt = useRef<symbol | null>(null);
  useLayoutEffect(() => () => { previewAttempt.current = null; }, []);

  const cancelPreview = (): void => {
    previewAttempt.current = null;
    setPending(null);
  };

  const openPreview = (scope: StorageTraceCleanupScope): void => {
    const attempt = Symbol();
    previewAttempt.current = attempt;
    setPending({ kind: "previewing", scope });
    void previewTraceCleanup(scope)
      .then((preview) => {
        if (previewAttempt.current !== attempt) return;
        setPending({
          kind: "ready",
          scope,
          previewToken: preview.previewToken,
          traceCount: preview.traceCount,
          freeableBytes: preview.estimatedFreeableBytes,
          deferredChunkBytes: preview.deferredChunkBytes,
        });
      })
      .catch(() => {
        if (previewAttempt.current !== attempt) return;
        setPending({ kind: "failed", scope });
      });
  };

  const onRun = async (): Promise<void> => {
    if (pending?.kind !== "ready") return;
    const { scope, previewToken } = pending;
    const attempt = previewAttempt.current;
    setPending(null);
    setRunning(true);
    try {
      const outcome = await runTraceCleanup({ scope, previewToken });
      if (outcome.kind === "refused") {
        if (outcome.facts.code === "preview_stale") {
          if (previewAttempt.current !== attempt) return;
          // The traced set changed since the preview: require a refreshed
          // preview — reopen the dry run so the user confirms the fresh
          // numbers knowingly.
          toast.warning(t("settings_data_cleanup_stale"));
          openPreview(scope);
        } else {
          toast.error(t("settings_data_cleanup_failed"));
        }
      } else if (outcome.result.compaction.status === "failed") {
        // The deletion committed, the compaction did not — name both facts
        // (RV-14), never show the freed bytes as freed.
        toast.warning(t("settings_data_cleanup_compaction_failed", { count: outcome.result.deletedTraceCount }));
        onChanged();
      } else {
        // OF-2: the answer's freed number is what the run really released.
        // When the chunk reclamation lost a part, the honest number stands
        // and the failure gets its mark — the boot sweep reclaims the
        // remainder at the next start.
        const done = `${t("settings_data_cleanup_done_count", { count: outcome.result.deletedTraceCount })} ${t("settings_data_cleanup_done_freed", { size: formatBytes(outcome.result.estimatedFreeableBytes) })}`;
        toast.success(outcome.result.chunkReclaimFailed ? `${done} ${t("settings_data_cleanup_done_reclaim_failed")}` : done);
        onChanged();
      }
    } catch {
      toast.error(t("settings_data_cleanup_failed"));
    } finally {
      setRunning(false);
    }
  };

  const pendingTitle =
    pending === null
      ? ""
      : pending.scope.scope === "all"
        ? t("settings_data_cleanup_confirm_all_title")
        : pending.kind === "ready"
          ? t("settings_data_cleanup_confirm_older_title", { count: pending.scope.olderThanDays })
          : t("settings_data_cleanup_confirm_older_title", { count: days });

  return (
    <div className="flex flex-col gap-2">
      <div className="text-[calc(var(--ui-fs)-3px)] text-t3">{t("settings_data_cleanup_hint")}</div>
      {/* OF-11: both action rows carry one form — the action's button first,
          its parameter after it — so no delete button stands one word-gap
          after a word reading as the sentence's end. The block's spacing is
          the sibling blocks' gap-2 (backup-archives-block, prior-installs-block). */}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={compactActionCls} disabled={running} onClick={() => openPreview({ scope: "all" })}>
          {t("settings_data_cleanup_all")}
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={compactActionCls}
          disabled={running}
          onClick={() => openPreview({ scope: "olderThan", olderThanDays: days })}
        >
          {t("settings_data_cleanup_older")}
        </button>
        {/* FIX-V1: the wrapper width must cover the COMPOSED budget — cn is
            join-only, so this class lands ON TOP of the primitive's own
            chrome (two w-8 stepper buttons = 64 px + a 1 px border per side).
            w-20 left the input 14 px wide while the value "30" needs 20 px,
            so the user read "3"; w-32 leaves 128 - 66 = 62 px — the full
            four-digit value on every viewport. The schema's own day ceiling
            (RV-14) is the input's max, so the clamped value is always a
            legal instant. */}
        {/* OF-5: the input's accessible name is a STATIC descriptive sentence
            — what the field is for — never the bare unit word the visible row
            already carries ("days" / "30 days" named nothing); the value
            itself is announced by the input. */}
        <NumberInput
          value={days}
          onChange={setDays}
          min={1}
          max={STORAGE_TRACE_CLEANUP_MAX_DAYS}
          ariaLabel={t("settings_data_cleanup_days_aria")}
          className="w-32"
          disabled={running}
        />
        <span className="text-[calc(var(--ui-fs)-2px)] text-t2">{t("settings_data_cleanup_days", { count: days })}</span>
      </div>

      {pending !== null && (
        // OF-5: the delete WAITS for the preview — the confirm is disabled
        // while the dry run is in flight (a confirm without its numbers did
        // nothing silently) and on a failed preview (nothing to confirm;
        // cancel and reopen). Enabled exactly when the numbers stand in the
        // body.
        <DestructiveConfirmModal
          title={pendingTitle}
          body={
            pending.kind === "previewing" ? (
              <span role="status">{t("settings_data_usage_loading")}</span>
            ) : pending.kind === "failed" ? (
              <span className="text-danger-text">{t("settings_data_cleanup_failed")}</span>
            ) : (
              <span className="flex flex-col gap-1">
                <span>{t("settings_data_cleanup_traces_count", { count: pending.traceCount })}</span>
                <span>{t("settings_data_cleanup_confirm_freed", { size: formatBytes(pending.freeableBytes) })}</span>
                {pending.deferredChunkBytes > 0 && (
                  <span>{t("settings_data_cleanup_confirm_deferred", { size: formatBytes(pending.deferredChunkBytes) })}</span>
                )}
              </span>
            )
          }
          confirmLabel={t("delete")}
          confirmDisabled={pending.kind !== "ready"}
          onConfirm={() => void onRun()}
          onCancel={cancelPreview}
        />
      )}
    </div>
  );
}
