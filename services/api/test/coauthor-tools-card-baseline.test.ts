/**
 * The card baseline rides the co-author tools' proposal results (field-baseline
 * Apply, owner decision 2026-12-23). Pins:
 *   - built WITH a baseline: every profile tool's result, every greeting
 *     tool's result and set_tracker_template's result carry the SAME object;
 *   - built without one: no result carries it (the pre-decision shape);
 *   - the digests are of the working document's own fields (the profile
 *     sections) and of the given greeting list;
 *   - the prompt builder attaches it ONCE per turn: the tools assembled by
 *     `assembleCoauthorPrompt` carry the baseline built from the working
 *     document and the turn's current tracker template;
 *   - the EVERYDAY editor path (the client attaches `coauthorEditorState` to
 *     every co-author request): a clean buffer equal to the saved card digests
 *     identically to the codec's wording of the live card — no false conflict,
 *     exactly the edited field written; a DIRTY buffer rides the SAVED card
 *     (the unsaved edit lands with the proposal, never a change behind its
 *     back); a clean but STALE buffer conflicts — the other window's save is
 *     protected.
 */
import { describe, test, expect } from "bun:test";
import { compileGreetingsInline, greetingsFromCharacter, parseProfileMd, profileFromCharacter, serializeProfileMd, toVtfContent, type Character } from "@vibe-tavern/db";
import { normalizeTrackerTemplate } from "@vibe-tavern/domain";
import { trackerTemplateSchema } from "@vibe-tavern/api-contracts";
import type { CoauthorCardBaseline, CoauthorEditorState, CoauthorToolOutput, CoauthorTrackerTemplateOutput } from "@vibe-tavern/api-contracts";
import { buildCoauthorTools } from "../src/domain/chat/coauthor-tools.js";
import { buildCoauthorCardBaseline, decideCoauthorCardDraft, digest, liveProfileFieldsOf } from "../src/domain/coauthor/card-baseline.js";
import { assembleCoauthorPrompt } from "../src/domain/chat/coauthor-prompt.js";
import type { ChatModeAssembleInput, ChatModeAssembleLoaders } from "../src/domain/chat/chat-mode-strategy.js";
import type { TrackerDelegateInput } from "../src/domain/coauthor/tracker/tracker-delegate.js";
import { executeTool, makeToolContext } from "./provider-boundary-test-builders.js";
import { makeCharacterRow } from "./copilot-test-builders.js";
import { makeChatRow, makeMessageRow } from "./insights-test-builders.js";
import { brandId } from "@vibe-tavern/domain";
import type { ChatId } from "@vibe-tavern/domain";
import type { PromptAssemblyService } from "../src/domain/prompt/prompt-assembly-service.js";
import { strictTestDouble } from "./strict-test-double.js";

const ctx = makeToolContext("t");

/** Minimal loaders over fixture rows — the same scaffold coauthor-prompt.test.ts
 *  uses, inline per this file's subject. `fixtures` swaps in a self-consistent
 *  row + its own profile.md text (the editor-path pins below). */
function makeLoaders(fixtures?: { character: Character; profileText: string }): ChatModeAssembleLoaders {
  const character = fixtures?.character ?? makeCharacterRow("char_test", {
    name: "Test",
    description: "desc",
    firstMessage: "The opener.",
    mesExampleMode: "depth",
    mesExampleDepth: 4,
    alternateGreetings: ["Alt one."],
  });
  return {
    getChat: async () => makeChatRow({ id: "chat_test" }),
    getMessages: async () => [makeMessageRow({ id: "msg_1", role: "user", content: "rewrite the personality" })],
    getCharacter: async () => character,
    getProfileMdText: async () => fixtures?.profileText ?? sampleProfileMd(),
    getCoauthorContextItems: async () => [],
    getCoauthorBoundResources: async () => ({ lorebooks: [], scripts: [] }),
    getChatSummaries: async () => [],
    getCoauthorUserModules: async () => [],
    getSkillCatalog: async () => [],
  };
}

function makeInput(loaders: ChatModeAssembleLoaders, editorState?: CoauthorEditorState): ChatModeAssembleInput {
  return {
    promptService: strictTestDouble<PromptAssemblyService>({}, "coauthor-tools-card-baseline.test promptService"),
    chatId: brandId<ChatId>("chat_test"),
    model: "test-model",
    loaders,
    ...(editorState !== undefined ? { coauthorEditorState: editorState } : {}),
  } as ChatModeAssembleInput;
}

