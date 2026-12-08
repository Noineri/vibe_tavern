/**
 * @module providers/provider-gateway
 *
 * Public entry points for provider connection probing, test-chat, and model
 * listing. Each function normalises the raw preset to a {@link ProviderType}
 * and delegates through `protocol-registry.ts` to the matching
 * {@link ProtocolAdapter}.
 *
 * Per-protocol HTTP shapes (and capability/model-resolution logic) live in
 * complete protocol modules; the registry is the exhaustive lookup table.
 * This file is just the dispatch surface + the cross-cutting
 * `requiresAuthForModels` guard. Adding a provider is a protocol module +
 * registry entry, not an edit here.
 *
 * Refactor plan: `CODE_REVIEW_REFACTOR_PLAN.md` §5.3.2.
 */

import { normalizeProviderType, PROVIDER_TYPE } from "@vibe-tavern/domain";
import { resolveProtocol } from "./protocol-registry.js";
import {
	OPENROUTER_PIN_UNAVAILABLE_ERROR,
	isValidOpenRouterPinWireForRequest,
	normalizeOpenAiCompatibleBaseUrl,
	type OpenRouterPinWire,
	type ProviderConnectionInput,
	type ProviderModelOption,
	type ProviderModelPricing,
	type ProviderProbeResult,
	type TestChatResult,
} from "./provider-transport.js";
import type { ProviderFetch } from "./provider-fetch-factory.js";

// Re-exported for backward compatibility (adapters/routes import these from
// here). The definitions live in provider-transport.ts.
export {
	normalizeOpenAiCompatibleBaseUrl,
	type OpenRouterPinWire,
	type ProviderConnectionInput,
	type ProviderModelOption,
	type ProviderModelPricing,
	type ProviderProbeResult,
	type TestChatResult,
};

/**
 * Probe a provider's connectivity by hitting its models/tags endpoint.
 */
export async function probeProviderConnection(input: {
	baseUrl: string;
	apiKey: string;
	providerType?: string;
	fetch?: ProviderFetch;
}): Promise<ProviderProbeResult> {
	const type = normalizeProviderType(input.providerType ?? "openai_compat");
	return resolveProtocol(type).probe({
		baseUrl: input.baseUrl,
		apiKey: input.apiKey,
		...(input.fetch ? { fetch: input.fetch } : {}),
	});
}

/**
 * Send a minimal "Hi" chat request to verify the provider can generate.
 */
export async function testProviderChat(
	input: ProviderConnectionInput & { providerType?: string },
): Promise<TestChatResult> {
	const type = normalizeProviderType(input.providerType ?? "openai_compat");
	if (input.openRouterPin && (type !== PROVIDER_TYPE.openaiCompat || !isValidOpenRouterPinWireForRequest(input.baseUrl, input.model, input.openRouterPin))) {
		return { success: false, error: OPENROUTER_PIN_UNAVAILABLE_ERROR };
	}
	return resolveProtocol(type).testChat(input);
}

/**
 * List available models from a provider's models/tags endpoint.
 */
export async function listProviderModels(
	input: Omit<ProviderConnectionInput, "model"> & {
		providerType?: string;
		requiresAuthForModels?: boolean;
	},
): Promise<ProviderModelOption[]> {
	if (input.requiresAuthForModels && !input.apiKey) {
		throw new Error("API key required to fetch models for this provider.");
	}

	const type = normalizeProviderType(input.providerType ?? "openai_compat");
	return resolveProtocol(type).listModels(input);
}
