/**
 * The card-conflict refusal's list builder (owner decision 2026-12-23) — one
 * case per shape: a section field the labels word, the first message, an
 * alternate greeting with its 1-based index, the tracker template, each of
 * the five new field words, a field the labels do not word (its raw name —
 * the lore builder's fallback), and the "; " join. Also pins the labels
 * object's own key per field and the sentence composer's `{list}` fill.
 * Pure — no doubles, no DOM (the `t` here is a stub over the label table).
 */

import { describe, expect, it } from "bun:test";
import type { CoauthorCardDraftConflict } from "@vibe-tavern/api-contracts";
import {
  coauthorCardConflictLabels,
  coauthorCardConflictList,
  coauthorCardConflictMessage,
  type CoauthorCardConflictLabels,
} from "./coauthor-card-conflict.js";

/** A deterministic `t` over the same keys the real labels builder reads —
 *  the stub's word for each key doubles as the assertion's expected word. */
const WORDS: Record<string, string> = {
  "coauthor.review.field_personality": "Personality",
  "coauthor.review.field_creator": "Creator",
  "coauthor.review.field_character_version": "Character version",
  "coauthor.review.field_examples_mode": "Example messages mode",
  "coauthor.review.field_examples_depth": "Example messages depth",
  "char_name_label": "Name",
  "scenario": "Scenario",
  "char_mes_example_label": "Example Messages",
  "first_message_label": "First Message",
  "coauthor_tool_op_greeting_alt": "Alternate greeting",
  "char_tags_label": "Tags",
  "creator_notes_label": "Creator Notes",
  "coauthor_tool_tracker_template": "Tracker template",
  "coauthor.review.apply_card_conflict": "Changed: {list}",
};

const stubT = (key: keyof typeof WORDS, opts?: Record<string, unknown>): string => {
  const template = WORDS[key] ?? key;
  return opts === undefined
    ? template
    : template.replace(/\{(\w+)\}/g, (name) => String(opts[name.slice(1, -1)] ?? name));
};

const LABELS: CoauthorCardConflictLabels = coauthorCardConflictLabels(stubT);

describe("coauthorCardConflictList", () => {
  it("a section field the labels word: the field's word", () => {
    expect(coauthorCardConflictList([{ field: "description" }], LABELS)).toBe("Personality");
    expect(coauthorCardConflictList([{ field: "scenario" }], LABELS)).toBe("Scenario");
    expect(coauthorCardConflictList([{ field: "mesExample" }], LABELS)).toBe("Example Messages");
  });

  it("each of the five new field words", () => {
    expect(coauthorCardConflictList([{ field: "description" }], LABELS)).toBe("Personality");
    expect(coauthorCardConflictList([{ field: "creator" }], LABELS)).toBe("Creator");
    expect(coauthorCardConflictList([{ field: "character_version" }], LABELS)).toBe("Character version");
    expect(coauthorCardConflictList([{ field: "mesExampleMode" }], LABELS)).toBe("Example messages mode");
    expect(coauthorCardConflictList([{ field: "mesExampleDepth" }], LABELS)).toBe("Example messages depth");
  });

  it("the first message: its own word, no index", () => {
    expect(coauthorCardConflictList([{ field: "firstMessage" }], LABELS)).toBe("First Message");
  });

  it("an alternate greeting: its word with the 1-based index after it", () => {
    expect(coauthorCardConflictList([{ field: "alternateGreetings", index: 1 }], LABELS)).toBe("Alternate greeting 1");
    expect(coauthorCardConflictList([{ field: "alternateGreetings", index: 2 }], LABELS)).toBe("Alternate greeting 2");
  });

  it("the tracker template: its word", () => {
    expect(coauthorCardConflictList([{ field: "trackerTemplate" }], LABELS)).toBe("Tracker template");
  });

  it("the remaining card fields: name, tags, creator notes", () => {
    expect(coauthorCardConflictList([{ field: "name" }], LABELS)).toBe("Name");
    expect(coauthorCardConflictList([{ field: "tags" }], LABELS)).toBe("Tags");
    expect(coauthorCardConflictList([{ field: "creatorNotes" }], LABELS)).toBe("Creator Notes");
  });

  it("a field the labels do not word: its raw name (the lore builder's fallback)", () => {
    expect(coauthorCardConflictList([{ field: "someFutureField" }], LABELS)).toBe("someFutureField");
  });

  it("an alternateGreetings item without an index falls to the raw-name rule", () => {
    // The indexed rendering is only for a well-formed `{ field, index }` pair.
    const item: CoauthorCardDraftConflict = { field: "alternateGreetings" };
    expect(coauthorCardConflictList([item], LABELS)).toBe("alternateGreetings");
  });

  it("several conflicts: joined by \"; \"", () => {
    const conflicts: CoauthorCardDraftConflict[] = [
      { field: "description" },
      { field: "firstMessage" },
      { field: "alternateGreetings", index: 2 },
    ];
    expect(coauthorCardConflictList(conflicts, LABELS)).toBe(
      "Personality; First Message; Alternate greeting 2",
    );
  });
});

describe("coauthorCardConflictMessage", () => {
  it("the refusal sentence with the list in {list}", () => {
    const conflicts: CoauthorCardDraftConflict[] = [{ field: "name" }, { field: "alternateGreetings", index: 3 }];
    expect(coauthorCardConflictMessage(conflicts, stubT)).toBe("Changed: Name; Alternate greeting 3");
  });
});
