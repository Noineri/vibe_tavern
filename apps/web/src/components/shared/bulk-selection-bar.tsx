import type { ReactNode } from "react";
import type {
  BulkContentCleanupWarning,
  BulkContentConflictCode,
  BulkContentFailureReason,
} from "@vibe-tavern/api-contracts";
import { useT } from "../../i18n/context.js";
import type Resources from "../../i18n/resources.js";
import { cn } from "../../lib/cn.js";
import { Checkbox } from "./Checkbox.js";
import { DestructiveConfirmModal } from "./destructive-confirm-modal.js";
import { Ic } from "./icons.js";
import { CustomTooltip } from "./Tooltip.js";

/**
 * Shared selection toolbar, confirmation wrapper, and localized wire-code
 * lookup maps for all five bulk content surfaces (BULK_CONTENT_ACTIONS_PLAN.md,
 * Wave 1 unit BC-12).
 *
 * Layout uses a Tailwind container query (`@container/selection-bar`) so the
 * same bar adapts to a 230 px desktop sidebar, a 360 px phone sheet, an
 * expanded lorebook accordion, or the wide RP transcript column without
 * per-surface forks.
 */

type TranslationKey = keyof Resources["en"];

/**
 * Maps a typed request-level conflict code to its localized message key.
 * A conflict's `detail` field is a log diagnostic only and must never be
 * rendered to the user.
 */
export const BULK_CONFLICT_MESSAGE_KEYS = {
  scope: "bulk_conflict_scope",
  busy: "bulk_conflict_busy",
} as const satisfies Record<BulkContentConflictCode, TranslationKey>;

export function getBulkConflictMessageKey(code: BulkContentConflictCode): TranslationKey {
  return BULK_CONFLICT_MESSAGE_KEYS[code];
}

/** Maps a per-item failure reason code to its localized message key. */
export const BULK_FAILURE_REASON_MESSAGE_KEYS = {
  busy: "bulk_failure_busy",
  constraint: "bulk_failure_constraint",
  internal: "bulk_failure_internal",
} as const satisfies Record<BulkContentFailureReason, TranslationKey>;

export function getBulkFailureReasonMessageKey(reason: BulkContentFailureReason): TranslationKey {
  return BULK_FAILURE_REASON_MESSAGE_KEYS[reason];
}

/** Maps a follow-up cleanup warning code on an applied deletion to its localized key. */
export const BULK_CLEANUP_WARNING_MESSAGE_KEYS = {
  "cascaded-children": "bulk_warning_cascaded_children",
  "dangling-refs-cleaned": "bulk_warning_dangling_refs_cleaned",
} as const satisfies Record<BulkContentCleanupWarning, TranslationKey>;

export function getBulkCleanupWarningMessageKey(warning: BulkContentCleanupWarning): TranslationKey {
  return BULK_CLEANUP_WARNING_MESSAGE_KEYS[warning];
}

export interface BulkSelectionBarProps {
  /** Localized accessible name for the toolbar group (e.g. "Lorebooks"). */
  ariaLabel: string;
  /** Number of currently selected items. */
  selectedCount: number;
  /** Total selectable items in the current visible list/filter. */
  totalCount: number;
  /** True when every visible item is selected. */
  allSelected: boolean;
  /** True when a partial selection is active (renders `aria-checked="mixed"`). */
  isMixed: boolean;
  /** Toggle between selecting all visible IDs and clearing selection. */
  onToggleAll: () => void;
  /** Clear selection without leaving selection mode. */
  onClear: () => void;
  /** Open the destructive confirmation for the current selection. */
  onDelete: () => void;
  /** Exit selection mode. Omit when the host puts Exit in its own header. */
  onExit?: () => void;
  /** Optional scoped actions between the count and Delete (e.g. Enable / Disable / Change role). */
  actions?: ReactNode;
  /** Optional alert rendered under the row (e.g. protected last-RP-chat warning). */
  warning?: ReactNode;
  /** Show the short "All" master label instead of "Select all" / "Deselect all". */
  compactLabel?: boolean;
  /** Always render Delete as an icon button with tooltip + accessible name. */
  iconOnlyDelete?: boolean;
  /** Disable Delete while keeping selection active (e.g. last RP chat selected). */
  deleteDisabled?: boolean;
  /** Override Delete tooltip / accessible name (defaults to localized "Delete"). */
  deleteLabel?: string;
  /** Disable all interactive controls while a bulk action is in flight. */
  busy?: boolean;
  /** Extra classes on the root group (e.g. sticky positioning for expanded entries). */
  className?: string;
  /** Extra classes on the inner flex row (e.g. master-checkbox alignment or max width). */
  rowClassName?: string;
}

