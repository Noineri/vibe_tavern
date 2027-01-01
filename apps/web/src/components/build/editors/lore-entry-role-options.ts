import { LORE_ENTRY_ROLE, type LoreEntryRole } from "@vibe-tavern/domain";
import type { TFunc } from "../../../i18n/locale-helpers.js";
import type Resources from "../../../i18n/resources.js";

type TranslationKey = keyof Resources["en"];

/**
 * Shared option source for the three lore entry prompt roles (`system`, `user`,
 * `assistant`), derived from `LORE_ENTRY_ROLE`. Consumed by `LoreEntryEditor`,
 * `LoreEntryList` (selection-mode role readout), and `LoreEntryBulkRoleBar` so
 * single-entry and bulk role editing never drift.
 */
export const LORE_ENTRY_ROLE_LABEL_KEYS = {
  [LORE_ENTRY_ROLE.system]: "lore_role_system",
  [LORE_ENTRY_ROLE.user]: "lore_role_user",
  [LORE_ENTRY_ROLE.assistant]: "lore_role_assistant",
} as const satisfies Record<LoreEntryRole, TranslationKey>;

export const LORE_ENTRY_ROLE_ORDER: readonly LoreEntryRole[] = [
  LORE_ENTRY_ROLE.system,
  LORE_ENTRY_ROLE.user,
  LORE_ENTRY_ROLE.assistant,
];

export function isLoreEntryRole(value: string): value is LoreEntryRole {
  return (
    value === LORE_ENTRY_ROLE.system ||
    value === LORE_ENTRY_ROLE.user ||
    value === LORE_ENTRY_ROLE.assistant
  );
}

export function getLoreEntryRoleOptions(
  t: TFunc,
): Array<{ value: LoreEntryRole; label: string }> {
  return LORE_ENTRY_ROLE_ORDER.map((role) => ({
    value: role,
    label: t(LORE_ENTRY_ROLE_LABEL_KEYS[role]),
  }));
}

export function getLoreEntryRoleLabel(role: string, t: TFunc): string {
  return isLoreEntryRole(role) ? t(LORE_ENTRY_ROLE_LABEL_KEYS[role]) : role;
}
