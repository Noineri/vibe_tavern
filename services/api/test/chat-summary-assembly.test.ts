import { describe, expect, it, spyOn } from "bun:test";
import type { StoreContainer } from "@vibe-tavern/db";
import { setTokenCountFn } from "@vibe-tavern/prompt-pipeline";
import { brandId, normalizeInsightsConfig, normalizeObjectiveState, type AssemblePromptResponse, type ChatBranchId, type ChatId } from "@vibe-tavern/domain";
import { PromptAssemblyService } from "../src/domain/prompt/prompt-assembly-service.js";
import { ChatLifecycleRuntime, type ChatLifecycleRuntimeDeps } from "../src/runtime/session/session-runtime-chat-lifecycle.js";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";
import type { nonstreamingProviderExecute } from "../src/infrastructure/ai/nonstreaming-provider-executor.js";
import { ChatSummaryService, withSummaryAttachmentsAsText, withSummaryPromptAsFinalUserMessage } from "../src/domain/chat/chat-summary-service.js";
import type { ProviderProfileService } from "../src/domain/providers/provider-profile-service.js";
import type { ChatModeAssembleInput, SummaryCapableChatMode } from "../src/domain/chat/chat-mode-strategy.js";
import { resolveSummaryPrompt } from "../src/domain/prompt/summary-prompt.js";
import { createStoreContainer } from "@vibe-tavern/db";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Attachment } from "@vibe-tavern/domain";
import { strictTestDouble } from "./strict-test-double.js";
import {
  makeActiveLoreEntry,
  makeAssemblyPreset,
  makeAssemblyResolver,
  makeChatBranchRow,
  makeChatRow,
  makeChatSummaryRow,
  makeFileStoreDouble,
  makeMessageRow,
} from "./insights-test-builders.js";
import { makePersonaRow, makeProviderProfileRow, makeProviderProfilesFixture } from "./copilot-test-builders.js";

let capturedPrompt: AssemblePromptResponse | null = null;
// SUM-2: capture execute sampler overrides + ranged-assemble contextBudget
// so the override-threading boundary can be asserted directly.
let capturedExecuteArgs: { overrideMaxTokens?: number; overrideTemperature?: number } | null = null;
let capturedAssembleRangedArgs: { contextBudget?: number | null } | null = null;

const chat = makeChatRow({
  id: "chat_1",
  activeBranchId: "branch_1",
  insightsConfig: normalizeInsightsConfig({}),
  insightsObjectiveState: normalizeObjectiveState({}),
});

function assembled(prompt: AssemblePromptResponse = {
  layers: [],
  finalPayload: { messages: [] },
}): Awaited<ReturnType<ChatLifecycleRuntimeDeps["assemblePrompt"]>> {
  return {
    branchId: "branch_1" as ChatBranchId,
    prompt,
    // The real PromptTraceDraft the assemblePrompt dep contract carries (the
    // 14h chat-mode-strategy shape) — the summary paths read `.prompt` only.
    promptTraceDraft: {
      chatId: brandId<ChatId>("chat_1"),
      branchId: brandId<ChatBranchId>("branch_1"),
      model: "",
      assembledLayers: [],
      tokenAccounting: {},
      activatedLoreEntries: [],
      activatedLoreDetail: [],
      scriptInjections: [],
      retrievedMemories: [],
      finalPayload: {},
      latencyMs: 0,
      presetId: null,
      presetName: null,
    },
  };
}

function makeLifecycle(
  assemblePrompt: ChatLifecycleRuntimeDeps["assemblePrompt"],
  messages: Array<{ id: string; position: number }> = [],
  summaries: Array<{ id: string; label?: string; content: string; summarizedFrom: number; summarizedTo: number }> = [],
) {
  const deps = strictTestDouble<ChatLifecycleRuntimeDeps>(
    {
      stores: strictTestDouble<StoreContainer>(
        {
          chats: { getById: async () => chat },
          messages: {
            getSummaryHistory: async (_branchId: string, from: number, to: number) => ({
              messages: messages.filter(({ position }) => position >= from && position <= to).map((m) => makeMessageRow(m)),
              turnCount: messages.length,
              priorUserCreatedAt: null,
            }),
          },
          // SPC-3: assembleRangedSummaryPrompt now loads the preceding chain via
          // listByChatBranch. Default empty → no priors (byte-equivalent).
          chatSummaries: { listByChatBranch: async () => summaries.map((s) => makeChatSummaryRow(s)) },
        },
        "ChatLifecycleRuntime stores",
      ),
      assemblePrompt,
    },
    "ChatLifecycleRuntime deps",
  );
  return new ChatLifecycleRuntime(deps);
}

