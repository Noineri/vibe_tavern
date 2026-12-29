/**
 * Contracts for `useChatEvents` — chat watch adapter on the unified
 * `/api/events` notification channel.
 *
 * Verifies:
 *   1. one physical EventSource opens on `/api/events` and survives chat switches;
 *   2. watched sets coalesce and send `PUT /api/events/watches`;
 *   3. manual/auto summary lifecycles, queue/quota refresh, and review actions stay intact;
 *   4. POST result and SSE event settle once per `attemptId` (no duplicate toast or stranded hold);
 *   5. same-ID regeneration uses distinct `attemptId`s;
 *   6. vanished attempts on snapshot reconciliation emit `summary.gap` without a fake toast;
 *   7. stale callbacks from closed sessions are ignored.
 */
import { afterAll, beforeEach, describe, expect, it, spyOn } from "bun:test";

import { useDomEnv } from "../../test/dom-env.js";
import { installI18nContextSeam } from "../../test/i18n-context-seam.js";
import { TestEventSource } from "../../test/event-source-seam.js";
import { toastClickEvent } from "../../test/react-event-seam.js";

useDomEnv();

const { act, renderHook } = await import("@testing-library/react");
const { toast } = await import("sonner");
const { useChatStore } = await import("../stores/chat-store.js");
const { useChatNotifications } = await import("../stores/chat-notifications-store.js");
const { useModalStore } = await import("../stores/modal-store.js");
const { useSnapshotStore } = await import("../stores/snapshot-store.js");
const { useGenerationQueueStore } = await import("../stores/generation-queue-store.js");
const { refreshGenerationQueue } = await import("../lib/chat-generation-queue-client.js");
const { subscribeChatSummaryEvents } = await import("../lib/chat-summary-events.js");
const { notificationStreamClient } = await import("../lib/notification-stream-client.js");
const initialQueue = useGenerationQueueStore.getState();
const { generateChatSummaryAction } = await import("../stores/api-actions/chat-actions.js");
const { brandId } = await import("@vibe-tavern/domain");
import type { ChatId } from "@vibe-tavern/domain";

installI18nContextSeam();

const originalEventSource = globalThis.EventSource;
const originalFetch = globalThis.fetch;
const success = spyOn(toast, "success");
const error = spyOn(toast, "error");
let watchBodies: Array<{ connectionId: string; revision: number; chatIds: string[] }> = [];
let nextSnapshot: { watermark: number; active: Array<{ chatId: string; attemptId: string; source: "manual" | "auto"; startedAt: number; from: number; to: number; label: string }> } = { watermark: 0, active: [] };

function emitChat(source: TestEventSource, chatId: string, type: string, payload: Record<string, unknown> = {}) {
	source.emit(type, { v: 1, type, chatId, ...payload });
}

function emitReady(source: TestEventSource, connectionId = "conn-1") {
	source.emit("ready", { v: 1, type: "ready", connectionId });
}

beforeEach(() => {
	notificationStreamClient.resetForTests();
	globalThis.EventSource = originalEventSource;
	globalThis.fetch = originalFetch;
	success.mockClear();
	error.mockClear();
	watchBodies = [];
	nextSnapshot = { watermark: 0, active: [] };
	useChatNotifications.setState({ byChat: {}, holdsByChat: {}, serverWatermark: 0 });
	useChatStore.setState({ activeChatId: brandId<ChatId>("chat-1") });
	useModalStore.getState().setContextMemoryOpen(false);
	useSnapshotStore.getState().clear();
	useGenerationQueueStore.setState({ jobsByChat: {}, recordsByChat: {}, batchesByChat: {} });
	TestEventSource.instances = [];
	globalThis.EventSource = TestEventSource;
});

afterAll(() => {
	notificationStreamClient.resetForTests();
	globalThis.EventSource = originalEventSource;
	globalThis.fetch = originalFetch;
	success.mockRestore();
	error.mockRestore();
	useGenerationQueueStore.setState(initialQueue, true);
});

const { useChatEvents } = await import("./use-chat-events.js");

