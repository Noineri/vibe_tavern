import { COAUTHOR_TRANSPORT, compareOpenRouterMoney } from "@vibe-tavern/domain";
import type { OpenRouterEndpoint } from "./openrouter-endpoints-parser.js";

export type OpenRouterCachePolicy = { replayReadBenefit?: true } & (
  | { kind: "observational"; cacheReadPrice?: string; implicitLifetime?: "variable-average-3-5m" }
  | { kind: "explicit"; provider: "claude" | "gemini"; mode: "request-level" | "block-before-final-user"; ttls: readonly ("5m" | "1h")[]; sliding: boolean; cacheReadPrice?: string; writePrice5m?: string; writePrice1h?: string });

// OpenRouter Prompt Caching documents automatic caching across Anthropic-compatible
// providers. This list is restricted to exact endpoint tags verified in the mirror.
const CLAUDE_TAGS = new Set(["anthropic", "claude-on-aws", "amazon-bedrock", "amazon-bedrock/global", "azure/global", "google-vertex/global"]);
const GEMINI_TAGS = new Set(["google-ai-studio", "google-vertex", "google-vertex/global"]);

/** Google's Gemini 4 cache is implicit only, including when a route quotes cache writes. */
export function isImplicitOnlyGemini(model: string): boolean {
  return /^google\/gemini-4(?:[.:-]|$)/.test(model);
}

/** Pure consumer of already-authorized endpoint facts; no catalogue I/O on generation.
 * model-catalog-mirror.ts reserves public-model-catalog refresh for explicit authorization. */
export function deriveOpenRouterCachePolicy(input: { model: string; endpoint?: OpenRouterEndpoint; transport: string }): OpenRouterCachePolicy {
  const row = input.endpoint;
  const read = row?.pricing.input_cache_read;
  const prompt = row?.pricing.prompt;
  const chatTransport = input.transport === COAUTHOR_TRANSPORT.chatCompletions;
  const benefit = chatTransport && read !== undefined && prompt !== undefined && compareOpenRouterMoney(read, prompt) < 0
    ? { replayReadBenefit: true as const } : {};
  const implicitOnly = isImplicitOnlyGemini(input.model);
  const observational: OpenRouterCachePolicy = { kind: "observational", ...benefit, ...(read !== undefined ? { cacheReadPrice: read } : {}),
    ...(!implicitOnly && input.model.startsWith("google/") && row?.supportsImplicitCaching === true ? { implicitLifetime: "variable-average-3-5m" as const } : {}) };
  if (!row || implicitOnly || row.supportsImplicitCaching !== false || !chatTransport) return observational;
  const prices = {
    ...benefit,
    ...(read !== undefined ? { cacheReadPrice: read } : {}),
    ...(row.pricing.input_cache_write !== undefined ? { writePrice5m: row.pricing.input_cache_write } : {}),
    ...(row.pricing.input_cache_write_1h !== undefined ? { writePrice1h: row.pricing.input_cache_write_1h } : {}),
  };
  if (input.model.startsWith("anthropic/") && CLAUDE_TAGS.has(row.tag)) {
    return { kind: "explicit", provider: "claude", mode: "request-level", ttls: row.pricing.input_cache_write_1h !== undefined ? ["5m", "1h"] : ["5m"], sliding: true, ...prices };
  }
  const baseTag = row.tag.replace(/\/(?:flex|priority|fast|ultrafast|turbo|highspeed|prime)$/, "");
  if (input.model.startsWith("google/") && GEMINI_TAGS.has(baseTag) && row.pricing.input_cache_write !== undefined) {
    return { kind: "explicit", provider: "gemini", mode: "block-before-final-user", ttls: ["5m"], sliding: false, ...prices };
  }
  return observational;
}
