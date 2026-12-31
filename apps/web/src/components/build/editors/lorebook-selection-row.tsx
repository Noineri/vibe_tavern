import type {
  AppCharacterEntry,
  ChatListItem,
  LorebookLinkRecord,
  LorebookRecord,
  PersonaRecord,
} from "../../../api/types.js";
import type { TFunc } from "../../../i18n/locale-helpers.js";
import { cn } from "../../../lib/cn.js";
import { BulkDeleteConfirmModal, BulkSelectionBar } from "../../shared/bulk-selection-bar.js";
import { Checkbox } from "../../shared/Checkbox.js";
import { Toggle } from "../../shared/Toggle.js";
import { LorebookBindingIndicator } from "./lorebook-binding-indicator.js";
import type { LorebookBulkActions } from "./use-lorebook-bulk-actions.js";

/**
 * Formats a lorebook's scope and current bindings so same-name global, entity,
 * and chat-scoped copies can be told apart at a glance in selection mode and
 * inside the bulk-delete confirmation summary.
 */
export function formatLorebookBindingLabel(
  lorebook: LorebookRecord,
  links: readonly LorebookLinkRecord[],
  linksLoaded: boolean,
  characters: readonly AppCharacterEntry[],
  personas: readonly PersonaRecord[],
  chatsById: Readonly<Record<string, ChatListItem>>,
  t: TFunc,
): string {
  if (lorebook.scopeType === "global") {
    return t("scope_global");
  }
  if (lorebook.scopeType === "chat") {
    const chat = lorebook.chatId ? chatsById[lorebook.chatId] : undefined;
    return chat?.title
      ? t("bulk_lorebook_binding_chat", { name: chat.title })
      : t("scope_chat");
  }
  if (lorebook.scopeType === "entity") {
    if (!linksLoaded) return t("scope_entity");
    if (links.length === 0) return t("lore_owner_unbound");
    const names: string[] = [];
    const seen = new Set<string>();
    for (const link of links) {
      const name = link.targetType === "character"
        ? characters.find((character) => character.id === link.targetId)?.name
        : personas.find((persona) => persona.id === link.targetId)?.name;
      if (name && !seen.has(name)) {
        seen.add(name);
        names.push(name);
      }
    }
    return names.length > 0 ? names.join(", ") : t("scope_entity");
  }
  return t("scope_entity");
}

interface LorebookSelectionRowProps {
  lorebook: LorebookRecord;
  bindingLabel: string;
  isUnboundEntity: boolean;
  selected: boolean;
  busy: boolean;
  isMobile: boolean;
  onToggleSelect: (id: string) => void;
  onToggleEnabled: (id: string, enabled: boolean) => void;
  t: TFunc;
}

/**
 * Compact book card rendered in place of `LorebookAccordion` while World & Lore
 * bulk selection mode is active: replaces the expand caret with a checkbox,
 * hides per-row actions, wraps the name plus scope/binding text, and keeps the
 * enabled switch independently interactive.
 */
export function LorebookSelectionRow({
  lorebook,
  bindingLabel,
  isUnboundEntity,
  selected,
  busy,
  isMobile,
  onToggleSelect,
  onToggleEnabled,
  t,
}: LorebookSelectionRowProps) {
  const rowAriaLabel = `${lorebook.name} · ${bindingLabel}`;

  return (
    <div
      data-testid="lb-selection-row"
      data-lorebook-id={lorebook.id}
      data-selected={selected ? "true" : "false"}
      onClick={() => {
        if (!busy) onToggleSelect(lorebook.id);
      }}
      className={cn(
        "mb-3 flex items-center gap-2 rounded-xl border bg-surface transition-colors",
        busy ? "cursor-default opacity-75" : "cursor-pointer",
        selected ? "border-accent bg-accent-dim" : "border-border hover:border-border2",
      )}
      style={{ padding: isMobile ? "12px 12px" : "10px 12px" }}
    >
      <Checkbox
        checked={selected}
        disabled={busy}
        onChange={() => onToggleSelect(lorebook.id)}
        onClick={(event) => event.stopPropagation()}
        aria-label={rowAriaLabel}
        className="shrink-0"
      />

      <div className="flex min-w-0 flex-1 items-start gap-1">
        <div className="mt-0.5 flex shrink-0 items-center">
          <LorebookBindingIndicator lorebook={lorebook} t={t} />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="break-words text-[calc(var(--ui-fs)-1px)] font-medium leading-snug text-t1">
            {lorebook.name}
          </span>
          <span
            className={cn(
              "break-words font-ui text-[calc(var(--ui-fs)-3px)] leading-snug",
              isUnboundEntity ? "text-warning" : "text-t3",
            )}
          >
            {bindingLabel}
          </span>
        </div>
      </div>

      <div className="shrink-0" onClick={(event) => event.stopPropagation()}>
        <Toggle
          checked={lorebook.enabled}
          disabled={busy}
          onChange={(enabled) => onToggleEnabled(lorebook.id, enabled)}
          aria-label={t("bulk_lorebook_toggle_aria", { name: lorebook.name })}
        />
      </div>
    </div>
  );
}

