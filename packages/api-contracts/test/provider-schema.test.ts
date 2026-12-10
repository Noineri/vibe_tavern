import { describe, expect, it } from "bun:test";
import { z } from "zod";
import {
  testProviderDraftSchema,
  saveProviderDraftSchema,
  updateProviderProfileSchema,
  favoriteProviderModelSchema,
  fetchModelsSchema,
  testChatSchema,
  testChatProfileSchema,
  tokenizeSchema,
  modelSettingsOverlaySchema,
  openRouterModelPreferencesSchema,
  samplerPresetPayloadSchema,
} from "../src/schemas/provider-schema.js";
import { COAUTHOR_TRANSPORT, PHRASE_REP_PEN, PROXY_MODE, SAMPLER_FIELDS, THINKING_MODE, type SamplerFieldId } from "@vibe-tavern/domain";

/**
 * Characterization tests for the provider schemas.
 *
 * These pin the load-bearing constraints so a silent change (a dropped
 * `.nullable()` / `.optional()`, a loosened bias boundary, an int → number
 * flip) is caught here rather than in a broken provider-config request on
 * either side of the frontend↔backend contract.
 *
 * See `character-schema.test.ts` for the shared pattern: `safeParse`
 * everywhere, an `expectReject` helper typed over
 * `ZodSafeParseResult<unknown>`, inline factories, and explicit
 * nullable().optional() three-state cells.
 */

// --- helpers ----------------------------------------------------------------

/**
 * Asserts a `safeParse` result is a rejection and (defensively) that it carries
 * at least one issue. Generic over the parsed type so it works for any schema.
 */
function expectReject(result: z.ZodSafeParseResult<unknown>) {
  expect(result.success).toBe(false);
  if (!result.success) {
    expect(result.error.issues.length).toBeGreaterThan(0);
  }
}

// --- factories --------------------------------------------------------------

/**
 * Minimal valid payload for saveProviderDraftSchema. Only the three required
 * providerCore fields (name, providerPreset, endpoint) are set — every sampler
 * field is optional and omitted to keep the baseline lean.
 */
function validSaveDraft() {
  return {
    name: "My Provider",
    providerPreset: "openai",
    endpoint: "https://api.example.com",
  };
}

// --- testProviderDraftSchema ------------------------------------------------

describe("testProviderDraftSchema", () => {
  it("accepts an empty payload (every field optional)", () => {
    expect(testProviderDraftSchema.safeParse({}).success).toBe(true);
  });

  it("accepts all three fields populated", () => {
    const payload = { endpoint: "https://e", apiKey: "k", providerType: "openai" };
    expect(testProviderDraftSchema.safeParse(payload).success).toBe(true);
  });

  // Loose probe schema: endpoint/apiKey/providerType are `.string().optional()`
  // — NOT nullable. Pin the asymmetry so it never silently becomes nullable.
  it("treats endpoint/apiKey/providerType as optional-string but rejects null", () => {
    for (const field of ["endpoint", "apiKey", "providerType"] as const) {
      expect(testProviderDraftSchema.safeParse({ [field]: "x" }).success).toBe(true);
      expect(testProviderDraftSchema.safeParse({ [field]: undefined }).success).toBe(true);
      expectReject(testProviderDraftSchema.safeParse({ [field]: null }));
      expectReject(testProviderDraftSchema.safeParse({ [field]: 42 }));
    }
  });
});

// --- saveProviderDraftSchema ------------------------------------------------