/**
 * The shared bulk-selection bar used across World & Lore, RP transcript, and
 * character/chat lists. Callers render it only while selection mode is active.
 */
export function BulkSelectionBar({
  ariaLabel,
  selectedCount,
  totalCount,
  allSelected,
  isMixed,
  onToggleAll,
  onClear,
  onDelete,
  onExit,
  actions,
  warning,
  compactLabel = false,
  iconOnlyDelete = false,
  deleteDisabled = false,
  deleteLabel,
  busy = false,
  className,
  rowClassName,
}: BulkSelectionBarProps) {
  const { t } = useT();
  const masterTooltip = allSelected
    ? t("bulk_selection_deselect_all")
    : t("bulk_selection_select_all");
  const masterVisibleLabel = compactLabel ? t("bulk_selection_all") : masterTooltip;
  const effectiveDeleteLabel = deleteLabel ?? t("delete");
  const exitLabel = t("bulk_selection_exit");
  const canClear = selectedCount > 0 && !busy;
  const isDeleteDisabled = busy || selectedCount === 0 || deleteDisabled;
  const hasActions = actions !== undefined && actions !== null && actions !== false;

  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={cn(
        "@container/selection-bar border-b border-border bg-surface text-[calc(var(--ui-fs)-3px)] leading-[1.4]",
        className,
      )}
    >
      <div
        className={cn(
          "flex min-h-10 flex-wrap items-center gap-x-1.5 gap-y-1 px-3 py-1 sm:min-h-[36px] @[30em]/selection-bar:gap-x-3",
          rowClassName,
        )}
      >
        <CustomTooltip content={masterTooltip}>
          <Checkbox
            checked={allSelected}
            indeterminate={isMixed}
            disabled={totalCount === 0 || busy}
            onChange={onToggleAll}
            aria-label={masterTooltip}
            className="min-h-10 shrink-0 whitespace-nowrap sm:min-h-[30px]"
            label={<span className="whitespace-nowrap">{masterVisibleLabel}</span>}
          />
        </CustomTooltip>

        <CustomTooltip content={t("bulk_selection_clear")}>
          <button
            type="button"
            onClick={onClear}
            disabled={!canClear}
            aria-label={t("bulk_selection_count_clear_aria", {
              selected: selectedCount,
              total: totalCount,
            })}
            aria-live="polite"
            className={cn(
              "inline-flex min-h-10 shrink-0 items-center gap-1.5 whitespace-nowrap border-0 bg-transparent p-0 font-ui tabular-nums transition-colors sm:min-h-[30px] @[30em]/selection-bar:gap-2.5",
              "before:h-[1em] before:w-px before:bg-border before:content-['']",
              canClear
                ? "cursor-pointer text-t2 hover:text-t1 hover:underline hover:underline-offset-[3px]"
                : "cursor-default text-t3",
            )}
          >
            {t("bulk_selection_count", { selected: selectedCount, total: totalCount })}
          </button>
        </CustomTooltip>

        {hasActions && (
          <div className="order-1 flex basis-full flex-wrap items-center gap-1 @[50em]/selection-bar:order-none @[50em]/selection-bar:ml-auto @[50em]/selection-bar:basis-auto @[50em]/selection-bar:flex-nowrap">
            {actions}
          </div>
        )}

        <div
          className={cn(
            "ml-auto flex shrink-0 items-center gap-1 @[30em]/selection-bar:gap-1.5",
            hasActions && "@[50em]/selection-bar:ml-0",
          )}
        >
          <CustomTooltip content={effectiveDeleteLabel}>
            <button
              type="button"
              onClick={onDelete}
              disabled={isDeleteDisabled}
              aria-label={effectiveDeleteLabel}
              className={cn(
                "inline-flex min-h-10 min-w-9 shrink-0 items-center justify-center gap-1.5 rounded-md border-0 bg-transparent font-ui transition-colors sm:min-h-[30px] sm:min-w-7 [&_svg]:h-4 [&_svg]:w-4",
                iconOnlyDelete ? "px-1.5" : "px-1.5 @[30em]/selection-bar:px-2",
                isDeleteDisabled
                  ? "cursor-not-allowed text-t3"
                  : "cursor-pointer text-danger-text hover:bg-danger-dim",
              )}
            >
              <Ic.del />
              {!iconOnlyDelete && (
                <span className="hidden whitespace-nowrap @[30em]/selection-bar:inline">
                  {effectiveDeleteLabel}
                </span>
              )}
            </button>
          </CustomTooltip>

          {onExit !== undefined && (
            <CustomTooltip content={exitLabel}>
              <button
                type="button"
                onClick={onExit}
                disabled={busy}
                aria-label={exitLabel}
                className={cn(
                  "inline-flex min-h-10 min-w-9 shrink-0 items-center justify-center rounded-md border-0 bg-transparent text-t3 transition-colors sm:min-h-[30px] sm:min-w-7 [&_svg]:h-3.5 [&_svg]:w-3.5",
                  busy
                    ? "cursor-not-allowed opacity-40"
                    : "cursor-pointer hover:bg-s3 hover:text-t1",
                )}
              >
                <Ic.close />
              </button>
            </CustomTooltip>
          )}
        </div>
      </div>

      {warning !== undefined && warning !== null && warning !== false && (
        <div
          role="alert"
          className="break-words px-3 pb-2 text-[calc(var(--ui-fs)-3px)] leading-[1.4] text-danger-text"
        >
          {warning}
        </div>
      )}
    </div>
  );
}

