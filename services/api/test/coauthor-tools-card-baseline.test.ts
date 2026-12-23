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
 *     document and the turn's current tracker template.
 */
import { describe, test, expect } from "bun:test";
import { serializeProfileMd } from "@vibe-tavern/db";
import { normalizeTrackerTemplate } from "@vibe-tavern/domain";
import { trackerTemplateSchema } from "@vibe-tavern/api-contracts";
import type { CoauthorCardBaseline, CoauthorToolOutput, CoauthorTrackerTemplateOutput } from "@vibe-tavern/api-contracts";
import { buildCoauthorTools } from "../src/domain/chat/coauthor-tools.js";
import { buildCoauthorCardBaseline, digest } from "../src/domain/coauthor/card-baseline.js";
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
  /** Minimal loaders over fixture rows — the same scaffold
   *  coauthor-prompt.test.ts uses, inline per this file's subject. */
  function makeLoaders(): ChatModeAssembleLoaders {
    const character = makeCharacterRow("char_test", {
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
      getProfileMdText: async () => sampleProfileMd(),
      getCoauthorContextItems: async () => [],
      getCoauthorBoundResources: async () => ({ lorebooks: [], scripts: [] }),
      getChatSummaries: async () => [],
      getCoauthorUserModules: async () => [],
      getSkillCatalog: async () => [],
    };
  }

  function makeInput(loaders: ChatModeAssembleLoaders): ChatModeAssembleInput {
    return {
      promptService: strictTestDouble<PromptAssemblyService>({}, "coauthor-tools-card-baseline.test promptService"),
      chatId: brandId<ChatId>("chat_test"),
      model: "test-model",
      loaders,
    } as ChatModeAssembleInput;
  }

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