function sampleProfileMd(): string {
  return serializeProfileMd({
    profile: {
      name: "Test",
      tags: ["a"],
      creator: null,
      characterVersion: null,
      creatorNotes: null,
      mesExampleMode: "depth",
      mesExampleDepth: 4,
      description: "A test character.",
      scenario: "A scene.",
      mesExample: null,
    },
  });
}

/** The turn's baseline for the sample working document, as the prompt builder
 * builds it: the document's profile, the given greeting list, no template. */
function sampleBaseline(firstMessage: string, alternateGreetings: string[]): CoauthorCardBaseline {
  return buildCoauthorCardBaseline({
    profileMd: sampleProfileMd(),
    firstMessage,
    alternateGreetings,
    trackerTemplate: null,
  });
}

const baseline = sampleBaseline("The opener.", ["Alt one."]);

describe("coauthor-tools: the card baseline rides proposal results", () => {
  test("every profile tool's result carries the same baseline object", async () => {
    const tools = buildCoauthorTools({
      profileMd: sampleProfileMd(),
      cardBaseline: baseline,
      toolSet: {
        write_profile: true, edit_personality: true, write_personality: true,
        edit_scenario: true, write_scenario: true, edit_examples: true, write_examples: true,
      },
    });

    const written = await executeTool<CoauthorToolOutput>(
      tools, "write_profile",
      { profileMd: sampleProfileMd(), summary: "Whole rewrite." },
      makeToolContext("t1"),
    );
    const edited = await executeTool<CoauthorToolOutput>(
      tools, "edit_personality",
      { edits: [{ search: "A test character.", replace: "A deeper character." }], summary: "Deepened." },
      makeToolContext("t2"),
    );
    const section = await executeTool<CoauthorToolOutput>(
      tools, "write_scenario",
      { content: "A tighter scene.", summary: "Tightened." },
      makeToolContext("t3"),
    );

    for (const out of [written, edited, section]) {
      expect(out.cardBaseline).toBe(baseline);
    }
  });

  test("every greeting tool's result carries the same baseline object", async () => {
    const tools = buildCoauthorTools({ profileMd: sampleProfileMd(), cardBaseline: baseline });

    const edited = await executeTool<CoauthorToolOutput>(
      tools, "edit_greeting",
      { index: 0, content: "New opener.", summary: "Retuned opener." },
      makeToolContext("t4"),
    );
    const added = await executeTool<CoauthorToolOutput>(
      tools, "add_alt_greeting",
      { content: "A new alternate.", summary: "Added alternate." },
      makeToolContext("t5"),
    );
    const altEdited = await executeTool<CoauthorToolOutput>(
      tools, "edit_alt_greeting",
      { index: 1, content: "Rewritten alt.", summary: "Rewrote alt." },
      makeToolContext("t6"),
    );

    for (const out of [edited, added, altEdited]) {
      expect(out.target).toBe("greeting");
      expect(out.cardBaseline).toBe(baseline);
    }
  });

  test("set_tracker_template's result carries the same baseline object", async () => {
    const delegatedTemplate = normalizeTrackerTemplate(trackerTemplateSchema.parse({
      version: 1,
      scene: { enabled: true, config: { schema: { location: { $type: "string" } }, contextWindow: 12 } },
      objective: null,
    }));
    const tools = buildCoauthorTools({
      profileMd: sampleProfileMd(),
      cardBaseline: baseline,
      trackerDelegate: async (_input: TrackerDelegateInput) => ({ trackerTemplate: delegatedTemplate! }),
    });

    const out = await executeTool<CoauthorTrackerTemplateOutput | string>(
      tools, "set_tracker_template",
      { action: "create", summary: "New tracker." },
      ctx,
    );
    if (typeof out === "string") throw new Error(out);
    expect(out.cardBaseline).toBe(baseline);
  });

  test("built without a baseline, no result carries one (the pre-decision shape)", async () => {
    const tools = buildCoauthorTools({
      profileMd: sampleProfileMd(),
      trackerDelegate: async () => ({
        trackerTemplate: normalizeTrackerTemplate(trackerTemplateSchema.parse({
          version: 1,
          scene: { enabled: false, config: { schema: {} } },
          objective: null,
        }))!,
      }),
    });

    const written = await executeTool<CoauthorToolOutput>(
      tools, "write_profile",
      { profileMd: sampleProfileMd(), summary: "Whole rewrite." },
      makeToolContext("t7"),
    );
    const greeting = await executeTool<CoauthorToolOutput>(
      tools, "add_alt_greeting",
      { content: "A new alternate.", summary: "Added alternate." },
      makeToolContext("t8"),
    );
    const tracker = await executeTool<CoauthorTrackerTemplateOutput | string>(
      tools, "set_tracker_template",
      { action: "create", summary: "New tracker." },
      ctx,
    );

    expect(written).not.toHaveProperty("cardBaseline");
    expect(greeting).not.toHaveProperty("cardBaseline");
    if (typeof tracker === "string") throw new Error(tracker);
    expect(tracker).not.toHaveProperty("cardBaseline");
  });

  test("the baseline's digests word the working document's own fields and the given greeting list", () => {
    expect(baseline.profile["description"]).toBe(digest("A test character."));
    expect(baseline.profile["scenario"]).toBe(digest("A scene."));
    expect(baseline.profile["name"]).toBe(digest("Test"));
    expect(baseline.greetings).toEqual([digest("The opener."), digest("Alt one.")]);
    expect(baseline.trackerTemplate).toBeNull();
  });
});

