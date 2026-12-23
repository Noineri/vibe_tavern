/**
 * The co-author card baseline (field-baseline Apply, owner decision
 * 2026-12-23) — the digest, the turn-start baseline build, and the per-field
 * decision. Pins the lore's rule carried over to the card: a field the
 * proposal changed is written, a field it left alone keeps its current value
 * (a merge's changes survive by themselves), and ONE AND THE SAME field
 * changed on both sides is a conflict — with the live card changed behind the
 * proposal's back in every decision case.
 */
import { describe, test, expect } from "bun:test";
import {
  parseProfileMd,
  profileFromCharacter,
  serializeProfileMd,
  toVtfContent,
  type Character,
  type VtfProfile,
} from "@vibe-tavern/db";
import { normalizeTrackerTemplate, readTrackerTemplate } from "@vibe-tavern/domain";
import type { TrackerTemplate } from "@vibe-tavern/domain";
import type { CoauthorCardBaseline } from "@vibe-tavern/api-contracts";
import { buildCoauthorCardBaseline, decideCoauthorCardDraft, digest } from "../src/domain/coauthor/card-baseline.js";

/** A full VtfProfile fixture — the codec's own field model. */
function vtfProfile(over: Partial<VtfProfile> = {}): VtfProfile {
  return {
    name: "Base Name",
    tags: ["base"],
    creator: null,
    characterVersion: null,
    creatorNotes: null,
    mesExampleMode: "depth",
    mesExampleDepth: 4,
    description: "Base personality.",
    scenario: "Base scene.",
    mesExample: null,
    ...over,
  };
}

function profileMdOf(profile: VtfProfile): string {
  return serializeProfileMd({ profile });
}

/** A full stored-card row fixture (the db store's own Character shape). */
function makeCharacter(over: Partial<Character> = {}): Character {
  return {
    id: "char_probe",
    slug: "probe",
    name: "Base Name",
    description: "Base personality.",
    personalitySummary: null,
    defaultScenario: "Base scene.",
    firstMessage: "Base opener.",
    mesExample: null,
    mesExampleMode: "depth",
    mesExampleDepth: 4,
    alternateGreetings: ["Alt one.", "Alt two."],
    postHistoryInstructions: null,
    creatorNotes: null,
    characterBook: null,
    depthPrompt: null,
    depthPromptDepth: null,
    depthPromptRole: null,
    extensions: {},
    systemPrompt: null,
    tags: ["base"],
    avatarAssetId: null,
    avatarFullAssetId: null,
    avatarCropJson: null,
    avatarExt: null,
    avatarFullExt: null,
    avatarSourceAssetId: null,
    includeGalleryInPrompt: false,
    includeAvatarInPrompt: false,
    avatarDescription: null,
    status: "active",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...over,
  };
}

/** The card's `profile.md` as the store writes it — the ONE card→profile
 * derivation (`CharacterStore.getProfileMdText`'s composition). */
function profileMdOfCard(card: Character): string {
  return serializeProfileMd({ profile: profileFromCharacter(toVtfContent(card)) });
}

/** The turn-start baseline of the no-editor working document: exactly the
 * composition the prompt builder runs (`getProfileMdText` → working document
 * → the card's greetings + its normalized template). */
function baseBaseline(card: Character): CoauthorCardBaseline {
  return buildCoauthorCardBaseline({
    profileMd: profileMdOfCard(card),
    firstMessage: card.firstMessage,
    alternateGreetings: card.alternateGreetings,
    trackerTemplate: readTrackerTemplate(card.extensions ?? {}),
  });
}

/** A goal-mode tracker template fixture (normalized, as the tool echoes it). */
function goalTemplate(description: string): TrackerTemplate {
  const template = normalizeTrackerTemplate({
    version: 1,
    objective: {
      enabled: true,
      state: { mode: "goals", objectiveDescription: description, shortTermGoals: [], autoCheckFrequency: 5, contextWindow: 10, injectionDepth: 2, generatePrompt: "g", checkPrompt: "c", injectPrompt: "i" },
    },
  });
  if (template === null) throw new Error("fixture template failed to normalize");
  return template;
}

describe("digest", () => {
  test("object keys sort at every depth — key order never decides a conflict", () => {
    expect(digest({ b: 2, a: 1 })).toBe(digest({ a: 1, b: 2 }));
    expect(digest({ outer: { y: { k: 2 }, x: 1 } })).toBe(digest({ outer: { x: 1, y: { k: 2 } } }));
  });

  test("arrays keep their order — the same items in different orders differ", () => {
    expect(digest([1, 2, 3])).not.toBe(digest([3, 2, 1]));
    expect(digest({ list: ["a", "b"] })).not.toBe(digest({ list: ["b", "a"] }));
  });
});

