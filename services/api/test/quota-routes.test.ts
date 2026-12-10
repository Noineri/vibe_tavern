import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { createDb, OpenRouterRequestStore, QuotaStore, ProviderStore, type AppDb } from "@vibe-tavern/db";
import {
	DEFAULT_QUOTA_POLL_INTERVAL_MINUTES,
	EventBus,
	PROVIDER_QUOTA_ERROR_KIND,
	PROVIDER_QUOTA_EVENT_KIND,
	PROVIDER_QUOTA_EVENT_NAME,
	PROVIDER_QUOTA_KIND,
	PROVIDER_QUOTA_WINDOW_KIND,
	QUOTA_LOW_REMAINING_CROSSING,
	type ProviderQuotaLowRemainingEvent,
	type StoredProviderProfileRecord,
	type WindowedProviderQuotaSnapshot,
} from "@vibe-tavern/domain";
import { createQuotaFeature, createQuotaRoutes } from "../src/domain/quota/quota-feature.js";
import type { QuotaService } from "../src/domain/quota/quota-service.js";
import type { ProviderProfileService } from "../src/domain/providers/provider-profile-service.js";
import type { RuntimeApi } from "../src/api/routes/index.js";
import { createApp } from "../src/server/app-factory.js";
import { FeatureRegistry } from "../src/shared/feature-registry.js";
import { isDomainError } from "../src/shared/errors.js";
import { strictTestDouble } from "./strict-test-double.js";
import { testFetch } from "./test-fetch-seam.js";

const originalFetch = globalThis.fetch;
beforeEach(() => { globalThis.fetch = originalFetch; });
afterAll(() => { globalThis.fetch = originalFetch; });

const BASE_CREATE = {
	endpoint: "https://api.z.ai/api/paas/v4",
	apiKey: "sk-test",
	defaultModel: "glm-4.6",
	contextBudget: null as null,
	temperature: 1, topP: 1, minP: 0, topK: 0, topA: 0,
	typicalP: 1, tfsZ: 1, repeatLastN: 0,
	mirostat: 0, mirostatTau: 5, mirostatEta: 0.1,
	dryMultiplier: 0, dryBase: 1.75, dryAllowedLength: 2,
	drySequenceBreakers: null as null,
	xtcThreshold: 0.1, xtcProbability: 0,
	frequencyPenalty: 0, presencePenalty: 0, repetitionPenalty: 1,
	maxTokens: 2000,
	stopSequences: null as null, logitBias: null as null, seed: null as null,
	reasoningEffort: "auto" as const,
	showReasoning: false, streamResponse: true, customSamplers: false,
};

const WINDOWED_CONFIG = {
	kind: PROVIDER_QUOTA_KIND.windowed,
	displayEnabled: true,
	lowQuotaEnabled: true,
	lowQuotaRemainingPercent: 25,
	resetNotifyEnabled: true,
	pollIntervalMinutes: 2,
};

function profileServiceFor(profiles: Map<string, StoredProviderProfileRecord>): ProviderProfileService {
	return strictTestDouble<ProviderProfileService>(
		{ getProviderProfile: async (id: string) => profiles.get(id) ?? null },
		"ProviderProfileService (quota-routes)",
	);
}