describe("assembleCoauthorPrompt: the baseline is built once per turn from the working document", () => {
  test("the assembled profile tool answers with the baseline of the working document and the turn's template", async () => {
    const result = await assembleCoauthorPrompt(makeInput(makeLoaders()));
    if (!result.tools) throw new Error("the co-author turn carried no toolset — the probe contract is broken");

    const out = await executeTool<CoauthorToolOutput>(
      result.tools, "write_profile",
      { profileMd: sampleProfileMd(), summary: "Whole rewrite." },
      makeToolContext("t9"),
    );
    // The working document is the saved profile text + the card's greetings;
    // the turn's tracker template is null (the fixture card has none).
    expect(out.cardBaseline).toEqual(sampleBaseline("The opener.", ["Alt one."]));
    expect(out.cardBaseline?.profile["description"]).toBe(digest("A test character."));
  });

  test("the same baseline rides every result of the turn (built once, shared)", async () => {
    const result = await assembleCoauthorPrompt(makeInput(makeLoaders()));
    if (!result.tools) throw new Error("the co-author turn carried no toolset — the probe contract is broken");
    const first = await executeTool<CoauthorToolOutput>(
      result.tools, "edit_personality",
      { edits: [{ search: "A test character.", replace: "Deeper." }], summary: "Deepened." },
      makeToolContext("t10"),
    );
    const second = await executeTool<CoauthorToolOutput>(
      result.tools, "edit_greeting",
      { index: 0, content: "New opener.", summary: "Retuned." },
      makeToolContext("t11"),
    );
    expect(first.cardBaseline).toBe(second.cardBaseline);
    expect(first.cardBaseline).toEqual(sampleBaseline("The opener.", ["Alt one."]));
  });
});