describe("saveProviderDraftSchema", () => {
  it("accepts the minimal factory (name/providerPreset/endpoint only)", () => {
    expect(saveProviderDraftSchema.safeParse(validSaveDraft()).success).toBe(true);
  });

  it("accepts the factory plus an optional id", () => {
    const payload = { ...validSaveDraft(), id: "prov_1" };
    expect(saveProviderDraftSchema.safeParse(payload).success).toBe(true);
  });

  it("accepts only the closed Co-Author transport values", () => {
    const base = validSaveDraft();
    expect(saveProviderDraftSchema.safeParse({ ...base, coauthorTransport: COAUTHOR_TRANSPORT.chatCompletions }).success).toBe(true);
    expect(saveProviderDraftSchema.safeParse({ ...base, coauthorTransport: COAUTHOR_TRANSPORT.responses }).success).toBe(true);
    expectReject(saveProviderDraftSchema.safeParse({ ...base, coauthorTransport: "auto" }));
  });

  it("rejects an empty payload (missing required name/providerPreset/endpoint)", () => {
    expectReject(saveProviderDraftSchema.safeParse({}));
  });

  it("rejects an empty name (min(1))", () => {
    expectReject(
      saveProviderDraftSchema.safeParse({
        name: "",
        providerPreset: "p",
        endpoint: "e",
      }),
    );
  });

  it("rejects a payload missing providerPreset", () => {
    const { providerPreset: _omit, ...rest } = validSaveDraft();
    expectReject(saveProviderDraftSchema.safeParse(rest));
  });

  it("rejects a payload missing endpoint", () => {
    const { endpoint: _omit, ...rest } = validSaveDraft();
    expectReject(saveProviderDraftSchema.safeParse(rest));
  });

  // apiKey: `.string().nullable().optional()` — the canonical three-state cell.
  it("treats apiKey as nullable+optional (null/undefined/string ok, number rejected)", () => {
    const base = validSaveDraft();
    expect(saveProviderDraftSchema.safeParse({ ...base, apiKey: null }).success).toBe(true);
    expect(saveProviderDraftSchema.safeParse({ ...base, apiKey: undefined }).success).toBe(true);
    expect(saveProviderDraftSchema.safeParse({ ...base, apiKey: "sk-xxx" }).success).toBe(true);
    expectReject(saveProviderDraftSchema.safeParse({ ...base, apiKey: 42 }));
  });

  // contextBudget: `.number().nullable().optional()` — three-state cell.
  it("treats contextBudget as nullable+optional (null/undefined/number ok, string rejected)", () => {
    const base = validSaveDraft();
    expect(saveProviderDraftSchema.safeParse({ ...base, contextBudget: null }).success).toBe(true);
    expect(saveProviderDraftSchema.safeParse({ ...base, contextBudget: undefined }).success).toBe(true);
    expect(saveProviderDraftSchema.safeParse({ ...base, contextBudget: 8192 }).success).toBe(true);
    expectReject(saveProviderDraftSchema.safeParse({ ...base, contextBudget: "8192" }));
  });

  // Other nullable+optional string fields (defaultModel, seed, visionModel).
  it("treats defaultModel/seed/visionModel as nullable+optional", () => {
    const base = validSaveDraft();
    const baseParsed = saveProviderDraftSchema.parse(base);
    for (const field of ["defaultModel", "seed", "visionModel"] as const) {
      expect(field in baseParsed).toBe(false);

      const asNull = saveProviderDraftSchema.parse({ ...base, [field]: null });
      expect(asNull[field]).toBeNull();

      const asUndefined = saveProviderDraftSchema.parse({ ...base, [field]: undefined });
      expect(asUndefined[field]).toBeUndefined();

      const asString = saveProviderDraftSchema.parse({ ...base, [field]: "x" });
      expect(asString[field]).toBe("x");

      expectReject(saveProviderDraftSchema.safeParse({ ...base, [field]: 123 }));
      expectReject(saveProviderDraftSchema.safeParse({ ...base, [field]: true }));
    }
  });

  // logitBias: array of { tokenId: int, bias: -100..100 }. Pin both boundaries.
  it("accepts a valid logitBias entry and pins the bias boundaries (-100 and 100)", () => {
    const base = validSaveDraft();
    expect(
      saveProviderDraftSchema.safeParse({ ...base, logitBias: [{ tokenId: 1, bias: 50 }] }).success,
    ).toBe(true);
    expect(
      saveProviderDraftSchema.safeParse({ ...base, logitBias: [{ tokenId: 1, bias: -100 }] }).success,
    ).toBe(true);
    expect(
      saveProviderDraftSchema.safeParse({ ...base, logitBias: [{ tokenId: 1, bias: 100 }] }).success,
    ).toBe(true);
  });

  it("rejects logitBias bias above 100 and below -100", () => {
    const base = validSaveDraft();
    expectReject(
      saveProviderDraftSchema.safeParse({ ...base, logitBias: [{ tokenId: 1, bias: 200 }] }),
    );
    expectReject(
      saveProviderDraftSchema.safeParse({ ...base, logitBias: [{ tokenId: 1, bias: -101 }] }),
    );
    expectReject(
      saveProviderDraftSchema.safeParse({ ...base, logitBias: [{ tokenId: 1, bias: 101 }] }),
    );
  });

  it("rejects a non-integer tokenId in logitBias", () => {
    const base = validSaveDraft();
    expectReject(
      saveProviderDraftSchema.safeParse({ ...base, logitBias: [{ tokenId: 1.5, bias: 0 }] }),
    );
  });

  it("accepts logitBias entries with optional text/sourceText/model fields", () => {
    const base = validSaveDraft();
    const payload = {
      ...base,
      logitBias: [{ tokenId: 5, bias: -10, text: "foo", sourceText: "bar", model: "gpt-x" }],
    };
    expect(saveProviderDraftSchema.safeParse(payload).success).toBe(true);
  });
});

