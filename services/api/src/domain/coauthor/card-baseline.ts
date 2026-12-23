/**
 * Co-Author card baseline — the field-by-field Apply rule for the character
 * card (owner decision 2026-12-23, the same rule the lore draft follows in
 * `packages/db/src/stores/coauthor-lore-apply.ts` / AD-037).
 *
 * What the proposal was written against is the card the co-author's turn
 * started from — the WORKING DOCUMENT (`buildCoauthorWorkingDocument` overlays
 * the editor's fields onto the saved profile; every profile tool composes on
 * that one document, and the greeting tools compose on its `character` part)
 * when the editor's buffer is clean or absent, the SAVED card when the buffer
 * is dirty: a request is allowed while the buffer is unsaved, and the user's
 * unsaved edits are part of what Apply is asked to write, never a change
 * behind its back (the supervisor's reading of where the baseline comes from;
 * the rule itself is the owner's decision of 2026-12-23). This module digests
 * that card's fields once per turn; the digests ride every proposal-carrying
 * tool result, come back in the Apply request's `cardBaseline`, and
 * {@link decideCoauthorCardDraft} then decides per field: a field the proposal
 * changed is written, a field it left alone keeps its current value (so a
 * backup merge's or an import's changes survive by themselves), and ONE AND
 * THE SAME field changed on both sides refuses the whole Apply. A request
 * WITHOUT the baseline is written exactly as before this decision (a proposal
 * from a build that predates it).
 *
 * The digest and the projection live under `services/api/src` on purpose:
 * `digest` uses a node builtin (`node:crypto`), and the web application must
 * never pull it into a browser bundle. The wire shape it fills
 * (`coauthorCardBaselineSchema`) lives in api-contracts.
 */
import { createHash } from "node:crypto";
import {
  parseProfileMd,
  profileFromCharacter,
  serializeProfileMd,
  toVtfContent,
  type Character,
  type VtfProfile,
} from "@vibe-tavern/db";
import { readTrackerTemplate, type TrackerTemplate } from "@vibe-tavern/domain";
import type { CoauthorCardBaseline, CoauthorCardDraftConflict } from "@vibe-tavern/api-contracts";
import { mapCoauthorProfileToCharacterFields } from "../chat/coauthor-working-document.js";

// fork #1 of packages/db/src/file-store.ts canonicalJsonString (sorted-keys
// canonical JSON) — without the file-hash trailing newline. The canonical form
// here is FROZEN: baseline digests are persisted with the proposal and compared
// on a later Apply, so a change to the form would false-conflict every open
// proposal. Keys sort at every depth; arrays keep their order.
function canonicalize(value: unknown): unknown {
  if (value === undefined) return null;
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) sorted[key] = canonicalize(source[key]);
    return sorted;
  }
  return value;
}

/** SHA-256, as hex, over the canonical JSON form of the value: object keys
 * sorted at every depth, arrays in order. Canonical because a template read
 * from the database and the same template parsed from a request may carry
 * their keys in different orders — key order must never decide a conflict. */
export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonicalize(value))).digest("hex");
}

/**
 * The ONE projection of a profile into the card fields a proposal carries —
 * DERIVED from `mapCoauthorProfileToCharacterFields`: call it and read its
 * answer, then lift the profile-authored extension keys (creator /
 * character_version today) out of its `extensions` into top-level entries.
 * Never a second hand-written list of field names and never a second copy of
 * the creator/version rule: a field the mapping gains later flows through by
 * itself. `name` joins beside the mapping, trimmed as the Apply trims it.
 */
function projectCoauthorProfileFields(profile: VtfProfile): Record<string, unknown> {
  const mapped = mapCoauthorProfileToCharacterFields(profile, {});
  const { extensions, ...directFields } = mapped;
  return {
    name: profile.name.trim(),
    ...directFields,
    ...extensions,
  };
}

/** The extension keys the mapping itself authors — DERIVED once from the
 * mapping over a probe profile whose creator/version are non-null (the
 * mapping only adds a key when the profile has one), so a key the mapping
 * starts authoring joins this set by itself. */
