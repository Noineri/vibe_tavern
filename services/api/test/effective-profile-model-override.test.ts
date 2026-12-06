import { describe, it, expect } from "bun:test";
import {
  CHAT_MODE,
  COAUTHOR_GENERATION_DEFAULTS,
  GENERATION_MODE,
  resolveEffectiveSettings,
  type ChatMode,
  type ModelSettingsOverlay,
  type StoredProviderProfileRecord,
} from "@vibe-tavern/domain";
import type { ProviderProfileService } from "../src/domain/providers/provider-profile-service.js";
import { createDb, UiSettingsStore, type StoreContainer } from "@vibe-tavern/db";
import type { SessionRuntime } from "../src/runtime/session/session-runtime.js";
import type { LiveChatOrchestrator } from "../src/domain/chat/live-chat-orchestrator.js";
import type { ChatSummaryService } from "../src/domain/chat/chat-summary-service.js";
import type { AssetService } from "../src/domain/asset/asset-service.js";
import { ChatAdapter } from "../src/api/adapters/chat-adapter.js";
import { makeChatRow } from "./insights-test-builders.js";
import { strictTestDouble } from "./strict-test-double.js";
import { makeProviderProfileRow } from "./copilot-test-builders.js";

/**
 * Characterization test for the per-request MODEL OVERRIDE path (Wave Q1a).
 *
 * The chat-adapter's `resolveEffectiveProfileOrThrow(modelOverride?)` is the
 * generation-boundary chokepoint. When the queue/regenerate supplies an
 * override model, the overlay MUST be loaded for THAT model (not the profile's
 * defaultModel) — otherwise the override model's per-model samplers/budget
 * (Waves 0-6) are silently lost and the queue collides with per-model binding.
 *
 * This test pins two invariants:
 *  1. No override → identical behavior to today (overlay for defaultModel,
 *     defaultModel re-pinned to base).
 *  2. Override → overlay fetched for the override model; returned profile's
 *     defaultModel === override; overlay values (temperature) come from the
 *     override model's overlay.
 */

function makeBase(over: Partial<StoredProviderProfileRecord> = {}): StoredProviderProfileRecord {
  return makeProviderProfileRow({
    id: "prof_1", name: "base", providerPreset: "openaiCompat",
    coauthorTransport: "chat_completions",
    endpoint: "http://localhost", apiKey: "sk-test",
    defaultModel: "gpt-4o",
    contextBudget: 16000, pinContextBudget: false, bindPerModel: true,
    maxTokens: 2000, temperature: 1, topP: 1, topK: 0, minP: 0, topA: 0,
    typicalP: 1, tfsZ: 1, repeatLastN: 0, mirostat: 0, mirostatTau: 5, mirostatEta: 0.1,
    dryMultiplier: 0, dryBase: 1.75, dryAllowedLength: 2, drySequenceBreakers: [],
    xtcThreshold: 0.1, xtcProbability: 0, frequencyPenalty: 0, presencePenalty: 0,
    repetitionPenalty: 1, stopSequences: [], logitBias: [], seed: null,
    reasoningEffort: "auto", showReasoning: false, streamResponse: true,
    customSamplers: true, isActive: true, visionModel: null,
    createdAt: "0", updatedAt: "0",
    ...over,
  });
}