// --- updateProviderProfileSchema --------------------------------------------

describe("updateProviderProfileSchema", () => {
  // providerCoreSchema.partial() — every field optional.
  it("accepts an empty patch (every field optional)", () => {
    expect(updateProviderProfileSchema.safeParse({}).success).toBe(true);
  });

  it("accepts a single-field patch", () => {
    expect(updateProviderProfileSchema.safeParse({ name: "Renamed" }).success).toBe(true);
  });

  it("accepts a nullable+optional apiKey patch (null allowed on update)", () => {
    expect(updateProviderProfileSchema.safeParse({ apiKey: null }).success).toBe(true);
    expect(updateProviderProfileSchema.safeParse({ apiKey: "sk-x" }).success).toBe(true);
    expectReject(updateProviderProfileSchema.safeParse({ apiKey: 1 }));
  });

  // Even the formerly-required name is optional on update (partial()).
  it("does not require name on update (partial)", () => {
    expect(updateProviderProfileSchema.safeParse({ endpoint: "https://e" }).success).toBe(true);
  });

  // bias boundaries survive into the partial schema.
  it("pins logitBias bias boundaries on the update schema too", () => {
    expect(
      updateProviderProfileSchema.safeParse({ logitBias: [{ tokenId: 1, bias: -100 }] }).success,
    ).toBe(true);
    expect(
      updateProviderProfileSchema.safeParse({ logitBias: [{ tokenId: 1, bias: 100 }] }).success,
    ).toBe(true);
    expectReject(
      updateProviderProfileSchema.safeParse({ logitBias: [{ tokenId: 1, bias: 101 }] }),
    );
  });
});

