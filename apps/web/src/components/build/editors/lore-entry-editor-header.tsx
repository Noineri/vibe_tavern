import { Ic } from "../../shared/icons.js";
import { cn } from "../../../lib/cn.js";
import type { TFunc } from "../../../i18n/locale-helpers.js";

export function LoreEntryEditorHeader({ isMobile, isDirty, savingState, title, onBack, t }: {
  isMobile: boolean;
  isDirty: boolean;
  savingState: "idle" | "saving" | "saved" | "error";
  title: string;
  onBack: () => void;
  t: TFunc;
}) {
  // ── Header bar (editor) ──
  // Autosave indicator state. form.formState.isDirty (read during render)
  // subscribes this component to dirty changes; `autosaveStatus` drives the
  // passive indicator — mirrors ProviderModal: no manual save button, the
  // debounced flushSave persists edits (floppy flashes on save, fades when
  // idle + clean; error stays red and self-heals on the next edit / leave).
  const dirty = isDirty;
  const autosaveStatus =
    savingState === "saving"
      ? "saving"
      : savingState === "saved"
        ? "saved"
        : savingState === "error"
          ? "error"
          : dirty
            ? "pending"
            : "idle";
  return (
    <div
      className="flex shrink-0 items-center gap-2 border-b border-border bg-surface"
      style={{ padding: isMobile ? "10px 12px" : "10px 20px" }}
    >
      <div
        className="flex h-8 w-8 cursor-pointer items-center justify-center rounded text-t3 transition-all hover:bg-s2 hover:text-t1"
        onClick={() => {
          onBack();
        }}
      >
        {Ic.caret("l")}
      </div>
      <span className="flex-1 truncate font-ui text-[var(--ui-fs)] font-semibold text-t1">
        {title}
      </span>
      {/* Autosave indicator — passive (mirrors ProviderModal): no manual
          save button; the debounced flushSave persists edits. Floppy while
          pending / saving, a check on saved; fades out when idle + clean.
          Error stays red — the next edit or leaving the entry re-flushes. */}
      <div
        data-testid="autosave-indicator"
        data-state={autosaveStatus}
        className={cn(
          "flex items-center gap-1.5 font-ui text-[calc(var(--ui-fs)-2px)] transition-opacity duration-300",
          autosaveStatus === "idle"
            ? "opacity-0"
            : autosaveStatus === "saved"
              ? "text-success-t opacity-100"
              : autosaveStatus === "error"
                ? "text-danger opacity-100"
                : "text-t3 opacity-100",
        )}
      >
        {autosaveStatus === "saved" ? Ic.check() : Ic.floppy()}
        <span>
          {autosaveStatus === "saving"
            ? t("lore_saving")
            : autosaveStatus === "saved"
              ? t("lore_saved")
              : autosaveStatus === "error"
                ? t("retry")
                : t("autosaving")}
        </span>
      </div>
    </div>
  );

}
