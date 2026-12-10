import { isRecord, normalizeOpenRouterMoney } from "@vibe-tavern/domain";

const PRICE_KEYS = ["prompt", "completion", "input_cache_read", "input_cache_write", "input_cache_write_1h", "request", "internal_reasoning"] as const;
export type OpenRouterEndpointPriceKey = typeof PRICE_KEYS[number];
type EndpointPricing = Partial<Record<OpenRouterEndpointPriceKey, string>>;
interface PricingOverride { minPromptTokens?: number; pricing: EndpointPricing }
export interface OpenRouterEndpoint {
  tag: string;
  providerName: string;
  name?: string;
  modelId?: string;
  modelName?: string;
  serviceTier?: string | null;
  quantization?: string | null;
  supportedParameters?: string[];
  supportsImplicitCaching?: boolean;
  pricing: EndpointPricing;
  pricingOverrides?: PricingOverride[];
}
export interface OpenRouterEndpointsCatalog { modelId: string; endpoints: OpenRouterEndpoint[] }

function parsePricing(raw: Record<string, unknown>): EndpointPricing {
  const pricing: EndpointPricing = {};
  for (const key of PRICE_KEYS) {
    const value = raw[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") throw new Error("Invalid OpenRouter endpoint price");
    pricing[key] = normalizeOpenRouterMoney(value);
  }
  return pricing;
}

function parsePricingOverrides(raw: unknown): PricingOverride[] | undefined {
  if (raw == null) return undefined;
  if (!Array.isArray(raw)) throw new Error("Invalid OpenRouter pricing overrides");
  return raw.map((entry: unknown) => {
    if (!isRecord(entry)) throw new Error("Invalid OpenRouter pricing override");
    const min = entry.min_prompt_tokens;
    if (min !== undefined && (typeof min !== "number" || !Number.isSafeInteger(min) || min < 0)) throw new Error("Invalid OpenRouter pricing threshold");
    // Time conditions are deliberately not used to lower a worst-case reservation.
    return { ...(min === undefined ? {} : { minPromptTokens: min }), pricing: parsePricing(entry) };
  });
}

export function parseOpenRouterEndpoints(input: unknown): OpenRouterEndpointsCatalog {
  if (!isRecord(input) || !isRecord(input.data) || typeof input.data.id !== "string" || !input.data.id || !Array.isArray(input.data.endpoints)) {
    throw new Error("Invalid OpenRouter endpoints envelope");
  }
  const endpoints = input.data.endpoints.map((raw: unknown): OpenRouterEndpoint => {
    if (!isRecord(raw) || typeof raw.tag !== "string" || !raw.tag || typeof raw.provider_name !== "string" || !raw.provider_name || !isRecord(raw.pricing)) {
      throw new Error("Invalid OpenRouter endpoint");
    }
    const pricing = parsePricing(raw.pricing);
    const pricingOverrides = parsePricingOverrides(raw.pricing.overrides);
    for (const key of ["service_tier", "quantization"] as const) {
      if (raw[key] !== undefined && raw[key] !== null && typeof raw[key] !== "string") throw new Error("Invalid OpenRouter endpoint field");
    }
    if (raw.supports_implicit_caching !== undefined && typeof raw.supports_implicit_caching !== "boolean") throw new Error("Invalid OpenRouter endpoint cache support");
    if (raw.supported_parameters !== undefined && (!Array.isArray(raw.supported_parameters) || !raw.supported_parameters.every((v: unknown) => typeof v === "string"))) throw new Error("Invalid OpenRouter endpoint parameters");
    return {
      tag: raw.tag, providerName: raw.provider_name, pricing,
      ...(pricingOverrides?.length ? { pricingOverrides } : {}),
      ...(typeof raw.supports_implicit_caching === "boolean" ? { supportsImplicitCaching: raw.supports_implicit_caching } : {}),
      ...(typeof raw.name === "string" ? { name: raw.name } : {}),
      ...(typeof raw.model_id === "string" ? { modelId: raw.model_id } : {}),
      ...(typeof raw.model_name === "string" ? { modelName: raw.model_name } : {}),
      ...(raw.service_tier !== undefined ? { serviceTier: raw.service_tier as string | null } : {}),
      ...(raw.quantization !== undefined ? { quantization: raw.quantization as string | null } : {}),
      ...(Array.isArray(raw.supported_parameters) ? { supportedParameters: raw.supported_parameters as string[] } : {}),
    };
  });
  return { modelId: input.data.id, endpoints };
}