describe("OpenRouter model preferences", () => {
  it("preserves old payloads without adding a map or paid defaults", () => {
    expect(saveProviderDraftSchema.parse(validSaveDraft())).not.toHaveProperty("openRouterModelPreferences");
    expect(updateProviderProfileSchema.parse({})).not.toHaveProperty("openRouterModelPreferences");
    const map = { "vendor/model": { expiryWarningEnabled: true, warmingLimitUsd: "0.10", warmingLimitMinutes: "30" } };
    expect(saveProviderDraftSchema.parse({ ...validSaveDraft(), openRouterModelPreferences: map }).openRouterModelPreferences).toEqual(map);
    expect(openRouterModelPreferencesSchema.parse(map)["vendor/model"]).not.toHaveProperty("warmingEnabled");
  });

  it("round-trips independent partial model edits and explicit Auto", () => {
    const map = {
      "vendor/model": { routeTag: "provider/region", cache: { enabled: true, ttl: "1h" as const }, warmingEnabled: true, warmingLimitUsd: "0.10", warmingLimitMinutes: "30" },
      "other/model": { routeTag: null, expiryWarningEnabled: true },
      "third/model": { warmingEnabled: false },
    };
    expect(updateProviderProfileSchema.parse({ bindPerModel: false, openRouterModelPreferences: map }).openRouterModelPreferences).toEqual(map);
    expect(openRouterModelPreferencesSchema.parse({ "vendor/model": { routeTag: "provider" } })).toEqual({ "vendor/model": { routeTag: "provider" } });
    expect(openRouterModelPreferencesSchema.parse({ "vendor/model": {} })).toEqual({ "vendor/model": {} });
  });

  it("rejects unknown fields, invalid keys, tags, cache choices and opt-ins", () => {
    for (const map of [
      { "": {} }, { model: { extra: true } }, { model: { routeTag: "" } },
      { model: { routeTag: 1 } }, { model: { cache: { enabled: true } } },
      { model: { cache: { enabled: true, ttl: "10m" } } },
      { model: { cache: { enabled: false, ttl: "5m", extra: true } } },
      { model: { expiryWarningEnabled: 1 } }, { model: { warmingEnabled: "true" } },
    ]) expectReject(openRouterModelPreferencesSchema.safeParse(map));
  });

  it("requires valid explicit exact limits when warming is enabled", () => {
    for (const value of ["0", "0.00", "-1", "+1", "01", ".1", "1.", "1e-2", " 1", 0.1]) {
      expectReject(openRouterModelPreferencesSchema.safeParse({ model: { warmingLimitUsd: value } }));
    }
    for (const value of ["0", "01", "1.0", "-1", "1e2", 30]) {
      expectReject(openRouterModelPreferencesSchema.safeParse({ model: { warmingLimitMinutes: value } }));
    }
    for (const preference of [
      { warmingEnabled: true },
      { warmingEnabled: true, warmingLimitUsd: "0.10" },
      { warmingEnabled: true, warmingLimitMinutes: "30" },
      { warmingEnabled: true, warmingLimitUsd: "0", warmingLimitMinutes: "30" },
    ]) expectReject(openRouterModelPreferencesSchema.safeParse({ model: preference }));
    expect(openRouterModelPreferencesSchema.safeParse({ model: { warmingEnabled: true, warmingLimitUsd: "0.00000000001", warmingLimitMinutes: "1" } }).success).toBe(true);
  });

  it("accepts only absent, null, or integer warming attempt limits from 1 to 99", () => {
    for (const value of [undefined, null, 1, 3, 99]) {
      expect(openRouterModelPreferencesSchema.safeParse({ model: { warmingLimitAttempts: value } }).success).toBe(true);
    }
    for (const value of [0, 100, -1, 1.5, "3"]) {
      expectReject(openRouterModelPreferencesSchema.safeParse({ model: { warmingLimitAttempts: value } }));
    }
  });

  it("accepts explicit blank and independent canonical caps only with a valid saved duration for ON", () => {
    for (const usd of [null, "0.01"]) for (const attempts of [null, 8]) {
      const model = { warmingEnabled: true, warmingLimitMinutes: "30", warmingIntervalSeconds: 420, warmingCaps: { usd, attempts } };
      expect(openRouterModelPreferencesSchema.parse({ model })).toEqual({ model });
    }
    expect(openRouterModelPreferencesSchema.parse({ model: { warmingCaps: { usd: "0.100", attempts: null } } })).toEqual({ model: { warmingCaps: { usd: "0.1", attempts: null } } });
    for (const patch of [
      { warmingIntervalSeconds: 0 }, { warmingIntervalSeconds: 1.5 }, { warmingIntervalSeconds: "270" },
      { warmingCaps: null }, { warmingCaps: { usd: null } }, { warmingCaps: { usd: "", attempts: null } },
      { warmingCaps: { usd: "1", attempts: 100 } }, { warmingEnabled: true, warmingCaps: { usd: null, attempts: null } },
    ]) expectReject(openRouterModelPreferencesSchema.safeParse({ model: patch }));
  });

  it("does not add preferences to the sampler clipboard", () => {
    expect(samplerPresetPayloadSchema.parse({ temperature: 0.7, openRouterModelPreferences: { model: { warmingEnabled: false } } })).toEqual({ temperature: 0.7 });
  });
});

// --- favoriteProviderModelSchema --------------------------------------------