describe("ChatLifecycleRuntime summary assembly", () => {
  it("passes the full-summary preparation parameters through unchanged", async () => {
    const calls: Array<Parameters<ChatLifecycleRuntimeDeps["assemblePrompt"]>> = [];
    const lifecycle = makeLifecycle(async (...args) => {
      calls.push(args);
      return assembled();
    });

    await lifecycle.assembleSummaryPrompt({
      chatId: "chat_1" as ChatId,
      model: "summary-model",
      recentMessageLimit: 24,
      contextBudget: 4096,
    });

    expect(calls).toEqual([[
      "chat_1",
      "branch_1",
      { model: "summary-model", recentMessageLimit: 24, contextBudget: 4096, summary: true, dryRun: true },
    ]]);
  });

  it("selects exactly the requested inclusive range for ranged summaries", async () => {
    const calls: Array<Parameters<ChatLifecycleRuntimeDeps["assemblePrompt"]>> = [];
    const lifecycle = makeLifecycle(async (...args) => {
      calls.push(args);
      return assembled();
    }, [
      { id: "msg_1", position: 0 },
      { id: "msg_2", position: 1 },
      { id: "msg_3", position: 2 },
      { id: "msg_4", position: 3 },
    ]);

    await lifecycle.assembleRangedSummaryPrompt({
      chatId: "chat_1" as ChatId,
      model: "summary-model",
      summarizedFrom: 2,
      summarizedTo: 3,
      contextBudget: 2048,
    });

    expect(calls).toEqual([[
      "chat_1",
      "branch_1",
      {
        model: "summary-model",
        summaryHistory: {
          messages: [makeMessageRow({ id: "msg_2", position: 1 }), makeMessageRow({ id: "msg_3", position: 2 })],
          turnCount: 4,
          priorUserCreatedAt: null,
        },
        contextBudget: 2048,
        summary: true,
        dryRun: true,
      },
    ]]);
  });
});

// ─── SUMMARY_PRIOR_CONTEXT_PLAN W1 (SPC-1) ─────────────────────────
//
// Ranged and full summary assembly today pass NO prior-summaries context
// when there are no preceding summaries. (W3 added prior-loading to ranged;
// with an empty chain the ranged options stay byte-equivalent — pinned here.)
// The full `summarizeChat` path never loads priors at all (out of scope).
describe("ChatLifecycleRuntime prior-context characterization (SPC-1)", () => {
  it("assembleRangedSummaryPrompt omits priorSummaries when no preceding summaries exist", async () => {
    const calls: Array<Parameters<ChatLifecycleRuntimeDeps["assemblePrompt"]>> = [];
    const lifecycle = makeLifecycle(async (...args) => {
      calls.push(args);
      return assembled();
    }, [
      { id: "msg_1", position: 0 },
      { id: "msg_2", position: 1 },
    ]);

    await lifecycle.assembleRangedSummaryPrompt({
      chatId: "chat_1" as ChatId,
      model: "summary-model",
      summarizedFrom: 1,
      summarizedTo: 2,
      contextBudget: 2048,
    });

    expect(calls[0][2].priorSummaries).toBeUndefined();
  });

  it("assembleSummaryPrompt (full) does not pass priorSummaries (out of scope)", async () => {
    const calls: Array<Parameters<ChatLifecycleRuntimeDeps["assemblePrompt"]>> = [];
    const lifecycle = makeLifecycle(async (...args) => {
      calls.push(args);
      return assembled();
    });

    await lifecycle.assembleSummaryPrompt({
      chatId: "chat_1" as ChatId,
      model: "summary-model",
      recentMessageLimit: 24,
      contextBudget: 4096,
    });

    expect(calls[0][2].priorSummaries).toBeUndefined();
  });
});