describe("quota routes", () => {
	let db: AppDb;
	let quota: QuotaStore;
	let profiles: Map<string, StoredProviderProfileRecord>;
	let zaiId: string;
	let deepseekId: string;
	let groqId: string;
	let resyncs: string[];
	let app: Hono;

	beforeEach(async () => {
		db = await createDb(":memory:");
		quota = new QuotaStore(db);
		const providers = new ProviderStore(db);
		resyncs = [];

		const zai = await providers.create({ name: "ZAI", providerPreset: "zai", ...BASE_CREATE });
		const deepseek = await providers.create({
			name: "DeepSeek", providerPreset: "deepseek", ...BASE_CREATE, endpoint: "https://api.deepseek.com",
		});
		const groq = await providers.create({
			name: "Groq", providerPreset: "groq", ...BASE_CREATE, endpoint: "https://api.groq.com/openai/v1",
		});
		zaiId = zai.id;
		deepseekId = deepseek.id;
		groqId = groq.id;

		profiles = new Map();
		for (const id of [zaiId, deepseekId, groqId]) {
			profiles.set(id, (await providers.getById(id))!);
		}

		const quotaService = strictTestDouble<QuotaService>(
			{ resyncProfile: async (profileId: string) => { resyncs.push(profileId); } },
			"QuotaService (quota-routes)",
		);

		// Mirrors app-factory: domain errors become their HTTP status.
		app = new Hono();
		app.onError((err, c) => {
			if (isDomainError(err)) {
				const status = err.kind === "NotFound" ? 404 : err.kind === "Validation" ? 400 : 500;
				return c.json({ error: err.message, kind: err.kind }, status);
			}
			return c.json({ error: String(err) }, 500);
		});
		app.route("/", createQuotaRoutes({ quota, profiles: profileServiceFor(profiles), quotaService }));
	});

	// ─── Capability ───────────────────────────────────────────────────────────

	test("GET quota-capability reports the adapter for a supported provider", async () => {
		const res = await app.request(`/api/providers/${zaiId}/quota-capability`);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			providerProfileId: zaiId,
			kind: PROVIDER_QUOTA_KIND.windowed,
			capabilityId: "zai",
			capabilityVersion: 1,
			pollIntervalMs: 300_000,
			reason: null,
		});
	});

	test("GET quota-capability reports a reason for an unsupported provider", async () => {
		const res = await app.request(`/api/providers/${groqId}/quota-capability`);
		expect(await res.json()).toMatchObject({
			kind: PROVIDER_QUOTA_KIND.none,
			capabilityId: null,
			pollIntervalMs: null,
			reason: "not_exposed",
		});
	});

	test("GET quota-capability 404s for an unknown profile", async () => {
		const res = await app.request("/api/providers/prov_missing/quota-capability");
		expect(res.status).toBe(404);
	});

	// ─── Read ─────────────────────────────────────────────────────────────────

	test("GET quota returns the kind defaults when nothing is configured", async () => {
		const res = await app.request(`/api/providers/${zaiId}/quota`);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			providerProfileId: zaiId,
			config: {
				kind: PROVIDER_QUOTA_KIND.windowed,
				displayEnabled: false,
				lowQuotaEnabled: false,
				lowQuotaRemainingPercent: 10,
				resetNotifyEnabled: false,
				pollIntervalMinutes: DEFAULT_QUOTA_POLL_INTERVAL_MINUTES,
			},
			snapshot: null,
			lastError: null,
			updatedAt: null,
		});
	});

	test("GET quota returns the persisted config, snapshot and error", async () => {
		const snapshot: WindowedProviderQuotaSnapshot = {
			kind: PROVIDER_QUOTA_KIND.windowed,
			providerProfileId: zaiId,
			capabilityId: "zai",
			capabilityVersion: 1,
			observedAt: "2026-08-07T10:00:00.000Z",
			windows: [{ kind: PROVIDER_QUOTA_WINDOW_KIND.session, label: "5h", usedPercent: 80, resetsAt: "2026-08-07T14:00:00.000Z" }],
		};
		await quota.upsertSettings(zaiId, WINDOWED_CONFIG);
		await quota.upsertSnapshot(zaiId, {
			snapshot,
			transitionState: null,
			lastError: PROVIDER_QUOTA_ERROR_KIND.http,
		});

		const body = await (await app.request(`/api/providers/${zaiId}/quota`)).json();
		expect(body.config).toEqual(WINDOWED_CONFIG);
		expect(body.snapshot).toEqual(snapshot);
		expect(body.lastError).toBe(PROVIDER_QUOTA_ERROR_KIND.http);
		expect(body.updatedAt).toBeTruthy();
	});

	test("GET quota never leaks the transition state or any credential", async () => {
		await quota.upsertSettings(zaiId, WINDOWED_CONFIG);
		const raw = await (await app.request(`/api/providers/${zaiId}/quota`)).text();
		expect(raw).not.toContain("transitionState");
		expect(raw).not.toContain("apiKey");
		expect(raw).not.toContain("sk-test");
		expect(raw).not.toContain("endpoint");
	});

	test("a stored config of the wrong kind falls back to the capability's defaults", async () => {
		await quota.upsertSettings(deepseekId, WINDOWED_CONFIG);
		const body = await (await app.request(`/api/providers/${deepseekId}/quota`)).json();
		expect(body.config).toEqual({
			kind: PROVIDER_QUOTA_KIND.balance,
			displayEnabled: false,
			pollIntervalMinutes: DEFAULT_QUOTA_POLL_INTERVAL_MINUTES,
		});
	});

	// ─── Write ────────────────────────────────────────────────────────────────

	test("PUT quota-config round-trips and triggers a resync", async () => {
		const res = await app.request(`/api/providers/${zaiId}/quota-config`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(WINDOWED_CONFIG),
		});

		expect(res.status).toBe(200);
		expect((await res.json()).config).toEqual(WINDOWED_CONFIG);
		expect((await quota.getSettings(zaiId))?.config).toEqual(WINDOWED_CONFIG);
		expect(resyncs).toEqual([zaiId]);
	});

	test("PUT a balance config on a balance provider is accepted", async () => {
		const res = await app.request(`/api/providers/${deepseekId}/quota-config`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				kind: PROVIDER_QUOTA_KIND.balance,
				displayEnabled: true,
				pollIntervalMinutes: 3,
			}),
		});
		expect(res.status).toBe(200);
	});

	test("PUT a windowed config on a balance provider is rejected", async () => {
		const res = await app.request(`/api/providers/${deepseekId}/quota-config`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(WINDOWED_CONFIG),
		});
		expect(res.status).toBe(400);
		expect((await res.json()).error).toContain("does not match");
		expect(resyncs).toEqual([]);
	});

	test.each([0, 101, 10.5])("PUT with threshold %p is a 400", async (value) => {
		const res = await app.request(`/api/providers/${zaiId}/quota-config`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ ...WINDOWED_CONFIG, lowQuotaRemainingPercent: value }),
		});
		expect(res.status).toBe(400);
		expect(await quota.getSettings(zaiId)).toBeNull();
	});

	test("PUT with an unknown extra field is a 400 (strict schema)", async () => {
		const res = await app.request(`/api/providers/${zaiId}/quota-config`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ ...WINDOWED_CONFIG, endpoint: "https://evil.example" }),
		});
		expect(res.status).toBe(400);
	});

	test("there is no refresh route", async () => {
		for (const path of [`/api/providers/${zaiId}/quota/refresh`, "/api/quota/refresh"]) {
			for (const method of ["GET", "POST"]) {
				expect((await app.request(path, { method })).status).toBe(404);
			}
		}
	});
});

