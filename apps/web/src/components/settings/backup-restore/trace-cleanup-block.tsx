/**
 * The trace cleanup (BR-10, plan wave 7.1 + wave 6): Delete all and
 * Delete older than [30] days — the plan's two scopes, the days count in a
 * NumberInput (default 30, the plan's own default). The space to be freed is
 * shown FIRST: each button opens the dry-run preview (`GET …/preview`) and
 * the destructive confirm carries its numbers — the traces count and the
 * freed bytes, plus the deferred chunk bytes when trace-storage v2 is still
 * repairing legacy refs (the preview never claims those as freeable now).
 * The run itself is the explicit user request behind the confirm; the result
 * toasts and the section's usage bars refresh (`onChanged`).
 */
import { useState } from "react";
import { toast } from "sonner";
import { useT } from "../../../i18n/context.js";
import { previewTraceCleanup, runTraceCleanup } from "../../../api/backup-api.js";
import type { StorageTraceCleanupScope } from "@vibe-tavern/api-contracts";
import { formatBytes } from "../../../lib/format-bytes.js";
import { DestructiveConfirmModal } from "../../shared/destructive-confirm-modal.js";
import { NumberInput } from "../../shared/NumberInput.js";
import { compactActionCls } from "./section-chrome.js";

const DEFAULT_DAYS = 30;

/** A pending confirm: the scope chosen, the dry run answering its numbers. */
type Pending =
  | { readonly kind: "previewing"; readonly scope: StorageTraceCleanupScope }
  | {
      readonly kind: "ready";
      readonly scope: StorageTraceCleanupScope;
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

  const openPreview = (scope: StorageTraceCleanupScope): void => {
    setPending({ kind: "previewing", scope });
    void previewTraceCleanup(scope)
      .then((preview) => {
        setPending({
          kind: "ready",
          scope,
          traceCount: preview.traceCount,
          freeableBytes: preview.estimatedFreeableBytes,
          deferredChunkBytes: preview.deferredChunkBytes,
        });
      })
      .catch(() => {
        setPending({ kind: "failed", scope });
      });
  };

  const onRun = async (): Promise<void> => {
    if (pending?.kind !== "ready") return;
    const scope = pending.scope;
    setPending(null);
    setRunning(true);
    try {
      const result = await runTraceCleanup(scope);
      toast.success(`${t("settings_data_cleanup_done_count", { count: result.deletedTraceCount })} ${t("settings_data_cleanup_done_freed", { size: formatBytes(result.estimatedFreeableBytes) })}`);
      onChanged();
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
    <div className="flex flex-col gap-1">
      <div className="text-[calc(var(--ui-fs)-3px)] text-t3">{t("settings_data_cleanup_hint")}</div>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <button type="button" className={compactActionCls} disabled={running} onClick={() => openPreview({ scope: "all" })}>
          {t("settings_data_cleanup_all")}
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[calc(var(--ui-fs)-2px)] text-t2">{t("settings_data_cleanup_older")}</span>
        {/* FIX-V1: the wrapper width must cover the COMPOSED budget — cn is
            join-only, so this class lands ON TOP of the primitive's own
            chrome (two w-8 stepper buttons = 64 px + a 1 px border per side).
            w-20 left the input 14 px wide while the value "30" needs 20 px,
            so the user read "3"; w-32 leaves 128 - 66 = 62 px — the full
            four-digit value on every viewport. */}
        <NumberInput
          value={days}
          onChange={setDays}
          min={1}
          ariaLabel={t("settings_data_cleanup_days", { count: days })}
          className="w-32"
          disabled={running}
        />
        <span className="text-[calc(var(--ui-fs)-2px)] text-t2">{t("settings_data_cleanup_days", { count: days })}</span>
        <button
          type="button"
          className={compactActionCls}
          disabled={running}
          onClick={() => openPreview({ scope: "olderThan", olderThanDays: days })}
        >
          {t("delete")}
        </button>
      </div>

      {pending !== null && (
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
          onConfirm={() => void onRun()}
          onCancel={() => setPending(null)}
        />
      )}
    </div>
  );
}