/** Tracks which modelId the adapter requested an overlay for, per model. */
function makeProfileService(opts: {
  base?: StoredProviderProfileRecord;
  /** Per-model overlays the fixture resolves; a missing key means "no row"
   *  (the service double returns null, matching getProviderModelSettings). */
  overlays?: Record<string, ModelSettingsOverlay>;
  /** Extra profiles resolvable by id (for Co-Author binding tests). */
  profilesById?: Record<string, StoredProviderProfileRecord>;
}): { service: ProviderProfileService; requestedFor: string[] } {
  const base = opts.base ?? makeBase();
  const requestedFor: string[] = [];
  const service = strictTestDouble<ProviderProfileService>(
    {
      resolveActiveProviderProfile: async () => base,
      getProviderProfileForActivity: async (id) => opts.profilesById?.[id] ?? null,
      getProviderModelSettings: async (_providerProfileId, modelId) => {
        requestedFor.push(modelId);
        const overlay = opts.overlays?.[modelId];
        if (overlay === undefined) return null;
        // The real ProviderModelSettingsRecord — the resolver reads
        // `.settings` only (chat-adapter.ts:787); the identity columns are
        // inert but required by the contract the erasure hid.
        return {
          id: `pms_${modelId}`,
          providerProfileId: base.id,
          modelId,
          settings: overlay,
          createdAt: "0",
          updatedAt: "0",
        };
      },
    },
    "effective-profile ProviderProfileService",
  );
  return { service, requestedFor };
}

/** Typed accessor for the private generation-boundary method (test-only).
 *  TS hides a private member from the class's public type, so the probe reads
 *  the prototype-bound implementation and the annotation documents the EXACT
 *  production signature (chat-adapter.ts resolveEffectiveProfileOrThrow). */
type AdapterInternals = {
  resolveEffectiveProfileOrThrow(options?: { chatId?: string; modelOverride?: string | null }): Promise<{ profile: StoredProviderProfileRecord & { defaultModel: string }; transport: import("@vibe-tavern/domain").CoauthorTransport }>;
};

function makeAdapter(service: ProviderProfileService, stores?: StoreContainer): AdapterInternals {
  // The other five constructor deps are never touched by the resolver — each
  // rides a strict double that throws a labeled error if a path ever reaches
  // one (the erased `null as unknown as X` args before).
  const adapter = new ChatAdapter(
    stores ?? strictTestDouble<StoreContainer>({}, "ChatAdapter stores (no-chatId resolver path)"),
    strictTestDouble<SessionRuntime>({}, "ChatAdapter sessionRuntime (resolver fixture)"),
    strictTestDouble<LiveChatOrchestrator>({}, "ChatAdapter liveChatOrchestrator (resolver fixture)"),
    strictTestDouble<ChatSummaryService>({}, "ChatAdapter chatSummaryService (resolver fixture)"),
    service,
    strictTestDouble<AssetService>({}, "ChatAdapter assetService (resolver fixture)"),
    // Required by the ctor; never called by resolveEffectiveProfileOrThrow.
    async () => {
      throw new Error("transcribeSttAudio is not wired in the effective-profile fixture");
    },
  );
  const resolveEffectiveProfileOrThrow: AdapterInternals["resolveEffectiveProfileOrThrow"] = Reflect.get(
    ChatAdapter.prototype,
    "resolveEffectiveProfileOrThrow",
  );
  return { resolveEffectiveProfileOrThrow: (options) => resolveEffectiveProfileOrThrow.call(adapter, options) };
}