describe("assembleCoauthorPrompt: the baseline on the everyday editor path", () => {
  /**
   * The editor buffer exactly as the client's transport composes it
   * (`CoauthorCharacterForm.readCurrentEditorCard`): the form's name, the
   * canonical editor markdown of the three prose sections, the greetings
   * list, the clean flag. The markdown mirrors the client's pure emitter
   * `draftToBody` (apps/web/src/components/build/editors/vibe-md-sync.ts) as
   * an equivalent literal — the client's own module is not importable from a
   * services/api test. The emitter carries a section's text verbatim:
   * emitSection trims a section's OUTER newlines and nothing else — the body
   * is carried verbatim — an EMPTY body emits the bare heading, the sections
   * join with exactly one blank line, and one trailing newline closes the
   * body; the emitter runs no global pass over the finished body. The
   * mirror's `emitSection` is the real one's shape; the passes it keeps over
   * the joined body are no-ops on this file's canonical fixtures. The
   * synthesized GREETINGS section rides the REAL db codecs — the same
   * functions the client imports from `@vibe-tavern/db/codecs` (the server
   * splits that section off before the profile codec runs; it is here for
   * realism).
   */
  function editorBuffer(row: Character, over?: { description?: string; cardClean?: boolean }): CoauthorEditorState {
    const emitSection = (heading: string, body: string): string => {
      const trimmed = (body ?? "").replace(/^\n+|\n+$/g, "");
      return trimmed ? `# ${heading}\n${trimmed}` : `# ${heading}`;
    };
    const sections = [
      emitSection("PERSONALITY", over?.description ?? row.description),
      emitSection("SCENARIO", row.defaultScenario || ""),
      emitSection("EXAMPLES", row.mesExample || ""),
    ];
    sections.push(emitSection("GREETINGS", compileGreetingsInline(greetingsFromCharacter(row.firstMessage ?? "", row.alternateGreetings))));
    const body = sections.join("\n\n").replace(/\n{3,}/g, "\n\n").replace(/[ \t]+$/gm, "").trimEnd() + "\n";
    return {
      card: {
        name: row.name,
        body,
        greetings: [row.firstMessage ?? "", ...row.alternateGreetings],
        cardClean: over?.cardClean ?? true,
      },
      review: { targets: [] },
    };
  }

  /** The row's own profile.md text — the composition the store's
   *  `getProfileMdText` runs (what the turn start loads). */
  function profileTextOf(row: Character): string {
    return serializeProfileMd({ profile: profileFromCharacter(toVtfContent(row)) });
  }

  /** The baseline's digest map over the LIVE card's own wording — the codec's
   *  reading of the saved row, field by field. */
  function liveDigestMap(row: Character): Record<string, string> {
    return Object.fromEntries(
      Object.entries(liveProfileFieldsOf(row)).map(([field, value]) => [field, digest(value)]),
    );
  }

  /** A decision over a real turn's tool result against the saved row, with
   *  the buffer's greetings list as the request's greetings (what the
   *  aggregate sends whenever the user kept them). */
  function decide(result: { proposed: string; cardBaseline?: CoauthorCardBaseline }, savedRow: Character, buffer: CoauthorEditorState) {
    if (!result.cardBaseline) throw new Error("the tool result carried no card baseline");
    return decideCoauthorCardDraft({
      baseline: result.cardBaseline,
      draftProfile: parseProfileMd(result.proposed).profile,
      draftFirstMessage: buffer.card.greetings[0],
      draftAlternateGreetings: buffer.card.greetings.slice(1),
      draftTrackerTemplate: undefined,
      liveCard: savedRow,
    });
  }

  // Variant A: a filled scenario, an EMPTY examples section, a creator.
  const rowA = makeCharacterRow("char_editor_a", {
    name: "Editor Probe",
    description: "A steady voice with a dry humor.",
    defaultScenario: "A rain-soaked alley at midnight.",
    mesExample: null,
    mesExampleMode: "depth",
    mesExampleDepth: 4,
    firstMessage: "You find her leaning on the lamppost.",
    alternateGreetings: ["She is already inside, waiting.", "The door opens before you knock."],
    tags: ["probe", "editor"],
    creatorNotes: "Notes from the author.",
    extensions: { creator: "author_x" },
  });
  // Variant B: an EMPTY scenario, a filled examples section, creator + version.
  const rowB = makeCharacterRow("char_editor_b", {
    name: "Editor Probe Two",
    description: "A louder voice, fond of exaggeration.",
    defaultScenario: null,
    mesExample: "<START>\n{{user}}: Hello\n{{char}}: Well now.",
    mesExampleMode: "always",
    mesExampleDepth: 6,
    firstMessage: "The door opens before you knock.",
    alternateGreetings: ["A louder opening."],
    extensions: { creator: "author_x", character_version: "2.1" },
  });

  test("clean buffer equal to the saved card: the editor's wording digests identically to the codec's — no conflicts, exactly the edited field written (variant A)", async () => {
    const loaders = makeLoaders({ character: rowA, profileText: profileTextOf(rowA) });
    const result = await assembleCoauthorPrompt(makeInput(loaders, editorBuffer(rowA)));
    if (!result.tools) throw new Error("the co-author turn carried no toolset — the probe contract is broken");

    const out = await executeTool<CoauthorToolOutput>(
      result.tools, "edit_personality",
      { edits: [{ search: "dry humor", replace: "dry wit and a sharper tongue" }], summary: "Sharpened." },
      makeToolContext("e1"),
    );

    // THE INVARIANT: the editor-worded baseline digests identically to the
    // codec's wording of the unchanged live card, for EVERY projected field,
    // the greetings and the (absent) template.
    expect(out.cardBaseline!.profile).toEqual(liveDigestMap(rowA));
    expect(out.cardBaseline!.greetings).toEqual([
      digest(rowA.firstMessage ?? ""),
      ...rowA.alternateGreetings.map((greeting) => digest(greeting)),
    ]);
    expect(out.cardBaseline!.trackerTemplate).toBeNull();

    // The user-visible consequence: no false conflict, exactly one write.
    const decision = decide(out, rowA, editorBuffer(rowA));
    expect(decision.conflicts).toEqual([]);
    expect(decision.profileWrites).toEqual({
      description: rowA.description.replace("dry humor", "dry wit and a sharper tongue"),
    });
    expect(decision.extensionWrites).toEqual({});
    expect(decision.greetingsWrite).toBeUndefined();
    expect(decision.trackerTemplateWrite).toBeUndefined();
  });

  test("clean buffer equal to the saved card: the same holds when the optional sections are filled the other way round (variant B)", async () => {
    const loaders = makeLoaders({ character: rowB, profileText: profileTextOf(rowB) });
    const result = await assembleCoauthorPrompt(makeInput(loaders, editorBuffer(rowB)));
    if (!result.tools) throw new Error("the co-author turn carried no toolset — the probe contract is broken");

    const out = await executeTool<CoauthorToolOutput>(
      result.tools, "edit_personality",
      { edits: [{ search: "fond of exaggeration", replace: "fond of understatement" }], summary: "Quietened." },
      makeToolContext("e2"),
    );

    expect(out.cardBaseline!.profile).toEqual(liveDigestMap(rowB));
    expect(out.cardBaseline!.greetings).toEqual([
      digest(rowB.firstMessage ?? ""),
      ...rowB.alternateGreetings.map((greeting) => digest(greeting)),
    ]);
    expect(out.cardBaseline!.trackerTemplate).toBeNull();

    const decision = decide(out, rowB, editorBuffer(rowB));
    expect(decision.conflicts).toEqual([]);
    expect(decision.profileWrites).toEqual({
      description: rowB.description.replace("fond of exaggeration", "fond of understatement"),
    });
    expect(decision.extensionWrites).toEqual({});
    expect(decision.greetingsWrite).toBeUndefined();
    expect(decision.trackerTemplateWrite).toBeUndefined();
  });

  test("dirty buffer: the baseline rides the SAVED card — the unsaved edit lands with the proposal, nothing conflicts", async () => {
    // The user edited PERSONALITY in the editor and did not save; the buffer's
    // description differs from the saved row's.
    const unsaved = rowA.description + " The night gets colder.";
    const loaders = makeLoaders({ character: rowA, profileText: profileTextOf(rowA) });
    const result = await assembleCoauthorPrompt(makeInput(loaders, editorBuffer(rowA, { description: unsaved, cardClean: false })));
    if (!result.tools) throw new Error("the co-author turn carried no toolset — the probe contract is broken");

    // The co-author continues from what the user sees and edits it further.
    const out = await executeTool<CoauthorToolOutput>(
      result.tools, "edit_personality",
      { edits: [{ search: "The night gets colder.", replace: "The night gets colder, and she does not move." }], summary: "Continued the unsaved edit." },
      makeToolContext("e3"),
    );

    // The baseline words the SAVED card, not the buffer: every digest matches
    // the saved row's own wording, and the description is NOT the buffer's.
    expect(out.cardBaseline!.profile).toEqual(liveDigestMap(rowA));
    expect(out.cardBaseline!.profile["description"]).not.toBe(digest(unsaved));

    // The unsaved edit is part of what Apply is asked to write, never a
    // change behind its back: the proposal (unsaved edits included) writes.
    const decision = decide(out, rowA, editorBuffer(rowA, { description: unsaved, cardClean: false }));
    expect(decision.conflicts).toEqual([]);
    expect(decision.profileWrites).toEqual({
      description: unsaved.replace("The night gets colder.", "The night gets colder, and she does not move."),
    });
    expect(decision.extensionWrites).toEqual({});
    expect(decision.greetingsWrite).toBeUndefined();
    expect(decision.trackerTemplateWrite).toBeUndefined();
  });

  test("clean but stale buffer: another window's save is protected — the edited field conflicts", async () => {
    // The buffer still shows an older description; meanwhile another window
    // saved the row with a different one (cardClean stays true — the editor
    // does not know).
    const savedRow = makeCharacterRow("char_editor_a", { ...rowA, description: "Saved by the other window." });
    const staleBuffer = editorBuffer({ ...rowA, description: "The older description the editor still shows." });
    const loaders = makeLoaders({ character: savedRow, profileText: profileTextOf(savedRow) });
    const result = await assembleCoauthorPrompt(makeInput(loaders, staleBuffer));
    if (!result.tools) throw new Error("the co-author turn carried no toolset — the probe contract is broken");

    const out = await executeTool<CoauthorToolOutput>(
      result.tools, "edit_personality",
      { edits: [{ search: "The older description the editor still shows.", replace: "Continued over the stale text." }], summary: "Edited." },
      makeToolContext("e4"),
    );

    // The clean-path base IS the buffer's wording — so the other window's
    // change is a change behind the proposal's back, and the rule refuses it.
    expect(out.cardBaseline!.profile["description"]).toBe(digest("The older description the editor still shows."));
    const decision = decide(out, savedRow, staleBuffer);
    expect(decision.conflicts).toEqual([{ field: "description" }]);
    expect(decision.profileWrites).toEqual({});
    expect(decision.extensionWrites).toEqual({});
  });
});