export interface BulkDeleteConfirmModalProps {
  /** Heading naming the bulk deletion (e.g. "Delete 3 lorebooks?"). */
  title: string;
  /** Frozen scope label (e.g. "World & Lore", book name, or chat + branch). */
  scopeLabel: string;
  /** Exact count of items in the frozen selection. */
  count: number;
  /** Scope-specific consequence naming everything removed with the selection. */
  consequence: string;
  /** Optional preview of selected item names or extra summary lines. */
  details?: ReactNode;
  /** Optional confirm button label; defaults to localized "Delete". */
  confirmLabel?: string;
  /** Disable confirm while submitting or waiting for state. */
  confirmDisabled?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Shared destructive confirmation for bulk deletions. Delegates directly to
 * `DestructiveConfirmModal` so bulk confirms reuse the existing phone-safe
 * dialog width clamp, scroll area, keyboard handling, and desktop chrome.
 */
export function BulkDeleteConfirmModal({
  title,
  scopeLabel,
  count,
  consequence,
  details,
  confirmLabel,
  confirmDisabled,
  onConfirm,
  onCancel,
}: BulkDeleteConfirmModalProps) {
  const { t } = useT();
  return (
    <DestructiveConfirmModal
      title={title}
      body={
        <div className="flex flex-col gap-2">
          <p className="font-medium text-t1">
            {t("bulk_confirm_scope_count", { scope: scopeLabel, n: count })}
          </p>
          {details}
          <p className="text-t2">{consequence}</p>
          <p className="text-t3">{t("bulk_confirm_irreversible")}</p>
        </div>
      }
      confirmLabel={confirmLabel ?? t("delete")}
      confirmDisabled={confirmDisabled}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}