describe("Q1a: resolveEffectiveProfileOrThrow(modelOverride?)", () => {
  it("no override → overlay fetched for defaultModel, defaultModel re-pinned to base (unchanged behavior)", async () => {
    const { service, requestedFor } = makeProfileService({
      overlays: { "gpt-4o": { temperature: 0.4 } },
    });
    const adapter = makeAdapter(service);

    const { profile: effective } = await adapter.resolveEffectiveProfileOrThrow();

    expect(requestedFor).toEqual(["gpt-4o"]);
    expect(effective.defaultModel).toBe("gpt-4o");
    expect(effective.temperature).toBe(0.4); // overlay applied
  });

  it("override model → overlay fetched for the OVERRIDE model, not the defaultModel", async () => {
    const { service, requestedFor } = makeProfileService({
      overlays: {
        "gpt-4o": { temperature: 0.4 },
        "claude-sonnet": { temperature: 0.1, contextBudget: 200000 },
      },
    });
    const adapter = makeAdapter(service);

    const { profile: effective } = await adapter.resolveEffectiveProfileOrThrow({ modelOverride: "claude-sonnet" });

    expect(requestedFor).toEqual(["claude-sonnet"]); // NOT "gpt-4o" — the critical invariant
    expect(effective.defaultModel).toBe("claude-sonnet"); // override becomes the target model
    expect(effective.temperature).toBe(0.1); // override model's overlay won
    expect(effective.contextBudget).toBe(200000);
  });

  it("override model with NO bound overlay → base inherited, defaultModel === override", async () => {
    const { service, requestedFor } = makeProfileService({
      base: makeBase({ temperature: 0.7 }),
      overlays: {}, // no overlay for the override model
    });
    const adapter = makeAdapter(service);

    const { profile: effective } = await adapter.resolveEffectiveProfileOrThrow({ modelOverride: "some-unbound-model" });

    expect(requestedFor).toEqual(["some-unbound-model"]);
    expect(effective.defaultModel).toBe("some-unbound-model");
    expect(effective.temperature).toBe(0.7); // base inherited (null overlay)
  });

  it("override model when bindPerModel=false → no overlay lookup at all, defaultModel === override", async () => {
    const { service, requestedFor } = makeProfileService({
      base: makeBase({ bindPerModel: false, temperature: 0.8 }),
    });
    const adapter = makeAdapter(service);

    const { profile: effective } = await adapter.resolveEffectiveProfileOrThrow({ modelOverride: "llama-3" });

    expect(requestedFor).toEqual([]); // bindPerModel off → skip overlay entirely
    expect(effective.defaultModel).toBe("llama-3");
    expect(effective.temperature).toBe(0.8); // pure base
  });

  it("no override when bindPerModel=false → base values returned, no overlay lookup", async () => {
    // Pins the exact early-return: with no override and binding off, the adapter
    // skips the overlay lookup entirely and returns the base profile's values.
    // (It still goes through resolveActiveProfileOrThrow which narrows defaultModel,
    // so we assert values + zero overlay requests, not reference identity.)
    const base = makeBase({ bindPerModel: false, temperature: 0.9, defaultModel: "gpt-4o" });
    const { service, requestedFor } = makeProfileService({ base });
    const adapter = makeAdapter(service);

    const { profile: effective } = await adapter.resolveEffectiveProfileOrThrow();

    expect(requestedFor).toEqual([]); // no overlay work
    expect(effective.defaultModel).toBe("gpt-4o");
    expect(effective.temperature).toBe(0.9); // base value, untouched
  });

  it("resolveEffectiveSettings composition is unaffected (regression guard for the pure helper)", () => {
    // Belt-and-suspenders: the override path still routes through the SAME pure
    // resolveEffectiveSettings as the no-override path, so overlay merge semantics
    // (stop-sequences replace, absent fields inherit) cannot diverge between paths.
    const base = makeBase({ temperature: 1, stopSequences: ["a"] });
    const overlay: ModelSettingsOverlay = { temperature: 0.2, stopSequences: ["b"] };
    expect(resolveEffectiveSettings(base, overlay).temperature).toBe(0.2);
    expect(resolveEffectiveSettings(base, overlay).stopSequences).toEqual(["b"]);
  });
});

// ─── Co-Author generation boundary (CG-2) ─────────────────────────────────

/** The three stores the Co-Author resolver reads, over a fresh template
 *  `:memory:` db per call. `uiSettings.get` is the REAL store so the fixture
 *  carries production's ONE defaults derivation (the empty-row shape incl.
 *  the bound `coauthorProviderId`) instead of a hand-forked defaults copy. */
async function makeStores(opts: {
  mode?: ChatMode;
  coauthorProviderId?: string | null;
  coauthorSettings?: { modelName: string | null; settings: ModelSettingsOverlay } | null;
}): Promise<StoreContainer> {
  const ui = new UiSettingsStore(await createDb(":memory:"));
  await ui.update({ coauthorProviderId: opts.coauthorProviderId ?? null });
  return strictTestDouble<StoreContainer>(
    {
      uiSettings: { get: () => ui.get() },
      chats: { getById: async () => makeChatRow({ id: "chat_1", mode: opts.mode ?? CHAT_MODE.rp }) },
      coauthorSettings: {
        getByProviderId: async (providerProfileId) =>
          opts.coauthorSettings
            ? {
                providerProfileId,
                modelName: opts.coauthorSettings.modelName,
                settings: opts.coauthorSettings.settings,
                sortOrder: null,
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
              }
            : null,
      },
    },
    "effective-profile stores (Co-Author resolver)",
  );
}