describe("buildCoauthorCardBaseline", () => {
  test("the profile digests are the digests of the working document's own fields, keyed by the projection", () => {
    const profile = vtfProfile({ creator: "author_x", characterVersion: "2.0", name: "Padded" });
    const baseline = buildCoauthorCardBaseline({
      profileMd: profileMdOf(profile),
      firstMessage: "The opener.",
      alternateGreetings: ["Alt one."],
      trackerTemplate: null,
    });
    const parsed = parseProfileMd(profileMdOf(profile)).profile;
    // The projection's own key set: the mapping's card fields + the authored
    // extension keys + name beside it.
    expect(Object.keys(baseline.profile).sort()).toEqual(
      ["character_version", "creator", "creatorNotes", "description", "mesExample", "mesExampleDepth", "mesExampleMode", "name", "scenario", "tags"].sort(),
    );
    expect(baseline.profile["description"]).toBe(digest(parsed.description));
    expect(baseline.profile["scenario"]).toBe(digest(parsed.scenario ?? ""));
    expect(baseline.profile["tags"]).toBe(digest(parsed.tags));
    expect(baseline.profile["creatorNotes"]).toBe(digest(parsed.creatorNotes));
    expect(baseline.profile["mesExample"]).toBe(digest(parsed.mesExample));
    expect(baseline.profile["mesExampleMode"]).toBe(digest(parsed.mesExampleMode));
    expect(baseline.profile["mesExampleDepth"]).toBe(digest(parsed.mesExampleDepth));
    // creator / character_version worded from the mapping's extensions answer.
    expect(baseline.profile["creator"]).toBe(digest("author_x"));
    expect(baseline.profile["character_version"]).toBe(digest("2.0"));
    // name beside the mapping, trimmed as the Apply trims it.
    expect(baseline.profile["name"]).toBe(digest(parsed.name.trim()));
  });

  test("the greeting digests are those of the given list; a card without a template gives null", () => {
    const baseline = buildCoauthorCardBaseline({
      profileMd: profileMdOf(vtfProfile()),
      firstMessage: "The opener.",
      alternateGreetings: ["Alt one.", "Alt two."],
      trackerTemplate: null,
    });
    expect(baseline.greetings).toEqual([digest("The opener."), digest("Alt one."), digest("Alt two.")]);
    expect(baseline.trackerTemplate).toBeNull();
  });

  test("a card with a template digests its normalized form — key order never decides", () => {
    const template = goalTemplate("Escape");
    const baseline = buildCoauthorCardBaseline({
      profileMd: profileMdOf(vtfProfile()),
      firstMessage: "The opener.",
      alternateGreetings: [],
      trackerTemplate: template,
    });
    expect(baseline.trackerTemplate).toBe(digest(template));
  });
});