// ─── SUMMARY_PRIOR_CONTEXT_PLAN W3 (SPC-3): ranged prior-chain loading ────
//
// assembleRangedSummaryPrompt loads preceding summaries (summarizedFrom < from),
// count-capped to maxPriorSummaries most-recent, reversed to oldest→newest,
// and passes them as priorSummaries. Toggle off / max=0 / no priors → omitted.
describe("ChatLifecycleRuntime prior-chain loading (SPC-3)", () => {
  const chain = [
    { id: "s1", label: "Ch1", content: "first chapter", summarizedFrom: 1, summarizedTo: 10 },
    { id: "s2", label: "Ch2", content: "second chapter", summarizedFrom: 11, summarizedTo: 20 },
    { id: "s3", label: "Ch3", content: "third chapter", summarizedFrom: 21, summarizedTo: 30 },
    { id: "s4", label: "Ch4", content: "fourth chapter", summarizedFrom: 31, summarizedTo: 40 },
    { id: "s5", label: "Ch5", content: "fifth chapter", summarizedFrom: 41, summarizedTo: 50 },
  ];

  async function runRanged(opts: {
    from: number;
    to: number;
    includePriorSummaries?: boolean;
    maxPriorSummaries?: number;
  }) {
    const calls: Array<Parameters<ChatLifecycleRuntimeDeps["assemblePrompt"]>> = [];
    const lifecycle = makeLifecycle(async (...args) => {
      calls.push(args);
      return assembled();
    }, [], chain);
    await lifecycle.assembleRangedSummaryPrompt({
      chatId: "chat_1" as ChatId,
      model: "summary-model",
      summarizedFrom: opts.from,
      summarizedTo: opts.to,
      contextBudget: 8192,
      ...(opts.includePriorSummaries !== undefined ? { includePriorSummaries: opts.includePriorSummaries } : {}),
      ...(opts.maxPriorSummaries !== undefined ? { maxPriorSummaries: opts.maxPriorSummaries } : {}),
    });
    return calls[0][2];
  }

  it("passes preceding summaries (summarizedFrom < from) as priorSummaries oldest→newest", async () => {
    // ranged [61..70] → all 5 (summarizedFrom <= 41 < 61) qualify, default cap 10.
    const options = await runRanged({ from: 61, to: 70 });
    expect(options.priorSummaries).toEqual([
      { id: "s1", label: "Ch1", content: "first chapter" },
      { id: "s2", label: "Ch2", content: "second chapter" },
      { id: "s3", label: "Ch3", content: "third chapter" },
      { id: "s4", label: "Ch4", content: "fourth chapter" },
      { id: "s5", label: "Ch5", content: "fifth chapter" },
    ]);
    expect(options.summary).toBe(true);
  });

  it("caps to maxPriorSummaries most-recent and reverses to oldest→newest", async () => {
    // ranged [61..70], cap 2 → most-recent [s5,s4] → reversed oldest-first [s4,s5].
    const options = await runRanged({ from: 61, to: 70, maxPriorSummaries: 2 });
    expect(options.priorSummaries).toEqual([
      { id: "s4", label: "Ch4", content: "fourth chapter" },
      { id: "s5", label: "Ch5", content: "fifth chapter" },
    ]);
  });

  it("includes summaries that start before from even when their end overlaps it", async () => {
    // ranged [25..30]: prior = summaries that START before 25. s1(1), s2(11),
    // s3(21) all start < 25 → qualify, even though s3 ends at 30 (overlaps the
    // range). Only s4(from=31) and s5(from=41) are excluded, as future-spoilers.
    // Prior is decoupled from the range END — the old summarizedTo<from rule
    // cut s3 here (30 < 25 = false) and silently cold-started the model.
    const options = await runRanged({ from: 25, to: 30 });
    expect(options.priorSummaries?.map((s) => s.id)).toEqual(["s1", "s2", "s3"]);
  });

  it("feeds prior across an inclusive-chunk seam (regression: session-number reset)", async () => {
    // User incident: chunk "T1–T50" then "T50–T100" — message 50 belongs to BOTH
    // ranges (inclusive bounds). Old rule (summarizedTo < from) cut the prior at
    // the seam (50 < 50 = false) → model cold-started → reset session numbering
    // to 1 / hallucinated. New rule (summarizedFrom < from): the first chapter
    // (from=1) starts before 50 → it is fed as prior.
    const calls: Array<Parameters<ChatLifecycleRuntimeDeps["assemblePrompt"]>> = [];
    const lifecycle = makeLifecycle(async (...args) => {
      calls.push(args);
      return assembled();
    }, [], [
      { id: "first", label: "T1–T50", content: "first chapter", summarizedFrom: 1, summarizedTo: 50 },
    ]);
    await lifecycle.assembleRangedSummaryPrompt({
      chatId: "chat_1" as ChatId,
      model: "summary-model",
      summarizedFrom: 50,
      summarizedTo: 99,
      contextBudget: 8192,
    });
    expect(calls[0][2].priorSummaries).toEqual([
      { id: "first", label: "T1–T50", content: "first chapter" },
    ]);
  });

  it("omits priorSummaries when includePriorSummaries is false", async () => {
    const options = await runRanged({ from: 61, to: 70, includePriorSummaries: false });
    expect(options.priorSummaries).toBeUndefined();
  });

  it("omits priorSummaries when maxPriorSummaries is 0", async () => {
    const options = await runRanged({ from: 61, to: 70, maxPriorSummaries: 0 });
    expect(options.priorSummaries).toBeUndefined();
  });

  it("falls back to a Trange label when the summary has none", async () => {
    const calls: Array<Parameters<ChatLifecycleRuntimeDeps["assemblePrompt"]>> = [];
    const lifecycle = makeLifecycle(async (...args) => {
      calls.push(args);
      return assembled();
    }, [], [
      { id: "sX", content: "no label body", summarizedFrom: 1, summarizedTo: 5 },
    ]);
    await lifecycle.assembleRangedSummaryPrompt({
      chatId: "chat_1" as ChatId,
      model: "summary-model",
      summarizedFrom: 6,
      summarizedTo: 10,
      contextBudget: 2048,
    });
    expect(calls[0][2].priorSummaries).toEqual([
      { id: "sX", label: "T1–T5", content: "no label body" },
    ]);
  });
});

const summaryPrompt: AssemblePromptResponse = {
  layers: [
    { id: "character_base", text: "Character context" },
    { id: "prompt_preset_summary", text: "Summarize the case." },
  ],
  finalPayload: {
    messages: [
      { role: "system", content: "Character context", layerId: "character_base" },
      { role: "system", content: "Summarize the case.", layerId: "prompt_preset_summary" },
    ],
  },
};

