import type { ModelCapabilities } from "@vibe-tavern/domain";
import type { ModelCapabilityFacts } from "./model-catalog-parser.js";

// https://api-docs.deepseek.com/quick_start/pricing/#model-details — native model ids,
// alias targets, vision/tools and default thinking. The native effort vocabulary
// is documented at https://api-docs.deepseek.com/guides/thinking_mode/.
const DEEPSEEK: ModelCapabilities = {
  reasoning: true,
  tools: true,
  reasoningEffort: { supportedEfforts: ["low", "high", "max"], defaultEnabled: true },
};
const DEEPSEEK_FLASH: ModelCapabilityFacts = { capabilities: { ...DEEPSEEK, vision: true } };
// https://docs.z.ai/guides/vlm/glm-4.6v — each variant's input modalities include images.
const GLM_VISION: ModelCapabilityFacts = { capabilities: { vision: true } };

const STATIC = new Map<string, ReadonlyMap<string, ModelCapabilityFacts>>([
  ["deepseek", new Map([
    ["deepseek-flash", DEEPSEEK_FLASH],
    ["deepseek-v4-flash", DEEPSEEK_FLASH],
    ["deepseek-v4-flash-vision-exp", DEEPSEEK_FLASH],
    ["deepseek-v4-pro", { capabilities: { ...DEEPSEEK, vision: false } }],
  ])],
  ["zai", new Map([
    ["glm-4.6v", GLM_VISION],
    ["glm-4.6v-flash", GLM_VISION],
    ["glm-4.6v-flashx", GLM_VISION],
  ])],
]);

export function findStaticModelCapabilities(vendorPreset: string, modelId: string): ModelCapabilityFacts | undefined {
  return STATIC.get(vendorPreset)?.get(modelId);
}
