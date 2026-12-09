/**
 * @module providers/openai-compat-adapter
 *
 * The OpenAI-compatible protocol — the broadest protocol family in the app
 * (aggregators, real OpenAI, local OpenAI-compat servers). Owns its probe /
 * test-chat / list-models HTTP operations and its complete {@link ProtocolAdapter}
 * constant. llama.cpp and Unsloth (in their own modules) reuse these operations
 * with a normalized local base URL.
 *
 * Extracted from protocol-registry.ts (AD-019, colocation at protocol granularity).
 */

import { resolveVendor, buildDefaultModelsUrl, type OpenAiModelsResponse } from "./vendor-registry.js";
import { resolveOpenAiCompatLanguageModel } from "./completion-model.js";
import type { ProviderFetch } from "./provider-fetch-factory.js";
import type { CompletionFormatHandoff } from "./protocol-types.js";
import {
	PROBE_TIMEOUT_MS,
	MODEL_LIST_TIMEOUT_MS,
	TEST_CHAT_TIMEOUT_MS,
	OPENROUTER_PIN_UNAVAILABLE_ERROR,
	isOfficialOpenRouterApiBaseUrl,
	isValidOpenRouterPinWireForRequest,
	normalizeOpenAiCompatibleBaseUrl,
	buildHeaders,
	tryParseUrl,
	extractChoiceContent,
	wrapProviderNetworkError,
	type ProviderConnectionInput,
	type ProviderModelOption,
	type ProviderProbeResult,
	type TestChatResult,
	type OpenAiChatCompletionResponse,
} from "./provider-transport.js";
import { interpretProbeResponse } from "./probe-helpers.js";
import { isOpenRouterMoney, openRouterPricePerMillion, PROVIDER_TYPE, SAMPLER_SETS } from "@vibe-tavern/domain";
import type { ProtocolAdapter, ProbeInput, ListModelsInput } from "./protocol-types.js";
import { readProviderErrorBody } from "../../infrastructure/ai/provider-error-body.js";

export async function probeOpenAiCompatibleConnection(input: ProbeInput): Promise<ProviderProbeResult> {
	const baseUrl = normalizeOpenAiCompatibleBaseUrl(input.baseUrl);
	if (!baseUrl) {
		return { success: false, error: "Provider endpoint is required." };
	}
	const parsed = tryParseUrl(baseUrl);
	if (!parsed) {
		return { success: false, error: "Provider endpoint is invalid." };
	}
	if (!/^https?:$/.test(parsed.protocol)) {
		return {
			success: false,
			error: "Provider endpoint must use http or https.",
		};
	}

	let response: Response;
	try {
		const doFetch: typeof fetch = input.fetch ?? fetch;
		response = await doFetch(buildDefaultModelsUrl(baseUrl), {
			method: "GET",
			headers: buildHeaders(input.apiKey, false, baseUrl),
			signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
		});
	} catch (error) {
		return {
			success: false,
			error: `Network error during probe: ${error instanceof Error ? error.message : String(error)}`,
		};
	}

	return interpretProbeResponse(response, (payload) => {
		const models = (payload as OpenAiModelsResponse).data;
		return Array.isArray(models) ? models.length : undefined;
	});
}