const PROFILE_AUTHORED_EXTENSION_KEYS: readonly string[] = Object.keys(
  mapCoauthorProfileToCharacterFields(
    {
      name: "probe", tags: [], creator: "probe", characterVersion: "probe", creatorNotes: null,
      mesExampleMode: "always", mesExampleDepth: 4, description: "", scenario: null, mesExample: null,
    },
    {},
  ).extensions,
);

/**
 * The live card's projected fields, worded EXACTLY as the turn start worded
 * the proposal's card: the same composition `CharacterStore.getProfileMdText`
 * uses (the ONE card→profile derivation), then serialize→parse round-tripped
 * like the working document was — so an unchanged card digests identically to
 * its baseline (an empty section parses back null, never "", and the codec's
 * own normalizations apply to both sides alike). Never a hand-read of the
 * row's fields: that would word null/"" differently than the codec does and
 * invent conflicts.
 *
 * Exported for the editor-path agreement pin
 * (`services/api/test/coauthor-tools-card-baseline.test.ts`), which asserts
 * the editor-worded baseline's digest map against this projection field by
 * field — the same export-for-guard-test pattern as the lore's
 * `readLorebookLive` (`packages/db/src/stores/coauthor-lore-apply.ts`).
 */
export function liveProfileFieldsOf(card: Character): Record<string, unknown> {
  const profileMd = serializeProfileMd({ profile: profileFromCharacter(toVtfContent(card)) });
  return projectCoauthorProfileFields(parseProfileMd(profileMd).profile);
}

/**
 * The baseline of one co-author turn: the projected profile fields' digests,
 * one digest per greeting of `[firstMessage, ...alternateGreetings]` (slot 0
 * is the first message), and the digest of the normalized tracker template or
 * `null` when the card had none.
 */
export function buildCoauthorCardBaseline(input: {
  profileMd: string;
  firstMessage: string | null;
  alternateGreetings: readonly string[];
  trackerTemplate: TrackerTemplate | null;
}): CoauthorCardBaseline {
  return {
    profile: Object.fromEntries(
      Object.entries(projectCoauthorProfileFields(parseProfileMd(input.profileMd).profile))
        .map(([field, value]) => [field, digest(value)]),
    ),
    greetings: [input.firstMessage ?? "", ...input.alternateGreetings].map((slot) => digest(slot)),
    trackerTemplate: input.trackerTemplate === null ? null : digest(input.trackerTemplate),
  };
}

/** One slot of the request's greeting list: slot 0 is `firstMessage`, slot 1+
 * an alternate greeting. `undefined` = the request does not carry the slot. */
type DraftGreetingSlots = {
  firstMessage: string | undefined;
  alternateGreetings: string[] | undefined;
};

function draftGreetingSlotAt(slots: DraftGreetingSlots, slot: number): string | undefined {
  if (slot === 0) return slots.firstMessage;
  const alts = slots.alternateGreetings;
  return alts !== undefined && slot - 1 < alts.length ? alts[slot - 1]! : undefined;
}

/**
 * The four readings of the field-by-field rule (owner decision 2026-12-23),
 * in the rule's own order:
 * - `draft` equals `base` — NOT written: the proposal left the field as the
 *   co-author saw it (or the user deselected its hunks); the live value stays.
 * - `live` equals `base` — WRITTEN with the draft's value.
 * - `live` equals `draft` — not written; there is nothing to change.
 * - otherwise the field is a CONFLICT.
 * Digests compare canonical JSON, so key order never decides.
 */
function decideField(draftDigest: string, baseDigest: string, liveValue: unknown): "skip" | "write" | "conflict" {
  if (draftDigest === baseDigest) return "skip";
  if (digest(liveValue) === baseDigest) return "write";
  if (digest(liveValue) === draftDigest) return "skip";
  return "conflict";
}

