/**
 * @module quota/adapters/openrouter
 *
 * OpenRouter — polls `GET {baseUrl}/key` using the saved profile API key.
 *
 * Read the account balance from `/credits` independently using the same key.
 * A refusal or malformed response from either endpoint does not invalidate
 * the other, and the balance is never interpreted as the key's own spend cap.
 *
 * Classified WINDOWED rather than balance because the spend cap behaves like a
 * quota window in every way except one: it has no reset boundary, ever. That is
 * modelled honestly as `resetsAt: null`, which switches the state machine over
 * to hysteresis re-arming instead of reset detection.
 *
 * A key with no spend cap yields ZERO windows. That is a legitimate state, not
 * an error — `openRouterKey.spendLimit.state === "unlimited"` distinguishes an
 * uncapped key from `$0` remaining and from an absent (`unknown`) cap.
 */

import { z } from "zod";
import {
	OPENROUTER_KEY_LIMIT_STATE,
	PROVIDER_QUOTA_KIND,
	PROVIDER_QUOTA_WINDOW_KIND,
	compareOpenRouterMoney,
	normalizeOpenRouterMoney,
	subtractOpenRouterMoney,
	type OpenRouterFreeModelDailyRequests,
	type OpenRouterKeyQuota,
	type OpenRouterKeySpendLimit,
	type ProviderQuotaWindow,
} from "@vibe-tavern/domain";
import { isOfficialOpenRouterApiBaseUrl } from "../../providers/provider-transport.js";
import type { QuotaAccountBalanceReader, QuotaCapabilityAdapter, QuotaRequestResult } from "../quota-capability-types.js";
import {
	QuotaNormalizationError,
	assertAllowedOrigin,
	toNumber,
	toUsedPercent,
	trimTrailingSlash,
} from "../quota-normalize.js";

const KEY_REQUEST = "key";
const CREDITS_REQUEST = "credits";
const numeric = z.union([z.number(), z.string()]);

const keySchema = z.object({
	data: z.object({
		label: z.string().optional(),
		limit: numeric.nullable().optional(),
		usage: numeric.optional(),
		limit_remaining: numeric.nullable().optional(),
		/** "daily" / "weekly" / "monthly" — names which usage bucket the cap is measured over. */
		limit_reset: z.string().nullable().optional(),
		usage_daily: numeric.nullable().optional(),
		usage_weekly: numeric.nullable().optional(),
		usage_monthly: numeric.nullable().optional(),
		is_free_tier: z.boolean().optional(),
		free_model_daily_requests: z.unknown().optional(),
	}).passthrough(),
}).passthrough();

type OpenRouterKeyData = z.infer<typeof keySchema>["data"];

const creditsSchema = z.object({
	data: z.object({
		total_credits: numeric,
		total_usage: numeric,
	}).passthrough(),
}).passthrough();

const accountBalance: QuotaAccountBalanceReader = {
	buildRequest(baseUrl, apiKey) {
		if (!isOfficialOpenRouterApiBaseUrl(baseUrl)) return null;
		return {
			id: CREDITS_REQUEST,
			url: "https://openrouter.ai/api/v1/credits",
			method: "GET",
			headers: authorizationHeaders(apiKey),
			redirect: "error",
		};
	},
	async read(response) {
		// Keep the source lexemes: subtracting totals after a double conversion
		// can erase a small but real balance or add digits the vendor never sent.
		const payload: unknown = JSON.parse(await response.text(), (
			key: string, value: unknown, context?: { source?: string },
		) => (key === "total_credits" || key === "total_usage") && typeof value === "number"
			? context?.source ?? null
			: value);
		const { data } = creditsSchema.parse(payload);
		const credits = normalizeSignedOpenRouterUsd(data.total_credits);
		const usage = normalizeSignedOpenRouterUsd(data.total_usage);
		if (credits.startsWith("-") || usage.startsWith("-")) {
			throw new QuotaNormalizationError("OpenRouter credit totals must be non-negative");
		}
		return compareOpenRouterMoney(credits, usage) < 0 ? "0" : subtractOpenRouterMoney(credits, usage);
	},
};

function authorizationHeaders(apiKey: string): Record<string, string> {
	return { Authorization: `Bearer ${apiKey}`, Accept: "application/json" };
}

function optionalNumber(value: string | number | null | undefined): number | null {
	if (value === null || value === undefined) return null;
	const parsed = toNumber(value);
	return Number.isFinite(parsed) ? parsed : null;
}

function normalizeSignedOpenRouterUsd(value: string | number): string {
	// Also parses finite strings through Number first only when rejecting non-finite;
	// digits themselves are expanded directly without `.toFixed(8)` rounding.
	let raw: string;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) {
			throw new QuotaNormalizationError(`Not a finite OpenRouter USD amount: ${value}`);
		}
		raw = String(value);
	} else {
		raw = value.trim();
	}
	const match = /^(-)?(?:(0|[1-9]\d*)(?:\.(\d+))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(raw);
	if (!match) {
		throw new QuotaNormalizationError(`Not an OpenRouter USD amount: ${JSON.stringify(value)}`);
	}
	const sign = match[1] ? "-" : "";
	const whole = match[2] ?? "0";
	const fraction = match[3] ?? match[4] ?? "";
	const exponent = Number(match[5] ?? "0");
	if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1024) {
		throw new QuotaNormalizationError(`OpenRouter USD exponent out of range: ${JSON.stringify(value)}`);
	}
	const digits = whole + fraction;
	const point = whole.length + exponent;
	const plain = point <= 0
		? `0.${"0".repeat(-point)}${digits}`
		: point >= digits.length
			? digits + "0".repeat(point - digits.length)
			: `${digits.slice(0, point)}.${digits.slice(point)}`;
	const unsigned = normalizeOpenRouterMoney(plain.replace(/^0+(?=\d)/, ""));
	return unsigned === "0" ? "0" : `${sign}${unsigned}`;
}