function defaultFetch(handler?: (url: string, init?: RequestInit) => Response | Promise<Response>) {
	return Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.includes("/api/events/watches")) {
			const body = JSON.parse(String(init?.body)) as { connectionId: string; revision: number; chatIds: string[] };
			watchBodies.push(body);
			return Response.json({
				v: 1,
				connectionId: body.connectionId,
				revision: body.revision,
				chatIds: body.chatIds,
				summaries: nextSnapshot,
			});
		}
		if (handler) return handler(url, init);
		return Response.json([]);
	}, { preconnect: originalFetch.preconnect });
}

it("queue.updated refreshes the existing pill state and keeps chat-1 watched in the single connection until settlement", async () => {
	const job = { id: "server-job", chatId: "chat-1", messageId: "assistant", model: "model", promptPresetId: null, status: "running" as const, enqueuedAt: 1 };
	let jobs: Array<Omit<typeof job, "status"> & { status: "running" | "done" }> = [job];
	globalThis.fetch = defaultFetch(() => Response.json(jobs));
	const { rerender, unmount } = renderHook(({ id }) => useChatEvents(id), { initialProps: { id: "chat-1" } });
	const source = TestEventSource.instances[0]!;
	await act(async () => {
		emitReady(source);
		emitChat(source, "chat-1", "queue.updated");
		await refreshGenerationQueue("chat-1");
	});
	expect(TestEventSource.instances).toHaveLength(1);
	expect(useGenerationQueueStore.getState().jobsByChat["chat-1"]?.[0]?.status).toBe("running");
	rerender({ id: "chat-2" });
	await act(async () => { await Promise.resolve(); });
	expect(watchBodies.at(-1)?.chatIds).toEqual(["chat-1", "chat-2"]);
	jobs = [{ ...job, status: "done" }];
	await act(async () => {
		emitChat(source, "chat-1", "queue.updated");
		await refreshGenerationQueue("chat-1");
	});
	await act(async () => { await Promise.resolve(); });
	expect(watchBodies.at(-1)?.chatIds).toEqual(["chat-2"]);
	expect(useGenerationQueueStore.getState().recordsByChat["chat-1"]).toEqual([]);
	expect(success).not.toHaveBeenCalled();
	unmount();
});

it("ready refreshes queue state missed during reconnect and ignores callbacks from a closed source", async () => {
	const job = { id: "restored", chatId: "chat-1", messageId: "assistant", model: "model", promptPresetId: null, status: "pending", enqueuedAt: 1 };
	let reads = 0;
	globalThis.fetch = defaultFetch(() => { reads += 1; return Response.json([job]); });
	const { unmount } = renderHook(({ id }) => useChatEvents(id), { initialProps: { id: "chat-1" } });
	const source = TestEventSource.instances[0]!;
	await act(async () => {
		emitReady(source, "conn-1");
		await Promise.resolve();
		await Promise.resolve();
	});
	expect(useGenerationQueueStore.getState().jobsByChat["chat-1"]?.[0]?.id).toBe("restored");
	const before = reads;
	unmount();
	await act(async () => { emitChat(source, "chat-1", "queue.updated"); });
	expect(reads).toBe(before);
});

it("a generated summary refreshes the chat quota model for its chat", async () => {
	const { chatQuotaModel } = await import("./chat-quota-model.js");
	const invalidate = spyOn(chatQuotaModel, "invalidate");
	try {
		const { unmount } = renderHook(() => useChatEvents("chat-1"));
		const source = TestEventSource.instances[0]!;
		expect(invalidate).not.toHaveBeenCalled();
		await act(async () => { emitChat(source, "chat-1", "summary.generated", { summaryId: "summary-1", label: "One" }); });
		expect(invalidate).toHaveBeenCalledWith("chat-1");
		unmount();
	} finally {
		invalidate.mockRestore();
	}
});

it("a failed summary does not refresh the chat quota model", async () => {
	const { chatQuotaModel } = await import("./chat-quota-model.js");
	const invalidate = spyOn(chatQuotaModel, "invalidate");
	try {
		const { unmount } = renderHook(() => useChatEvents("chat-1"));
		const source = TestEventSource.instances[0]!;
		await act(async () => { emitChat(source, "chat-1", "summary.failed", { source: "manual" }); });
		expect(invalidate).not.toHaveBeenCalled();
		unmount();
	} finally {
		invalidate.mockRestore();
	}
});