interface LorebookBulkBarProps {
  bulk: LorebookBulkActions;
  isMobile: boolean;
  t: TFunc;
}

/** Shared bulk selection bar configured for lorebooks (Enable / Disable / Delete, no role control). */
export function LorebookBulkBar({ bulk, isMobile, t }: LorebookBulkBarProps) {
  const { selection, busy } = bulk;
  if (!selection.active) return null;
  const actionDisabled = busy || selection.selectedCount === 0;
  const actionBtnCls = cn(
    "inline-flex min-h-10 flex-1 items-center justify-center rounded-md border-0 bg-transparent px-2 py-1 font-ui text-[calc(var(--ui-fs)-3px)] leading-[1.3] transition-colors sm:min-h-[30px] @[50em]/selection-bar:flex-none @[50em]/selection-bar:whitespace-nowrap",
    actionDisabled
      ? "cursor-not-allowed text-t3"
      : "cursor-pointer text-t2 hover:bg-s3 hover:text-t1",
  );

  return (
    <BulkSelectionBar
      ariaLabel={t("lorebooks_card_title")}
      selectedCount={selection.selectedCount}
      totalCount={selection.totalCount}
      allSelected={selection.allSelected}
      isMixed={selection.isMixed}
      onToggleAll={selection.toggleAll}
      onClear={selection.clear}
      onDelete={bulk.openDeleteConfirm}
      onExit={bulk.exitSelection}
      compactLabel={isMobile}
      busy={busy}
      rowClassName={isMobile ? "pl-[25px] pr-3" : "pl-[37px] pr-6"}
      actions={
        <>
          <button
            type="button"
            disabled={actionDisabled}
            onClick={bulk.handleEnableSelected}
            className={actionBtnCls}
          >
            {t("bulk_action_enable")}
          </button>
          <button
            type="button"
            disabled={actionDisabled}
            onClick={bulk.handleDisableSelected}
            className={actionBtnCls}
          >
            {t("bulk_action_disable")}
          </button>
        </>
      }
    />
  );
}

interface LorebookBulkDeleteModalProps {
  bulk: LorebookBulkActions;
  t: TFunc;
}

/** Confirmation dialog for deleting the frozen lorebook selection. */
export function LorebookBulkDeleteModal({ bulk, t }: LorebookBulkDeleteModalProps) {
  const pending = bulk.selection.pendingConfirm;
  if (pending === null) return null;
  const preview = bulk.pendingDeletePreview;

  return (
    <BulkDeleteConfirmModal
      title={t("bulk_confirm_delete_lorebooks_title", { n: pending.count })}
      scopeLabel={t("sidebar_build_lore")}
      count={pending.count}
      consequence={t("bulk_confirm_delete_lorebooks_consequence")}
      confirmDisabled={bulk.busy}
      onConfirm={bulk.confirmDelete}
      onCancel={bulk.cancelDeleteConfirm}
      details={
        preview && preview.items.length > 0 ? (
          <ul className="flex flex-col gap-0.5 text-[calc(var(--ui-fs)-2px)] text-t2">
            {preview.items.map((item) => (
              <li key={item.id} className="break-words">
                {item.label}
              </li>
            ))}
            {preview.extraCount > 0 && (
              <li className="text-t3">
                {t("bulk_confirm_more_items", { n: preview.extraCount })}
              </li>
            )}
          </ul>
        ) : undefined
      }
    />
  );
}