describe("favoriteProviderModelSchema", () => {
  it("accepts a minimal payload with only modelId", () => {
    expect(favoriteProviderModelSchema.safeParse({ modelId: "gpt-x" }).success).toBe(true);
  });

  it("rejects an empty payload (missing modelId)", () => {
    expectReject(favoriteProviderModelSchema.safeParse({}));
  });

  it("rejects an empty modelId (min(1))", () => {
    expectReject(favoriteProviderModelSchema.safeParse({ modelId: "" }));
  });

  // label: `.string().nullable().optional()` — three-state cell.
  it("treats label as nullable+optional (null/undefined/string ok, number rejected)", () => {
    expect(favoriteProviderModelSchema.safeParse({ modelId: "m", label: null }).success).toBe(true);
    expect(favoriteProviderModelSchema.safeParse({ modelId: "m", label: undefined }).success).toBe(true);
    expect(favoriteProviderModelSchema.safeParse({ modelId: "m", label: "GPT-X" }).success).toBe(true);
    expectReject(favoriteProviderModelSchema.safeParse({ modelId: "m", label: 5 }));
  });

  // contextLength: `.number().int().nullable().optional()` — three-state cell
  // plus the int constraint.
  it("treats contextLength as nullable+optional int (null/undefined/int ok, non-int/string rejected)", () => {
    expect(favoriteProviderModelSchema.safeParse({ modelId: "m", contextLength: null }).success).toBe(true);
    expect(
      favoriteProviderModelSchema.safeParse({ modelId: "m", contextLength: undefined }).success,
    ).toBe(true);
    expect(favoriteProviderModelSchema.safeParse({ modelId: "m", contextLength: 128000 }).success).toBe(true);
    expectReject(favoriteProviderModelSchema.safeParse({ modelId: "m", contextLength: 1.5 }));
    expectReject(favoriteProviderModelSchema.safeParse({ modelId: "m", contextLength: "128000" }));
  });
});

// --- fetchModelsSchema ------------------------------------------------------

describe("fetchModelsSchema", () => {
  it("accepts an empty payload (every field optional)", () => {
    expect(fetchModelsSchema.safeParse({}).success).toBe(true);
  });

  it("accepts all fields populated", () => {
    const payload = {
      baseUrl: "https://e",
      apiKey: "k",
      providerType: "openai",
      proxyMode: PROXY_MODE.proxy,
      proxyId: "proxy-1",
    };
    expect(fetchModelsSchema.parse(payload)).toEqual(payload);

    const clearedProxy = { ...payload, proxyId: null };
    expect(fetchModelsSchema.parse(clearedProxy)).toEqual(clearedProxy);
    expectReject(fetchModelsSchema.safeParse({ ...payload, proxyMode: "socks5" }));
  });
});

// --- testChatSchema ---------------------------------------------------------

describe("testChatSchema", () => {
  it("accepts an empty payload (every field optional)", () => {
    expect(testChatSchema.safeParse({}).success).toBe(true);
  });

  it("accepts all fields populated", () => {
    const payload = {
      baseUrl: "https://e",
      apiKey: "k",
      model: "gpt-x",
      providerType: "openai",
      proxyMode: PROXY_MODE.proxy,
      proxyId: "proxy-1",
    };
    expect(testChatSchema.parse(payload)).toEqual(payload);

    const clearedProxy = { ...payload, proxyId: null };
    expect(testChatSchema.parse(clearedProxy)).toEqual(clearedProxy);
    expectReject(testChatSchema.safeParse({ ...payload, proxyMode: "socks5" }));
  });
});

// --- testChatProfileSchema --------------------------------------------------

describe("testChatProfileSchema", () => {
  it("accepts a payload with a model", () => {
    expect(testChatProfileSchema.safeParse({ model: "gpt-x" }).success).toBe(true);
  });

  it("rejects an empty payload (model is required)", () => {
    expectReject(testChatProfileSchema.safeParse({}));
  });

  it("rejects a non-string model", () => {
    expectReject(testChatProfileSchema.safeParse({ model: 5 }));
  });
});

// --- tokenizeSchema ---------------------------------------------------------

describe("tokenizeSchema", () => {
  it("accepts a minimal payload with only text", () => {
    expect(tokenizeSchema.safeParse({ text: "hi" }).success).toBe(true);
  });

  it("accepts text plus an optional model", () => {
    expect(tokenizeSchema.safeParse({ text: "hi", model: "gpt-x" }).success).toBe(true);
  });

  it("rejects an empty payload (missing text)", () => {
    expectReject(tokenizeSchema.safeParse({}));
  });

  it("rejects an empty text (min(1))", () => {
    expectReject(tokenizeSchema.safeParse({ text: "" }));
  });

  it("rejects a non-string text", () => {
    expectReject(tokenizeSchema.safeParse({ text: 42 }));
  });
});

// ── pinContextBudget / bindPerModel persistence (strip-gap regression) ──────

