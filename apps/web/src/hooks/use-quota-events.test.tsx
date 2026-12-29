/**
 * Contracts for `useQuotaEvents` — the GLOBAL quota SSE subscription.
 *
 * Unlike the per-chat channel, this one opens once and does not re-open on any
 * app state change, so what needs pinning is: the URL and listener set, the
 * stream-state lifecycle, that a delivered event reaches the store AND toasts
 * exactly once, and that a replay after a reconnect does neither.
 *
 * Toast wording is deliberately NOT asserted — only the i18n key and the
 * interpolation values, so translating a string never breaks a test.
 */
import { afterAll, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";

import {
	PROVIDER_QUOTA_EVENT_KIND,
	PROVIDER_QUOTA_EVENT_NAME,
	PROVIDER_QUOTA_KIND,
	PROVIDER_QUOTA_WINDOW_KIND,
	QUOTA_LOW_REMAINING_CROSSING,
	QUOTA_RESET_DETECTION,
	type ProviderQuotaLowRemainingEvent,
	type ProviderQuotaWindowResetEvent,
} from "@vibe-tavern/domain";
import { useDomEnv } from "../../test/dom-env.js";
import { installI18nContextSeam } from "../../test/i18n-context-seam.js";
import { TestEventSource } from "../../test/event-source-seam.js";
import { wireProviderProfile } from "../../test/wire-fixtures.js";

useDomEnv();

const { renderHook } = await import("@testing-library/react");

installI18nContextSeam({
	custom: {
		t: (key, values?) => JSON.stringify({ key, values }),
		tDynamic: (key: string) => key,
	},
});

interface ToastCall { level: string; payload: string }
const toastCalls: ToastCall[] = [];
const realSonner = await import("sonner");
mock.module("sonner", () => ({
	...realSonner,
	toast: {
		...realSonner.toast,
		warning: (payload: string) => { toastCalls.push({ level: "warning", payload }); },
		success: (payload: string) => { toastCalls.push({ level: "success", payload }); },
		error: (payload: string) => { toastCalls.push({ level: "error", payload }); },
	},
}));

// THE EventSource seam (../../test/event-source-seam.ts) — one derivation
// shared with use-agent-run-events / use-chat-events / SummaryTab. This
// suite's old stub's `dispatch(kind, data)` is the seam's `emit(kind, payload)`
// (same JSON.stringify delivery — a real MessageEvent instead of a bare
// `{ data }` object), `fire(kind)` is the seam's `fire(kind)`.
const MockEventSource = TestEventSource;
const originalEventSource = globalThis.EventSource;

const { useQuotaStore } = await import("../stores/quota-store.js");
const { useProviderDataStore } = await import("../stores/provider-data-store.js");
const { notificationStreamClient } = await import("../lib/notification-stream-client.js");
const { useQuotaEvents } = await import("./use-quota-events.js");

const PROFILE = "prov_1";

function lowRemaining(overrides: Partial<ProviderQuotaLowRemainingEvent> = {}): ProviderQuotaLowRemainingEvent {
	return {
		kind: PROVIDER_QUOTA_EVENT_KIND.lowRemaining,
		eventId: "evt-low-1",
		providerProfileId: PROFILE,
		capabilityId: "zai",
		windowKind: PROVIDER_QUOTA_WINDOW_KIND.session,
		windowLabel: "5h",
		usedPercent: 94.6,
		remainingPercent: 5.4,
		thresholdPercent: 10,
		resetsAt: "2026-08-07T14:00:00.000Z",
		crossing: QUOTA_LOW_REMAINING_CROSSING.observed,
		observedAt: "2026-08-07T11:00:00.000Z",
		...overrides,
	};
}

function windowReset(): ProviderQuotaWindowResetEvent {
	return {
		kind: PROVIDER_QUOTA_EVENT_KIND.windowReset,
		eventId: "evt-reset-1",
		providerProfileId: PROFILE,
		capabilityId: "zai",
		windowKind: PROVIDER_QUOTA_WINDOW_KIND.session,
		windowLabel: "5h",
		usedPercent: 2,
		remainingPercent: 98,
		resetsAt: "2026-08-07T19:00:00.000Z",
		detection: QUOTA_RESET_DETECTION.boundaryAdvanced,
		observedAt: "2026-08-07T14:05:00.000Z",
	};
}

beforeEach(() => {
	notificationStreamClient.resetForTests();
	MockEventSource.instances = [];
	toastCalls.length = 0;
	globalThis.EventSource = MockEventSource;
	useQuotaStore.getState().reset();
	useProviderDataStore.setState({ profiles: [] });
});

// R3: the mock EventSource is installed in beforeEach — restore the original
// after the file's last test (the use-agent-run-events form).
afterAll(() => {
	notificationStreamClient.resetForTests();
	globalThis.EventSource = originalEventSource;
});

function emitQuota(source: TestEventSource, type: string, payload: Record<string, unknown>) {
	source.emit(type, { v: 1, type, ...payload });
}

describe("useQuotaEvents", () => {
	it("opens ONE unified stream for quota notifications and account balance updates", () => {
		const { unmount } = renderHook(() => useQuotaEvents());

		expect(MockEventSource.instances).toHaveLength(1);
		const source = MockEventSource.instances[0]!;
		expect(source.url).toContain("/api/events");
		expect(source.listeners.has(PROVIDER_QUOTA_EVENT_NAME.lowRemaining)).toBe(true);
		expect(source.listeners.has(PROVIDER_QUOTA_EVENT_NAME.windowReset)).toBe(true);
		expect(source.listeners.has(PROVIDER_QUOTA_EVENT_NAME.accountBalanceUpdated)).toBe(true);

		unmount();
		expect(source.closed).toBe(true);
		expect(useQuotaStore.getState().streamState).toBe("closed");
	});

	it("refreshes a loaded profile's local projection on a balance update without a toast", () => {
		const store = useQuotaStore.getState();
		const fetchLocal = spyOn(store, "fetchQuota").mockResolvedValue();
		try {
			useQuotaStore.setState({ entries: { [PROFILE]: {
				status: "success", capability: null, snapshot: null, lastError: null, loadError: null, updatedAt: null,
				config: { kind: PROVIDER_QUOTA_KIND.windowed, displayEnabled: true, lowQuotaEnabled: false, lowQuotaRemainingPercent: 10, resetNotifyEnabled: false, pollIntervalMinutes: 5 },
			} } });
			renderHook(() => useQuotaEvents());
			const source = MockEventSource.instances[0]!;
			emitQuota(source, PROVIDER_QUOTA_EVENT_NAME.accountBalanceUpdated, { providerProfileId: "unloaded" });
			emitQuota(source, PROVIDER_QUOTA_EVENT_NAME.accountBalanceUpdated, { providerProfileId: PROFILE });
			expect(fetchLocal.mock.calls).toEqual([[PROFILE]]);
			expect(toastCalls).toEqual([]);
		} finally {
			fetchLocal.mockRestore();
			useQuotaStore.setState({ fetchQuota: store.fetchQuota });
		}
	});

	it("tracks the stream lifecycle: connecting → open → error", () => {
		renderHook(() => useQuotaEvents());
		const source = MockEventSource.instances[0]!;
		expect(useQuotaStore.getState().streamState).toBe("connecting");

		source.fire("open");
		expect(useQuotaStore.getState().streamState).toBe("open");

		source.fire("error");
		expect(useQuotaStore.getState().streamState).toBe("error");
	});

	it("updates the store and toasts once for a low-remaining event", () => {
		useProviderDataStore.setState({
			profiles: [wireProviderProfile({ id: PROFILE, name: "My ZAI" })],
		});
		renderHook(() => useQuotaEvents());
		const source = MockEventSource.instances[0]!;

		emitQuota(source, PROVIDER_QUOTA_EVENT_NAME.lowRemaining, { ...lowRemaining() });

		expect(toastCalls).toHaveLength(1);
		expect(toastCalls[0]!.level).toBe("warning");
		expect(JSON.parse(toastCalls[0]!.payload)).toEqual({
			key: "quota_low_remaining_toast",
			values: { provider: "My ZAI", window: "5h", remaining: 5 },
		});
		expect(useQuotaStore.getState().seenEventIds).toContain("evt-low-1");
	});

	it("falls back to the profile id when the profile is unknown", () => {
		renderHook(() => useQuotaEvents());
		emitQuota(MockEventSource.instances[0]!, PROVIDER_QUOTA_EVENT_NAME.lowRemaining, { ...lowRemaining() });
		expect(JSON.parse(toastCalls[0]!.payload).values.provider).toBe(PROFILE);
	});

	it("toasts a reset event with the reset key", () => {
		renderHook(() => useQuotaEvents());
		emitQuota(MockEventSource.instances[0]!, PROVIDER_QUOTA_EVENT_NAME.windowReset, { ...windowReset() });

		expect(toastCalls[0]!.level).toBe("success");
		expect(JSON.parse(toastCalls[0]!.payload)).toEqual({
			key: "quota_window_reset_toast",
			values: { provider: PROFILE, window: "5h" },
		});
	});

	it("a replayed event id after a reconnect neither updates nor toasts again", () => {
		renderHook(() => useQuotaEvents());
		const source = MockEventSource.instances[0]!;

		emitQuota(source, PROVIDER_QUOTA_EVENT_NAME.lowRemaining, { ...lowRemaining() });
		emitQuota(source, PROVIDER_QUOTA_EVENT_NAME.lowRemaining, { ...lowRemaining() });

		expect(toastCalls).toHaveLength(1);
	});

	it("ignores a malformed payload instead of throwing", () => {
		renderHook(() => useQuotaEvents());
		const source = MockEventSource.instances[0]!;

		for (const listener of source.listeners.get(PROVIDER_QUOTA_EVENT_NAME.lowRemaining) ?? []) {
			expect(() => listener({ data: "not json" } as MessageEvent)).not.toThrow();
		}
		emitQuota(source, PROVIDER_QUOTA_EVENT_NAME.lowRemaining, { providerProfileId: PROFILE });

		expect(toastCalls).toEqual([]);
	});
});
