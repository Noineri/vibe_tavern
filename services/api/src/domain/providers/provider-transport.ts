/**
 * @module providers/provider-transport
 *
 * Shared transport-level helpers + types used by the protocol registry's
 * probe/test/list operations and by the gateway's public entry points.
 *
 * Pure plumbing (URL normalization, header building, fetch error wrapping,
 * response extraction). No protocol dispatch lives here — that is the
 * registry's job. Extracted from provider-gateway.ts so the registry can
 * import these without a circular dependency on the gateway.
 *
 * Refactor plan: `CODE_REVIEW_REFACTOR_PLAN.md` §5.3.2.
 */

import type { ProviderModelCapabilities } from "./vendor-registry.js";
import type { ProviderFetch } from "./provider-fetch-factory.js";

// ---------------------------------------------------------------------------
// Operation timeouts
// ---------------------------------------------------------------------------

export const PROBE_TIMEOUT_MS = 5_000;
export const MODEL_LIST_TIMEOUT_MS = 10_000;
export const TEST_CHAT_TIMEOUT_MS = 15_000;
/** Backend tokenize requests (LOCAL_SUPPORT_PLAN LS-1a). Runs on the warm path
 *  only — never blocks prompt assembly — but must not hang the warm queue. */
export const TOKENIZE_TIMEOUT_MS = 10_000;

// ---------------------------------------------------------------------------
// Transport types
// ---------------------------------------------------------------------------

export const OPENROUTER_PIN_UNAVAILABLE_ERROR = "OpenRouter pin unavailable; refresh, reselect, or use Auto.";
export const OPENROUTER_PIN_CATALOG_NOT_READY_ERROR = "OpenRouter pin unavailable; endpoint catalogue is not ready.";
export const OPENROUTER_SERVICE_TIERS_WIRE = ["default", "flex", "priority", "ultrafast"] as const;
export type OpenRouterServiceTierWire = typeof OPENROUTER_SERVICE_TIERS_WIRE[number];

export interface OpenRouterPinWire {
	model: string;
	provider: { only: [string]; allow_fallbacks: false };
	service_tier: OpenRouterServiceTierWire;
}

export interface ProviderConnectionInput {
	apiKey: string;
	baseUrl: string;
	model: string;
	/** Optional proxy-aware fetch resolved from the profile's proxy policy.
	 *  Omitted/undefined → the adapter uses the global fetch (direct). */
	fetch?: ProviderFetch;
	/** Optional resolved OpenRouter route pin injected by trusted saved-profile callers. */
	openRouterPin?: OpenRouterPinWire;
	maxTokens?: number | null;
	temperature?: number | null;
	topP?: number | null;
	minP?: number | null;
	topK?: number | null;
	typicalP?: number | null;
	repPen?: number | null;
	freqPen?: number | null;
	presPen?: number | null;
	stopSeq?: string | null;
	seed?: number | string | null;
	reasoningEffort?: string | null;
}

export interface ProviderModelPricing {
	input?: number;
	output?: number;
}

export interface ProviderModelOption {
	id: string;
	label: string;
	contextLength?: number;
	capabilities?: ProviderModelCapabilities;
	pricing?: ProviderModelPricing;
	description?: string;
}

export interface ProviderProbeResult {
	success: boolean;
	error?: string;
	modelCount?: number;
}

export interface TestChatResult {
	success: boolean;
	reply?: string;
	error?: string;
}

export interface OpenAiChatCompletionResponse {
	choices?: Array<{
		message?: {
			content?: string | Array<{ type?: string; text?: string }>;
		};
		text?: string;
	}>;
}

// ---------------------------------------------------------------------------
// URL normalization
// ---------------------------------------------------------------------------

/** Strip a trailing `/chat/completions` and trailing slashes from a base URL. */
export function normalizeOpenAiCompatibleBaseUrl(baseUrl: string): string {
	const normalized = baseUrl.trim().replace(/\/+$/, "");
	if (!normalized) {
		return "";
	}

	if (normalized.endsWith("/chat/completions")) {
		return normalized.slice(0, -"/chat/completions".length);
	}

	return normalized;
}

/** Strip + append `/v1` for local OpenAI-compat servers (llama.cpp / unsloth). */
export function normalizeLocalOpenAiCompatibleBaseUrl(baseUrl: string): string {
	const normalized = normalizeOpenAiCompatibleBaseUrl(baseUrl);
	if (!normalized) return "";
	if (normalized.endsWith("/v1")) return normalized;
	if (normalized.endsWith("/api")) return `${normalized.slice(0, -"/api".length)}/v1`;
	return `${normalized}/v1`;
}

/** Strip `/api/v1` or `/api` from a KoboldCPP base URL. */
export function normalizeKoboldCppBaseUrl(baseUrl: string): string {
	let normalized = baseUrl.trim().replace(/\/+$/, "");
	if (!normalized) return "";
	if (normalized.endsWith("/api/v1")) normalized = normalized.slice(0, -"/api/v1".length);
	else if (normalized.endsWith("/api")) normalized = normalized.slice(0, -"/api".length);
	return normalized;
}