describe("pinContextBudget + bindPerModel survive zod validation", () => {
  // Regression: providerCoreSchema previously omitted pinContextBudget, so the
  // zod validator on PATCH/POST silently stripped it — pin NEVER persisted via
  // the API (DB stayed at its false default), making the pin feature and the
  // Wave 0 chat-input pin guard effectively no-ops. Both fields must survive.
  it("updateProviderProfileSchema preserves pinContextBudget", () => {
    const parsed = updateProviderProfileSchema.parse({ pinContextBudget: true });
    expect(parsed.pinContextBudget).toBe(true);
  });

  it("updateProviderProfileSchema preserves bindPerModel", () => {
    const parsed = updateProviderProfileSchema.parse({ bindPerModel: true });
    expect(parsed.bindPerModel).toBe(true);
  });

  it("saveProviderDraftSchema preserves pinContextBudget + bindPerModel", () => {
    const parsed = saveProviderDraftSchema.parse({
      name: "x", providerPreset: "y", endpoint: "z",
      pinContextBudget: true, bindPerModel: true,
    });
    expect(parsed.pinContextBudget).toBe(true);
    expect(parsed.bindPerModel).toBe(true);
  });
});

// ── Generation mode (LOCAL_SUPPORT_PLAN LS-2a) ───────────────────────────

describe("generationMode survives zod validation (LS-2a)", () => {
  it("updateProviderProfileSchema preserves generationMode and rejects unknown values", () => {
    const parsed = updateProviderProfileSchema.parse({ generationMode: "completion" });
    expect(parsed.generationMode).toBe("completion");
    expectReject(updateProviderProfileSchema.safeParse({ generationMode: "raw" }));
  });

  it("saveProviderDraftSchema preserves generationMode (default 'chat' is the store's, not the schema's)", () => {
    const parsed = saveProviderDraftSchema.parse({
      name: "x", providerPreset: "y", endpoint: "z",
      generationMode: "completion",
    });
    expect(parsed.generationMode).toBe("completion");
  });

  it("the per-model overlay does NOT carry generationMode (profile-level, never a per-model field)", () => {
    const parsed = modelSettingsOverlaySchema.parse({ generationMode: "completion" } as unknown);
    expect(parsed).not.toHaveProperty("generationMode");
  });
});

// ── Per-model overlay + clipboard payload ─────────────────────────────────

describe("modelSettingsOverlaySchema", () => {
  it("accepts an empty overlay (inherit all base)", () => {
    expect(modelSettingsOverlaySchema.safeParse({}).success).toBe(true);
  });

  it("accepts a sparse overlay (only set fields)", () => {
    const parsed = modelSettingsOverlaySchema.parse({ temperature: 0.3, contextBudget: 8000 });
    expect(parsed.temperature).toBe(0.3);
    expect(parsed.contextBudget).toBe(8000);
  });

  it("accepts pinContextBudget (per-model pin, V7)", () => {
    const parsed = modelSettingsOverlaySchema.parse({ pinContextBudget: true });
    expect(parsed.pinContextBudget).toBe(true);
  });

  it("strips unknown identity fields (overlay cannot rename/rebind)", () => {
    const parsed = modelSettingsOverlaySchema.parse({ name: "sneaky", temperature: 0.5 });
    expect(parsed).toEqual({ temperature: 0.5 });
    expect("name" in parsed).toBe(false);
  });

  it("accepts arrays (stopSequences, drySequenceBreakers, bannedStrings, logitBias) and rejects non-string elements", () => {
    const payload = {
      stopSequences: ["\n\nUser:"],
      drySequenceBreakers: ["\n"],
      bannedStrings: [" finger"],
      logitBias: [{ tokenId: 1, bias: 5 }],
    };
    expect(modelSettingsOverlaySchema.parse(payload)).toEqual(payload);
    expectReject(modelSettingsOverlaySchema.safeParse({ stopSequences: [1] }));
    expectReject(modelSettingsOverlaySchema.safeParse({ drySequenceBreakers: [1] }));
    expectReject(modelSettingsOverlaySchema.safeParse({ bannedStrings: [1] }));
  });
});

