/**
 * The prior installs (RV-16, plan wave 9 item 16 — the owner's decision of
 * 2026-12-12: show the disk space occupied by prior installs in
 * `backups/replaced-<timestamp>/` in Settings → Data and offer manual removal
 * of completed copies; protect any copy still required for recovery): the
 * inventory of `GET /api/backup/prior-installs` rendered as rows — of TWO
 * kinds, read off the server's `kind` field ("install" — the copy a
 * replace's startup swap set aside; "merge" — the live files a merge's
 * operations overwrote; the owner's decision of 2026-12-23: the row says
 * which it is, in the list's own words). Each row leads with its kind
 * label, then the folder's moment (the stamp the swap encoded in its name,
 * through the ONE archive date formatter, FIX-V1) and its recursive size,
 * with a Delete per REMOVABLE row. The confirm's body sentence follows the
 * kind: the install's copy keeps its own sentence and key, the merge's
 * overwritten files speak of themselves — the title ("Delete {name}?") and
 * the Delete label are shared. A row the server's classifier blocks (a live
 * pending-restore marker protects everything; a non-folder entry is foreign
 * state) renders its reason sentence INSTEAD of an action — nothing to
 * confirm, and the server would refuse anyway.
 *
 * Removal is the user's explicit, confirmed choice: the destructive canon
 * (`DestructiveConfirmModal`, the archives block's flow) names the folder and
 * the space its removal frees; cancel sends nothing; confirm sends the DELETE
 * once. A refused or failed removal KEEPS the rows and draws the refusal's
 * sentence beside them (the archives block's idiom since OF-5 — the sentence
 * must be followable on the surface, never a lone failure line), and the
 * button comes back for a retry. The list is NOT re-read after a failed
 * removal here: the archives block re-reads because a failed delete questions
 * the row's very existence (the answer may have been lost, the archive may be
 * gone), while a refused prior-install removal leaves every row exactly as
 * the classifier listed it. After a committed removal the list re-reads (the
 * fresh sizes) and `onChanged` re-reads the section's usage bars.
 *
 * The rows, the confirm and the refusal idiom follow the closest sibling, the
 * archives block (`backup-archives-block.tsx`); the removal-failure line is
 * the named deviation above. This is the folder's THIRD list-with-confirm
 * block (archives, trace cleanup, this one) — the unification proposal goes
 * to the owner with this unit, not built silently.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../../../i18n/context.js";
import type { PriorInstallEntry, PriorInstallKind } from "@vibe-tavern/api";
import { deletePriorInstall, listPriorInstalls, type RefusalFacts } from "../../../api/backup-api.js";
import { backupRefusalKey } from "../../../api/backup-refusal-key.js";
import { formatArchiveDate } from "../../../lib/format-archive-date.js";
import { formatBytes } from "../../../lib/format-bytes.js";
import { DestructiveConfirmModal } from "../../shared/destructive-confirm-modal.js";
import { compactActionCls } from "./section-chrome.js";

type Phase =
  | { readonly kind: "loading" }
  | { readonly kind: "empty" }
  | { readonly kind: "failed" }
  | { readonly kind: "list" };

/**
 * The row's two kinds, worded where the list's other sentences live (the
 * owner's decision of 2026-12-23 — see the header): a row leads with its
 * kind label, and its confirm's body speaks of the kind's copy. Indexing by
 * the server's {@link PriorInstallKind} keeps a third kind a compile error
 * here instead of an unlabeled row.
 */
const KIND_LABEL_KEYS = {
  install: "settings_data_prior_installs_kind_install",
  merge: "settings_data_prior_installs_kind_merge",
} as const satisfies Record<PriorInstallKind, string>;

const KIND_CONFIRM_BODY_KEYS = {
  install: "settings_data_prior_installs_delete_confirm_body",
  merge: "settings_data_prior_installs_delete_confirm_body_merge",
} as const satisfies Record<PriorInstallKind, string>;