export async function testOpenAiCompatChat(input: ProviderConnectionInput): Promise<TestChatResult> {
	const baseUrl = normalizeOpenAiCompatibleBaseUrl(input.baseUrl);
	if (!baseUrl)
		return { success: false, error: "Provider endpoint is required." };
	if (!input.model) return { success: false, error: "Model is required." };
	if (input.openRouterPin && !isValidOpenRouterPinWireForRequest(baseUrl, input.model, input.openRouterPin)) {
		return { success: false, error: OPENROUTER_PIN_UNAVAILABLE_ERROR };
	}

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), TEST_CHAT_TIMEOUT_MS);

	const doFetch: typeof fetch = input.fetch ?? fetch;
	try {
		const response = await doFetch(`${baseUrl}/chat/completions`, {
			method: "POST",
			headers: buildHeaders(input.apiKey, true, baseUrl),
			body: JSON.stringify({
				model: input.model,
				messages: [{ role: "user", content: "Hi" }],
				max_tokens: 64,
				stream: false,
				...(input.openRouterPin
					? {
						provider: {
							only: [...input.openRouterPin.provider.only] as [string],
							allow_fallbacks: false as const,
						},
						service_tier: input.openRouterPin.service_tier,
					}
					: {}),
			}),
			signal: controller.signal,
		});
		clearTimeout(timer);

		if (!response.ok) {
			const errorText = await readProviderErrorBody(response);
			return {
				success: false,
				error: `${response.status} ${response.statusText}${errorText ? `: ${errorText}` : ""}`,
			};
		}

		const payload = (await response.json()) as OpenAiChatCompletionResponse & {
			choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }>; reasoning_content?: string | null } }> };
		const choice = payload.choices?.[0];
		const content = extractChoiceContent(choice, { skipReasoning: true });
		const reasoning = choice?.message?.reasoning_content?.trim()
			|| (Array.isArray(choice?.message?.content)
				? choice.message.content
					.filter((part) => part.type === "thinking" || part.type === "reasoning")
					.map((part) => part.text ?? "")
					.join("")
					.trim()
				: "");
		return { success: true, reply: content || reasoning || "(empty response)" };
	} catch (error) {
		clearTimeout(timer);
		const msg = error instanceof Error ? error.message : "Unknown error";
		if (
			error instanceof Error &&
			(error.name === "TimeoutError" || /aborted/i.test(error.message))
		) {
			return {
				success: false,
				error: `Timed out after ${Math.floor(TEST_CHAT_TIMEOUT_MS / 1000)}s.`,
			};
		}
		return { success: false, error: msg };
	}
}

function openRouterCatalogRate(raw: unknown): number | undefined {
	if (!isOpenRouterMoney(raw)) return undefined;
	const rate = Number(openRouterPricePerMillion(raw));
	return Number.isFinite(rate) ? rate : undefined;
}

export async function listOpenAiCompatModels(input: ListModelsInput): Promise<ProviderModelOption[]> {
	const baseUrl = normalizeOpenAiCompatibleBaseUrl(input.baseUrl);

	if (!baseUrl || !tryParseUrl(baseUrl)) {
		throw new Error(`Invalid provider endpoint: ${input.baseUrl}`);
	}

	const vendor = resolveVendor(baseUrl);

	const openRouterCatalog = isOfficialOpenRouterApiBaseUrl(baseUrl);

	// Vendor-specific endpoint URL (defaults to the standard /models path).
	const url = vendor.buildModelsUrl?.(baseUrl) ?? buildDefaultModelsUrl(baseUrl);

	let response: Response;

	const doFetch: typeof fetch = input.fetch ?? fetch;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), MODEL_LIST_TIMEOUT_MS);

	try {
		response = await doFetch(url, {
			method: "GET",
			headers: buildHeaders(input.apiKey, false, baseUrl),
			signal: controller.signal,
		});
		clearTimeout(timer);
	} catch (error) {
		clearTimeout(timer);
		throw wrapProviderNetworkError(error, {
			operation: "Model list request",
			timeoutMs: MODEL_LIST_TIMEOUT_MS,
		});
	}

	if (!response.ok) {
		throw new Error(
			`Model list request failed: ${response.status} ${response.statusText}`,
		);
	}

	const payload = (await response.json()) as OpenAiModelsResponse;
	// Vendor-specific record extraction (xAI uses { models: [...] }; default { data: [...] }).
	const rawRecords = vendor.extractRecords?.(payload)
		?? (Array.isArray(payload.data) ? payload.data : []);

	// Vendor-specific filtering (ElectronHub keeps only chat-completions endpoints).
	const chatRecords = vendor.filterRecords ? vendor.filterRecords(rawRecords) : rawRecords;

	return chatRecords
		.map((record) => {
			const id = (record.id ?? record.name ?? "").trim();
			if (!id) return null;

			const opt: ProviderModelOption = {
				id,
				label: (record.name ?? "").trim() || id,
			};

			// Context length — try all known field names (LM Studio reports
			// max_context_length per model in /v1/models; OpenRouter & co. use
			// the variants below).
			const contextLength = record.context_length
				?? record.max_context_length
				?? record.context_length_total
				?? record.tokens
				?? record.top_provider?.context_length;
			if (contextLength) opt.contextLength = contextLength;

			if (record.description) opt.description = record.description;

			// Vendors (OpenRouter, Chutes) can stringify prices (including "0" for
			// free models). Keep the numeric wire contract for comparisons and sorting.
			// OpenRouter's official /models reports dollars per token; the model picker
			// and estimates consume dollars per million. Scale the decimal before
			// converting to Number; route/billing evidence retains its own raw units.
			if (record.pricing) {
				const inputRaw = record.pricing.input ?? record.pricing.prompt;
				const outputRaw = record.pricing.output ?? record.pricing.completion;
				const input = openRouterCatalog ? openRouterCatalogRate(inputRaw) : inputRaw != null ? Number(inputRaw) : undefined;
				const output = openRouterCatalog ? openRouterCatalogRate(outputRaw) : outputRaw != null ? Number(outputRaw) : undefined;
				if (input !== undefined || output !== undefined) opt.pricing = { input, output };
			}

			// Capabilities — vendor-specific extraction
			const capabilities = vendor.extractCapabilities(record);
			if (capabilities) opt.capabilities = capabilities;

			return opt;
		})
		.filter((record): record is ProviderModelOption => Boolean(record))
		.sort((left, right) => left.label.localeCompare(right.label));
}