describe("SessionRuntime summary assembly", () => {
  it("forwards every assembly option to the active chat-mode strategy", async () => {
    let received: ChatModeAssembleInput | null = null;
    const dir = await mkdtemp(join(tmpdir(), "vt-summary-options-"));
    const runtime = new SessionRuntime(await createStoreContainer(":memory:", dir));
    const mode = spyOn(runtime, "resolveChatModeStrategy").mockResolvedValue(strictTestDouble<SummaryCapableChatMode>({
      mode: "rp",
      assemble: async (input) => {
        received = input;
        return assembled();
      },
    }, "active summary mode"));

    const assemblePrompt = Reflect.get(SessionRuntime.prototype, "assemblePrompt");
    const options = {
      excludeMessageIds: ["msg_1"],
      model: "summary-model",
      recentMessageLimit: 20,
      summary: true,
      contextBudget: 4096,
      responseReserve: 512,
      presetId: "preset_1",
      // SPC-3: priorSummaries threads through SessionRuntime.assemblePrompt →
      // strategy.assemble → assembleForChat (so the pipeline layer receives it).
      priorSummaries: [{ id: "prior_1", label: "Ch1", content: "earlier chapter" }],
    };
    try {
      await Reflect.apply(assemblePrompt, runtime, ["chat_1", "branch_1", options]);
      expect(received).toEqual(expect.objectContaining(options));
    } finally {
      mode.mockRestore();
    }
  });
});

function makeSummaryService() {
  const lifecycle = strictTestDouble<ChatLifecycleRuntime>(
    {
      assembleSummaryPrompt: async () => assembled(summaryPrompt),
      assembleRangedSummaryPrompt: async (input: { contextBudget?: number | null }) => {
        capturedAssembleRangedArgs = { contextBudget: input.contextBudget };
        return assembled(summaryPrompt);
      },
      updateChatSummary: async () => ({}),
    },
    "ChatSummaryService chatLifecycle",
  );
  const stores = strictTestDouble<StoreContainer>(
    {
      chatSummaries: {
        getById: async () => null,
        create: async (input) => makeChatSummaryRow({ id: "summary_1", ...input }),
        update: async () => makeChatSummaryRow(),
      },
    },
    "ChatSummaryService stores",
  );
  const getFixtureProfile = async () =>
    makeProviderProfileRow({
      id: "profile_1",
      providerPreset: "openai",
      apiKey: "test-key",
      defaultModel: "summary-model",
      bindPerModel: false,
      // SUM-2: profile carries a contextBudget that ranged summary must NOT inherit.
      contextBudget: 1048576,
    });
  const profiles = strictTestDouble<ProviderProfileService>(
    {
      getProviderProfile: getFixtureProfile,
      getProviderModelSettings: async () => null,
      // SO-36 admission members: this fixture's profile is a plain API-key
      // row, where the activity admission is a no-op — the same row on the
      // activity member.
      getProviderProfileForActivity: getFixtureProfile,
      admitProfileActivity: async (profile) => profile,
    },
    "ChatSummaryService providerProfiles (summary reshape)",
  );
  const runtime = strictTestDouble<SessionRuntime>(
    {
      chatLifecycle: lifecycle,
      buildSummaryResponse: async () => ({ summaries: [] }),
    },
    "ChatSummaryService sessionRuntime",
  );
  const execute: typeof nonstreamingProviderExecute = async ({ prompt, overrideMaxTokens, overrideTemperature }) => {
    capturedPrompt = prompt;
    capturedExecuteArgs = { overrideMaxTokens, overrideTemperature };
    return { text: "A concise summary." } as Awaited<ReturnType<typeof nonstreamingProviderExecute>>;
  };
  return new ChatSummaryService(stores, runtime, profiles, null, execute);
}