describe("samplerPresetPayloadSchema (clipboard)", () => {
  it("shares the exact overlay schema and key surface", () => {
    expect(samplerPresetPayloadSchema).toBe(modelSettingsOverlaySchema);
    expect(Object.keys(samplerPresetPayloadSchema.shape).sort()).toEqual(
      Object.keys(modelSettingsOverlaySchema.shape).sort(),
    );

    const payload = {
      contextBudget: 8192,
      pinContextBudget: true,
      maxTokens: 1024,
      temperature: 0.7,
      topP: 0.9,
      drySequenceBreakers: ["\n"],
      phraseRepPen: PHRASE_REP_PEN.light,
      thinkingMode: THINKING_MODE.auto,
      stopSequences: ["x"],
      bannedStrings: ["slop"],
      logitBias: [{ tokenId: 42, bias: -10 }],
      seed: "42",
      reasoningEffort: "medium",
      showReasoning: true,
      streamResponse: false,
      customSamplers: true,
      samplerSetId: "set-1",
    };
    expect(samplerPresetPayloadSchema.parse(payload)).toEqual(payload);
    expect(modelSettingsOverlaySchema.parse(payload)).toEqual(payload);
  });

  it("rejects malformed logitBias bias (shares the overlay's -100..100 bound)", () => {
    expectReject(samplerPresetPayloadSchema.safeParse({ logitBias: [{ tokenId: 1, bias: 999 }] }));
  });
});

