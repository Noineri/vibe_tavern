/**
 * The automatic backups (BR-10, plan wave 7.1): the "Automatic backups"
 * toggle (default on — `ui_settings.autoBackupsEnabled`, the BR-3b columns
 * read/patched through the ONE ui-settings seam) with its keep-count row,
 * and the list of what lies in `backups/` — `listRestorableArchives` via the
 * new list route — with Restore and Delete per row. The rows'
 * identity lines are the recovery dialog's rules (lib/archive-identity.ts —
 * one source; the update-point name does not exist here, so null). Restoring
 * an archive from the list stages it like an uploaded replace since RV-4
 * (`stageHealthyArchiveRestore` via the adapter — a fresh verified restore
 * point of the current state, and the recovery form only when that state
 * could not be archived; every authorized device since RV-0; the list's
 * `directLocal` fact decides whether the confirm carries the restart
 * warning for a remote confirmation); both actions confirm through the
 * destructive canon. RV-13: the restore's staging request arms the section's
 * leave guard through `onStagingChange` until the operation ends — the
 * archive-list path guards departure exactly like the upload path.
 *
 * OF-5 (owner 2026-12-13): a refused or failed action keeps the list
 * rendered and draws the refusal's sentence BESIDE it — the refusal must be
 * followable on this surface (the vanished-archive and busy-staging
 * sentences the section inherited from the recovery screen instructed
 * pressing "Back", a button that does not exist here; the section words
 * them itself now, and the followable state is the list itself). A failed
 * DELETE additionally re-reads the list: the row's existence is exactly
 * what the refusal questions (the answer may have been lost on the wire,
 * the archive may already be gone).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../../../i18n/context.js";
import type { RestorableArchive, RestoreProgressWireResponse } from "@vibe-tavern/api";
import {
  deleteBackupArchive,
  listBackupArchives,
  restoreBackupArchive,
  type RefusalFacts,
} from "../../../api/backup-api.js";
import { backupRefusalKey } from "../../../api/backup-refusal-key.js";
import { patchUiSettingsAction, useBootstrapStore } from "../../../stores/api-actions/bootstrap-actions.js";
import { ARCHIVE_CONTENT_KEYS, ARCHIVE_IDENTITY_KEYS, archiveIdentity } from "../../../lib/archive-identity.js";
import { formatArchiveDate } from "../../../lib/format-archive-date.js";
import { formatBytes } from "../../../lib/format-bytes.js";
import { RestoreProgressDetail } from "./restore-progress.js";
import { DestructiveConfirmModal } from "../../shared/destructive-confirm-modal.js";
import { SegmentedControl } from "../../shared/SegmentedControl.js";
import { Toggle } from "../../shared/Toggle.js";
import { compactActionCls } from "./section-chrome.js";

/** The counts the keep-count control offers (BR-3b's record: the list is
 *  this unit's proposal — the owner can widen it). */
const KEEP_COUNT_OPTIONS = [3, 5, 10, 20] as const;

type Phase =
  | { readonly kind: "loading" }
  | { readonly kind: "list" }
  | { readonly kind: "empty" }
  | { readonly kind: "listFailed" };

