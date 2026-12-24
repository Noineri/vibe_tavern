/**
 * The refused lore Apply's list builder (owner decision 2026-12-23 — the
 * refusal names the entry and the field, and a refusal always tells what to
 * do next, in the user's language). Pure and DOM-free: takes the server's
 * conflict items and THE lore review's labels object — the same object the
 * review renders from (`CoauthorCharacterForm`'s one `loreLabels` const,
 * never a second list of labels) — and returns the "; "-joined list the
 * refusal sentence renders as `{list}`.
 *
 * forks: 1 — apps/web/src/lib/coauthor-card-conflict.ts (the card proposal's
 * refusal; a bare field word per item, no entry title, an indexed alternate
 * greeting).
 *
 * One item per conflict: the entry's title (its id when the title is empty)
 * or the lorebook's name in «quotes» (the house quoting for names —
 * `lore_overflow_toast`), a colon, the field's label as the review words it —
 * a setting through the review's setting labels, `keys` and `secondaryKeys`
 * through the review's own labels for them, an entry's `title` and `content`
 * and a lorebook's `name` and `description` through the review's four
 * refusal-read words (owner decision 2026-12-23 — a refusal names its cause
 * in the user's language, never as a raw field name inside a Russian
 * sentence), any other field by its name (the review words no label for it —
 * the same
 * raw-name fallback the review's `ChangedSettings` renders,
 * `settingLabels[field] ?? field`). The lorebook with an empty name falls
 * back to the review's own unnamed-book word (`lb.name || labels.lorebook`).
 *
 * Pinned by `coauthor-lore-conflict.test.ts` beside it, one case per shape.
 */
import type { CoauthorLoreConflictItem } from "../api/coauthor-lore-conflict.js";

/** The labels slice the refusal words fields with — structural, so the
 *  review's full labels object (the one source) is assignable unchanged. */
export interface CoauthorLoreConflictLabels {
  keys: string;
  secondaryKeys: string;
  /** The review's fallback word for an unnamed lorebook. */
  lorebook: string;
  /** The review's word for an entry's `title` (`lore_entry_title`) — the
   *  refusal names the field with it, never by its raw name. */
  entryTitle: string;
  /** The review's word for an entry's `content` (`lore_entry_content`). */
  entryContent: string;
  /** The review's word for a lorebook's `name` (`…review.lorebook_name`). */
  lorebookName: string;
  /** The review's word for a lorebook's `description`
   *  (`…review.lorebook_description`). */
  lorebookDescription: string;
  lorebookSettingLabels: Record<string, string>;
  entrySettingLabels: Record<string, string>;
}

/** The one field label the refusal names: the review's setting label, its
 *  own `keys`/`secondaryKeys` words, its word for an entry's
 *  `title`/`content` or a lorebook's `name`/`description`, or — for a field
 *  the review words no label for — the raw field name. */
function conflictFieldLabel(field: string, labels: CoauthorLoreConflictLabels): string {
  const setting = labels.entrySettingLabels[field] ?? labels.lorebookSettingLabels[field];
  if (setting !== undefined) return setting;
  if (field === "keys") return labels.keys;
  if (field === "secondaryKeys") return labels.secondaryKeys;
  if (field === "title") return labels.entryTitle;
  if (field === "content") return labels.entryContent;
  if (field === "name") return labels.lorebookName;
  if (field === "description") return labels.lorebookDescription;
  return field;
}

/** The "; "-joined conflict list for the refusal sentence. */
export function coauthorLoreConflictList(
  conflicts: readonly CoauthorLoreConflictItem[],
  labels: CoauthorLoreConflictLabels,
): string {
  return conflicts
    .map((item) => {
      const name = item.kind === "lorebook"
        ? `«${item.title || labels.lorebook}»`
        : item.title || item.id;
      return `${name}: ${conflictFieldLabel(item.field, labels)}`;
    })
    .join("; ");
}
