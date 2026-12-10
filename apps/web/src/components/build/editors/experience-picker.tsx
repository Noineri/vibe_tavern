import { useRef, type ReactNode } from "react";
import { useT } from "../../../i18n/context.js";
import { EmptyState } from "../../shared/empty-state.js";
import { Ic } from "../../shared/icons.js";
import { ScrollArea } from "../../shared/scroll-area.js";

interface ExperiencePickerProps {
  listsFailed: boolean;
  createError: string | null;
  importError: string | null;
  importing: boolean;
  onCreate: () => Promise<void>;
  onImport: (file: File) => Promise<void>;
  onDismissImportError: () => void;
  children: ReactNode;
}

/** The gallery owns scrolling in its Build slot; the selected editor owns its own panes. */
export function ExperiencePicker({
  listsFailed, createError, importError, importing, onCreate, onImport, onDismissImportError, children,
}: ExperiencePickerProps) {
  const { t } = useT();
  const importFileRef = useRef<HTMLInputElement | null>(null);
  return (
    <ScrollArea
      data-testid="experience-picker-scroll"
      scrollbarSize="thin"
      className="h-full w-full"
      contentClassName="mx-auto max-w-[860px] px-6 py-5"
    >
      {listsFailed && (
        <div className="mb-3 rounded-md border border-danger bg-danger-dim px-3 py-2 font-ui text-[calc(var(--ui-fs)-2px)] text-danger-text">
          {t("experience_editor_load_error")}
        </div>
      )}
      {createError && (
        <div className="mb-3 rounded-md border border-danger bg-danger-dim px-3 py-2 font-ui text-[calc(var(--ui-fs)-2px)] text-danger-text">
          {t("experience_editor_create_error")}: {createError}
        </div>
      )}
      {importError && (
        <div
          data-testid="experience_import_error"
          className="mb-3 flex items-start justify-between gap-2 rounded-md border border-danger bg-danger-dim px-3 py-2 font-ui text-[calc(var(--ui-fs)-2px)] text-danger-text"
        >
          <span>{t("experience_editor_import_error")}: {importError}</span>
          <button type="button" aria-label={t("close")} className="shrink-0 cursor-pointer text-t3 hover:text-t1" onClick={onDismissImportError}>
            <Ic.close />
          </button>
        </div>
      )}
      <button
        type="button"
        className="mb-4 flex w-full cursor-pointer items-center gap-3 rounded-xl border border-accent bg-accent/10 px-4 py-3 text-left transition-all hover:bg-accent/20"
        onClick={() => void onCreate()}
      >
        <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent text-on-accent"><Ic.plus /></div>
        <span className="flex-1 text-[var(--ui-fs)] font-semibold text-t1">{t("experience_editor_create_new")}</span>
      </button>
      {/* The file bundle is validated client-side; failures land in the banner above. */}
      <input
        ref={importFileRef}
        type="file"
        accept="application/json,.json"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = ""; // allow re-picking the same file
          if (file) void onImport(file);
        }}
      />
      <button
        type="button"
        data-testid="experience_import_button"
        disabled={importing}
        className="mb-4 flex w-full cursor-pointer items-center gap-3 rounded-xl border border-border bg-s3 px-4 py-2.5 text-left transition-all hover:bg-s2 disabled:cursor-default disabled:opacity-50"
        onClick={() => importFileRef.current?.click()}
      >
        <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-s2 text-t2"><Ic.import /></div>
        <span className="flex-1 text-[calc(var(--ui-fs)-1px)] font-medium text-t2">
          {importing ? t("experience_editor_importing") : t("experience_editor_import")}
        </span>
      </button>

      <div className="mb-2 text-[calc(var(--ui-fs)-2px)] font-semibold uppercase tracking-[0.06em] text-accent-t">
        {t("experience_editor_existing_label")}
      </div>
      {children ?? (
        <EmptyState
          icon={<Ic.stack />}
          title={t("experience_editor_no_scripts")}
          cta={t("experience_editor_empty_cta")}
          onCta={() => void onCreate()}
        />
      )}
    </ScrollArea>
  );
}