export function BackupArchivesBlock({ onStaged, onArchivesChanged, onStagingChange, progress, onWaitChange }: {
  onStaged: () => void;
  onArchivesChanged: () => void;
  /** RV-13: armed while this block's staging request is in flight — the
   *  section's leave guard holds departure until the operation ends. */
  onStagingChange: (active: boolean) => void;
  /** OF-13: the section's polled progress record — the busy staging draws
   *  the live steps display under its sentence from the ONE record (the
   *  section is the poller; this block never fetches). */
  progress: RestoreProgressWireResponse | null;
  /** OF-13: armed while this block draws its own progress display (the
   *  busy staging) — the section stands its midway panel down while this
   *  page's own wait is on screen. */
  onWaitChange: (active: boolean) => void;
}) {
  const { t } = useT();
  const uiSettings = useBootstrapStore((s) => s.data?.uiSettings ?? null);
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  // OF-5: a refused or failed action draws its sentence beside the KEPT list
  // (never instead of it) — the sentence persists until the next action, so
  // the failed-delete re-read below cannot wipe it: it explains the
  // refreshed list.
  const [actionFailed, setActionFailed] = useState<RefusalFacts | null>(null);
  const [archives, setArchives] = useState<readonly RestorableArchive[]>([]);
  // The list's per-request direct-local fact (RV-0): the restore confirm's
  // restart warning reads it. Direct-local until a list says otherwise — a
  // failed list leaves the historical (no-warning) confirm standing.
  const [directLocal, setDirectLocal] = useState(true);
  const [pending, setPending] = useState<null | { readonly kind: "restore" | "delete"; readonly archive: RestorableArchive }>(null);
  const [busyName, setBusyName] = useState<string | null>(null);
  const loadSeq = useRef(0);
  /** Whether this block's staging hold is still armed: the staged path
   *  leaves it armed (the section's restart notice holds the guard) and the
   *  unmount release below retires it; the refused path releases it
   *  explicitly. The flag keeps the release idempotent. */
  const stagingHoldArmed = useRef(false);

  // The unmount release: a hold left armed by the staged path (the section
  // swapped this block for the restart notice) is retired here.
  useEffect(() => {
    return () => {
      if (stagingHoldArmed.current) {
        stagingHoldArmed.current = false;
        onStagingChange(false);
      }
    };
  }, [onStagingChange]);

  // OF-13: the wait display's hold — armed while the busy staging draws its
  // progress display; the effect's cleanup retires it when the busy name
  // clears or the block unmounts.
  const busy = busyName !== null;
  useEffect(() => {
    if (!busy) return;
    onWaitChange(true);
    return () => {
      onWaitChange(false);
    };
  }, [busy, onWaitChange]);

  const loadList = useCallback(async (): Promise<void> => {
    const seq = ++loadSeq.current;
    setPhase({ kind: "loading" });
    const result = await listBackupArchives();
    if (seq !== loadSeq.current) return;
    if (result.kind === "refused") {
      setPhase({ kind: "listFailed" });
      return;
    }
    setArchives(result.archives);
    setDirectLocal(result.directLocal);
    setPhase({ kind: result.archives.length === 0 ? "empty" : "list" });
  }, []);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const onConfirm = async (): Promise<void> => {
    if (pending === null) return;
    const action = pending;
    setPending(null);
    setActionFailed(null);
    setBusyName(action.archive.name);
    if (action.kind === "delete") {
      const deleted = await deleteBackupArchive(action.archive.name);
      setBusyName(null);
      if (deleted.kind === "deleted") {
        onArchivesChanged();
        await loadList();
        return;
      }
      // OF-5: the sentence draws beside the list, and the list re-reads — a
      // failed delete is exactly the case where the row on screen may no
      // longer match the folder (the answer lost on the wire, the archive
      // already gone). The usage bars are not re-read: nothing was confirmed
      // to have changed.
      setActionFailed(deleted.facts);
      await loadList();
      return;
    }
    // RV-13: the staging request arms the section's leave guard until the
    // operation ends — the same hold the upload path arms.
    stagingHoldArmed.current = true;
    onStagingChange(true);
    const staged = await restoreBackupArchive(action.archive.name);
    if (staged.kind !== "staged") {
      stagingHoldArmed.current = false;
      onStagingChange(false);
    }
    setBusyName(null);
    if (staged.kind === "staged") {
      // The hold stays armed: the restart notice holds the guard, and the
      // unmount release (this block leaves with the section's swap) retires
      // the hold's count.
      onStaged();
      return;
    }
    // OF-5: the sentence draws beside the KEPT list (a staging refusal
    // consumes nothing — the list is still accurate; the retry the busy
    // sentence names is the row's own Restore button).
    setActionFailed(staged.facts);
  };

  const onToggle = (enabled: boolean): void => {
    void patchUiSettingsAction({ autoBackupsEnabled: enabled }).catch(() => {
      // The toggle snaps back on the next read; the failed write is the
      // server's state, not a silent lie — the section draws no toast here
      // (the PATCH failed, the server will say why in its log).
    });
  };

  const onKeepCount = (count: string): void => {
    void patchUiSettingsAction({ autoBackupKeepCount: Number(count) }).catch(() => {
      // Same as the toggle: an invalid value is filtered server-side, and a
      // rejected PATCH leaves the stored count standing.
    });
  };

  const pendingTitle =
    pending?.kind === "delete"
      ? t("settings_data_archives_delete_confirm_title", { name: pending.archive.name })
      : pending?.archive !== undefined
        ? // FIX-V1: the taken moment (the name's own stamp the server
          // derives), never the file's mtime — a copy must not show the copy
          // time. One wire field, consumed here; no component-side derivation.
          t("recovery_confirm_title", { date: formatArchiveDate(pending.archive.archivedAt) })
        : "";

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-3 py-2">
        <div className="min-w-0">
          <div className="text-[calc(var(--ui-fs)-2px)] text-t2">{t("settings_data_archives_toggle")}</div>
          <div className="mt-0.5 text-[calc(var(--ui-fs)-3px)] text-t3">{t("settings_data_archives_toggle_hint")}</div>
        </div>
        <Toggle
          checked={uiSettings?.autoBackupsEnabled ?? true}
          onChange={onToggle}
          aria-label={t("settings_data_archives_toggle")}
        />
      </div>
      {(uiSettings?.autoBackupsEnabled ?? true) && (
        <div className="flex flex-wrap items-center gap-3 py-1">
          <span className="text-[calc(var(--ui-fs)-2px)] text-t2">{t("settings_data_archives_keep_label")}</span>
          <SegmentedControl
            value={String(uiSettings?.autoBackupKeepCount ?? 5)}
            onChange={onKeepCount}
            ariaLabel={t("settings_data_archives_keep_label")}
            options={KEEP_COUNT_OPTIONS.map((count) => ({ value: String(count), label: String(count) }))}
          />
        </div>
      )}
      <div className="text-[calc(var(--ui-fs)-3px)] text-t3">{t("settings_data_archives_keep_hint")}</div>

      {phase.kind === "loading" && (
        <div role="status" className="text-[calc(var(--ui-fs)-2px)] text-t3">{t("settings_data_archives_loading")}</div>
      )}
      {phase.kind === "empty" && (
        <div role="status" className="text-[calc(var(--ui-fs)-2px)] text-t3">{t("recovery_restore_list_empty")}</div>
      )}
      {phase.kind === "listFailed" && (
        <div role="status" className="text-[calc(var(--ui-fs)-2px)] text-danger">{t("settings_data_archives_failed")}</div>
      )}
      {actionFailed !== null && (
        <div className="break-words text-[calc(var(--ui-fs)-2px)] text-danger">{t(backupRefusalKey(actionFailed))}</div>
      )}
      {busyName !== null && (
        // OF-13: the busy staging's spinner line carries the live steps
        // display under it — the record the section polls names the step
        // the server's preparation is at.
        <div role="status" className="flex flex-col gap-2">
          <div className="flex items-center gap-2.5">
            <span aria-hidden="true" className="h-3 w-3 animate-spin rounded-full border-2 border-accent border-t-transparent" />
            <span className="min-w-0 break-words text-[calc(var(--ui-fs)-2px)] text-t1">{t("recovery_staging")}</span>
          </div>
          <RestoreProgressDetail progress={progress} />
        </div>
      )}
      {phase.kind === "list" && (
        <div className="flex flex-col gap-1">
          {archives.map((archive) => {
            // The recovery dialog's identity rules; no update point exists here.
            const identity = archiveIdentity(archive, null);
            return (
              <div key={archive.name} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1">
                <div className="min-w-0 flex-1 basis-48">
                  {identity.identityKey !== null && (
                    <div className="font-medium text-t1">{t(ARCHIVE_IDENTITY_KEYS[identity.identityKey])}</div>
                  )}
                  <div className="min-w-0 break-words text-[calc(var(--ui-fs)-2px)] text-t2">
                    {/* FIX-V1: the taken moment (the name's own stamp), not the mtime. */}
                    {formatArchiveDate(archive.archivedAt)}
                    {" · "}
                    {formatBytes(archive.size)}
                  </div>
                  <div className="min-w-0 break-words text-[calc(var(--ui-fs)-2px)] text-t3">
                    {t(ARCHIVE_CONTENT_KEYS[identity.contentKey])}
                  </div>
                </div>
                <div className="flex shrink-0 gap-2">
                  <button
                    type="button"
                    className={compactActionCls}
                    disabled={busyName !== null}
                    onClick={() => setPending({ kind: "restore", archive })}
                  >
                    {t("recovery_restore_choose")}
                  </button>
                  <button
                    type="button"
                    className={compactActionCls}
                    disabled={busyName !== null}
                    onClick={() => setPending({ kind: "delete", archive })}
                  >
                    {t("delete")}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {pending !== null && (
        <DestructiveConfirmModal
          title={pendingTitle}
          body={
            <>
              {pending.kind === "delete"
                ? t("settings_data_archives_delete_confirm_body")
                : t("settings_data_archives_restore_confirm_body")}
              {/* RV-0: a restore confirmed from another device closes Vibe
                  Tavern on the device it runs on — the owner's warning, the
                  upload flow's sentence (one copy). */}
              {pending.kind === "restore" && !directLocal && (
                <span className="mt-2 block">{t("settings_data_restore_confirm_remote_body")}</span>
              )}
            </>
          }
          confirmLabel={pending.kind === "delete" ? t("delete") : t("recovery_restore_choose")}
          onConfirm={() => void onConfirm()}
          onCancel={() => setPending(null)}
        />
      )}
    </div>
  );
}
