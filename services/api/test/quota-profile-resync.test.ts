import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { Hono } from "hono";
import { createDb, ProviderOAuthStore, ProxyStore, QuotaStore, ProviderStore, type AppDb } from "@vibe-tavern/db";
import {
	EventBus,
	PROVIDER_AUTH_KIND,
	PROVIDER_PLAN_BINDING_KIND,
	PROVIDER_QUOTA_EVENT_NAME,
	PROVIDER_QUOTA_KIND,
	PROVIDER_QUOTA_WINDOW_KIND,
	QUOTA_LOW_REMAINING_CROSSING,
	type ProviderQuotaLowRemainingEvent,
	type WindowedProviderQuotaSnapshot,
} from "@vibe-tavern/domain";
import { createProviderProfileService } from "../src/domain/providers/provider-profile-service.js";
import { createQuotaRoutes } from "../src/domain/quota/quota-feature.js";
import { QuotaService } from "../src/domain/quota/quota-service.js";
import { testFetch } from "./test-fetch-seam.js";

const WINDOWED_CONFIG = {
	kind: PROVIDER_QUOTA_KIND.windowed,
	displayEnabled: true,
	lowQuotaEnabled: true,
	lowQuotaRemainingPercent: 25,
	resetNotifyEnabled: true,
	pollIntervalMinutes: 2,
};

function snapshotFor(profileId: string): WindowedProviderQuotaSnapshot {
	return {
		kind: PROVIDER_QUOTA_KIND.windowed,
		providerProfileId: profileId,
		capabilityId: "zai",
		capabilityVersion: 1,
		observedAt: "2026-08-07T10:00:00.000Z",
		windows: [{ kind: PROVIDER_QUOTA_WINDOW_KIND.session, label: "5h", usedPercent: 80, resetsAt: "2026-08-07T14:00:00.000Z" }],
	};
}

