/**
 * The Data section's usage bars (BR-10, plan wave 7.1): the storage
 * report of `GET /api/storage/usage` rendered as bars — the database's page
 * bytes in the report's three groups (chats / traces / other), then the data
 * dir's folders (backups/ counted like every other folder — the server's
 * rule), then the re-downloadable model caches listed separately, exactly as
 * the report separates them. The bar colors are presentation, but the SIZE
 * facts are the wire's — the component renders what the server sent, never a
 * second derivation.
 */
import { useEffect, useState } from "react";
import { useT } from "../../../i18n/context.js";
import type { StorageUsageReport } from "@vibe-tavern/api";
import { fetchStorageUsage } from "../../../api/backup-api.js";
import { formatBytes } from "../../../lib/format-bytes.js";

/** The thin track+fill bar idiom (ImageGenProgressRow / RunningView). */
function barRow(label: string, sizeBytes: number, sharePercent: number, fillCls: string) {
  return (
    <div className="flex flex-col gap-1 py-1">
      <div className="flex items-baseline justify-between gap-3">
        <span className="flex min-w-0 items-center gap-1.5">
          <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${fillCls}`} />
          <span className="min-w-0 break-words text-[calc(var(--ui-fs)-2px)] text-t2">{label}</span>
        </span>
        <span className="shrink-0 text-[calc(var(--ui-fs)-2px)] text-t3 tabular-nums">{formatBytes(sizeBytes)}</span>
      </div>
      <div className="h-1 overflow-hidden rounded-full bg-s3">
        <div className={`h-full rounded-full ${fillCls}`} style={{ width: `${Math.min(100, sharePercent)}%` }} />
      </div>
    </div>
  );
}

export function StorageUsageBlock({ reloadKey }: { reloadKey: number }) {
  const { t } = useT();
  const [report, setReport] = useState<StorageUsageReport | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    void (async () => {
      try {
        const usage = await fetchStorageUsage();
        if (!cancelled) setReport(usage);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => { cancelled = true; };
  }, [reloadKey]);

  if (failed) {
    return <div role="status" className="text-[calc(var(--ui-fs)-2px)] text-danger">{t("settings_data_usage_failed")}</div>;
  }
  if (report === null) {
    return <div role="status" className="text-[calc(var(--ui-fs)-2px)] text-t3">{t("settings_data_usage_loading")}</div>;
  }

  const { database } = report;
  // FIX-V1: the header is the SUM of the three groups — its parts must add up
  // on screen (dbstat page bytes and the on-disk file trio legitimately
  // differ; the live install read 1.9 MB in the header over 1.4 MB of bars).
  // The raw sum (no max) so an all-zero report shows "0 Bytes", and the
  // on-disk size — still the report's own fact — rides the muted line below.
  const groupsBytes = database.groups.chats + database.groups.traces + database.groups.other;
  const dbTotal = Math.max(1, groupsBytes);
  const folders = report.dataDir.folders;
  const largestFolder = Math.max(1, ...folders.map((folder) => folder.sizeBytes));
  const caches = report.dataDir.excludedCaches;

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-3 py-1">
        <span className="text-[calc(var(--ui-fs)-1px)] text-t1">{t("settings_data_usage_database")}</span>
        <span className="text-[calc(var(--ui-fs)-2px)] text-t3 tabular-nums">{formatBytes(groupsBytes)}</span>
      </div>
      {/* The report's three groups as one stacked bar — chats / traces / other. */}
      <div className="flex h-2 overflow-hidden rounded-full bg-s3" aria-hidden="true">
        <div className="bg-accent" style={{ width: `${(database.groups.chats / dbTotal) * 100}%` }} />
        <div className="bg-warning" style={{ width: `${(database.groups.traces / dbTotal) * 100}%` }} />
        <div className="bg-t3" style={{ width: `${(database.groups.other / dbTotal) * 100}%` }} />
      </div>
      {barRow(t("settings_data_usage_db_group_chats"), database.groups.chats, (database.groups.chats / dbTotal) * 100, "bg-accent")}
      {barRow(t("settings_data_usage_db_group_traces"), database.groups.traces, (database.groups.traces / dbTotal) * 100, "bg-warning")}
      {barRow(t("settings_data_usage_db_group_other"), database.groups.other, (database.groups.other / dbTotal) * 100, "bg-t3")}
      {/* The on-disk file trio, shown ONCE as a secondary muted line — the
          bars are page bytes, this is the file's own cost on disk. */}
      <div className="text-[calc(var(--ui-fs)-3px)] text-t3">{t("settings_data_usage_db_file_on_disk", { size: formatBytes(database.fileSizeBytes) })}</div>

      <div className="mt-3 text-[calc(var(--ui-fs)-1px)] text-t1">{t("settings_data_usage_datadir")}</div>
      {folders.map((folder) => (
        <div key={folder.name}>
          {barRow(folder.name, folder.sizeBytes, (folder.sizeBytes / largestFolder) * 100, "bg-accent")}
        </div>
      ))}

      {/* OF-3: a folder the walk could not read is missing from the bars —
          the note names it (the server's report carries the names; the
          component renders what the server sent, never a second derivation).
          A complete report carries an empty list and draws nothing. */}
      {report.dataDir.unreadableFolders.length > 0 && (
        <div className="text-[calc(var(--ui-fs)-3px)] text-warning">
          {t("settings_data_usage_unreadable", { names: report.dataDir.unreadableFolders.join(", ") })}
        </div>
      )}

      {caches.length > 0 && (
        <>
          <div className="mt-3 text-[calc(var(--ui-fs)-1px)] text-t1">{t("settings_data_usage_caches")}</div>
          <div className="text-[calc(var(--ui-fs)-3px)] text-t3">{t("settings_data_usage_caches_hint")}</div>
          {caches.map((cache) => (
            <div key={cache.name} className="flex items-baseline justify-between gap-3 py-1">
              <span className="min-w-0 break-words text-[calc(var(--ui-fs)-2px)] text-t2">{cache.name}</span>
              <span className="shrink-0 text-[calc(var(--ui-fs)-2px)] text-t3 tabular-nums">{formatBytes(cache.sizeBytes)}</span>
            </div>
          ))}
        </>
      )}
    </div>
  );
}