// ---------------------------------------------------------------------------
// Fetch helpers
// ---------------------------------------------------------------------------

/**
 * OpenRouter App Attribution headers (verified against openrouter.ai/docs).
 * Attached only when the target endpoint resolves to an `openrouter.ai` host.
 */
export const OPENROUTER_ATTRIBUTION_HEADERS = {
	"HTTP-Referer": "https://github.com/Noineri/vibe_tavern",
	"X-OpenRouter-Title": "Vibe Tavern",
	"X-OpenRouter-Categories": "roleplay,creative-writing",
} as const satisfies Record<string, string>;

/** True when `endpoint` resolves to an HTTP(S) URL on `openrouter.ai` (or a subdomain). */
export function isOpenRouterEndpoint(endpoint: string): boolean {
	const trimmed = endpoint.trim();
	if (!trimmed) return false;
	const candidate = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
	const parsed = tryParseUrl(candidate);
	if (!parsed) return false;
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
	const host = parsed.hostname.toLowerCase();
	return host === "openrouter.ai" || host.endsWith(".openrouter.ai");
}

/** True when `endpoint` resolves to the official HTTPS OpenRouter `/api/v1` API root. */
export function isOfficialOpenRouterApiBaseUrl(endpoint: string): boolean {
	const url = tryParseUrl(normalizeOpenAiCompatibleBaseUrl(endpoint));
	return isOpenRouterEndpoint(endpoint)
		&& !!url
		&& url.protocol === "https:"
		&& url.hostname === "openrouter.ai"
		&& !url.port
		&& !url.username
		&& !url.password
		&& !url.search
		&& !url.hash
		&& url.pathname === "/api/v1";
}

/** Validates an OpenRouter pin wire object against the target base URL and model. */
export function isValidOpenRouterPinWireForRequest(
	baseUrl: string,
	model: string,
	pin: OpenRouterPinWire,
): boolean {
	return isOfficialOpenRouterApiBaseUrl(baseUrl)
		&& pin.model === model
		&& Array.isArray(pin.provider?.only)
		&& pin.provider.only.length === 1
		&& typeof pin.provider.only[0] === "string"
		&& pin.provider.only[0].length > 0
		&& pin.provider.allow_fallbacks === false
		&& OPENROUTER_SERVICE_TIERS_WIRE.includes(pin.service_tier);
}

/** Return a fresh copy of OpenRouter attribution headers when `endpoint` targets
 *  `openrouter.ai`, otherwise `undefined`. */
export function openRouterHeadersForEndpoint(endpoint: string): Record<string, string> | undefined {
	return isOpenRouterEndpoint(endpoint) ? { ...OPENROUTER_ATTRIBUTION_HEADERS } : undefined;
}

/** Builds the auth/content-type header record fetch accepts as-is (a plain
 *  string→string record is a HeadersInit in the bun/undici fetch types). */
export function buildHeaders(apiKey: string, withBody = false, endpoint?: string): Record<string, string> {
	const headers: Record<string, string> = {
		Accept: "application/json",
	};
	if (withBody) {
		headers["Content-Type"] = "application/json";
	}
	if (apiKey) {
		headers.Authorization = `Bearer ${apiKey}`;
	}
	if (endpoint) {
		const openRouterHeaders = openRouterHeadersForEndpoint(endpoint);
		if (openRouterHeaders) {
			Object.assign(headers, openRouterHeaders);
		}
	}
	return headers;
}

export function tryParseUrl(value: string): URL | null {
	try {
		return new URL(value);
	} catch {
		return null;
	}
}

/** Extract the textual content from an OpenAI-compat chat completion choice. */
export function extractChoiceContent(
	choice:
		| {
				message?: {
					content?: string | Array<{ type?: string; text?: string }>;
					reasoning_content?: string | null;
				};
				text?: string;
		  }
		| undefined,
	options?: { skipReasoning?: boolean },
): string {
	if (!choice) {
		return "";
	}

	if (typeof choice.message?.content === "string") {
		return choice.message.content.trim();
	}

	if (Array.isArray(choice.message?.content)) {
		return choice.message.content
			.filter((part) => {
				if (options?.skipReasoning && (part.type === "thinking" || part.type === "reasoning")) return false;
				return true;
			})
			.map((part) => (part.type === "text" ? (part.text ?? "") : ""))
			.join("")
			.trim();
	}

	return (choice.text ?? "").trim();
}

/** Wrap a fetch error as a timeout or generic network error. */
export function wrapProviderNetworkError(
	error: unknown,
	input: {
		operation: string;
		timeoutMs: number;
	},
): Error {
	const timeoutSeconds = Math.floor(input.timeoutMs / 1000);
	if (
		error instanceof Error &&
		(error.name === "TimeoutError" ||
			/aborted due to timeout/i.test(error.message))
	) {
		return new Error(`${input.operation} timed out after ${timeoutSeconds}s.`);
	}

	if (error instanceof Error) {
		return error;
	}

	return new Error(`${input.operation} failed.`);
}