export const openaiCompatProtocol: ProtocolAdapter = {
	id: PROVIDER_TYPE.openaiCompat,
	capabilities: {
		nonStreamGeneration: true,
		abortSignal: true,
		streaming: true,
		prefill: true,
		logitBias: true,
		samplers: SAMPLER_SETS.openai_compat_minimal,
		// LS-2e: OpenAI-compat backends (LM Studio, ooba/TabbyAPI/Aphrodite/vLLM
		// presets, generic profiles) serve /completions, so the profile's TC
		// generation mode resolves a raw completion model (see resolveModel).
		// Cloud presets on this protocol keep the mode hidden in the UI
		// (resolveTextCompletionSupport) — the toggle is local-only.
		textCompletion: true,
		// LS-3c: these backends expose no template-application API — AUTO falls
		// to the documented default template inside the completion seam.
		backendTemplate: false,
	},
	resolveModel(profile, model, fetch?: ProviderFetch, format?: CompletionFormatHandoff) {
		// LS-2b: chat by default; generationMode "completion" serves the raw
		// /completions model (flat prompt via the LS-2c serialization seam).
		// `openai_compat` is intentionally broad: in this app it covers
		// aggregators and non-OpenAI model-family providers, not only the real
		// OpenAI Chat API. The stricter OpenAI-only sampler surface is selected
		// elsewhere by preset-level resolveSamplerCapabilities("openai", ...).
		return resolveOpenAiCompatLanguageModel({
			name: "openai_compat",
			baseURL: (profile.endpoint || "").replace(/\/+$/, "") || "https://api.openai.com/v1",
			apiKey: profile.apiKey,
			model,
			// Many OpenAI-compatible aggregators/models support response_format:
			// json_schema, but the generic provider defaults this capability to
			// false unless declared (chat models only — the completion model is
			// unaffected).
			supportsStructuredOutputs: true,
			...(fetch ? { fetch } : {}),
			generationMode: profile.generationMode,
			// LS-3b: the preset's manual sequences render through the seam when TC
			// mode is active; AUTO stays on the default template (no backend
			// template API on this protocol).
			...(profile.generationMode === "completion" && format?.completionFormat
				? { completionFormat: format.completionFormat }
				: {}),
		});
	},
	limitations: [],
	probe: probeOpenAiCompatibleConnection,
	testChat: testOpenAiCompatChat,
	listModels: listOpenAiCompatModels,
};
