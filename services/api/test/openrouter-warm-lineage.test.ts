import { expect, test } from "bun:test";
import { nextOpenRouterWarmLineage, openRouterSharedPrefixLowerBound } from "../src/domain/chat/openrouter-warm-lineage.js";

test("strict extensions record divergence reads and repeats retain the original measurement", () => {
  const first = nextOpenRouterWarmLineage(undefined, '[{"role":"user","content":"first"}]', 0);
  expect(first.divergenceReadTokens).toBeNull();
  const secondBody = '[{"role":"user","content":"first"},{"role":"assistant","content":"reply"},{"role":"user","content":"next"}]';
  const second = nextOpenRouterWarmLineage(first, secondBody, 100);
  expect(second.divergenceReadTokens).toBe(100);
  const repeat = nextOpenRouterWarmLineage(second, secondBody, 200);
  expect(repeat.divergenceReadTokens).toBe(100);
  expect(openRouterSharedPrefixLowerBound(repeat, 70, 10)).toBe(80);
  expect(openRouterSharedPrefixLowerBound(repeat, null, 10)).toBeNull();
  expect(nextOpenRouterWarmLineage(repeat, '[{"role":"user","content":"edited"}]', 200).divergenceReadTokens).toBeNull();
});