describe("PromptAssemblyService summary preparation", () => {
  it("keeps the summary-only loading rules and pins compaction against excluded layers", async () => {
    const messages = [
      { id: "msg_1", position: 0, role: "user", content: "one two three", branchId: "branch_1" },
      { id: "msg_2", position: 1, role: "assistant", content: "four five six", branchId: "branch_1" },
      { id: "msg_3", position: 2, role: "user", content: "seven eight nine", branchId: "branch_1" },
      { id: "msg_4", position: 3, role: "assistant", content: "ten eleven twelve", branchId: "branch_1" },
    ];
    let summaryLoads = 0;
    let scriptCalled = false;
    const stores = strictTestDouble<StoreContainer>(
      {
        chats: {
          getById: async () => makeChatRow({ id: "chat_1", characterId: "char_1", personaId: "persona_1", promptPresetId: "preset_1", activeBranchId: "branch_1", messageHistoryLimit: 0, insightsConfig: normalizeInsightsConfig({}), insightsObjectiveState: normalizeObjectiveState({}) }),
          getBranches: async () => [makeChatBranchRow({ id: "branch_1" })],
        },
        messages: { getMessages: async () => messages.map((m) => makeMessageRow(m)) },
        personas: { listAll: async () => [makePersonaRow("persona_1", { defaultForNewChats: true })] },
        presets: { listAll: async () => [] },
        chatSummaries: { listByChatBranch: async () => { summaryLoads += 1; return []; } },
        characterAssets: { listByCharacter: async () => [] },
        diceRolls: { getRollsForMessages: async () => new Map() },
        experiences: { getAttachmentsForMessages: async () => new Map() },
      },
      "PromptAssemblyService stores (summary preparation)",
    );
    const resolver = makeAssemblyResolver({
      getCharacter: async () => ({ id: "char_1", name: "Nora", description: "character words that are excluded from the summary output", personality: null, scenario: null }),
      getPersona: async () => ({ id: "persona_1", name: "Alex", description: "persona words that are excluded from the summary output" }),
      getPromptPreset: async () => makeAssemblyPreset({
        id: "preset_1",
        name: "P",
        text: "preset words that are excluded from the summary output",
        summary: "Summarize this history.",
        jailbreak: "jailbreak words that are excluded from the summary output",
        authorsNoteDepth: 0,
      }),
      listActiveLoreEntries: async () => ({
        entries: [
          makeActiveLoreEntry({
            title: "Lore",
            content: "lore words that are excluded from the summary output",
            priority: 1,
          }),
        ],
        overflowedLorebooks: [],
        outletEntries: {},
      }),
      executeScripts: async () => {
        scriptCalled = true;
        return { personality: "", scenario: "", injectedMessages: [], errors: [], scriptRuns: [] };
      },
    });
    const fileStore = makeFileStoreDouble({ resolvePath: () => "/mock" });
    setTokenCountFn((text) => text.trim() ? text.trim().split(/\s+/).length : 0);
    try {
      const service = new PromptAssemblyService(stores, resolver, fileStore);
      const result = await service.assembleForChat({ chatId: "chat_1" as ChatId, model: "test-model", summary: true, contextBudget: 24 });
      const history = result.prompt.layers.find((layer) => layer.id === "recent_history");

      expect(summaryLoads).toBe(0);
      expect(scriptCalled).toBe(true);
      expect(history?.text).toBe("USER: seven eight nine\n\nASSISTANT: ten eleven twelve");
      expect(result.prompt.layers.map((layer) => layer.id)).toEqual([
        "persona",
        "character_base",
        "recent_history",
        "prompt_preset_summary",
      ]);
    } finally {
      setTokenCountFn(() => 0);
    }
  });
});

describe("ChatSummaryService summary prompt reshape", () => {
  it("sends the full-summary instruction as the final user message", async () => {
    capturedPrompt = null;
    const service = makeSummaryService();

    await service.summarizeChat({
      chatId: "chat_1",
      providerProfileId: "profile_1",
      maxMessages: 20,
    });

    expect(capturedPrompt?.finalPayload).toEqual({
      messages: [
        { role: "system", content: "Character context", layerId: "character_base" },
        { role: "user", content: "Summarize the case.", layerId: "prompt_preset_summary" },
      ],
    });
  });

  it("sends the ranged-summary instruction as the final user message", async () => {
    capturedPrompt = null;
    const service = makeSummaryService();

    await service.generateChatSummary({
      chatId: "chat_1",
      providerProfileId: "profile_1",
      summarizedFrom: 2,
      summarizedTo: 4,
    });

    expect(capturedPrompt?.finalPayload).toEqual({
      messages: [
        { role: "system", content: "Character context", layerId: "character_base" },
        { role: "user", content: "Summarize the case.", layerId: "prompt_preset_summary" },
      ],
    });
  });

  it("keeps the pure reshape contract", () => {
    expect(withSummaryPromptAsFinalUserMessage(summaryPrompt).finalPayload).toEqual({
      messages: [
        { role: "system", content: "Character context", layerId: "character_base" },
        { role: "user", content: "Summarize the case.", layerId: "prompt_preset_summary" },
      ],
    });
  });
});

