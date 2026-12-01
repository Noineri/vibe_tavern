import { expect, test } from "bun:test";
import * as domain from "../src/index.js";

test("the VT scale and the enabled native ladder have distinct orders", () => {
  expect(Object.values(domain.REASONING_EFFORT)).toEqual([
    "auto", "off", "lowest", "low", "medium", "high", "max",
  ]);
  expect(domain.NATIVE_REASONING_EFFORT_ORDER).toEqual([
    "minimal", "low", "medium", "high", "xhigh", "max",
  ]);
});

test("catalog network activity is opt-in and rounding defaults upward", () => {
  expect(Object.values(domain.REASONING_EFFORT_FALLBACK_DIRECTION)).toEqual(["lower", "higher"]);
  expect(domain.MODEL_ORACLE_DEFAULTS).toEqual({
    modelCatalogAutoRefresh: false,
    modelCatalogUseProxy: false,
    reasoningEffortFallbackDirection: "higher",
  });
});

test("capability sources can differ per field without losing false or inventing missing facts", () => {
  const known: domain.ModelCapabilities = {
    vision: false,
    sources: { vision: "vendor", contextLength: "catalog" },
    reasoningEffort: {
      supportedEfforts: [],
      defaultEnabled: false,
      sources: { supportedEfforts: "catalog", defaultEnabled: "static" },
    },
  };
  const sparse: domain.ModelCapabilities = {
    reasoningEffort: { supportedEfforts: ["none", "future-rung"] },
  };
  expect(known.vision).toBe(false);
  expect(known.sources).toEqual({ vision: "vendor", contextLength: "catalog" });
  expect(known.reasoning).toBeUndefined();
  expect(known.tools).toBeUndefined();
  expect(known.reasoningEffort?.supportedEfforts).toEqual([]);
  expect(known.reasoningEffort?.defaultEnabled).toBe(false);
  expect(known.reasoningEffort?.sources).toEqual({ supportedEfforts: "catalog", defaultEnabled: "static" });
  expect(sparse.reasoningEffort?.defaultEnabled).toBeUndefined();
  expect(sparse.reasoningEffort?.supportedEfforts).toEqual(["none", "future-rung"]);
  expect(({} satisfies domain.ModelCapabilities)).not.toHaveProperty("reasoningEffort");
  expect(({ reasoningEffort: { mandatory: true } } satisfies domain.ModelCapabilities).reasoningEffort)
    .not.toHaveProperty("supportedEfforts");
});