// ── Sampler single-source invariant (ERA-1) ─────────────────────────────────
// The canonical sampler field list lives in @vibe-tavern/domain as
// `SamplerFieldId` (type) / `SAMPLER_FIELDS` (runtime array derived from the
// NONE capability record). Both provider schemas MUST cover every canonical
// field — a missing sampler key here is the avatarFullExt disease in another
// module: a field the domain knows about silently disappearing from the
// wire contract. These tests pin coverage + round-trip on the CURRENT
// (hand-typed) schema so the upcoming single-source refactor (deriving the
// sampler sub-schema from SAMPLER_FIELDS) can't drop or retype a field.
describe("sampler single-source invariant (ERA-1)", () => {
  // Compile-time proof the `satisfies`-spread preserved zod's inferred sampler
  // output types (did NOT erase them to `any`). Spreading a widened
  // Record<SamplerFieldId, z.ZodTypeAny> would have made every sampler field
  // `any` on the inferred output; the concrete-literal + `satisfies` keeps
  // `temperature: number | undefined`, etc. If a future change widens the
  // spread, these assignments stop compiling.
  type _CoreOut = z.infer<typeof saveProviderDraftSchema>;
  type _IsAny<T> = 0 extends 1 & T ? true : false;
  const _temperatureTypeOk: _IsAny<_CoreOut["temperature"]> extends false ? true : never = true;
  const _logitBiasTypeOk: _IsAny<_CoreOut["logitBias"]> extends false ? true : never = true;
  void _temperatureTypeOk;
  void _logitBiasTypeOk;

  // saveProviderDraftSchema = providerCoreSchema.extend({ id }) — its shape is
  // the core keys plus `id`, so it exposes providerCoreSchema's full surface.
  const coreKeys = (): Set<string> => new Set(Object.keys(saveProviderDraftSchema.shape));
  const overlayKeys = (): Set<string> => new Set(Object.keys(modelSettingsOverlaySchema.shape));

  it("every SAMPLER_FIELDS is present in providerCoreSchema (no missing sampler field)", () => {
    const keys = coreKeys();
    for (const f of SAMPLER_FIELDS) {
      expect(keys.has(f), `sampler field "${f}" missing from providerCoreSchema`).toBe(true);
    }
  });

  it("every SAMPLER_FIELDS is present in modelSettingsOverlaySchema (no missing sampler field)", () => {
    const keys = overlayKeys();
    for (const f of SAMPLER_FIELDS) {
      expect(keys.has(f), `sampler field "${f}" missing from modelSettingsOverlaySchema`).toBe(true);
    }
  });

  // Pin the documented count so a duplicate or accidental union shrink is
  // caught loudly. Update this number only when SamplerFieldId genuinely gains
  // or loses a field.
  it("SAMPLER_FIELDS has the expected cardinality (38)", () => {
    expect(SAMPLER_FIELDS.length).toBe(38);
    expect(new Set(SAMPLER_FIELDS).size).toBe(SAMPLER_FIELDS.length); // no dupes
  });

  // Distinct sentinel per field so a field that silently stops round-tripping
  // (dropped key, coerced type) is caught against its own expected value.
  function samplerSamplePayload(): Record<SamplerFieldId, unknown> {
    return {
      temperature: 0.42,
      topP: 0.91,
      topK: 40,
      topA: 0.1,
      minP: 0.05,
      typicalP: 0.88,
      tfsZ: 0.97,
      adaptiveTarget: 0.55,
      adaptiveDecay: 0.9,
      dynatempRange: 0.8,
      dynatempExponent: 1.1,
      topNSigma: 0.95,
      smoothingFactor: 0.7,
      repeatLastN: 64,
      mirostat: 2,
      mirostatTau: 5.5,
      mirostatEta: 0.11,
      dryMultiplier: 0.8,
      dryBase: 1.77,
      dryAllowedLength: 3,
      dryPenaltyLastN: 512,
      drySequenceBreakers: ["\\n"],
      bannedStrings: [" finger"],
      xtcThreshold: 0.13,
      xtcProbability: 0.05,
      frequencyPenalty: 0.2,
      presencePenalty: 0.3,
      repetitionPenalty: 1.1,
      unifiedLinear: 0.9,
      unifiedQuad: 0.3,
      unifiedConf: -0.2,
      repetitionPenaltySlope: 0.33,
      phraseRepPen: "light",
      thinkingMode: "on",
      stopSequences: ["END"],
      logitBias: [{ tokenId: 7, bias: 12 }],
      seed: "99988",
      reasoningEffort: "high",
    };
  }

  it("providerCoreSchema round-trips every sampler field (parse + read)", () => {
    const payload = samplerSamplePayload();
    const parsed = saveProviderDraftSchema.parse({ ...validSaveDraft(), ...payload }) as Record<string, unknown>;
    for (const f of SAMPLER_FIELDS) {
      expect(parsed[f], `sampler field "${f}" did not round-trip`).toEqual(payload[f]);
    }
  });

  it("modelSettingsOverlaySchema round-trips every sampler field (parse + read)", () => {
    const payload = samplerSamplePayload();
    const parsed = modelSettingsOverlaySchema.parse(payload) as Record<string, unknown>;
    for (const f of SAMPLER_FIELDS) {
      expect(parsed[f], `sampler field "${f}" did not round-trip in overlay`).toEqual(payload[f]);
    }
  });

  // Guard against the single-source refactor's spread accidentally clobbering
  // or dropping a non-sampler core field.
  it("preserves non-sampler core fields alongside the derived sampler set", () => {
    const keys = coreKeys();
    const nonSamplerCore = [
      "name", "providerPreset", "endpoint", "apiKey", "defaultModel",
      "contextBudget", "pinContextBudget", "bindPerModel", "maxTokens",
      "showReasoning", "streamResponse", "customSamplers", "visionModel", "id",
    ];
    for (const k of nonSamplerCore) {
      expect(keys.has(k), `non-sampler field "${k}" dropped from providerCoreSchema`).toBe(true);
    }
  });
});

// ─── NovelAI enum sampler fields (NOVELAI_PROVIDER_PLAN Wave 1) ───────

describe("NovelAI enum sampler fields (Wave 1)", () => {
  it("accepts every phraseRepPen vocabulary value", () => {
    for (const value of Object.values(PHRASE_REP_PEN)) {
      const parsed = saveProviderDraftSchema.safeParse({ ...validSaveDraft(), phraseRepPen: value });
      expect(parsed.success, `phraseRepPen "${value}" rejected`).toBe(true);
    }
  });

  it("accepts every thinkingMode vocabulary value", () => {
    for (const value of Object.values(THINKING_MODE)) {
      const parsed = saveProviderDraftSchema.safeParse({ ...validSaveDraft(), thinkingMode: value });
      expect(parsed.success, `thinkingMode "${value}" rejected`).toBe(true);
    }
  });

  it("rejects an unknown phraseRepPen value", () => {
    expectReject(saveProviderDraftSchema.safeParse({ ...validSaveDraft(), phraseRepPen: "extreme" }));
  });

  it("rejects an unknown thinkingMode value", () => {
    expectReject(saveProviderDraftSchema.safeParse({ ...validSaveDraft(), thinkingMode: "sometimes" }));
  });
});
