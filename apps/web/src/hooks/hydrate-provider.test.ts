/**
 * Hydration plan pins (MCE-6a): cached capability metadata must never assign a
 * vision model by itself. A newly enriched MIXED cache (some vision rows, some
 * not) may feed badges and the vision editor, but the plan carries no vision
 * auto-write — the only visionModel values that exist are explicit ones, which
 * pass through the connection patch untouched.
 *
 * Pure T0: computeHydration is a pure function — no DOM, no doubles, no waits.
 */
import { describe, expect, test } from "bun:test";

import { computeHydration } from "./hydrate-provider.js";
import type { CachedModelsRecord, ProviderProfileRecord } from "../api/types.js";
import { wireProviderProfile } from "../../test/wire-fixtures.js";

/** A "newly enriched" mixed list: catalog-sourced facts on a text model and a
 *  vision model — exactly the shape more of, not fewer, rows will have once
 *  matching starts exposing more vision rows. */
const ENRICHED_MIXED_CACHE: CachedModelsRecord = {
  models: [
    {
      id: "m-text",
      label: "Text One",
      contextLength: 1048576,
      capabilities: { reasoning: true, tools: true, sources: { reasoning: "catalog", tools: "catalog", contextLength: "catalog" } },
    },
    {
      id: "m-vision-1",
      label: "Vision One",
      contextLength: 131072,
      capabilities: { vision: true, sources: { vision: "catalog" } },
    },
  ],
  cachedAt: "2026-11-30T00:00:00.000Z",
};

function makeProfile(overrides: Partial<ProviderProfileRecord> = {}): ProviderProfileRecord {
  return wireProviderProfile({
    id: "prof-hyd",
    name: "Hydration Test Profile",
    providerPreset: "openai",
    endpoint: "https://api.test/v1",
    defaultModel: "m-text",
    isActive: true,
    ...overrides,
  });
}

describe("computeHydration — vision metadata never auto-writes (MCE-6a)", () => {
  test("boot with a newly enriched mixed cache: badge data flows, no vision auto-write is planned", () => {
    const profile = makeProfile({ cachedModels: ENRICHED_MIXED_CACHE });
    const plan = computeHydration([profile], new Set());

    expect(plan.profileId).toBe("prof-hyd");
    // The removed auto-write is gone ENTIRELY — the plan cannot order a
    // visionModel PATCH for metadata alone.
    expect("autoWriteVision" in plan).toBe(false);
    // The stored fallback is preserved as-is: empty stays empty.
    expect(plan.connectionPatch?.visionModel).toBe("");
    // Badge consumers still receive the enriched cached rows, vision flag included.
    expect(plan.cachedModels?.map((m) => m.id)).toEqual(["m-text", "m-vision-1"]);
    expect(plan.cachedModels?.[1]?.capabilities?.vision).toBe(true);
    // The first-hydration probe is untouched by this removal.
    expect(plan.shouldProbe).toBe(true);
  });

  test("boot with an existing explicit assignment: it survives unchanged, still no auto-write", () => {
    const profile = makeProfile({ visionModel: "m-vision-1", cachedModels: ENRICHED_MIXED_CACHE });
    const plan = computeHydration([profile], new Set());

    expect(plan.connectionPatch?.visionModel).toBe("m-vision-1");
    expect("autoWriteVision" in plan).toBe(false);
    expect(plan.cachedModels?.map((m) => m.id)).toEqual(["m-text", "m-vision-1"]);
  });

  test("no active profile: nothing planned, as before", () => {
    const plan = computeHydration([makeProfile({ isActive: false })], new Set());
    expect(plan.profileId).toBeNull();
    expect(plan.connectionPatch).toBeNull();
    expect(plan.cachedModels).toBeNull();
    expect(plan.shouldProbe).toBe(false);
  });
});
