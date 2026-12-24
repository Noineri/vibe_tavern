// fork #1 of apps/web/src/lib/coauthor-lore-conflict.ts — the refused card
// proposal's list builder (owner decision 2026-12-23, the same refusal shape
// as the lore draft's). Named deviations from the source: a card conflict
// item is a bare `{ field }` / `{ field, index }` (no entry title, no «quotes»
// — the field word IS the item), and an indexed conflict renders the
// alternate greeting's word with its 1-based index after it. The labels live
// in ONE object built from `t` here, the way the lore builder takes the
// review's `loreLabels`; a field the object does not word falls to its raw
// name (the same fallback). Pinned by `coauthor-card-conflict.test.ts`.
//
// The sentence composer (`coauthorCardConflictMessage`) also lives here so
// the form's catch reads the sentence from ONE place and `CoauthorCharacterForm`
// stays under its size cap.
import type { CoauthorCardDraftConflict } from "@vibe-tavern/api-contracts";
import type { TFunc } from "../i18n/context.js";

/** The labels slice the card refusal words fields with — structural, so the
 *  object built by {@link coauthorCardConflictLabels} (and any superset of it)
 *  is assignable unchanged. */
export interface CoauthorCardConflictLabels {
  /** The card field's word, keyed as the server's projection words the fields
   *  (`description` is the PERSONALITY section, `mesExample` the EXAMPLES
   *  section; the profile-authored extension keys carry their extension
   *  names, `creator` / `character_version`). */
  fieldLabels: Record<string, string>;
  /** The alternate greeting's word (`coauthor_tool_op_greeting_alt`) — an
   *  indexed conflict renders it with the index after it. */
  greetingAlt: string;
}

/** The ONE labels object for the card refusal, read from the interface's own
 *  i18n keys — never a second copy of a word the interface already has. */
export function coauthorCardConflictLabels(t: TFunc): CoauthorCardConflictLabels {
  return {
    greetingAlt: t("coauthor_tool_op_greeting_alt"),
    fieldLabels: {
      description: t("coauthor.review.field_personality"),
      creator: t("coauthor.review.field_creator"),
      character_version: t("coauthor.review.field_character_version"),
      mesExampleMode: t("coauthor.review.field_examples_mode"),
      mesExampleDepth: t("coauthor.review.field_examples_depth"),
      name: t("char_name_label"),
      scenario: t("scenario"),
      mesExample: t("char_mes_example_label"),
      firstMessage: t("first_message_label"),
      tags: t("char_tags_label"),
      creatorNotes: t("creator_notes_label"),
      trackerTemplate: t("coauthor_tool_tracker_template"),
    },
  };
}

/** The "; "-joined conflict list for the card refusal sentence: one item per
 *  conflict — the field's word; an alternate greeting's word with its index
 *  after it ("Alternate greeting 2"); a field the labels do not word by its
 *  raw name (the lore builder's fallback). */
export function coauthorCardConflictList(
  conflicts: readonly CoauthorCardDraftConflict[],
  labels: CoauthorCardConflictLabels,
): string {
  return conflicts
    .map((item) => {
      if (item.field === "alternateGreetings" && typeof item.index === "number") {
        return `${labels.greetingAlt} ${item.index}`;
      }
      return labels.fieldLabels[item.field] ?? item.field;
    })
    .join("; ");
}

/** The refusal sentence with the list — what the form's catch toasts. */
export function coauthorCardConflictMessage(
  conflicts: readonly CoauthorCardDraftConflict[],
  t: TFunc,
): string {
  return t("coauthor.review.apply_card_conflict", {
    list: coauthorCardConflictList(conflicts, coauthorCardConflictLabels(t)),
  });
}