// ─── SUMMARY_PRIOR_CONTEXT_PLAN W4 (SPC-4): default summary prompt ────
//
// After SP-4 the preset column is gone — resolveSummaryPrompt reads the
// active service-prompt profile (field `summary`) and falls back to the
// bundled summary-ai-prompt.md asset. An empty/whitespace override falls
// through to the asset so an instruction-less summary call is impossible.
describe("Summary prompt fallback (SPC-4) — service profiles", () => {
  it("returns the trimmed profile override byte-for-byte when present", async () => {
    const { createDb } = await import("@vibe-tavern/db");
    const { ServicePromptProfileStore, UiSettingsStore } = await import("@vibe-tavern/db");
    const db = await createDb(":memory:");
    const ps = new ServicePromptProfileStore(db);
    const ui = new UiSettingsStore(db);
    await ps.ensureDefaultServicePromptProfile();
    const p = await ps.createServicePromptProfile({ name: "t", overrides: { summary: "  my dream summary prompt  " } });
    await ui.update({ activeServicePromptProfileId: p.id });
    const out = await resolveSummaryPrompt(db);
    expect(out).toBe("my dream summary prompt");
  });

  it("falls back to the bundled default asset when profile override is empty/whitespace", async () => {
    const { createDb } = await import("@vibe-tavern/db");
    const { ServicePromptProfileStore, UiSettingsStore } = await import("@vibe-tavern/db");
    const db = await createDb(":memory:");
    const ps = new ServicePromptProfileStore(db);
    const ui = new UiSettingsStore(db);
    await ps.ensureDefaultServicePromptProfile();
    const p = await ps.createServicePromptProfile({ name: "t", overrides: { summary: "   " } });
    await ui.update({ activeServicePromptProfileId: p.id });
    const out = await resolveSummaryPrompt(db);
    expect(out.trim().length).toBeGreaterThan(0);
    expect(out).toContain("continuity engine");
  });

  it("falls back to the bundled default asset when no profile override is set", async () => {
    const { createDb } = await import("@vibe-tavern/db");
    const db = await createDb(":memory:");
    const out = await resolveSummaryPrompt(db);
    expect(out.trim().length).toBeGreaterThan(0);
    // Second call with a fresh DB and no profile override must give the same default.
    const { createDb: createDb2 } = await import("@vibe-tavern/db");
    const db2 = await createDb2(":memory:");
    const out2 = await resolveSummaryPrompt(db2);
    expect(out).toBe(out2);
  });

  it("the default asset is authored for the prior-context strategy", async () => {
    const { createDb } = await import("@vibe-tavern/db");
    const db = await createDb(":memory:");
    const out = await resolveSummaryPrompt(db);
    expect(out).toContain("Prior summaries");
    expect(out.toLowerCase()).toContain("do not repeat");
  });
});

// ─── SUM-2: per-call sampler overrides thread to the executor, and the
// hardcoded maxOutputTokens=16384 is gone (absent override = inherit profile).
// Pins the service → nonstreamingProviderExecute boundary for sampler args
// and the service → assembler boundary for contextBudget. ─────────────────
describe("ChatSummaryService sampler override threading (SUM-2)", () => {
  it("inherits the profile sampler when no override is given (no hardcoded 16384)", async () => {
    capturedExecuteArgs = null;
    const service = makeSummaryService();

    await service.generateChatSummary({
      chatId: "chat_1",
      providerProfileId: "profile_1",
      summarizedFrom: 2,
      summarizedTo: 4,
    });

    expect(capturedExecuteArgs).toEqual({ overrideMaxTokens: undefined, overrideTemperature: undefined });
  });

  it("forwards temperature + maxOutputTokens overrides to the executor", async () => {
    capturedExecuteArgs = null;
    const service = makeSummaryService();

    await service.generateChatSummary({
      chatId: "chat_1",
      providerProfileId: "profile_1",
      summarizedFrom: 2,
      summarizedTo: 4,
      temperature: 0.3,
      maxOutputTokens: 8192,
    });

    expect(capturedExecuteArgs).toEqual({ overrideMaxTokens: 8192, overrideTemperature: 0.3 });
  });

  it("forwards a contextBudget override to the ranged assembler", async () => {
    capturedAssembleRangedArgs = null;
    const service = makeSummaryService();

    await service.generateChatSummary({
      chatId: "chat_1",
      providerProfileId: "profile_1",
      summarizedFrom: 2,
      summarizedTo: 4,
      contextBudget: 32768,
    });

    expect(capturedAssembleRangedArgs).toEqual({ contextBudget: 32768 });
  });

  it("does not inherit the profile contextBudget when no override is given", async () => {
    capturedAssembleRangedArgs = null;
    const service = makeSummaryService();

    await service.generateChatSummary({
      chatId: "chat_1",
      providerProfileId: "profile_1",
      summarizedFrom: 2,
      summarizedTo: 4,
    });

    // The profile carries contextBudget 1048576, but ranged summary must use its
    // own budget (null = unlimited assembler budget), never the profile's.
    expect(capturedAssembleRangedArgs).toEqual({ contextBudget: null });
  });

  it("drops the hardcoded 16384 from the legacy full-summary path too", async () => {
    capturedExecuteArgs = null;
    const service = makeSummaryService();

    await service.summarizeChat({
      chatId: "chat_1",
      providerProfileId: "profile_1",
      maxMessages: 20,
    });

    expect(capturedExecuteArgs).toEqual({ overrideMaxTokens: undefined, overrideTemperature: undefined });
  });
});

describe("ChatSummaryService attachment-free prompt characterization (CA-1c2)", () => {
  for (const path of ["full", "ranged"] as const) {
    it(`pins the whole prompt handed to execute for ${path} summaries`, async () => {
      capturedPrompt = null;
      const service = makeSummaryService();
      if (path === "full") {
        await service.summarizeChat({ chatId: "chat_1", providerProfileId: "profile_1", maxMessages: 20 });
      } else {
        await service.generateChatSummary({ chatId: "chat_1", providerProfileId: "profile_1", summarizedFrom: 1, summarizedTo: 2 });
      }
      expect(JSON.stringify(capturedPrompt)).toBe(JSON.stringify({
        layers: [
          { id: "character_base", text: "Character context" },
          { id: "prompt_preset_summary", text: "Summarize the case." },
        ],
        finalPayload: { messages: [
          { role: "system", content: "Character context", layerId: "character_base" },
          { role: "user", content: "Summarize the case.", layerId: "prompt_preset_summary" },
        ] },
      }));
    });
  }
});