describe("OpenRouter key fallback on provider quota routes", () => {
	const TODAY = "2026-12-09";
	const YESTERDAY = "2026-12-08";

	async function setupOpenRouter(endpoint = "https://openrouter.ai/api/v1") {
		const db = await createDb(":memory:");
		const quota = new QuotaStore(db);
		const providers = new ProviderStore(db);
		const openRouterRequests = new OpenRouterRequestStore(db);
		const profile = await providers.create({
			name: "OpenRouter",
			providerPreset: "openrouter",
			endpoint,
			apiKey: "sk-test",
			defaultModel: "vendor/model:free",
		});
		if (!profile.keyRevision) throw new Error("Expected keyRevision on OpenRouter profile");
		const initialRevision = profile.keyRevision;
		const quotaService = strictTestDouble<QuotaService>(
			{ resyncProfile: async () => {} },
			"QuotaService (openrouter fallback test)",
		);
		const profiles = strictTestDouble<ProviderProfileService>(
			{ getProviderProfile: async (id: string) => (await providers.getById(id)) ?? null },
			"ProviderProfileService (openrouter fallback test)",
		);
		let nowIso = `${TODAY}T12:00:00.000Z`;
		const mount = (enforceAuth = false) => {
			const features = new FeatureRegistry();
			features.register(createQuotaFeature({
				quota,
				profiles,
				quotaService,
				openRouterRequests,
				now: () => new Date(nowIso),
			}));
			return createApp({
				runtime: {} as RuntimeApi,
				mobileAccessToken: enforceAuth ? "quota-secret" : undefined,
				enforceMobileAuth: enforceAuth,
				configureFeatures: (router) => features.activateAll({ events: new EventBus(), router }),
			});
		};
		return {
			db,
			quota,
			providers,
			openRouterRequests,
			profile,
			initialRevision,
			setNow: (iso: string) => { nowIso = iso; },
			mount,
		};
	}

	function openRouterSnapshot(profileId: string, observedAt: string, daily?: { limit: number; used: number; remaining: number }): WindowedProviderQuotaSnapshot {
		return {
			kind: PROVIDER_QUOTA_KIND.windowed,
			providerProfileId: profileId,
			capabilityId: "openrouter",
			capabilityVersion: 2,
			observedAt,
			windows: [{ kind: PROVIDER_QUOTA_WINDOW_KIND.spendLimit, label: "sk-or", usedPercent: 20, resetsAt: null }],
			openRouterKey: {
				spendLimit: { state: "limited", remainingUsd: "8", limitUsd: "10", reset: "monthly" },
				...(daily ? { freeModelDailyRequests: daily } : {}),
			},
		};
	}

	test("gives precedence to current OR daily counter, then falls back cleanly across missing, stale day, and key rotation without calling provider", async () => {
		const h = await setupOpenRouter();
		let fetchCalls = 0;
		globalThis.fetch = testFetch(() => {
			fetchCalls += 1;
			throw new Error("Quota read must not hit OpenRouter");
		});
		const app = await h.mount(false);
		const read = async () => {
			const res = await app.request(`/api/providers/${h.profile.id}/quota`);
			expect(res.status).toBe(200);
			const text = await res.text();
			expect(text).not.toContain("keyRevision");
			expect(text).not.toContain(h.initialRevision);
			return JSON.parse(text) as {
				snapshot: WindowedProviderQuotaSnapshot | null;
				lastError: string | null;
				openRouterFreeAttempts?: { utcDay: string; sentCount: number };
			};
		};

		// Record yesterday and today free attempts (plus a paid attempt that must never count).
		h.openRouterRequests.dispatch({
			requestId: "req-yesterday",
			providerProfileId: h.profile.id,
			keyRevision: h.initialRevision,
			chatId: null,
			branchId: null,
			purpose: "chat",
			sentAt: `${YESTERDAY}T23:59:59.000Z`,
			freeAttempt: true,
		});
		h.openRouterRequests.dispatch({
			requestId: "req-today-1",
			providerProfileId: h.profile.id,
			keyRevision: h.initialRevision,
			chatId: null,
			branchId: null,
			purpose: "chat",
			sentAt: `${TODAY}T00:05:00.000Z`,
			freeAttempt: true,
		});
		h.openRouterRequests.dispatch({
			requestId: "req-today-2",
			providerProfileId: h.profile.id,
			keyRevision: h.initialRevision,
			chatId: null,
			branchId: null,
			purpose: "chat",
			sentAt: `${TODAY}T09:15:00.000Z`,
			freeAttempt: true,
		});
		h.openRouterRequests.dispatch({
			requestId: "req-today-paid",
			providerProfileId: h.profile.id,
			keyRevision: h.initialRevision,
			chatId: null,
			branchId: null,
			purpose: "chat",
			sentAt: `${TODAY}T09:20:00.000Z`,
			freeAttempt: false,
		});

		// 1. Before any poll: fallback counts only today's free attempts for this revision.
		expect(await read()).toMatchObject({
			snapshot: null,
			openRouterFreeAttempts: { utcDay: TODAY, sentCount: 2 },
		});

		// 2. A fresh OR counter for this revision and UTC day takes precedence,
		// including while a jittered two-minute poll can still be in flight.
		await h.quota.upsertSettings(h.profile.id, WINDOWED_CONFIG);
		h.setNow(`${TODAY}T10:02:15.000Z`);
		await h.quota.upsertSnapshot(h.profile.id, {
			snapshot: openRouterSnapshot(h.profile.id, `${TODAY}T10:00:00.000Z`, { limit: 50, used: 12, remaining: 38 }),
			transitionState: {
				capabilityId: "openrouter",
				capabilityVersion: 2,
				keyRevision: h.profile.keyRevision,
				thresholdPercent: 10,
				lowQuotaEnabled: false,
				observedAt: `${TODAY}T10:00:00.000Z`,
				windows: {},
			},
			lastError: null,
		});
		const withOrCounter = await read();
		expect(withOrCounter.snapshot?.openRouterKey?.freeModelDailyRequests).toEqual({ limit: 50, used: 12, remaining: 38 });
		expect(withOrCounter.openRouterFreeAttempts).toBeUndefined();

		// A same-day snapshot can outlive its polling window, e.g. on an
		// isolated instance with polling disabled. It cannot mask local sends.
		h.setNow(`${TODAY}T10:02:23.000Z`);
		const staleWithinDay = await read();
		expect(staleWithinDay.snapshot?.openRouterKey?.spendLimit).toMatchObject({ state: "limited", remainingUsd: "8" });
		expect(staleWithinDay.snapshot?.openRouterKey?.freeModelDailyRequests).toBeUndefined();
		expect(staleWithinDay.openRouterFreeAttempts).toEqual({ utcDay: TODAY, sentCount: 2 });

		// 3. Today's poll omits freeModelDailyRequests -> keep spendLimit, fall back to today's local attempts.
		h.setNow(`${TODAY}T10:30:25.000Z`);
		await h.quota.upsertSnapshot(h.profile.id, {
			snapshot: openRouterSnapshot(h.profile.id, `${TODAY}T10:30:00.000Z`),
			transitionState: {
				capabilityId: "openrouter",
				capabilityVersion: 2,
				keyRevision: h.profile.keyRevision,
				thresholdPercent: 10,
				lowQuotaEnabled: false,
				observedAt: `${TODAY}T10:30:00.000Z`,
				windows: {},
			},
			lastError: null,
		});
		const withoutOrDaily = await read();
		expect(withoutOrDaily.snapshot?.openRouterKey?.spendLimit).toMatchObject({ state: "limited", remainingUsd: "8" });
		expect(withoutOrDaily.snapshot?.openRouterKey?.freeModelDailyRequests).toBeUndefined();
		expect(withoutOrDaily.openRouterFreeAttempts).toEqual({ utcDay: TODAY, sentCount: 2 });

		// 4. Yesterday's snapshot must never present yesterday's daily counter or yesterday's attempts as today's.
		await h.quota.upsertSnapshot(h.profile.id, {
			snapshot: openRouterSnapshot(h.profile.id, `${YESTERDAY}T23:55:00.000Z`, { limit: 50, used: 49, remaining: 1 }),
			transitionState: {
				capabilityId: "openrouter",
				capabilityVersion: 2,
				keyRevision: h.profile.keyRevision,
				thresholdPercent: 10,
				lowQuotaEnabled: false,
				observedAt: `${YESTERDAY}T23:55:00.000Z`,
				windows: {},
			},
			lastError: PROVIDER_QUOTA_ERROR_KIND.network,
		});
		const staleDay = await read();
		expect(staleDay.lastError).toBe(PROVIDER_QUOTA_ERROR_KIND.network);
		expect(staleDay.snapshot?.openRouterKey?.spendLimit).toMatchObject({ state: "limited", remainingUsd: "8" });
		expect(staleDay.snapshot?.openRouterKey?.freeModelDailyRequests).toBeUndefined();
		expect(staleDay.openRouterFreeAttempts).toEqual({ utcDay: TODAY, sentCount: 2 });

		// 5. Rotating the key isolates both the previous snapshot and previous revision's local attempts.
		h.setNow(`${TODAY}T11:30:01.000Z`);
		await h.quota.upsertSnapshot(h.profile.id, {
			snapshot: openRouterSnapshot(h.profile.id, `${TODAY}T11:00:00.000Z`, { limit: 50, used: 5, remaining: 45 }),
			transitionState: {
				capabilityId: "openrouter",
				capabilityVersion: 2,
				keyRevision: h.profile.keyRevision,
				thresholdPercent: 10,
				lowQuotaEnabled: false,
				observedAt: `${TODAY}T11:00:00.000Z`,
				windows: {},
			},
			lastError: null,
		});
		await h.providers.update(h.profile.id, { apiKey: "sk-or-rotated" });
		const rotated = (await h.providers.getById(h.profile.id))!;
		expect(rotated.keyRevision).toBeTruthy();
		expect(rotated.keyRevision).not.toBe(h.initialRevision);
		const afterRotate = await read();
		expect(afterRotate.snapshot).toBeNull();
		expect(afterRotate.lastError).toBeNull();
		expect(afterRotate.openRouterFreeAttempts).toEqual({ utcDay: TODAY, sentCount: 0 });
		h.openRouterRequests.dispatch({
			requestId: "req-rotated-free",
			providerProfileId: h.profile.id,
			keyRevision: rotated.keyRevision!,
			chatId: null,
			branchId: null,
			purpose: "chat",
			sentAt: `${TODAY}T11:30:00.000Z`,
			freeAttempt: true,
		});
		expect((await read()).openRouterFreeAttempts).toEqual({ utcDay: TODAY, sentCount: 1 });
		expect(fetchCalls).toBe(0);
	});

	test("enforces auth when enabled and omits local fallback off the official OpenRouter endpoint", async () => {
		const h = await setupOpenRouter("https://custom.proxy.invalid/v1");
		const authedApp = await h.mount(true);
		expect((await authedApp.request(`/api/providers/${h.profile.id}/quota`)).status).toBe(401);
		const okRes = await authedApp.request(`/api/providers/${h.profile.id}/quota`, {
			headers: { Authorization: "Bearer quota-secret" },
		});
		expect(okRes.status).toBe(200);
		expect((await okRes.json() as { openRouterFreeAttempts?: unknown }).openRouterFreeAttempts).toBeUndefined();
	});
});