describe("CG-2: Co-Author generation boundary", () => {
  const coauthorProfile = makeBase({
    id: "prof_coauthor",
    name: "coauthor-profile",
    endpoint: "https://coauthor.example/v1",
    apiKey: "coauthor-key",
    defaultModel: "coauthor-default",
    generationMode: GENERATION_MODE.completion,
    bindPerModel: true,
    tokenPadding: 999,
    contextBudget: 8_000,
    maxTokens: 111,
    temperature: 0.5,
    reasoningEffort: "high",
  });
  const rpProfile = makeBase({
    id: "prof_1",
    name: "rp-active",
    defaultModel: "gpt-4o",
    contextBudget: 16_000,
    maxTokens: 2_000,
    temperature: 1,
    reasoningEffort: "auto",
  });

  it("honors a per-request regenerate model override without inheriting RP settings", async () => {
    const { service, requestedFor } = makeProfileService({
      base: rpProfile,
      profilesById: { prof_coauthor: coauthorProfile },
    });
    const adapter = makeAdapter(service, await makeStores({
      mode: "coauthor",
      coauthorProviderId: "prof_coauthor",
      coauthorSettings: {
        modelName: "coauthor-model",
        settings: { temperature: 0.23, maxTokens: 1_200, contextBudget: 24_000, reasoningEffort: "low" },
      },
    }));

    const { profile: effective, transport } = await adapter.resolveEffectiveProfileOrThrow({ chatId: "chat_1", modelOverride: "regenerate-model" });

    expect(effective.id).toBe("prof_coauthor");
    expect(effective.endpoint).toBe("https://coauthor.example/v1");
    expect(effective.apiKey).toBe("coauthor-key");
    expect(effective.defaultModel).toBe("regenerate-model");
    expect(effective.generationMode).toBe(GENERATION_MODE.chat);
    expect(effective.temperature).toBe(0.23);
    expect(effective.maxTokens).toBe(1_200);
    expect(effective.contextBudget).toBe(24_000);
    expect(effective.reasoningEffort).toBe("low");
    expect(effective.bindPerModel).toBe(false);
    expect(effective.tokenPadding).toBe(0);
    expect(transport).toBe("chat_completions");
    expect(requestedFor).toEqual([]);
  });

  it("is unchanged when RP temperature, limits, context budget, or reasoning change", async () => {
    const coauthorSettings = { modelName: "coauthor-model", settings: { temperature: 0.23, maxTokens: 1_200, contextBudget: 24_000, reasoningEffort: "low" } };
    const first = makeProfileService({ base: rpProfile, profilesById: { prof_coauthor: coauthorProfile } });
    const second = makeProfileService({
      base: makeBase({ temperature: 1.7, maxTokens: 9_000, contextBudget: 500_000, reasoningEffort: "high" }),
      profilesById: { prof_coauthor: coauthorProfile },
    });
    const stores = await makeStores({ mode: "coauthor", coauthorProviderId: "prof_coauthor", coauthorSettings });

    const before = await makeAdapter(first.service, stores).resolveEffectiveProfileOrThrow({ chatId: "chat_1" });
    const after = await makeAdapter(second.service, stores).resolveEffectiveProfileOrThrow({ chatId: "chat_1" });

    expect(before.profile.defaultModel).toBe("coauthor-model");
    expect(after.profile).toEqual(before.profile);
  });

  it("keeps each connection's settings independent", async () => {
    const secondProfile = makeBase({ id: "prof_second", defaultModel: "second-default", temperature: 0.91 });
    const first = makeProfileService({ base: rpProfile, profilesById: { prof_coauthor: coauthorProfile } });
    const second = makeProfileService({ base: rpProfile, profilesById: { prof_second: secondProfile } });

    const firstResolved = await makeAdapter(first.service, await makeStores({
      mode: "coauthor",
      coauthorProviderId: "prof_coauthor",
      coauthorSettings: { modelName: "first-model", settings: { temperature: 0.11, maxTokens: 111 } },
    })).resolveEffectiveProfileOrThrow({ chatId: "chat_1" });
    const secondResolved = await makeAdapter(second.service, await makeStores({
      mode: "coauthor",
      coauthorProviderId: "prof_second",
      coauthorSettings: { modelName: "second-model", settings: { temperature: 0.89, maxTokens: 222 } },
    })).resolveEffectiveProfileOrThrow({ chatId: "chat_1" });

    expect(firstResolved.profile.defaultModel).toBe("first-model");
    expect(firstResolved.profile.temperature).toBe(0.11);
    expect(firstResolved.profile.maxTokens).toBe(111);
    expect(secondResolved.profile.defaultModel).toBe("second-model");
    expect(secondResolved.profile.temperature).toBe(0.89);
    expect(secondResolved.profile.maxTokens).toBe(222);
  });

  it("uses Co-Author defaults when the bound connection has no settings row", async () => {
    const { service } = makeProfileService({ base: rpProfile, profilesById: { prof_coauthor: coauthorProfile } });
    const adapter = makeAdapter(service, await makeStores({ mode: "coauthor", coauthorProviderId: "prof_coauthor" }));

    const { profile: effective } = await adapter.resolveEffectiveProfileOrThrow({ chatId: "chat_1" });

    expect(effective.defaultModel).toBe("coauthor-default");
    expect(effective.temperature).toBe(COAUTHOR_GENERATION_DEFAULTS.temperature);
    expect(effective.maxTokens).toBe(COAUTHOR_GENERATION_DEFAULTS.maxTokens);
    expect(effective.contextBudget).toBe(COAUTHOR_GENERATION_DEFAULTS.contextBudget);
  });

  it("fails closed with a stable code for unbound and deleted Co-Author connections", async () => {
    const calls: string[] = [];
    const { service } = makeProfileService({ base: rpProfile, profilesById: {} });
    // The strict double proxies sets straight through to its target, so the
    // call-tracking override is a plain typed write (the erased
    // `as unknown as { … }` re-spell before).
    service.resolveActiveProviderProfile = async () => {
      calls.push("rp");
      return rpProfile;
    };

    const unbound = makeAdapter(service, await makeStores({ mode: "coauthor", coauthorProviderId: null }));
    const dangling = makeAdapter(service, await makeStores({ mode: "coauthor", coauthorProviderId: "prof_deleted" }));

    for (const adapter of [unbound, dangling]) {
      await expect(adapter.resolveEffectiveProfileOrThrow({ chatId: "chat_1" })).rejects.toMatchObject({
        kind: "Validation",
        details: { code: "coauthor_model_required" },
      });
    }
    expect(calls).toEqual([]);
  });

  it("leaves RP requests on the existing per-model resolution path", async () => {
    const { service, requestedFor } = makeProfileService({
      base: rpProfile,
      profilesById: { prof_coauthor: coauthorProfile },
      overlays: { "gpt-4o": { temperature: 0.4 } },
    });
    const adapter = makeAdapter(service, await makeStores({
      mode: "rp",
      coauthorProviderId: "prof_coauthor",
      coauthorSettings: { modelName: "coauthor-model", settings: { temperature: 0.23 } },
    }));

    const { profile: effective } = await adapter.resolveEffectiveProfileOrThrow({ chatId: "chat_1" });

    expect(effective.id).toBe("prof_1");
    expect(effective.defaultModel).toBe("gpt-4o");
    expect(effective.temperature).toBe(0.4);
    expect(requestedFor).toEqual(["gpt-4o"]);
  });
});
