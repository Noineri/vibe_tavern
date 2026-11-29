import { expect, test } from "bun:test";
import fixture from "./fixtures/model-catalog.json";
import { findModelCatalogEntry, mergeModelCapabilityFacts, parseModelCatalog } from "../src/domain/providers/model-catalog-parser.js";

test("parses only observed fields and preserves sparse, empty and future effort data", () => {
  const rows = parseModelCatalog(fixture);
  expect(rows).toHaveLength(5);
  expect(rows[0]?.capabilities).toMatchObject({ vision: true, tools: true, reasoning: true, reasoningEffort: {
    supportedEfforts: ["max", "high", "low", "none"], mandatory: false, defaultEnabled: true, defaultEffort: "high",
    sources: { mandatory: "catalog", defaultEnabled: "catalog" },
  } });
  expect(rows[0]?.contextLength).toBe(1048576);
  expect(rows[1]?.capabilities?.reasoningEffort).not.toHaveProperty("defaultEnabled");
  expect(rows[2]?.capabilities?.reasoningEffort).not.toHaveProperty("supportedEfforts");
  expect(rows[3]?.capabilities?.reasoningEffort?.supportedEfforts).toEqual(["turbo-next"]);
  expect(rows[4]?.capabilities?.reasoningEffort?.supportedEfforts).toEqual([]);
});

test("rejects broken envelopes, skips bad rows and keeps valid fields of sparse rows", () => {
  expect(() => parseModelCatalog({ data: false })).toThrow();
  expect(() => parseModelCatalog({ data: [null, { id: "" }] })).toThrow();
  expect(parseModelCatalog({ data: [null, { id: "" }, { id: "test/model", context_length: -1,
    reasoning: { supported_efforts: ["high", false], default_enabled: false, mandatory: "false" },
  }] })).toEqual([{ id: "test/model", capabilities: {
    reasoningEffort: { defaultEnabled: false, sources: { defaultEnabled: "catalog" } },
  } }]);
});

test("exact raw id wins; documented routing variants are matched without dropping catalog variants", () => {
  const rows = parseModelCatalog({ data: [
    { id: "owner/model", canonical_slug: "owner/model-dated" },
    { id: "owner/model:free", canonical_slug: "owner/model-dated" },
    { id: "owner/exact", canonical_slug: "owner/model" },
    { id: "another/model" },
  ] });
  expect(findModelCatalogEntry(rows, "owner/model")?.id).toBe("owner/model");
  expect(findModelCatalogEntry(rows, "model:free:nitro:exacto", "owner")?.id).toBe("owner/model:free");
  expect(findModelCatalogEntry(rows, "owner/model-dated")).toBeUndefined();
  expect(findModelCatalogEntry(rows, "owner/model:batch")).toBeUndefined();
  expect(findModelCatalogEntry(rows, "owner/model:custom")).toBeUndefined();
  expect(findModelCatalogEntry(rows, "model")).toBeUndefined();
  expect(findModelCatalogEntry(rows, "another/model", "owner")).toBeUndefined();
  expect(findModelCatalogEntry([...rows, ...rows], "owner/model")).toBeUndefined();
});

test("merges per field, replaces its own catalog values and keeps native routes separate", () => {
  const vendor = {
    contextLength: 1000, capabilities: { vision: false, reasoningEffort: { defaultEnabled: false, mandatory: false,
      sources: { mandatory: "catalog" as const } } },
  };
  const documented = { capabilities: { tools: false, reasoningEffort: { supportedEfforts: [] } } };
  const catalog = { contextLength: 2000, capabilities: { tools: true, vision: true,
    reasoningEffort: { supportedEfforts: ["low", "high"], mandatory: true, defaultEnabled: true },
  } };
  expect(mergeModelCapabilityFacts(vendor, documented, catalog, true)).toEqual({ contextLength: 1000,
    capabilities: { tools: false, vision: false, sources: { tools: "static", vision: "vendor", contextLength: "vendor" },
      reasoningEffort: { supportedEfforts: [], mandatory: true, defaultEnabled: false,
        sources: { supportedEfforts: "static", mandatory: "catalog", defaultEnabled: "vendor" } },
    },
  });
  expect(mergeModelCapabilityFacts(vendor, undefined, catalog).capabilities?.reasoningEffort)
    .toEqual({ defaultEnabled: false, sources: { defaultEnabled: "vendor" } });
  expect(mergeModelCapabilityFacts({}, undefined, catalog, true).contextLength).toBe(2000);
  expect(mergeModelCapabilityFacts({ contextLength: 500, capabilities: { sources: { contextLength: "catalog" } } }, undefined, catalog).contextLength).toBe(2000);
  expect(mergeModelCapabilityFacts({}, undefined, undefined)).toEqual({});
});
