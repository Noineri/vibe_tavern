import { expect, test } from "bun:test";
import { findStaticModelCapabilities } from "../src/domain/providers/model-capability-static-map.js";

test("matches only documented DeepSeek native ids and aliases", () => {
  for (const model of ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp"]) {
    expect(findStaticModelCapabilities("deepseek", model)?.capabilities).toMatchObject({ vision: true });
  }
  expect(findStaticModelCapabilities("deepseek", "deepseek-v4-pro")?.capabilities?.vision).toBe(false);
  expect(findStaticModelCapabilities("deepseek", "deepseek-flash-custom")).toBeUndefined();
  expect(findStaticModelCapabilities("openrouter", "deepseek-flash")).toBeUndefined();
});

test("known Z.ai multimodal ids get vision without implied effort support", () => {
  for (const model of ["glm-4.6v", "glm-4.6v-flash", "glm-4.6v-flashx"]) {
    expect(findStaticModelCapabilities("zai", model)?.capabilities?.vision).toBe(true);
    expect(findStaticModelCapabilities("zai", model)?.capabilities?.reasoningEffort).toBeUndefined();
  }
  expect(findStaticModelCapabilities("zai", "glm-4.6v-unverified")).toBeUndefined();
  expect(findStaticModelCapabilities("deepseek", "glm-4.6v")).toBeUndefined();
});
