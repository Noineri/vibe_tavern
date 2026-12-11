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
 * back to). Nothing here is a store: the section's state is component state,
 * and every fetch goes through the API seam (`api/backup-api.ts`).
 */
import { useState } from "react";
import { useT } from "../../../i18n/context.js";
import { registerSettingsSection, SETTINGS_SECTION } from "../../../lib/settings-section-registry.js";
import { Icons } from "../../shared/icons.js";
import { useSettingsSectionLeaveGuard } from "../settings-section-lifecycle.js";
import { BackupArchivesBlock } from "./backup-archives-block.js";
import { BackupCreateBlock } from "./backup-create-block.js";
import { RestoreBackupBlock } from "./restore-backup-block.js";
import { StorageUsageBlock } from "./storage-usage-block.js";
import { TraceCleanupBlock } from "./trace-cleanup-block.js";
import { DataBlock } from "./section-chrome.js";

export function DataSettingsSection() {
  const { t } = useT();
  const [restoreStaged, setRestoreStaged] = useState(false);
  // The usage bars refresh when a cleanup or an archive change alters the
  // numbers; a bumped key re-runs the block's fetch effect.
  const [usageReload, setUsageReload] = useState(0);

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

export function registerDataSettingsSection(): () => void {
  return registerSettingsSection({
    id: SETTINGS_SECTION.data,
    icon: <Icons.floppy />,
    labelKey: "settings_section_data",
    render: () => <DataSettingsSection />,
  });
}
