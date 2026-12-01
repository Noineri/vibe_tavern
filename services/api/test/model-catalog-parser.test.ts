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

test("owner scoping stays inside the verified owner and never searches another owner on miss", () => {
  // Rows shaped on the 2026-11-30 catalog evidence: the same GLM slug exists
  // under the z-ai owner and under an unrelated aggregator owner.
  const rows = parseModelCatalog({ data: [
    { id: "z-ai/glm-5.3-flash" },
    { id: "other-owner/glm-5.3-flash" },
    { id: "other-owner/glm-5.4" },
  ] });
  expect(findModelCatalogEntry(rows, "glm-5.3-flash", "z-ai")?.id).toBe("z-ai/glm-5.3-flash");
  expect(findModelCatalogEntry(rows, "glm-5.3-flash", "other-owner")?.id).toBe("other-owner/glm-5.3-flash");
  expect(findModelCatalogEntry(rows, "glm-5.3-flash", "third-owner")).toBeUndefined();
  // A slug that exists only under another owner is a miss inside the
  // verified scope — never a reason to search that other owner.
  expect(findModelCatalogEntry(rows, "glm-5.4", "z-ai")).toBeUndefined();
  expect(findModelCatalogEntry(rows, "glm-5.4", "other-owner")?.id).toBe("other-owner/glm-5.4");
});

test("a dated canonical slug resolves to the row id only when it is unambiguous", () => {
  // The real z-ai rows carry dated canonical slugs (2026-11-30 catalog GET:
  // z-ai/glm-5.3-flash -> z-ai/glm-5.3-flash-20260826); a profile id may name
  // that dated form, and the matched row keeps its own id as the wire id.
  const single = parseModelCatalog({ data: [
    { id: "z-ai/glm-5.2", canonical_slug: "z-ai/glm-5.2-20260712" },
  ] });
  const matched = findModelCatalogEntry(single, "z-ai/glm-5.2-20260712");
  expect(matched?.id).toBe("z-ai/glm-5.2");
  expect(findModelCatalogEntry(single, "glm-5.2-20260712", "z-ai")?.id).toBe("z-ai/glm-5.2");

  // A canonical slug shared by a row and its :batch variant is a collision:
  // ambiguity stays unknown instead of picking the first row.
  const colliding = parseModelCatalog({ data: [
    { id: "z-ai/glm-5.3-flash", canonical_slug: "z-ai/glm-5.3-flash-20260826" },
    { id: "z-ai/glm-5.3-flash:batch", canonical_slug: "z-ai/glm-5.3-flash-20260826" },
  ] });
  expect(findModelCatalogEntry(colliding, "z-ai/glm-5.3-flash-20260826")).toBeUndefined();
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