describe("quota SSE channel", () => {
	function lowRemainingEvent(): ProviderQuotaLowRemainingEvent {
		return {
			kind: PROVIDER_QUOTA_EVENT_KIND.lowRemaining,
			eventId: "prov_1:zai:session:low_remaining:2026-08-07T14:00:00.000Z",
			providerProfileId: "prov_1",
			capabilityId: "zai",
			windowKind: PROVIDER_QUOTA_WINDOW_KIND.session,
			windowLabel: "5h",
			usedPercent: 95,
			remainingPercent: 5,
			thresholdPercent: 10,
			resetsAt: "2026-08-07T14:00:00.000Z",
			crossing: QUOTA_LOW_REMAINING_CROSSING.observed,
			observedAt: "2026-08-07T10:00:00.000Z",
		};
	}

	function mountSse(events: EventBus): Hono {
		const router = new Hono();
		const feature = createQuotaFeature({
			// The SSE feature reads only the bus; the three deps are inert
			// labeled doubles — any access throws instead of reading undefined.
			quota: strictTestDouble<QuotaStore>({}, "quota (quota-routes SSE, uncalled seam)"),
			profiles: strictTestDouble<ProviderProfileService>({}, "profiles (quota-routes SSE, uncalled seam)"),
			quotaService: strictTestDouble<QuotaService>({}, "quotaService (quota-routes SSE, uncalled seam)"),
		});
		feature.activate({ events, router });
		return router;
	}

	test("delivers a bus-emitted event with the bus name as the SSE event field", async () => {
		const events = new EventBus();
		const router = mountSse(events);
		const controller = new AbortController();

		const res = await router.request("/api/quota/events", { signal: controller.signal });
		expect(res.status).toBe(200);
		const reader = res.body!.getReader();
		const decoder = new TextDecoder();

		const ready = decoder.decode((await reader.read()).value);
		expect(ready).toContain("event: ready");

		const event = lowRemainingEvent();
		events.emit(PROVIDER_QUOTA_EVENT_NAME.lowRemaining, event);

		const chunk = decoder.decode((await reader.read()).value);
		expect(chunk).toContain(`event: ${PROVIDER_QUOTA_EVENT_NAME.lowRemaining}`);
		expect(chunk).toContain(event.eventId);
		expect(JSON.parse(chunk.split("data: ")[1]!.split("\n")[0]!)).toEqual(event);

		controller.abort();
		await reader.cancel().catch(() => {});
	});

	test("a disconnect unsubscribes both handlers — no listener leak", async () => {
		const events = new EventBus();
		const router = mountSse(events);
		const controller = new AbortController();

		const res = await router.request("/api/quota/events", { signal: controller.signal });
		const reader = res.body!.getReader();
		await reader.read();

		expect(events.listenerCount(PROVIDER_QUOTA_EVENT_NAME.lowRemaining)).toBe(1);
		expect(events.listenerCount(PROVIDER_QUOTA_EVENT_NAME.windowReset)).toBe(1);

		await reader.cancel();
		controller.abort();
		for (let i = 0; i < 20; i++) await Promise.resolve();

		expect(events.listenerCount(PROVIDER_QUOTA_EVENT_NAME.lowRemaining)).toBe(0);
		expect(events.listenerCount(PROVIDER_QUOTA_EVENT_NAME.windowReset)).toBe(0);
	});
});