/** The decision's answer: which fields to write, and what conflicts. */
export interface CoauthorCardDraftDecision {
  /**
   * Every field changed on BOTH sides. `field` is the card field's name as
   * the projection words it (`description` is the PERSONALITY section,
   * `mesExample` the EXAMPLES section; the profile-authored extension keys
   * carry their extension names, `creator` / `character_version`); a greeting
   * conflict names `firstMessage`, or `alternateGreetings` with the tools'
   * own 1-based index.
   */
  conflicts: CoauthorCardDraftConflict[];
  /**
   * The profile fields decided "written", keyed as the projection words them —
   * the mapping's own card fields (name trimmed beside it; creator /
   * character_version ride `extensionWrites` under their extension keys).
   * Apply assigns them over the update input verbatim, so a field the mapping
   * gains later flows through by itself.
   */
  profileWrites: Record<string, unknown>;
  /**
   * The mapping's authored extension keys decided "written" (creator /
   * character_version today). Apply merges them over the LIVE extensions —
   * the other keys survive, exactly as the whole-write mapping merges today.
   * A profile without a value for a key never writes it (the mapping's own
   * rule: omitting preserves the current value).
   */
  extensionWrites: Record<string, unknown>;
  /**
   * The decided greeting list `[firstMessage, ...alternateGreetings]` — set
   * only when it differs from the live one. The live side's additions keep
   * their places, the draft's additions follow them, and an addition the live
   * side already has (equal digests) is not added twice.
   */
  greetingsWrite: string[] | undefined;
  /** The normalized template decided "written"; undefined = not written. */
  trackerTemplateWrite: TrackerTemplate | undefined;
}

/**
 * Decide a card proposal against its baseline and the live card.
 *
 * A draft field the baseline does not word is written as before this decision
 * (no baseline, no decision). A baseline field the request does not carry is
 * not written. An empty proposed `name` is never decided either way — Apply
 * restores it from the card and reports the correction (R3).
 */