export function PriorInstallsBlock({ onChanged }: { onChanged: () => void }) {
  const { t } = useT();
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [entries, setEntries] = useState<readonly PriorInstallEntry[]>([]);
  // A refused or failed removal keeps the list rendered (the archives block's
  // idiom since OF-5) — its sentence draws beside the rows until the next
  // confirm or a fresh load.
  const [removeFailed, setRemoveFailed] = useState<RefusalFacts | null>(null);
  const [pending, setPending] = useState<PriorInstallEntry | null>(null);
  const [busyName, setBusyName] = useState<string | null>(null);
  const loadSeq = useRef(0);

  const loadList = useCallback(async (): Promise<void> => {
    const seq = ++loadSeq.current;
    const result = await listPriorInstalls();
    if (seq !== loadSeq.current) return;
    if (result.kind === "refused") {
      setPhase({ kind: "failed" });
      return;
    }
    setEntries(result.priorInstalls);
    setRemoveFailed(null);
    setPhase({ kind: result.priorInstalls.length === 0 ? "empty" : "list" });
  }, []);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const onConfirm = async (): Promise<void> => {
    if (pending === null) return;
    const target = pending;
    setPending(null);
    setRemoveFailed(null);
    setBusyName(target.name);
    const deleted = await deletePriorInstall(target.name);
    setBusyName(null);
    if (deleted.kind === "deleted") {
      onChanged();
      await loadList();
      return;
    }
    setRemoveFailed(deleted.facts);
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="text-[calc(var(--ui-fs)-3px)] text-t3">{t("settings_data_prior_installs_hint")}</div>

      {phase.kind === "loading" && (
        <div role="status" className="text-[calc(var(--ui-fs)-2px)] text-t3">{t("settings_data_archives_loading")}</div>
      )}
      {phase.kind === "empty" && (
        <div role="status" className="text-[calc(var(--ui-fs)-2px)] text-t3">{t("settings_data_prior_installs_empty")}</div>
      )}
      {phase.kind === "failed" && (
        <div role="status" className="text-[calc(var(--ui-fs)-2px)] text-danger">{t("settings_data_archives_failed")}</div>
      )}
      {removeFailed !== null && (
        <div className="break-words text-[calc(var(--ui-fs)-2px)] text-danger">{t(backupRefusalKey(removeFailed))}</div>
      )}
      {phase.kind === "list" && (
        <div className="flex flex-col gap-1">
          {entries.map((entry) => {
            // The row's reason line rides the ONE refusal mapping — the
            // blocked reasons are the same stable codes a removal refuses
            // with, so one table words both the status and the failure.
            const reasonKey =
              entry.blockedReason === null
                ? null
                : backupRefusalKey({ status: null, code: entry.blockedReason });
            return (
              <div key={entry.name} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1">
                <div className="min-w-0 flex-1 basis-48">
                  <div className="min-w-0 break-words text-[calc(var(--ui-fs)-2px)] text-t2">
                    {/* The kind first, then the moment: FIX-V1 — the name's own
                        moment (the stamp the swap encoded), never a copy's mtime
                        — one wire field, consumed here. */}
                    {t(KIND_LABEL_KEYS[entry.kind])}
                    {" · "}
                    {formatArchiveDate(entry.replacedAt)}
                    {" · "}
                    {formatBytes(entry.bytes)}
                  </div>
                  {reasonKey !== null && (
                    <div className="min-w-0 break-words text-[calc(var(--ui-fs)-2px)] text-warning-text">
                      {t(reasonKey)}
                    </div>
                  )}
                </div>
                {entry.removable && (
                  <div className="flex shrink-0 gap-2">
                    <button
                      type="button"
                      className={compactActionCls}
                      disabled={busyName !== null}
                      onClick={() => setPending(entry)}
                    >
                      {t("delete")}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {pending !== null && (
        <DestructiveConfirmModal
          title={t("settings_data_prior_installs_delete_confirm_title", { name: pending.name })}
          body={t(KIND_CONFIRM_BODY_KEYS[pending.kind], { size: formatBytes(pending.bytes) })}
          confirmLabel={t("delete")}
          onConfirm={() => void onConfirm()}
          onCancel={() => setPending(null)}
        />
      )}
    </div>
  );
}