describe("useChatEvents — unified channel", () => {
	it("opens ONE EventSource on /api/events and closes it on unmount", () => {
		const { unmount } = renderHook(({ id }) => useChatEvents(id), {
			initialProps: { id: "chat-1" as string | null },
		});

		expect(TestEventSource.instances).toHaveLength(1);
		expect(TestEventSource.instances[0]!.url).toContain("/api/events");
		for (const kind of ["summary.started", "summary.generated", "summary.failed", "summary.cancelled", "queue.updated", "openrouter.quota.updated", "ready"]) {
			expect(TestEventSource.instances[0]!.listeners.has(kind)).toBe(true);
		}

		unmount();
		expect(TestEventSource.instances[0]!.closed).toBe(true);
	});

	it("keeps the same physical EventSource across chat switches and updates the watch list", async () => {
		globalThis.fetch = defaultFetch();
		const { rerender, unmount } = renderHook(({ id }) => useChatEvents(id), {
			initialProps: { id: "chat-1" as string | null },
		});
		const source = TestEventSource.instances[0]!;
		await act(async () => { emitReady(source); await Promise.resolve(); });

		rerender({ id: "chat-2" });
		await act(async () => { await Promise.resolve(); });
		expect(TestEventSource.instances).toHaveLength(1);
		expect(source.closed).toBe(false);
		expect(watchBodies.at(-1)?.chatIds).toEqual(["chat-2"]);
		rerender({ id: null });
		await act(async () => { await Promise.resolve(); });
		expect(watchBodies.at(-1)?.chatIds).toEqual([]);
		unmount();
	});

	it("keeps a running chat watched in the background, isolates its state, then drops it on completion", async () => {
		globalThis.fetch = defaultFetch();
		const { rerender, unmount } = renderHook(({ id }) => useChatEvents(id), { initialProps: { id: "chat-1" as string | null } });
		const source = TestEventSource.instances[0]!;
		await act(async () => { emitReady(source); await Promise.resolve(); });
		await act(async () => { emitChat(source, "chat-1", "summary.started", { source: "manual", attemptId: "att-1", seq: 1 }); });
		expect(useChatNotifications.getState().byChat["chat-1"]?.status).toBe("generating");
		rerender({ id: "chat-2" });
		await act(async () => { await Promise.resolve(); });
		expect(watchBodies.map((b) => b.chatIds)).toContainEqual(["chat-1", "chat-2"]);
		expect(watchBodies.at(-1)?.chatIds).toEqual(["chat-1", "chat-2"]);
		expect(useChatNotifications.getState().byChat["chat-2"]).toBeUndefined();
		await act(async () => { emitChat(source, "chat-1", "summary.generated", { source: "manual", attemptId: "att-1", seq: 2, summaryId: "summary-a", label: "A" }); });
		await act(async () => { await Promise.resolve(); });
		expect(watchBodies.at(-1)?.chatIds).toEqual(["chat-2"]);
		expect(useChatNotifications.getState().byChat["chat-1"]?.status).toBe("ready");
		expect(useChatNotifications.getState().byChat["chat-2"]).toBeUndefined();
		expect(success).toHaveBeenCalledTimes(1);
		unmount();
	});

	it("quiet cancellation returns only its own chat to idle without a toast", async () => {
		const { unmount } = renderHook(() => useChatEvents("chat-1"));
		const source = TestEventSource.instances[0]!;
		await act(async () => { emitChat(source, "chat-1", "summary.started", { source: "manual", attemptId: "att-c", seq: 1 }); });
		await act(async () => { emitChat(source, "chat-1", "summary.cancelled", { source: "manual", attemptId: "att-c", seq: 2 }); });
		expect(useChatNotifications.getState().byChat["chat-1"]?.status).toBe("idle");
		expect(success).not.toHaveBeenCalled();
		expect(error).not.toHaveBeenCalled();
		unmount();
	});

	it("manual success reads the modal state at completion; auto success still toasts", async () => {
		const { unmount } = renderHook(() => useChatEvents("chat-1"));
		const source = TestEventSource.instances[0]!;
		await act(async () => { emitChat(source, "chat-1", "summary.started", { source: "manual", attemptId: "m-1", seq: 1 }); });
		useModalStore.getState().setContextMemoryOpen(true);
		await act(async () => { emitChat(source, "chat-1", "summary.generated", { source: "manual", attemptId: "m-1", seq: 2, summaryId: "manual", label: "Manual" }); });
		expect(success).not.toHaveBeenCalled();
		expect(useChatNotifications.getState().byChat["chat-1"]?.status).toBe("ready");
		await act(async () => { emitChat(source, "chat-1", "summary.generated", { source: "auto", attemptId: "a-1", seq: 3, summaryId: "auto", label: "Auto" }); });
		expect(success).toHaveBeenCalledTimes(1);
		useModalStore.getState().setContextMemoryOpen(false);
		await act(async () => { emitChat(source, "chat-1", "summary.generated", { source: "manual", attemptId: "m-2", seq: 4, summaryId: "closed", label: "Closed" }); });
		expect(success).toHaveBeenCalledTimes(2);
		unmount();
	});

	it("failure preserves the error toast and cannot stop another pending summary", async () => {
		const { unmount } = renderHook(() => useChatEvents("chat-1"));
		const source = TestEventSource.instances[0]!;
		await act(async () => {
			emitChat(source, "chat-1", "summary.started", { source: "auto", attemptId: "a-1", seq: 1 });
			emitChat(source, "chat-1", "summary.started", { source: "manual", attemptId: "m-1", seq: 2 });
		});
		await act(async () => { emitChat(source, "chat-1", "summary.failed", { source: "manual", attemptId: "m-1", seq: 3 }); });
		expect(useChatNotifications.getState().byChat["chat-1"]?.status).toBe("generating");
		expect(error).toHaveBeenCalledWith("summary_failed_toast");
		await act(async () => { emitChat(source, "chat-1", "summary.generated", { source: "auto", attemptId: "a-1", seq: 4, summaryId: "auto", label: "Auto" }); });
		expect(useChatNotifications.getState().byChat["chat-1"]?.status).toBe("ready");
		unmount();
	});

	it("review from a background summary opens that chat before memory", async () => {
		globalThis.fetch = defaultFetch(() => Response.json({ activeChat: { id: "chat-1" }, messages: [] }));
		const { rerender, unmount } = renderHook(({ id }) => useChatEvents(id), { initialProps: { id: "chat-1" } });
		const source = TestEventSource.instances[0]!;
		await act(async () => { emitChat(source, "chat-1", "summary.started", { source: "manual", attemptId: "bg-1", seq: 1 }); });
		useChatStore.getState().setActiveChatId(brandId<ChatId>("chat-2"));
		rerender({ id: "chat-2" });
		useModalStore.getState().setContextMemoryOpen(true);
		await act(async () => { emitChat(source, "chat-1", "summary.generated", { source: "manual", attemptId: "bg-1", seq: 2, summaryId: "background", label: "Background" }); });
		expect(success).toHaveBeenCalledTimes(1);
		useModalStore.getState().setContextMemoryOpen(false);
		const options = success.mock.calls[0]?.[1];
		await act(async () => {
			if (options?.action && typeof options.action === "object" && "onClick" in options.action) {
				await options.action.onClick?.(toastClickEvent());
			}
		});
		expect(useChatStore.getState().activeChatId).toBe(brandId<ChatId>("chat-1"));
		expect(useSnapshotStore.getState().activeChat?.id).toBe(brandId<ChatId>("chat-1"));
		expect(useModalStore.getState().isContextMemoryOpen).toBe(true);
		unmount();
	});

	it("POST and SSE settle once per attemptId even when the SSE event is lost or arrives late, and regeneration uses distinct attemptIds", async () => {
		let finish!: (response: Response) => void;
		globalThis.fetch = defaultFetch((url) => {
			if (url.includes("/summaries/generate")) return new Promise<Response>((resolve) => { finish = resolve; });
			return Response.json([]);
		});
		const { rerender, unmount } = renderHook(({ id }) => useChatEvents(id), { initialProps: { id: "chat-1" } });
		const source = TestEventSource.instances[0]!;
		await act(async () => { emitReady(source); await Promise.resolve(); });

		let pending!: ReturnType<typeof generateChatSummaryAction>;
		await act(async () => {
			pending = generateChatSummaryAction(brandId<ChatId>("chat-1"), { providerProfileId: "profile", summarizedFrom: 1, summarizedTo: 2 });
		});
		useChatStore.getState().setActiveChatId(brandId<ChatId>("chat-2"));
		rerender({ id: "chat-2" });
		await act(async () => { await Promise.resolve(); });
		expect(watchBodies.at(-1)?.chatIds).toEqual(["chat-1", "chat-2"]);

		// POST settles FIRST with attemptId; hold releases immediately even with no SSE event.
		await act(async () => {
			finish(Response.json({ attemptId: "att-post-first", chatSummary: { id: "same-id", label: "Manual 1" }, snapshot: { activeChat: { id: "chat-1" }, summaries: [] } }));
			await pending;
		});
		expect(useChatNotifications.getState().holdsByChat["chat-1"]).toBeUndefined();
		expect(useChatNotifications.getState().byChat["chat-1"]?.status).toBe("ready");
		expect(useSnapshotStore.getState().activeChat).toBeNull();
		expect(success).toHaveBeenCalledTimes(1);

		// Late SSE for the same attemptId does not duplicate toast or state.
		await act(async () => {
			emitChat(source, "chat-1", "summary.generated", { source: "manual", attemptId: "att-post-first", seq: 2, summaryId: "same-id", label: "Manual 1" });
		});
		expect(success).toHaveBeenCalledTimes(1);

		// Regenerating the SAME summaryId with a NEW attemptId while watching chat-1
		// triggers a fresh completion once.
		rerender({ id: "chat-1" });
		await act(async () => { await Promise.resolve(); });
		await act(async () => {
			emitChat(source, "chat-1", "summary.started", { source: "manual", attemptId: "att-regen-2", seq: 3 });
		});
		await act(async () => {
			emitChat(source, "chat-1", "summary.generated", { source: "manual", attemptId: "att-regen-2", seq: 4, summaryId: "same-id", label: "Manual 2" });
		});
		expect(success).toHaveBeenCalledTimes(2);
		unmount();
	});

	it("a request rejected before a lifecycle starts releases its subscription hold", async () => {
		let fail!: (error: unknown) => void;
		globalThis.fetch = defaultFetch(() => new Promise<Response>((_resolve, reject) => { fail = reject; }));
		const { rerender, unmount } = renderHook(({ id }) => useChatEvents(id), { initialProps: { id: "chat-1" } });
		let pending!: ReturnType<typeof generateChatSummaryAction>;
		await act(async () => {
			pending = generateChatSummaryAction(brandId<ChatId>("chat-1"), { providerProfileId: "profile", summarizedFrom: 1, summarizedTo: 2 });
		});
		rerender({ id: "chat-2" });
		await act(async () => {
			fail(new Error("Offline"));
			await expect(pending).rejects.toThrow("Offline");
		});
		expect(useChatNotifications.getState().holdsByChat["chat-1"]).toBeUndefined();
		unmount();
	});

	it("reconciling a snapshot after a vanished attempt emits summary.gap without fabricating a toast", async () => {
		const gaps: string[] = [];
		const offGap = subscribeChatSummaryEvents((ev) => {
			if (ev.kind === "summary.gap") gaps.push(ev.chatId);
		});
		globalThis.fetch = defaultFetch();
		const { unmount } = renderHook(({ id }) => useChatEvents(id), { initialProps: { id: "chat-1" } });
		const source = TestEventSource.instances[0]!;
		await act(async () => {
			emitChat(source, "chat-1", "summary.started", { source: "manual", attemptId: "lost-att", seq: 1 });
		});
		expect(useChatNotifications.getState().byChat["chat-1"]?.status).toBe("generating");

		// Reconnect snapshot no longer lists lost-att (its terminal event was missed while offline).
		nextSnapshot = { watermark: 5, active: [] };
		await act(async () => {
			emitReady(source, "conn-2");
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(useChatNotifications.getState().byChat["chat-1"]?.status).toBe("idle");
		expect(gaps).toEqual(["chat-1"]);
		expect(success).not.toHaveBeenCalled();
		expect(error).not.toHaveBeenCalled();
		offGap();
		unmount();
	});
});