describe("quota resync on provider profile lifecycle", () => {
	let db: AppDb;
	let quota: QuotaStore;
	let providers: ProviderStore;
	let oauth: ProviderOAuthStore;
	let events: EventBus;
	let service: QuotaService;
	let profileService: ReturnType<typeof createProviderProfileService>;
	let fetchCalls: string[];
	let profileId: string;

	beforeEach(async () => {
		jest.useFakeTimers();
		db = await createDb(":memory:");
		quota = new QuotaStore(db);
		providers = new ProviderStore(db);
		oauth = new ProviderOAuthStore(db);
		events = new EventBus();
		fetchCalls = [];

		profileService = createProviderProfileService(providers, new ProxyStore(db), events, oauth);
		service = new QuotaService({
			quota,
			profiles: profileService,
			events,
			resolveFetch: async () => testFetch(async (input: string | URL | Request) => {
				fetchCalls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
				return new Response("{}", { status: 500 });
			}),
			now: () => new Date("2026-08-07T10:00:00.000Z"),
			random: () => 0.5,
		});

		const created = await profileService.saveProviderProfile({
			name: "ZAI",
			providerPreset: "zai",
			endpoint: "https://api.z.ai/api/paas/v4",
			apiKey: "sk-first",
		});
		profileId = created.id;
		await quota.upsertSettings(profileId, WINDOWED_CONFIG);
		await quota.upsertSnapshot(profileId, {
			snapshot: snapshotFor(profileId),
			transitionState: {
				capabilityId: "zai",
				capabilityVersion: 1,
				thresholdPercent: 25,
				lowQuotaEnabled: true,
				observedAt: "2026-08-07T10:00:00.000Z",
				windows: {},
			},
			lastError: null,
		});
		await quota.recordEvent({
			kind: "low_remaining",
			eventId: `${profileId}:zai:session:low_remaining:2026-08-07T14:00:00.000Z`,
			providerProfileId: profileId,
			capabilityId: "zai",
			windowKind: PROVIDER_QUOTA_WINDOW_KIND.session,
			windowLabel: "5h",
			usedPercent: 80,
			remainingPercent: 20,
			thresholdPercent: 25,
			resetsAt: "2026-08-07T14:00:00.000Z",
			crossing: "observed",
			observedAt: "2026-08-07T10:00:00.000Z",
		});

		await service.start();
	});

	afterEach(() => {
		service.stop();
		jest.useRealTimers();
	});

	/** Drain the fire-and-forget lifecycle handler and both observation writes. */
	async function settle(): Promise<void> {
		for (let i = 0; i < 80; i++) await Promise.resolve();
	}

	test("a cosmetic rename keeps the snapshot and the notification history", async () => {
		await profileService.updateProviderProfile(profileId, { name: "ZAI renamed" });
		await settle();

		expect(await quota.getSnapshot(profileId)).not.toBeNull();
		expect(await quota.listEvents(profileId)).toHaveLength(1);
		expect((await quota.getSettings(profileId))?.config).toEqual(WINDOWED_CONFIG);
	});

	test("switching the preset windowed → balance drops the thresholds and the snapshot", async () => {
		await profileService.updateProviderProfile(profileId, {
			providerPreset: "deepseek",
			endpoint: "https://api.deepseek.com",
		});
		await settle();

		expect((await quota.getSettings(profileId))?.config).toEqual({
			kind: PROVIDER_QUOTA_KIND.balance,
			displayEnabled: true,
			pollIntervalMinutes: WINDOWED_CONFIG.pollIntervalMinutes,
		});
		expect(await quota.getSnapshot(profileId)).toBeNull();
	});

	test("an API-key change clears the snapshot AND the notification ledger", async () => {
		await profileService.updateProviderProfile(profileId, { apiKey: "sk-second" });
		await settle();

		expect(await quota.getSnapshot(profileId)).toBeNull();
		expect(await quota.listEvents(profileId)).toHaveLength(0);
	});

	test("a preset change within the same kind keeps the config but rebaselines the snapshot", async () => {
		await profileService.updateProviderProfile(profileId, {
			providerPreset: "kimi",
			endpoint: "https://api.kimi.com/coding/v1",
		});
		await settle();

		expect((await quota.getSettings(profileId))?.config).toEqual(WINDOWED_CONFIG);
		expect(await quota.getSnapshot(profileId)).toBeNull();
		expect(await quota.listEvents(profileId)).toHaveLength(1);
	});

	test("deleting the profile stops the timer and cascades every quota row", async () => {
		await profileService.deleteProviderProfile(profileId);
		await settle();

		expect(service.pendingTimerCount).toBe(0);
		expect(await quota.getSettings(profileId)).toBeNull();
		expect(await quota.getSnapshot(profileId)).toBeNull();
		expect(await quota.listEvents(profileId)).toHaveLength(0);

		const before = fetchCalls.length;
		jest.advanceTimersByTime(3_600_000);
		await settle();
		expect(fetchCalls).toHaveLength(before);
	});

	test("a profile edited onto an unsupported provider stops being polled", async () => {
		await profileService.updateProviderProfile(profileId, {
			providerPreset: "groq",
			endpoint: "https://api.groq.com/openai/v1",
		});
		await settle();

		expect((await quota.getSettings(profileId))?.config).toEqual({
			kind: PROVIDER_QUOTA_KIND.none,
		});
		expect(service.pendingTimerCount).toBe(0);
	});

	test("switching to ChatGPT plan keeps the previous API-key quota dormant, including after restart", async () => {
		const accountId = "quota_plan_account";
		await oauth.saveRegistration({
			id: accountId, issuer: "https://issuer.example.test", clientId: "quota_plan_client",
			subject: "quota_plan_subject", displayLabel: "Quota test account", email: null,
		});
		expect(service.pendingTimerCount).toBe(1);
		await profileService.updateProviderProfile(profileId, {
			providerPreset: "openai",
			authorization: { authKind: PROVIDER_AUTH_KIND.chatgptPlan, planBinding: { kind: PROVIDER_PLAN_BINDING_KIND.local, accountId } },
		});
		await settle();

		expect(service.pendingTimerCount).toBe(0);
		await expect(service.resyncProfile(profileId)).resolves.toBeUndefined();
		expect((await quota.getSettings(profileId))?.config).toEqual(WINDOWED_CONFIG);
		expect((await quota.getSnapshot(profileId))?.snapshot).toEqual(snapshotFor(profileId));
		expect(await quota.listEvents(profileId)).toHaveLength(1);
		await expect(profileService.getProviderProfile(profileId)).rejects.toMatchObject({
			details: { code: "chatgpt-plan-not-ready" },
		});

		service.stop();
		await service.start();
		jest.advanceTimersByTime(0);
		await settle();

		expect(service.pendingTimerCount).toBe(0);
		expect(fetchCalls).toEqual([]);
		expect((await quota.getSnapshot(profileId))?.snapshot).toEqual(snapshotFor(profileId));
	});

	test("stop() unsubscribes — a later edit does not resurrect polling", async () => {
		service.stop();
		await profileService.updateProviderProfile(profileId, { apiKey: "sk-third" });
		await settle();

		expect(service.pendingTimerCount).toBe(0);
		// The subscription is gone, so nothing touched the stored snapshot.
		expect(await quota.getSnapshot(profileId)).not.toBeNull();
	});

	async function setupIsolatedOpenRouterProfile(name: string, apiKey: string): Promise<string> {
		service.stop();
		await quota.deleteSettings(profileId);
		const orProfile = await profileService.saveProviderProfile({
			name,
			providerPreset: "openrouter",
			endpoint: "https://openrouter.ai/api/v1",
			apiKey,
		});
		await quota.upsertSettings(orProfile.id, WINDOWED_CONFIG);
		return orProfile.id;
	}

	test("an OpenRouter credits refusal preserves key transitions and never leaks keyRevision to HTTP", async () => {
		jest.setSystemTime(Date.parse("2026-12-08T10:00:00.000Z"));
		const orProfileId = await setupIsolatedOpenRouterProfile("OpenRouter", "sk-or-v1-first");

		const seenUrls: string[] = [];
		const warnings: ProviderQuotaLowRemainingEvent[] = [];
		events.on(PROVIDER_QUOTA_EVENT_NAME.lowRemaining, (event) => { warnings.push(event); });

		const orService = new QuotaService({
			quota,
			profiles: profileService,
			events,
			resolveFetch: async () => testFetch(async (input) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				seenUrls.push(url);
				if (url.endsWith("/credits")) return new Response("Only management keys", { status: 403 });
				return Response.json({
					data: {
						label: "sk-or-v1-fir...rst",
						limit: 50,
						limit_remaining: 5,
						limit_reset: "monthly",
						free_model_daily_requests: { limit: 50, used: 12, remaining: 38 },
					},
				});
			}),
			now: () => new Date("2026-12-08T10:00:00.000Z"),
			random: () => 0.5,
		});

		try {
			await orService.start();
			jest.advanceTimersByTime(0);
			await settle();

			expect(seenUrls.toSorted()).toEqual(["https://openrouter.ai/api/v1/credits", "https://openrouter.ai/api/v1/key"]);

			const stored = await quota.getSnapshot(orProfileId);
			const storedProfile = await providers.getById(orProfileId);
			expect(stored?.lastError).toBeNull();
			expect(stored?.snapshot).toEqual({
				kind: PROVIDER_QUOTA_KIND.windowed,
				providerProfileId: orProfileId,
				capabilityId: "openrouter",
				capabilityVersion: 2,
				observedAt: "2026-12-08T10:00:00.000Z",
				windows: [{ kind: PROVIDER_QUOTA_WINDOW_KIND.spendLimit, label: "sk-or-v1-fir...rst", usedPercent: 90, resetsAt: null }],
				openRouterAccountBalance: { state: "unavailable" },
				openRouterKey: {
					spendLimit: { state: "limited", remainingUsd: "5", limitUsd: "50", reset: "monthly" },
					freeModelDailyRequests: { limit: 50, used: 12, remaining: 38 },
				},
			});
			expect(stored?.transitionState?.keyRevision).toBe(storedProfile?.keyRevision);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toMatchObject({ remainingPercent: 10, thresholdPercent: 25, resetsAt: null });

			const route = new Hono();
			route.route("/", createQuotaRoutes({ quota, profiles: profileService, quotaService: orService }));
			const httpText = await (await route.request(`/api/providers/${orProfileId}/quota`)).text();
			expect(httpText).toContain("freeModelDailyRequests");
			expect(httpText).not.toContain("keyRevision");
			expect(httpText).not.toContain("transitionState");
			expect(httpText).not.toContain(storedProfile!.keyRevision!);
		} finally {
			orService.stop();
		}
	});

	test("in-flight OpenRouter poll and direct keyRevision rotation never leak old-key observations onto a new credential", async () => {
		const orProfileId = await setupIsolatedOpenRouterProfile("OpenRouter Rotation", "sk-or-v1-alpha");

		let clock = Date.parse("2026-12-08T10:00:00.000Z");
		let releaseFirstPoll!: () => void;
		let releaseAlphaCredits!: () => void;
		const alphaCredits = new Promise<void>((resolve) => { releaseAlphaCredits = resolve; });
		let parkFirstPoll = true;
		const seenAuth: string[] = [];

		const orService = new QuotaService({
			quota,
			profiles: profileService,
			events,
			resolveFetch: async () => testFetch(async (input, init) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				const headers = new Headers(init?.headers);
				const auth = headers.get("Authorization") ?? "";
				seenAuth.push(auth);
				if (url.endsWith("/credits")) {
					expect(init?.redirect).toBe("error");
					if (auth.includes("alpha")) await alphaCredits;
					return Response.json({ data: { total_credits: auth.includes("alpha") ? 999 : 12, total_usage: 2 } });
				}
				if (auth.includes("alpha") && parkFirstPoll) {
					parkFirstPoll = false;
					await new Promise<void>((resolve) => { releaseFirstPoll = resolve; });
					return Response.json({
						data: {
							label: "alpha",
							limit: 10,
							limit_remaining: 1,
							free_model_daily_requests: { limit: 50, used: 49, remaining: 1 },
						},
					});
				}
				return Response.json({
					data: {
						label: "beta",
						limit: null,
						limit_remaining: null,
						free_model_daily_requests: { limit: 1000, used: 1004, remaining: 0 },
					},
				});
			}),
			now: () => new Date(clock),
			random: () => 0.5,
		});

		try {
			await orService.start();
			jest.advanceTimersByTime(0);
			await settle();
			expect(seenAuth).toEqual(["Bearer sk-or-v1-alpha", "Bearer sk-or-v1-alpha"]);

			// Rotate the API key while the first poll for `alpha` is still in flight.
			clock += 1_000;
			await profileService.updateProviderProfile(orProfileId, { apiKey: "sk-or-v1-beta" });
			await settle();
			// Resolve the superseded key response AFTER the profile rotates. Hold
			// its balance until the new credential has a persisted result.
			releaseFirstPoll();
			await settle();
			expect(await quota.getSnapshot(orProfileId)).toBeNull();

			jest.advanceTimersByTime(0);
			await settle();

			const storedBeta = await quota.getSnapshot(orProfileId);
			const betaRow = await providers.getById(orProfileId);
			expect(storedBeta?.snapshot).toMatchObject({
				openRouterAccountBalance: { state: "fresh", availableUsd: "10" },
					openRouterKey: {
					spendLimit: { state: "unlimited", remainingUsd: null, limitUsd: null, reset: null },
					freeModelDailyRequests: { limit: 1000, used: 1004, remaining: 0 },
				},
			});
			expect(storedBeta?.transitionState?.keyRevision).toBe(betaRow?.keyRevision);
			releaseAlphaCredits();
			await settle();
			expect((await quota.getSnapshot(orProfileId))?.snapshot).toEqual(storedBeta!.snapshot);

			// Unrelated OpenRouter preference edit keeps keyRevision, snapshot, and latches intact.
			clock += 1_000;
			await profileService.updateProviderProfile(orProfileId, {
				openRouterModelPreferences: { "vendor/model": { routeTag: null } },
			});
			await settle();
			expect((await providers.getById(orProfileId))?.keyRevision).toBe(betaRow?.keyRevision);
			expect((await quota.getSnapshot(orProfileId))?.snapshot).toEqual(storedBeta!.snapshot);

			// If DB rotates keyRevision directly without emitting an event, resyncProfile() discards old observations/events.
			await quota.recordEvent({
				kind: "low_remaining",
				eventId: `${orProfileId}:openrouter:spend_limit:low_remaining:noreset`,
				providerProfileId: orProfileId,
				capabilityId: "openrouter",
				windowKind: PROVIDER_QUOTA_WINDOW_KIND.spendLimit,
				windowLabel: "beta",
				usedPercent: 95,
				remainingPercent: 5,
				thresholdPercent: 25,
				resetsAt: null,
				crossing: QUOTA_LOW_REMAINING_CROSSING.observed,
				observedAt: "2026-12-08T10:00:01.000Z",
			});
			await providers.update(orProfileId, { apiKey: "sk-or-v1-gamma" });
			await orService.resyncProfile(orProfileId);
			expect(await quota.getSnapshot(orProfileId)).toBeNull();
			expect(await quota.listEvents(orProfileId)).toHaveLength(0);
		} finally {
			releaseAlphaCredits();
			orService.stop();
		}
	});

	test("upgrades a legacy v1 OpenRouter snapshot without wiping settings or re-firing deduped alerts", async () => {
		const orProfileId = await setupIsolatedOpenRouterProfile("OpenRouter Legacy", "sk-or-v1-legacy");
		await quota.upsertSnapshot(orProfileId, {
			snapshot: {
				kind: PROVIDER_QUOTA_KIND.windowed,
				providerProfileId: orProfileId,
				capabilityId: "openrouter",
				capabilityVersion: 1,
				observedAt: "2026-12-08T09:00:00.000Z",
				windows: [{ kind: PROVIDER_QUOTA_WINDOW_KIND.spendLimit, label: "legacy", usedPercent: 90, resetsAt: null }],
				balances: [{ kind: "credits", unit: "credits", amount: "4", primary: true }],
			},
			transitionState: {
				capabilityId: "openrouter",
				capabilityVersion: 1,
				thresholdPercent: 25,
				lowQuotaEnabled: true,
				observedAt: "2026-12-08T09:00:00.000Z",
				windows: {
					[PROVIDER_QUOTA_WINDOW_KIND.spendLimit]: {
						lastUsedPercent: 90,
						lastResetsAt: null,
						lowQuotaLatched: true,
						rearmCount: 0,
					},
				},
			},
			lastError: null,
		});
		await quota.recordEvent({
			kind: "low_remaining",
			eventId: `${orProfileId}:openrouter:spend_limit:low_remaining:noreset`,
			providerProfileId: orProfileId,
			capabilityId: "openrouter",
			windowKind: PROVIDER_QUOTA_WINDOW_KIND.spendLimit,
			windowLabel: "legacy",
			usedPercent: 90,
			remainingPercent: 10,
			thresholdPercent: 25,
			resetsAt: null,
			crossing: QUOTA_LOW_REMAINING_CROSSING.observed,
			observedAt: "2026-12-08T09:00:00.000Z",
		});

		const emitted: ProviderQuotaLowRemainingEvent[] = [];
		events.on(PROVIDER_QUOTA_EVENT_NAME.lowRemaining, (event) => { emitted.push(event); });

		const orService = new QuotaService({
			quota,
			profiles: profileService,
			events,
			resolveFetch: async () => testFetch(async () => Response.json({
				data: {
					label: "legacy",
					limit: 50,
					limit_remaining: 5,
					free_model_daily_requests: { limit: 50, used: 3, remaining: 47 },
				},
			})),
			now: () => new Date("2026-12-08T10:00:00.000Z"),
			random: () => 0.5,
		});

		try {
			await orService.start();
			jest.advanceTimersByTime(0);
			await settle();

			const upgraded = await quota.getSnapshot(orProfileId);
			const row = await providers.getById(orProfileId);
			expect((await quota.getSettings(orProfileId))?.config).toEqual(WINDOWED_CONFIG);
			expect(upgraded?.snapshot).toMatchObject({
				capabilityVersion: 2,
				openRouterKey: {
					spendLimit: { state: "limited", remainingUsd: "5", limitUsd: "50", reset: null },
					freeModelDailyRequests: { limit: 50, used: 3, remaining: 47 },
				},
			});
			expect(upgraded?.transitionState?.capabilityVersion).toBe(2);
			expect(upgraded?.transitionState?.keyRevision).toBe(row?.keyRevision);
			expect(upgraded?.transitionState?.windows[PROVIDER_QUOTA_WINDOW_KIND.spendLimit]?.lowQuotaLatched).toBe(true);
			expect(emitted).toEqual([]);
		} finally {
			orService.stop();
		}
	});
});