export function decideCoauthorCardDraft(input: {
  baseline: CoauthorCardBaseline;
  /** The request's parsed profile — present only when the request carries `profileMd`. */
  draftProfile: VtfProfile | undefined;
  draftFirstMessage: string | undefined;
  draftAlternateGreetings: string[] | undefined;
  /** The request's normalized tracker template — present only when the request carries one. */
  draftTrackerTemplate: TrackerTemplate | undefined;
  /** The saved card row. */
  liveCard: Character;
}): CoauthorCardDraftDecision {
  const conflicts: CoauthorCardDraftConflict[] = [];
  const profileWrites: Record<string, unknown> = {};
  const extensionWrites: Record<string, unknown> = {};

  // Profile fields: the draft side is worded by the same projection that built
  // the baseline; the live side through the codec, like-for-like.
  const liveFields = liveProfileFieldsOf(input.liveCard);
  if (input.draftProfile !== undefined) {
    const draftFields = projectCoauthorProfileFields(input.draftProfile);
    for (const [field, draftValue] of Object.entries(draftFields)) {
      // R3: an empty proposed name is restored from the card and reported —
      // never written, so no decision words it either.
      if (field === "name" && typeof draftValue === "string" && draftValue.length === 0) continue;
      const base = input.baseline.profile[field];
      if (base === undefined) {
        // A draft field the baseline does not word: written as before this
        // decision (no baseline, no decision).
        assignProfileWrite(field, draftValue, profileWrites, extensionWrites);
        continue;
      }
      const verdict = decideField(digest(draftValue), base, liveFields[field]);
      if (verdict === "write") assignProfileWrite(field, draftValue, profileWrites, extensionWrites);
      else if (verdict === "conflict") conflicts.push({ field });
    }
  }

  // Greetings, per slot: the four readings on the slot's text; slot 0 is the
  // first message. A slot at or beyond the baseline's length is an ADDITION.
  const liveGreetings = [input.liveCard.firstMessage ?? "", ...input.liveCard.alternateGreetings];
  const draftSlots: DraftGreetingSlots = {
    firstMessage: input.draftFirstMessage,
    alternateGreetings: input.draftAlternateGreetings,
  };
  let greetingsWrite: string[] | undefined;
  if (draftSlots.firstMessage !== undefined || draftSlots.alternateGreetings !== undefined) {
    const baseLength = input.baseline.greetings.length;
    const decided: string[] = [];
    for (let slot = 0; slot < baseLength; slot++) {
      const liveSlot = liveGreetings[slot];
      const draftSlot = draftGreetingSlotAt(draftSlots, slot);
      if (draftSlot === undefined) {
        // A baseline slot the request does not carry is not written: the live
        // slot keeps its value — and a slot the live list no longer has does
        // not reappear (a kept slot never resurrects as an empty string).
        if (liveSlot !== undefined) decided.push(liveSlot);
        continue;
      }
      // A slot the live list lost reads as "" for the four readings — the
      // digest side of a deletion.
      const verdict = decideField(digest(draftSlot), input.baseline.greetings[slot]!, liveSlot ?? "");
      if (verdict === "write") decided.push(draftSlot);
      else if (verdict === "conflict") {
        conflicts.push(slot === 0 ? { field: "firstMessage" } : { field: "alternateGreetings", index: slot });
        if (liveSlot !== undefined) decided.push(liveSlot);
      } else if (liveSlot !== undefined) decided.push(liveSlot);
    }
    // Additions: the live side's keep their places; the draft's follow them,
    // minus an addition the live side already has (equal digests are not
    // added twice — this is what makes a re-Apply idempotent).
    const liveAdditions = liveGreetings.slice(baseLength);
    const liveAdditionDigests = new Set(liveAdditions.map((slot) => digest(slot)));
    const draftAdditions: string[] = [];
    for (let slot = baseLength; ; slot++) {
      const draftSlot = draftGreetingSlotAt(draftSlots, slot);
      if (draftSlot === undefined) break;
      if (!liveAdditionDigests.has(digest(draftSlot))) draftAdditions.push(draftSlot);
    }
    decided.push(...liveAdditions, ...draftAdditions);
    // The greetings are set only when the decided list differs from the live one.
    const changed = decided.length !== liveGreetings.length
      || decided.some((slot, i) => slot !== liveGreetings[i]);
    if (changed) greetingsWrite = decided;
  }

  // The tracker template: the same four readings, `null` (the card had none)
  // as a first-class digest on every side.
  let trackerTemplateWrite: TrackerTemplate | undefined;
  if (input.draftTrackerTemplate !== undefined) {
    const liveTemplate = readTrackerTemplate(input.liveCard.extensions ?? {});
    const draftDigest = digest(input.draftTrackerTemplate);
    const liveDigest = liveTemplate === null ? null : digest(liveTemplate);
    const base = input.baseline.trackerTemplate;
    if (draftDigest === base) {
      // Not written: the proposal left the template as the co-author saw it.
    } else if (liveDigest === base) {
      trackerTemplateWrite = input.draftTrackerTemplate;
    } else if (liveDigest !== draftDigest) {
      conflicts.push({ field: "trackerTemplate" });
    }
  }

  return { conflicts, profileWrites, extensionWrites, greetingsWrite, trackerTemplateWrite };
}

/** Route one decided write: `name` beside the mapping, an authored extension
 * key into the extension merge, everything else a direct mapping field. A
 * null-valued authored key is never written — the mapping omits it, and
 * omitting preserves the current value. */
function assignProfileWrite(
  field: string,
  value: unknown,
  profileWrites: Record<string, unknown>,
  extensionWrites: Record<string, unknown>,
): void {
  if (field === "name") {
    if (typeof value === "string" && value.length > 0) profileWrites.name = value;
    return;
  }
  if (PROFILE_AUTHORED_EXTENSION_KEYS.includes(field)) {
    if (value !== null && value !== undefined) extensionWrites[field] = value;
    return;
  }
  profileWrites[field] = value;
}