describe("stored summary range", () => {
  for (const mode of ["rp", "coauthor"] as const) {
    it(`reads selected bodies only and preserves range order in ${mode}`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "vt-summary-window-"));
      const stores = await createStoreContainer(":memory:", dir);
      const runtime = new SessionRuntime(stores);
      const seed = await runtime.character.createFromScratch({ name: "Range probe", description: "A range probe." });
      const seedChat = (await stores.chats.getById(seed.activeChatId))!;
      const chat = (await runtime.chatLifecycle.createChatForCharacter(seedChat.characterId, mode)).activeChat;
      const row = (await stores.chats.getById(chat.id))!;
      const messages = [];
      for (const [role, content] of [["user", "Selected first"], ["assistant", "Selected last"], ["user", "Not in the range"]] as const) {
        messages.push(await stores.messages.addMessage({
          chatId: row.id, branchId: row.activeBranchId, role, authorType: role === "user" ? "user" : "character", content,
        }));
      }
      const fullBranch = spyOn(stores.messages, "getMessages");
      try {
        const { prompt } = await runtime.chatLifecycle.assembleRangedSummaryPrompt({
          chatId: brandId<ChatId>(row.id), model: "summary-model",
          summarizedFrom: messages[0].position + 1, summarizedTo: messages[1].position + 1,
        });
        const payload = prompt.finalPayload?.messages as Array<{ role: string; content: string }>;
        expect(payload.filter((message) => message.role !== "system").map((message) => message.content)).toEqual(
          messages.slice(0, 2).map((message) => message.content),
        );
        setTokenCountFn((text) => text.length);
        const estimate = {
          chatId: brandId<ChatId>(row.id), branchId: brandId<ChatBranchId>(row.activeBranchId), model: "summary-model",
          summarizedFrom: messages[0].position + 1, summarizedTo: messages[1].position + 1,
          contextBudget: 1,
        };
        const low = await runtime.chatLifecycle.estimateRangedSummaryBudget(estimate);
        expect(low).toEqual({ branchId: row.activeBranchId, inputTokens: expect.any(Number), contextBudget: 1 });
        expect(low.inputTokens).toBeGreaterThan(1);
        const high = await runtime.chatLifecycle.estimateRangedSummaryBudget({ ...estimate, contextBudget: 500_000 });
        expect(high.inputTokens).toBe(low.inputTokens);
        expect(high.contextBudget).toBe(500_000);
        const smaller = await runtime.chatLifecycle.estimateRangedSummaryBudget({ ...estimate, summarizedTo: estimate.summarizedFrom });
        expect(smaller.inputTokens).toBeLessThan(low.inputTokens);
        await expect(runtime.chatLifecycle.estimateRangedSummaryBudget({
          ...estimate, branchId: brandId<ChatBranchId>(seedChat.activeBranchId),
        })).rejects.toThrow("not found");
        expect(await stores.chatSummaries.listByChatBranch(row.id, row.activeBranchId)).toEqual([]);
        expect(fullBranch).not.toHaveBeenCalled();
      } finally {
        setTokenCountFn(() => 0);
        fullBranch.mockRestore();
      }
    });
  }
});

