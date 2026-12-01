import { describe, expect, test } from "bun:test";
import { deriveOwner, getToolSupport, isFreeModel, mergeFreshModelFacts, normalizeProviderModel, type ProviderModel } from "./provider-model-capabilities.js";

describe("provider model capabilities", () => {
  test("derives supported, unknown, and unsupported from canonical tools metadata", () => {
    expect(getToolSupport(true)).toBe("supported");
    expect(getToolSupport(undefined)).toBe("unknown");
    expect(getToolSupport(false)).toBe("unsupported");
  });

  test("normalizes legacy cached thinking without dropping rich model metadata", () => {
    expect(normalizeProviderModel({
      id: "legacy",
      label: "Legacy",
      contextLength: 32_000,
      description: "kept",
      pricing: { input: 1, output: 2 },
      capabilities: { thinking: true, tools: false, vision: true },
    })).toEqual({
      id: "legacy",
      label: "Legacy",
      contextLength: 32_000,
      description: "kept",
      pricing: { input: 1, output: 2 },
      capabilities: { reasoning: true, tools: false, vision: true },
      toolSupport: "unsupported",
    });
  });
});

describe("deriveOwner", () => {
  // Mirrors SillyTavern's groupModelsByVendor heuristics in priority order —
  // see deriveOwner doc comment. VT cannot key on provider type (every
  // aggregator reports openai_compat), so this works from id/label instead.
  test("slash-prefix in id → vendor (OpenRouter / Chutes / NanoGPT)", () => {
    expect(deriveOwner({ id: "anthropic/claude-3.5-sonnet", label: "Claude" })).toBe("anthropic");
    expect(deriveOwner({ id: "chutesai/Llama-3.1", label: "Llama" })).toBe("chutesai");
  });

  test("colon-prefix in label → vendor (ElectronHub)", () => {
    expect(deriveOwner({ id: "gpt-4o-2024", label: "OpenAI:gpt-4o" })).toBe("OpenAI");
  });

  test("dash-prefix in id → vendor (NanoGPT dashed, no slash/colon)", () => {
    expect(deriveOwner({ id: "deepseek-2", label: "DeepSeek 2" })).toBe("deepseek");
  });

  test("slash beats colon beats dash (priority order)", () => {
    // id has slash → wins over a colon in the label.
    expect(deriveOwner({ id: "x/y", label: "Z:1" })).toBe("x");
    // no slash, label has colon → wins over a dash in the id.
    expect(deriveOwner({ id: "a-b", label: "C:D" })).toBe("C");
  });

  test("fallback to 'Other' when no delimiter is present", () => {
    expect(deriveOwner({ id: "gpt4", label: "GPT 4" })).toBe("Other");
  });
});

describe("isFreeModel", () => {
	test("free when both input and output pricing are exactly 0", () => {
		expect(isFreeModel({ pricing: { input: 0, output: 0 } })).toBe(true);
	});

	test("free when pricing is stringified (OpenRouter/Chutes return \"0\")", () => {
		// Regression: aggregators stringify pricing in JSON; a strict `=== 0` on the
		// raw value missed string "0" and cut every free OpenRouter model.
		expect(isFreeModel({ pricing: { input: "0", output: "0" } })).toBe(true);
		expect(isFreeModel({ pricing: { input: "0.000003", output: "0" } })).toBe(false);
	});

	test("null pricing values are NOT free (avoid the Number(null)===0 trap)", () => {
		expect(isFreeModel({ pricing: { input: 0, output: null } })).toBe(false);
		expect(isFreeModel({ pricing: { input: null, output: 0 } })).toBe(false);
	});

	test("not free when either price is non-zero", () => {
		expect(isFreeModel({ pricing: { input: 0, output: 1 } })).toBe(false);
		expect(isFreeModel({ pricing: { input: 5, output: 0 } })).toBe(false);
	});

	test("missing pricing is treated as NOT free (unknown cost)", () => {
		expect(isFreeModel({})).toBe(false);
		expect(isFreeModel({ pricing: {} })).toBe(false);
		expect(isFreeModel({ pricing: { input: 0 } })).toBe(false);
	});
});

// ─── MCE-6e: lossless normalizer + fresh-facts merge ──────────────────────