describe("decideCoauthorCardDraft", () => {
  /** A decision over the no-editor working document: the baseline is built
   * from the card AS THE CO-AUTHOR SAW IT (`original`); `changed` is what a
   * merge altered behind the proposal's back and is applied to the copy the
   * decision reads as the live card. */
  function decide(input: {
    original: Character;
    changed?: Partial<Character>;
    proposed?: Partial<VtfProfile>;
    firstMessage?: string;
    alternateGreetings?: string[];
    trackerTemplate?: TrackerTemplate;
  }) {
    const liveCard = input.changed === undefined ? input.original : makeCharacter({ ...input.original, ...input.changed });
    return decideCoauthorCardDraft({
      baseline: baseBaseline(input.original),
      draftProfile: input.proposed !== undefined ? parseProfileMd(profileMdOf(vtfProfile(input.proposed))).profile : undefined,
      draftFirstMessage: input.firstMessage,
      draftAlternateGreetings: input.alternateGreetings,
      draftTrackerTemplate: input.trackerTemplate,
      liveCard,
    });
  }

  test("a field the proposal changed is written; a field the live card changed meanwhile is left alone", () => {
    // The proposal rewrote PERSONALITY only; a merge changed SCENARIO behind its back.
    const decision = decide({
      original: makeCharacter(),
      changed: { defaultScenario: "Changed scene." },
      proposed: { description: "Proposed personality." },
    });
    expect(decision.conflicts).toEqual([]);
    expect(decision.profileWrites["description"]).toBe("Proposed personality.");
    // scenario is not written: the proposal left it as the co-author saw it,
    // so the live (merged) value stays, whatever it is.
    expect(decision.profileWrites["scenario"]).toBeUndefined();
  });

  test("a field changed on BOTH sides is one conflict naming the projection's field", () => {
    // The merge rewrote PERSONALITY behind the proposal's back too.
    const decision = decide({
      original: makeCharacter(),
      changed: { description: "Merged personality." },
      proposed: { description: "Proposed personality." },
    });
    expect(decision.conflicts).toEqual([{ field: "description" }]);
    expect(decision.profileWrites["description"]).toBeUndefined();
  });

  test("a live value that already equals the draft's is not written", () => {
    const decision = decide({
      original: makeCharacter(),
      changed: { description: "Already the proposal's text." },
      proposed: { description: "Already the proposal's text." },
    });
    expect(decision.conflicts).toEqual([]);
    expect(decision.profileWrites["description"]).toBeUndefined();
  });

  test("a draft field equal to its base is not written, whatever the live value is (a deselected hunk keeps the live change)", () => {
    // The proposal's scenario is the turn-start value (the user deselected its
    // hunks); the card's scenario changed since.
    const decision = decide({
      original: makeCharacter(),
      changed: { defaultScenario: "Changed scene." },
      proposed: { description: "Proposed personality." },
    });
    expect(decision.conflicts).toEqual([]);
    expect(decision.profileWrites["description"]).toBe("Proposed personality.");
    expect(decision.profileWrites["scenario"]).toBeUndefined();
  });

  test("creator and character_version are written only when changed; the other extension keys are never touched", () => {
    const decision = decide({
      original: makeCharacter({ extensions: { creator: "old_author", character_version: "1.0", foreign_key: { keep: true } } }),
      proposed: { creator: "new_author", characterVersion: null },
    });
    expect(decision.conflicts).toEqual([]);
    // creator changed → written; character_version dropped by the proposal
    // (null) → never written, the mapping's own omission rule; the foreign key
    // is not the decision's business at all.
    expect(decision.extensionWrites).toEqual({ creator: "new_author" });
    expect(decision.profileWrites["character_version"]).toBeUndefined();
  });

  test("an extension field the proposal carries unchanged is not written", () => {
    const decision = decide({
      original: makeCharacter({ extensions: { creator: "same_author" } }),
      proposed: { creator: "same_author" },
    });
    expect(decision.conflicts).toEqual([]);
    expect(decision.extensionWrites).toEqual({});
  });

  test("an edited greeting slot is written when the live slot equals the base; an untouched slot keeps a live change", () => {
    // A merge rewrote the first alternate behind the proposal's back; the
    // proposal rewrote the first message and left the alternates alone.
    const decision = decide({
      original: makeCharacter(),
      changed: { alternateGreetings: ["Changed alt.", "Alt two."] },
      firstMessage: "New opener.",
      alternateGreetings: ["Alt one.", "Alt two."],
    });
    expect(decision.conflicts).toEqual([]);
    // Slot 0 written; slot 1 kept at its live (changed) value; slot 2 draft === base → kept.
    expect(decision.greetingsWrite).toEqual(["New opener.", "Changed alt.", "Alt two."]);
  });

  test("a greeting slot changed on both sides is a conflict with its field and 1-based index; slot 0 answers firstMessage", () => {
    const decision = decide({
      original: makeCharacter(),
      changed: { firstMessage: "Merged opener.", alternateGreetings: ["Changed alt."] },
      firstMessage: "New opener.",
      alternateGreetings: ["Rewritten alt."],
    });
    expect(decision.conflicts).toEqual([
      { field: "firstMessage" },
      { field: "alternateGreetings", index: 1 },
    ]);
  });

  test("a draft addition follows the live side's additions", () => {
    // The proposal adds one alternate; a merge added another one meanwhile —
    // the merge's addition keeps its place, the proposal's follows it.
    const decision = decide({
      original: makeCharacter(),
      changed: { alternateGreetings: ["Alt one.", "Alt two.", "Merged addition."] },
      alternateGreetings: ["Alt one.", "Alt two.", "Proposed addition."],
    });
    expect(decision.conflicts).toEqual([]);
    expect(decision.greetingsWrite).toEqual(["Base opener.", "Alt one.", "Alt two.", "Merged addition.", "Proposed addition."]);
  });

  test("an addition the live side already has is not added twice — the converged list writes nothing", () => {
    // The proposal adds one alternate; a merge already added the SAME text:
    // the decided list equals the live one, so nothing is written.
    const decision = decide({
      original: makeCharacter(),
      changed: { alternateGreetings: ["Alt one.", "Alt two.", "Merged addition.", "Proposed addition."] },
      alternateGreetings: ["Alt one.", "Alt two.", "Proposed addition."],
    });
    expect(decision.conflicts).toEqual([]);
    expect(decision.greetingsWrite).toBeUndefined();
  });

  test("an identical draft addition to a live one leaves the list unchanged (re-Apply idempotence)", () => {
    const decision = decide({
      original: makeCharacter(),
      changed: { alternateGreetings: ["Alt one.", "Alt two.", "Merged addition."] },
      alternateGreetings: ["Alt one.", "Alt two.", "Merged addition."],
    });
    expect(decision.conflicts).toEqual([]);
    expect(decision.greetingsWrite).toBeUndefined();
  });

  test("the tracker template: the same four readings, null as a base included", () => {
    const template = goalTemplate("Escape");
    const other = goalTemplate("Different");
    const templateCard = makeCharacter({ extensions: { vibe_tavern: { tracker_template: template } } });
    const otherCard = makeCharacter({ extensions: { vibe_tavern: { tracker_template: other } } });

    // draft === base → not written, even when the live template changed since.
    const untouched = decide({
      original: templateCard,
      changed: { extensions: { vibe_tavern: { tracker_template: other } } },
      trackerTemplate: template,
    });
    expect(untouched.trackerTemplateWrite).toBeUndefined();
    expect(untouched.conflicts).toEqual([]);

    // live === base, draft changed → written (a card without a template
    // included: null base, the draft adds the first template).
    expect(decide({ original: templateCard, trackerTemplate: other }).trackerTemplateWrite).toBe(other);
    expect(decide({ original: makeCharacter(), trackerTemplate: template }).trackerTemplateWrite).toBe(template);

    // live === draft → not written (nothing to change — the merge already
    // landed exactly the proposed template).
    expect(decide({
      original: makeCharacter(),
      changed: { extensions: { vibe_tavern: { tracker_template: template } } },
      trackerTemplate: template,
    }).trackerTemplateWrite).toBeUndefined();

    // none equal → conflict.
    const conflicted = decide({
      original: makeCharacter(),
      changed: { extensions: { vibe_tavern: { tracker_template: other } } },
      trackerTemplate: template,
    });
    expect(conflicted.conflicts).toEqual([{ field: "trackerTemplate" }]);
    expect(conflicted.trackerTemplateWrite).toBeUndefined();

    // null base sanity: the unchanged `templateCard` against its own baseline
    // is draft === base → not written (reading 1 outranks live === base).
    expect(decide({ original: templateCard, trackerTemplate: template }).trackerTemplateWrite).toBeUndefined();
    // ...while a DIFFERENT draft against the unchanged card is written (the
    // live template still equals the base — the proposal changed it).
    const rewritten = decide({ original: templateCard, trackerTemplate: other });
    expect(rewritten.conflicts).toEqual([]);
    expect(rewritten.trackerTemplateWrite).toBe(other);
  });

  test("a draft field the baseline does not word is written as before this decision", () => {
    const card = makeCharacter();
    const baseline = baseBaseline(card);
    // A baseline from a build whose projection worded fewer fields: the field
    // missing from the baseline is still written (no baseline, no decision).
    const narrowed: CoauthorCardBaseline = {
      profile: Object.fromEntries(Object.entries(baseline.profile).filter(([field]) => field !== "mesExampleMode")),
      greetings: baseline.greetings,
      trackerTemplate: baseline.trackerTemplate,
    };
    const decision = decideCoauthorCardDraft({
      baseline: narrowed,
      draftProfile: parseProfileMd(profileMdOf(vtfProfile({ mesExampleMode: "once" }))).profile,
      draftFirstMessage: undefined,
      draftAlternateGreetings: undefined,
      draftTrackerTemplate: undefined,
      liveCard: card,
    });
    expect(decision.conflicts).toEqual([]);
    expect(decision.profileWrites["mesExampleMode"]).toBe("once");
  });

  test("a request without profileMd words no profile field; the greetings alone decide", () => {
    const decision = decide({
      original: makeCharacter(),
      changed: { alternateGreetings: ["Alt one.", "Changed alt."] },
      alternateGreetings: ["Proposed alt.", "Alt two."],
    });
    expect(decision.conflicts).toEqual([]);
    // No profileMd → no profile writes at all (a baseline field the request
    // does not carry is not written); the edited slot is written (the live
    // slot equals the base), the slot the proposal left as the co-author saw
    // it keeps the live (changed) value.
    expect(decision.profileWrites).toEqual({});
    expect(decision.greetingsWrite).toEqual(["Base opener.", "Proposed alt.", "Changed alt."]);
  });
});