function normalizeLimitReset(reset: string | null | undefined): string | null {
	if (typeof reset !== "string") return null;
	const trimmed = reset.trim();
	return trimmed.length > 0 ? trimmed.toLowerCase() : null;
}

function parseSpendLimit(data: OpenRouterKeyData): OpenRouterKeySpendLimit {
	const reset = normalizeLimitReset(data.limit_reset);
	const limitNum = optionalNumber(data.limit);
	const limitUsd = limitNum !== null && limitNum > 0 && data.limit !== null && data.limit !== undefined
		? normalizeSignedOpenRouterUsd(data.limit)
		: null;

	if (data.limit_remaining === undefined) {
		return {
			state: OPENROUTER_KEY_LIMIT_STATE.unknown,
			remainingUsd: null,
			limitUsd,
			reset,
		};
	}

	if (data.limit_remaining === null) {
		// Only a key whose cap is explicitly null or non-positive is confirmed uncapped;
		// a positive `limit` paired with `limit_remaining: null` stays unknown rather than unlimited.
		if (data.limit === null || (limitNum !== null && limitNum <= 0)) {
			return {
				state: OPENROUTER_KEY_LIMIT_STATE.unlimited,
				remainingUsd: null,
				limitUsd: null,
				reset,
			};
		}
		return {
			state: OPENROUTER_KEY_LIMIT_STATE.unknown,
			remainingUsd: null,
			limitUsd,
			reset,
		};
	}

	return {
		state: OPENROUTER_KEY_LIMIT_STATE.limited,
		remainingUsd: normalizeSignedOpenRouterUsd(data.limit_remaining),
		limitUsd,
		reset,
	};
}

function isNonNegativeSafeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseFreeModelDailyRequests(raw: unknown): OpenRouterFreeModelDailyRequests | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const record = raw as Record<string, unknown>;
	if (
		!isNonNegativeSafeInteger(record.limit)
		|| !isNonNegativeSafeInteger(record.used)
		|| !isNonNegativeSafeInteger(record.remaining)
	) {
		return undefined;
	}
	// Exempt accounts and BYOK traffic can report `used > limit` while `remaining === 0`;
	// preserve the exact server counters without enforcing `used <= limit`.
	return {
		limit: record.limit,
		used: record.used,
		remaining: record.remaining,
	};
}

function parseOpenRouterKeyQuota(data: OpenRouterKeyData): OpenRouterKeyQuota {
	const freeModelDailyRequests = parseFreeModelDailyRequests(data.free_model_daily_requests);
	return {
		spendLimit: parseSpendLimit(data),
		...(freeModelDailyRequests ? { freeModelDailyRequests } : {}),
	};
}

/**
 * Spend against the key's cap, or null when the key has no usable cap.
 *
 * Mirrors CodexBar's `keyUsedPercent`: `limit_remaining` is authoritative when
 * the server sends it (and may go negative on an overspent key, which clamps to
 * a full bar rather than a nonsense one). Without it, the usage figure has to
 * match the cap's window — charging a daily cap with the account's cumulative
 * spend would read as permanently exhausted — so `limit_reset` selects the
 * bucket, and only a cap with no declared window falls back to `usage`.
 */
function keyUsedPercent(data: OpenRouterKeyData): number | null {
	const limit = optionalNumber(data.limit);
	if (limit === null || limit <= 0) return null;

	const remaining = optionalNumber(data.limit_remaining);
	if (remaining !== null) {
		return toUsedPercent(limit - Math.min(limit, Math.max(0, remaining)), limit);
	}

	const windowed = {
		daily: data.usage_daily,
		weekly: data.usage_weekly,
		monthly: data.usage_monthly,
	}[data.limit_reset?.trim().toLowerCase() ?? ""];

	const used = optionalNumber(windowed) ?? optionalNumber(data.usage);
	if (used === null || used < 0) return null;
	return toUsedPercent(Math.min(limit, used), limit);
}

export const openrouterQuotaAdapter: QuotaCapabilityAdapter & { accountBalance: QuotaAccountBalanceReader } = {
	id: "openrouter",
	version: 2,
	kind: PROVIDER_QUOTA_KIND.windowed,
	presetIds: ["openrouter"],
	endpointOrigins: ["https://openrouter.ai"],
	allowedRequestOrigins: ["https://openrouter.ai"],
	pollIntervalMs: 300_000,
	requestTimeoutMs: 10_000,
	accountBalance,

	buildRequests(baseUrl, apiKey) {
		const base = trimTrailingSlash(baseUrl);
		const headers = authorizationHeaders(apiKey);
		return [
			assertAllowedOrigin({ id: KEY_REQUEST, url: `${base}/key`, method: "GET", headers }, this.allowedRequestOrigins),
		];
	},

	normalize(results: readonly QuotaRequestResult[]) {
		const keyResult = results.find((entry) => entry.spec.id === KEY_REQUEST);
		if (!keyResult) throw new QuotaNormalizationError("OpenRouter key response missing");

		const key = keySchema.parse(keyResult.json);
		const windows: ProviderQuotaWindow[] = [];
		const usedPercent = keyUsedPercent(key.data);
		if (usedPercent !== null) {
			windows.push({
				kind: PROVIDER_QUOTA_WINDOW_KIND.spendLimit,
				label: key.data.label ?? "Key limit",
				usedPercent,
				resetsAt: null,
			});
		}
		return { windows, openRouterKey: parseOpenRouterKeyQuota(key.data) };
	},
};
