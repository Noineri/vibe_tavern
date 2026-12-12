/**
 * The Data section (BR-10, DATA_BACKUP_RESTORE_PLAN wave 7): the usage
 * bars, Create a backup, Restore, the automatic backups, and the
 * trace cleanup — in the plan's order, at the section's reserved slot
 * between Sound and Network. Both viewports render the same blocks — the
 * settings modal's own drill-down owns the mobile shape; nothing is hidden.
 *
 * A completed restore staging — from the upload flow or from the archives
 * list — swaps the section for the non-dismissable restart notice and locks
 * the leave guard: the modal cannot be closed while the staged restore waits
 * for the restart (the About update flow's non-dismissable law, the same
 * host guard; the server exits behind the answer, so there is nothing to go
 * back to). While that notice is up, the open page asks `/health` every
 * second — the loading placeholder's own endpoint and interval (RV-0): a
 * network error and the start's 503 both mean "not back yet"; a 200 means
 * Vibe Tavern is serving again and the page reloads ONCE into it.
 *
 * On mount the section also reads the recorded restore outcome
 * (`GET /api/backup/restore/status`) and shows it as one notice — applied,
 * rolled back or failed, with the server's technical line under it: what
 * the restart wrote, after the reload brought the user back here.
 *
 * Nothing here is a store: the section's state is component state,
 * and every fetch goes through the API seam (`api/backup-api.ts`).
 */
import { useEffect, useState } from "react";
import { useT } from "../../../i18n/context.js";
import type { BackupRestoreStatus } from "@vibe-tavern/api";
import { registerSettingsSection, SETTINGS_SECTION } from "../../../lib/settings-section-registry.js";
import { Icons } from "../../shared/icons.js";
import { useSettingsSectionLeaveGuard } from "../settings-section-lifecycle.js";
import { askServerHealth, fetchRestoreStatus } from "../../../api/backup-api.js";
import { BackupArchivesBlock } from "./backup-archives-block.js";
import { BackupCreateBlock } from "./backup-create-block.js";
import { RestoreBackupBlock } from "./restore-backup-block.js";
import { StorageUsageBlock } from "./storage-usage-block.js";
import { TraceCleanupBlock } from "./trace-cleanup-block.js";
import { DataBlock } from "./section-chrome.js";

/** The restart wait's poll — the loading placeholder's own interval (1 s):
 *  `services/api/src/server/loading-placeholder.ts`. */
const RESTART_POLL_INTERVAL_MS = 1_000;

/** One sentence per recorded outcome status — the notice's title key. */
const OUTCOME_TITLE_KEYS = {
  applied: "settings_data_restore_outcome_applied",
  "rolled-back": "settings_data_restore_outcome_rolled_back",
  failed: "settings_data_restore_outcome_failed",
} as const;

export function DataSettingsSection() {
  const { t } = useT();
  const [restoreStaged, setRestoreStaged] = useState(false);
  // The recorded outcome of the last swap (the status route answers null
  // when none is written) — the notice the reload shows.
  const [restoreOutcome, setRestoreOutcome] = useState<BackupRestoreStatus>(null);
  // The usage bars refresh when a cleanup or an archive change alters the
  // numbers; a bumped key re-runs the block's fetch effect.
  const [usageReload, setUsageReload] = useState(0);

  // The recorded outcome: read once on mount; a failure or a foreign body
  // answers null (the seam's contract) and no notice shows.
  useEffect(() => {
    let cancelled = false;
    void fetchRestoreStatus().then((status) => {
      if (!cancelled) setRestoreOutcome(status);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // The restart wait: while the staged notice is up, ask /health every
  // second, exactly the loading placeholder's way. Ends when the section
  // unmounts or the notice goes away; reloads ONCE — after the reload the
  // navigation owns the page, and a stale in-flight answer must not reload
  // again.
  useEffect(() => {
    if (!restoreStaged) return;
    let cancelled = false;
    let reloading = false;
    const timer = setInterval(() => {
      if (reloading) return;
      void askServerHealth().then((back) => {
        if (cancelled || reloading || !back) return;
        reloading = true;
        window.location.reload();
      });
    }, RESTART_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [restoreStaged]);

  useSettingsSectionLeaveGuard((continueLeaving) => {
    // The staged restore's restart notice: the server is exiting behind it —
    // nothing to go back to. Close and section change both refuse, exactly
    // like the About update flow's running/complete states.
    if (restoreStaged) return;
    continueLeaving();
  });

  if (restoreStaged) {
    return (
      <section aria-label={t("settings_section_data")} className="space-y-6">
        <div className="flex items-start gap-2.5 rounded-md bg-s2 px-3 py-2.5">
          <span aria-hidden="true" className="mt-0.5 text-t2"><Icons.alert /></span>
          <div className="min-w-0">
            <div className="text-[calc(var(--ui-fs)-1px)] font-semibold text-t1">{t("settings_data_restore_staged_title")}</div>
            <div className="mt-0.5 break-words text-[calc(var(--ui-fs)-1px)] text-t2">{t("settings_data_restore_staged_body")}</div>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section aria-label={t("settings_section_data")} className="space-y-6">
      {restoreOutcome !== null && (
        <RestoreOutcomeNotice outcome={restoreOutcome} />
      )}
      <StorageUsageBlock reloadKey={usageReload} />
      <DataBlock label={t("settings_data_create_block")}>
        <BackupCreateBlock />
      </DataBlock>
      <DataBlock label={t("settings_data_restore_block")}>
        <RestoreBackupBlock onStaged={() => setRestoreStaged(true)} />
      </DataBlock>
      <DataBlock label={t("settings_data_archives_block")}>
        <BackupArchivesBlock
          onStaged={() => setRestoreStaged(true)}
          onArchivesChanged={() => setUsageReload((count) => count + 1)}
        />
      </DataBlock>
      <DataBlock label={t("settings_data_cleanup_block")}>
        <TraceCleanupBlock onChanged={() => setUsageReload((count) => count + 1)} />
      </DataBlock>
    </section>
  );
}

/**
 * The recorded outcome as one notice — the staged notice's own markup, at
 * the top of the section: a check for an applied swap, the alert for a
 * rolled-back or failed one, and the server's technical line (the record's
 * `detail`, else its stable `reason`) under the sentence — the section's
 * refusal idiom. Counts and per-row skips are RV-12's; this notice carries
 * none.
 */
function RestoreOutcomeNotice({ outcome }: { outcome: NonNullable<BackupRestoreStatus> }) {
  const { t } = useT();
  const applied = outcome.status === "applied";
  const technical = outcome.detail ?? outcome.reason;
  return (
    <div className="flex items-start gap-2.5 rounded-md bg-s2 px-3 py-2.5">
      <span aria-hidden="true" className={`mt-0.5 ${applied ? "text-accent-t" : "text-t2"}`}>
        {applied ? <Icons.Check /> : <Icons.alert />}
      </span>
      <div className="min-w-0">
        <div className="text-[calc(var(--ui-fs)-1px)] font-semibold text-t1">{t(OUTCOME_TITLE_KEYS[outcome.status])}</div>
        {technical !== null && (
          <div className="mt-0.5 break-words text-[calc(var(--ui-fs)-3px)] text-t3">{technical}</div>
        )}
      </div>
    </div>
  );
}

export function registerDataSettingsSection(): () => void {
  return registerSettingsSection({
    id: SETTINGS_SECTION.data,
    icon: <Icons.floppy />,
    labelKey: "settings_section_data",
    render: () => <DataSettingsSection />,
  });
}
