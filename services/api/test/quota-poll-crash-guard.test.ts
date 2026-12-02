import { describe, expect, test } from "bun:test";
import type { QuotaStore } from "@vibe-tavern/db";
import { EventBus, PROVIDER_PROFILE_CHANGE_KIND, recentLogLines } from "@vibe-tavern/domain";
import { QuotaService } from "../src/domain/quota/quota-service.js";
import { strictTestDouble } from "./strict-test-double.js";

// Regression pin (incident 2026-08-21): the poll timer callback ran
// `void this.pollProfile(profileId)` — pollProfile's internal try/catch covers
// only the fetch/apply phase, so a rejection thrown by the PRE-try store calls
// (profile lookup / getSettings / the no-capability upsertSnapshot) escaped
// as an unhandled promise rejection, and bun killed the whole server process
// on it (a live instance died exactly this way on SQLITE_BUSY from the quota
// snapshot insert). The timer callback must observe the rejection and log it.
//
// This test triggers exactly that pre-try rejection. bun:test fails the run on
// an unhandled rejection, so reaching the final expect() means the guard held.

function makeService(profileLookup: () => Promise<never>, events = new EventBus()): QuotaService {
	// Only listSettings (start) and the key quota profile lookup (poll,
	// pre-try) run. Every other store method remains a labeled miss.
	const quota = strictTestDouble<QuotaStore>(
		{
			listSettings: async () => [
				{
					providerProfileId: "prof_poll_crash",
					config: {
						kind: "windowed",
						displayEnabled: true,
						lowQuotaEnabled: true,
						lowQuotaRemainingPercent: 25,
						resetNotifyEnabled: true,
						pollIntervalMinutes: 2,
					},
					createdAt: "2026-08-21T21:07:42.000Z",
					updatedAt: "2026-08-21T21:07:42.000Z",
				},
			],
		},
		"QuotaStore (poll-crash-guard)",
	);
	return new QuotaService({
		quota,
		profiles: { getProviderProfileForQuota: profileLookup },
		events,
		now: () => new Date("2026-08-21T21:07:42.000Z"),
		random: () => 0.5,
	});
}

describe("QuotaService: poll timer crash guard", () => {
	test("a pre-try poll rejection never becomes an unhandled rejection", async () => {
		const service = makeService(async () => {
			throw new Error("SQLITE_BUSY: database is locked");
		});
		await service.start(); // listSettings → schedule(profileId, 0)
		// Let the timer fire and the rejection propagate through the (unguarded
		// on the broken build) promise chain. Without the guard bun:test dies
		// on the unhandled rejection before this line.
		await Bun.sleep(50);
		await service.stop();
		expect(true).toBe(true);
	});

	test("a profile-change resync rejection is observed by the event bus", async () => {
		const events = new EventBus();
		const failure = new Error("SQLITE_BUSY during quota resync");
		const service = makeService(async () => { throw failure; }, events);
		try {
			await service.start();
			events.emit("provider.profile.changed", {
				profileId: "prof_poll_crash",
				changeKind: PROVIDER_PROFILE_CHANGE_KIND.upsert,
				presetChanged: false,
				endpointChanged: false,
				apiKeyChanged: false,
			});
			// The next turn runs after the bus's handler/catch microtasks.
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(recentLogLines().some((line) =>
				line.includes('[event-bus] Handler error for "provider.profile.changed":') && line.includes(failure.message),
			)).toBe(true);
			expect(service.pendingTimerCount).toBe(0);
		} finally {
			service.stop();
		}
	});
});
