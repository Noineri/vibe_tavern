/**
 * Create a backup (BR-10, plan wave 7.1): the two checkboxes in the plan's
 * order — Include API keys first (off by default, the owner's decision;
 * the hint IS the secrets warning the plan demands), then "Include prompt
 * traces" (off by default) — then the download. The defaults live
 * HERE as `useState(false)` because the wire defaults to false too: an
 * absent body means both off (the route's own contract).
 */
import { useState } from "react";
import { toast } from "sonner";
import { useT } from "../../../i18n/context.js";
import { createBackupDownload } from "../../../api/backup-api.js";
import { Icons } from "../../shared/icons.js";
import { compactActionCls, DataToggleRow } from "./section-chrome.js";

export function BackupCreateBlock() {
  const { t } = useT();
  const [secretsIncluded, setSecretsIncluded] = useState(false);
  const [tracesIncluded, setTracesIncluded] = useState(false);
  const [busy, setBusy] = useState(false);

  const onDownload = async (): Promise<void> => {
    setBusy(true);
    try {
      const download = await createBackupDownload({ secretsIncluded, tracesIncluded });
      // The diagnostics block's saveBlob idiom, with the server's own name.
      const url = URL.createObjectURL(download.blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = download.filename;
      anchor.click();
      URL.revokeObjectURL(url);
      toast.success(t("settings_data_create_done"));
    } catch {
      toast.error(t("settings_data_create_failed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <DataToggleRow
        label={t("settings_data_create_include_keys")}
        hint={t("settings_data_create_include_keys_hint")}
        checked={secretsIncluded}
        onChange={setSecretsIncluded}
      />
      <DataToggleRow
        label={t("settings_data_create_include_traces")}
        hint={t("settings_data_create_include_traces_hint")}
        checked={tracesIncluded}
        onChange={setTracesIncluded}
      />
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" className={compactActionCls} disabled={busy} onClick={() => void onDownload()}>
          {busy ? (
            <span aria-hidden="true" className="h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent" />
          ) : (
            <Icons.download />
          )}
          {busy ? t("settings_data_create_preparing") : t("settings_data_create_button")}
        </button>
      </div>
    </div>
  );
}