describe("normalizeProviderModel keeps the shared capability shape lossless", () => {
	test("carries provenance sources and effort details through normalization", () => {
		const normalized = normalizeProviderModel({
			id: "glm-5.3-flash",
			label: "GLM-5.3-Flash",
			contextLength: 1_048_576,
			pricing: { input: 0, output: 0 },
			description: "vendor row",
			capabilities: {
				vision: true,
				tools: true,
				reasoning: true,
				webSearch: true,
				premium: false,
				sources: { vision: "catalog", tools: "catalog", reasoning: "catalog", contextLength: "catalog" },
				reasoningEffort: { supportedEfforts: ["low", "medium", "high"], defaultEffort: "medium", mandatory: false, sources: { defaultEffort: "vendor" } },
			},
		});
		expect(normalized.capabilities).toEqual({
			vision: true,
			tools: true,
			reasoning: true,
			webSearch: true,
			premium: false,
			sources: { vision: "catalog", tools: "catalog", reasoning: "catalog", contextLength: "catalog" },
			reasoningEffort: { supportedEfforts: ["low", "medium", "high"], defaultEffort: "medium", mandatory: false, sources: { defaultEffort: "vendor" } },
		});
		// Transient vendor display fields ride through untouched.
		expect(normalized.pricing).toEqual({ input: 0, output: 0 });
		expect(normalized.description).toBe("vendor row");
		expect(normalized.contextLength).toBe(1_048_576);
	});

	test("still folds the legacy thinking alias into reasoning without losing other facts", () => {
		expect(normalizeProviderModel({
			id: "legacy",
			label: "Legacy",
			capabilities: { thinking: true, sources: { vision: "vendor" } },
		}).capabilities).toEqual({ reasoning: true, sources: { vision: "vendor" } });
	});
});

describe("mergeFreshModelFacts", () => {
	const FLASH = "glm-5.3-flash";
	const TEXT = "glm-5.3";

	/** A manual refresh result: enriched facts plus transient vendor display fields. */
	function currentList(): ProviderModel[] {
		return [
			{
				id: FLASH, label: "GLM-5.3-Flash", contextLength: 1_048_576, toolSupport: "supported",
				pricing: { input: 0, output: 0 }, description: "fast flash tier",
				capabilities: { vision: true, tools: true, webSearch: true },
			},
			{
				id: TEXT, label: "GLM-5.3", contextLength: 131_072, toolSupport: "supported",
				pricing: { input: 1, output: 2 },
				capabilities: { vision: false, tools: true, webSearch: true },
			},
		];
	}

	test("fresh canonical facts win while transient vendor pricing and flags ride through", () => {
		const fresh = [
			{ id: FLASH, label: "GLM-5.3-Flash", contextLength: 2_097_152, capabilities: { vision: true, tools: true, reasoning: true, sources: { reasoning: "catalog" as const } } },
			{ id: TEXT, label: "GLM-5.3", contextLength: 131_072, capabilities: { vision: false, tools: true, reasoning: true, sources: { reasoning: "catalog" as const } } },
		];
		const merged = mergeFreshModelFacts(currentList(), fresh);
		expect(merged).toHaveLength(2);
		const flash = merged.find((m) => m.id === FLASH)!;
		expect(flash.contextLength).toBe(2_097_152); // the fresh canonical fact wins
		expect(flash.capabilities?.reasoning).toBe(true); // the added fact arrives
		expect(flash.capabilities?.webSearch).toBe(true); // the vendor extension flag survives
		expect(flash.pricing).toEqual({ input: 0, output: 0 }); // transient vendor pricing survives
		expect(flash.description).toBe("fast flash tier"); // transient vendor description survives
		const text = merged.find((m) => m.id === TEXT)!;
		expect(text.pricing).toEqual({ input: 1, output: 2 });
		expect(text.capabilities?.vision).toBe(false); // a known negative travels — not fabricated
		expect(text.capabilities?.reasoning).toBe(true);
	});

	test("fresh cache membership wins: new rows append (normalized), removed rows drop", () => {
		const fresh = [
			{ id: "glm-5.4", label: "GLM-5.4", capabilities: { tools: true } },
			{ id: TEXT, label: "GLM-5.3", contextLength: 131_072, capabilities: { vision: false } },
		];
		const merged = mergeFreshModelFacts(currentList(), fresh);
		// The flash row is gone from the canonical cache, so it leaves the list.
		expect(merged.map((m) => m.id)).toEqual(["glm-5.4", TEXT]);
		expect(merged[0]!.toolSupport).toBe("supported");
	});

	test("a fact the fresh row omits keeps the last known value (saved facts stay usable)", () => {
		const fresh = [{ id: FLASH, label: "GLM-5.3-Flash", capabilities: {} }];
		const merged = mergeFreshModelFacts(currentList(), fresh);
		expect(merged[0]!.capabilities?.tools).toBe(true); // fresh omits it → keep the known fact
		expect(merged[0]!.capabilities?.webSearch).toBe(true);
		expect(merged[0]!.pricing).toEqual({ input: 0, output: 0 });
	});

	test("legacy thinking rows in a fresh cache normalize to reasoning", () => {
		const fresh = [{ id: "old-row", label: "Old", capabilities: { thinking: true } }];
		const merged = mergeFreshModelFacts(currentList(), fresh);
		expect(merged[0]!.capabilities?.reasoning).toBe(true);
		expect(merged[0]!.toolSupport).toBe("unknown");
	});
});
