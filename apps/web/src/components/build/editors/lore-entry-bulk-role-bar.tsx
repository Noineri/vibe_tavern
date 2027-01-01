import { useEffect, useRef, type KeyboardEvent } from "react";
import type { LoreEntryRole } from "@vibe-tavern/domain";
import type { TFunc } from "../../../i18n/locale-helpers.js";
import { SegmentedControl } from "../../shared/SegmentedControl.js";
import { getLoreEntryRoleOptions, isLoreEntryRole } from "./lore-entry-role-options.js";

interface LoreEntryBulkRoleBarProps {
  count: number;
  role: LoreEntryRole | null;
  busy: boolean;
  warning?: string;
  onRoleChange: (role: LoreEntryRole) => void;
  onCancel: () => void;
  onApply: () => void;
  t: TFunc;
}

/**
 * Inline role-assignment bar shown in place of `BulkSelectionBar` inside one
 * expanded lorebook while choosing a target role for the frozen entry set.
 * Reuses the compact `SegmentedControl` and the same three localized role
 * options as `LoreEntryEditor`, requires an explicit choice before Apply, and
 * keeps controls wrapping cleanly on narrow touch viewports.
 */
export function LoreEntryBulkRoleBar({
  count,
  role,
  busy,
  warning,
  onRoleChange,
  onCancel,
  onApply,
  t,
}: LoreEntryBulkRoleBarProps) {
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    const firstRadio = formRef.current?.querySelector<HTMLButtonElement>('[role="radio"]');
    firstRadio?.focus({ preventScroll: true });
  }, []);

  const handleKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === "Escape" && !busy) {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }
  };

  return (
    <form
      ref={formRef}
      aria-label={t("bulk_action_change_role")}
      onKeyDown={handleKeyDown}
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || role === null || count === 0) return;
        onApply();
      }}
      className="@container/role-bar border-b border-border bg-surface text-[calc(var(--ui-fs)-3px)] leading-[1.4]"
    >
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2 px-3 py-1.5">
        <span className="whitespace-nowrap font-ui font-medium text-accent-t tabular-nums">
          {t("bulk_entry_role_heading", { n: count })}
        </span>

        <SegmentedControl<LoreEntryRole | "">
          ariaLabel={t("lore_role_label")}
          value={role ?? ""}
          options={getLoreEntryRoleOptions(t)}
          onChange={(next) => {
            if (isLoreEntryRole(next)) onRoleChange(next);
          }}
          compact
          wrap
          disabled={busy}
          className="w-full max-w-full @[34em]/role-bar:w-auto [&_button]:flex-auto [&_button]:text-center [&_button>span]:!overflow-visible [&_button>span]:!whitespace-normal [&_button>span]:!text-clip"
        />

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="inline-flex min-h-10 cursor-pointer items-center justify-center rounded-md border border-border bg-transparent px-3 font-ui text-[calc(var(--ui-fs)-3px)] text-t2 transition-colors hover:bg-s3 hover:text-t1 disabled:cursor-not-allowed disabled:opacity-40 sm:min-h-[30px]"
          >
            {t("cancel")}
          </button>
          <button
            type="submit"
            disabled={busy || role === null || count === 0}
            className="inline-flex min-h-10 cursor-pointer items-center justify-center rounded-md border-0 bg-accent px-3 font-ui text-[calc(var(--ui-fs)-3px)] font-medium text-on-accent transition-[filter] hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40 sm:min-h-[30px]"
          >
            {t("bulk_entry_role_apply")}
          </button>
        </div>
      </div>

      {warning !== undefined && (
        <div
          role="alert"
          className="break-words px-3 pb-2 text-[calc(var(--ui-fs)-3px)] leading-[1.4] text-danger-text"
        >
          {warning}
        </div>
      )}
    </form>
  );
}