describe("ChatSummaryService attachment text at the executor boundary (CA-1c2)", () => {
  for (const path of ["full", "ranged", "auto", "without-loader"] as const) {
    it(`${path}: real stored history reaches execute as text only, with exclusions honored`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "vt-summary-attachments-"));
      try {
        const stores = await createStoreContainer(":memory:", dir);
        await Promise.all([stores.personas.ensureDefault(), stores.presets.ensureDefault(), stores.uiSettings.ensureDefaults()]);
        const runtime = new SessionRuntime(stores, { getActiveProviderProfile: async () => null });
        const created = await runtime.character.createFromScratch({ name: "SummaryProbe", description: "A probe", firstMessage: "Hello" });
        const activeChat = await stores.chats.getById(created.activeChatId);
        if (!activeChat) throw new Error("Missing seed chat");
        const file: Attachment = {
          id: "file_1", assetId: "text_asset", type: "file", name: "notes.md", mimeType: "text/markdown", sizeBytes: 10,
        };
        const attachments: Attachment[] = [
          file,
          { ...file, id: "image_1", assetId: "image_asset", type: "image", name: "scene.png", mimeType: "image/png", description: "A red tower" },
          { ...file, id: "excluded", assetId: "excluded_asset", name: "secret.md", includeInPrompt: false, description: "EXCLUDED CONTENT" },
          { ...file, id: "voice_1", type: "audio", name: "note.webm", mimeType: "audio/webm", description: "Spoken words" },
          { ...file, id: "old_voice", type: "audio", name: "old.webm", mimeType: "audio/webm" },
        ];
        const user = await stores.messages.addMessage({
          chatId: activeChat.id, branchId: activeChat.activeBranchId, role: "user", authorType: "user",
          content: "Read these", attachmentsJson: JSON.stringify(attachments),
        });
        await stores.messages.addMessage({
          chatId: activeChat.id, branchId: activeChat.activeBranchId, role: "assistant", authorType: "character", content: "Understood",
        });
        const profiles = makeProviderProfilesFixture({
          getProviderProfile: async () => makeProviderProfileRow({ id: "profile_1", providerPreset: "openai", defaultModel: "summary-model", bindPerModel: false }),
        });
        const calls: Array<Parameters<typeof nonstreamingProviderExecute>[0]> = [];
        const execute: typeof nonstreamingProviderExecute = async (input) => {
          calls.push(input);
          return { text: "A summary." } as Awaited<ReturnType<typeof nonstreamingProviderExecute>>;
        };
        const loaded: string[] = [];
        const load = async (id: string) => {
          loaded.push(id);
          if (id !== file.assetId) throw new Error("Only visible text files may load bytes");
          return Buffer.from("Full stored text\n");
        };
        const service = new ChatSummaryService(stores, runtime, profiles, null, execute, path === "without-loader" ? undefined : load);
        const input = { chatId: activeChat.id, providerProfileId: "profile_1" };
        if (path === "full" || path === "without-loader") {
          await service.summarizeChat({ ...input, maxMessages: 20 });
        } else if (path === "ranged") {
          await service.generateChatSummary({ ...input, summarizedFrom: 1, summarizedTo: 3 });
        } else {
          await stores.chats.updateMemorySettings(activeChat.id, {
            autoSummaryConfig: { ...activeChat.autoSummaryConfig, enabled: true, everyN: 1, useChatModel: false, providerProfileId: "profile_1" },
          });
          await service.triggerAutoSummary(activeChat.id);
        }
        expect(calls).toHaveLength(1);
        const call = calls[0]!;
        const messages = call.prompt.finalPayload?.messages as Array<{ role: string; messageId?: string; content: string; attachments?: Attachment[] }>;
        const fileBlock = path === "without-loader"
          ? "[Attached file: notes.md — file is no longer available]"
          : "[Attached file: notes.md]\nFull stored text\n";
        expect(messages.find((message) => message.messageId === user.id)?.content).toBe(
          `Read these\n\n${fileBlock}\n\n[Attached image: scene.png]\nA red tower\n\n[Voice message: note.webm]\nTranscript: Spoken words`,
        );
        expect(messages.every((message) => !("attachments" in message))).toBe(true);
        expect(JSON.stringify(call.prompt)).not.toContain("secret.md");
        expect(JSON.stringify(call.prompt)).not.toContain("EXCLUDED CONTENT");
        expect(JSON.stringify(call.prompt)).not.toContain("old.webm");
        expect(call.assetLoader).toBeUndefined();
        expect(call.visionModel).toBeUndefined();
        expect(call.voiceTranscriber).toBeUndefined();
        expect(loaded).toEqual(path === "without-loader" ? [] : [file.assetId]);
        expect((await stores.messages.getMessageById(user.id))?.attachmentsJson).toBe(JSON.stringify(attachments));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("summary attachment rewrite preservation (CA-1c2)", () => {
  it("keeps attachment-free history, tool calls, metadata and trace byte-identical", async () => {
    const prompt: AssemblePromptResponse = {
      ...summaryPrompt,
      finalPayload: { messages: [
        { role: "user", content: "  Original\n", messageId: "user_1" },
        { role: "assistant", content: "", toolCalls: [{ type: "tool-call", toolCallId: "call_1", toolName: "lookup", input: {} }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "call_1", toolName: "lookup", output: "result" }] },
      ], metadata: { keep: true } },
    };
    const before = JSON.stringify(prompt);
    const result = await withSummaryAttachmentsAsText(prompt);
    expect(result).toBe(prompt);
    expect(JSON.stringify(result)).toBe(before);
  });

  it("removes empty and playback-only attachment fields without adding blank text or mutating history", async () => {
    const prompt: AssemblePromptResponse = {
      ...summaryPrompt,
      finalPayload: { messages: [
        { role: "user", messageId: "empty", content: "  Original\n", attachments: [] },
        { role: "user", messageId: "music", content: "", attachments: [
          { id: "music", assetId: "music_asset", type: "audio", name: "music.mp3", mimeType: "audio/mp3", sizeBytes: 1, purpose: "music", description: "Ignore" },
        ] },
      ], metadata: { keep: true } },
    };
    const before = JSON.stringify(prompt);
    const result = await withSummaryAttachmentsAsText(prompt);
    expect(result.finalPayload).toEqual({ messages: [
      { role: "user", messageId: "empty", content: "  Original\n" },
      { role: "user", messageId: "music", content: "" },
    ], metadata: { keep: true } });
    expect(result.layers).toBe(prompt.layers);
    expect(JSON.stringify(prompt)).toBe(before);
  });
});
