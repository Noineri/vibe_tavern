import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { ChatId } from "@vibe-tavern/domain";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";
import { createRuntimeStore } from "../src/runtime/session/session-runtime-store.js";
import { prepareOpenRouterManualWarm } from "../src/domain/chat/openrouter-manual-warm-prepare.js";
import { parseOpenRouterEndpoints } from "../src/domain/providers/openrouter-endpoints-parser.js";

/**
 * SC-23b characterization: every prompt trace names the swipe it produced.
 *
 * The ordinary send path links the reply's selected variant; the swipe
 * (regenerate) path links the newly added variant; the greeting trace stays
 * null (no model wrote it). All three ride the real session runtime and the
 * real trace store — no store doubles.
 */
async function createTestRuntime() {
	const tmpDir = resolve(tmpdir(), "vt-trace-variant-" + crypto.randomUUID().slice(0, 8));
	await mkdir(resolve(tmpDir, "data"), { recursive: true });
	const stores = await createRuntimeStore(resolve(tmpDir, "data"));
	await Promise.all([
		stores.personas.ensureDefault(),
		stores.presets.ensureDefault(),
		stores.uiSettings.ensureDefaults(),
	]);
	const runtime = new SessionRuntime(stores, { getActiveProviderProfile: async () => null });
	const created = await runtime.character.createFromScratch({
		name: "TestBot",
		description: "a probe character",
		firstMessage: "Hello there!",
	});
	return {
		runtime,
		chatId: created.activeChatId as ChatId,
		stores,
		cleanup: async () => {
			try {
				await rm(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
			} catch (error) {
				if ((error as { code?: unknown }).code !== "EBUSY") throw error;
			}
		},
	};
}

describe("prompt traces link the swipe they produced (SC-23b)", () => {
	const cleanups: Array<() => Promise<void>> = [];

	afterAll(async () => { await Promise.all(cleanups.map(cleanup => cleanup())); });

	it("send path links the reply trace to the reply's selected variant", async () => {
		const ctx = await createTestRuntime();
		const { runtime, chatId, stores } = ctx;
		cleanups.push(ctx.cleanup);

		await runtime.chatRuntime.prepareLiveTurn(chatId, "Hello!", "test-model");
		const appended = await runtime.chatRuntime.appendAssistantReply(chatId, "Hi there!", 42);
		const replyId = appended.messageId;

		const selected = await stores.messages.getSelectedVariant(replyId);
		expect(selected).not.toBeNull();
		expect(selected!.modelId).toBe("test-model");

		const traces = await stores.traces.getTracesByChat(chatId, undefined, replyId);
		expect(traces).toHaveLength(1);
		expect(traces[0]!.variantId).toBe(selected!.id);
	});

	it("swipe path links the new trace to the newly added variant", async () => {
		const ctx = await createTestRuntime();
		const { runtime, chatId, stores } = ctx;
		cleanups.push(ctx.cleanup);

		// The greeting message is the swipe target; the regenerate path
		// assembles with the target excluded, which parks the pending trace.
		const snapshot = await runtime.getSnapshot(chatId);
		const greeting = snapshot.messages.find((m) => m.role === "assistant")!;
		expect(greeting).toBeTruthy();

		await runtime.chatRuntime.assemblePromptPreview(chatId, { model: "test-model", excludeMessageId: greeting.id });
		await runtime.chatRuntime.appendMessageVariant(chatId, greeting.id, { content: "Regenerated opening", latencyMs: 7 });

		const variants = await stores.messages.getVariants(greeting.id);
		expect(variants.length).toBe(2);
		const added = variants.find((v) => v.variantIndex === 1)!;
		expect(added.modelId).toBe("test-model");

		const traces = await stores.traces.getTracesByChat(chatId, undefined, greeting.id);
		// Two traces now: the greeting trace (no model — stays null) and the
		// swipe trace (links the variant it just produced).
		expect(traces).toHaveLength(2);
		const swipeTrace = traces.find((t) => t.model === "test-model")!;
		expect(swipeTrace).toBeTruthy();
		expect(swipeTrace.variantId).toBe(added.id);
		const greetingTrace = traces.find((t) => t.model !== "test-model")!;
		expect(greetingTrace.variantId).toBeNull();
	});

	it("read-only swipe assembly excludes the target without parking a trace", async () => {
		const ctx = await createTestRuntime();
		const { runtime, chatId, stores } = ctx;
		cleanups.push(ctx.cleanup);
		const greeting = (await runtime.getSnapshot(chatId)).messages.find((m) => m.role === "assistant")!;
		await stores.scripts.create({ name: "counter", scriptKind: "prompt", scopeType: "global", enabled: true,
			code: "context.state.set('turns', context.state.get('turns', 0) + 1); context.chat.injectMessage('read-only injection');" });
		const chatBefore = await stores.chats.getById(chatId);
		const before = await stores.traces.getTracesByChat(chatId, undefined, greeting.id);
		const prompt = await runtime.chatRuntime.assemblePromptPreview(chatId, { model: "test-model", excludeMessageId: greeting.id, readOnly: true });
		expect(JSON.stringify(prompt.finalPayload)).toContain("read-only injection");
		expect((await stores.chats.getById(chatId))?.scriptState).toEqual(chatBefore?.scriptState);
		await runtime.chatRuntime.appendMessageVariant(chatId, greeting.id, { content: "Untraced variant", latencyMs: 1 });
		const after = await stores.traces.getTracesByChat(chatId, undefined, greeting.id);
		expect(after).toHaveLength(before.length);
	});

	it("prepares the current swipe offline with scripts and without state or trace changes", async () => {
		const ctx = await createTestRuntime();
		const { runtime, chatId, stores } = ctx;
		cleanups.push(ctx.cleanup);
		const profile = await stores.providers.create({ name: "Offline", providerPreset: "openrouter",
			endpoint: "https://openrouter.ai/api/v1", apiKey: "fixture", defaultModel: "example/model" });
		await runtime.chatRuntime.prepareLiveTurn(chatId, "current user content", "example/model");
		const reply = await runtime.chatRuntime.appendAssistantReply(chatId, "selected answer excluded", 1);
		const chat = (await stores.chats.getById(chatId))!;
		const lorebook = await stores.lorebooks.createLorebook({ name: "Warm lore", scopeType: "entity" });
		await stores.lorebooks.addLink(lorebook.id, "character", chat.characterId);
		await stores.lorebooks.createEntry(lorebook.id, { title: "Current", content: "activated lore content", keys: ["current"] });
		await stores.scripts.create({ name: "counter", scriptKind: "prompt", scopeType: "global", enabled: true,
			code: "context.state.set('turns', context.state.get('turns', 0) + 1); context.chat.injectMessage('script injection');" });
		const beforeChat = await stores.chats.getById(chatId);
		const beforeTraces = await stores.traces.getTracesByChat(chatId);
		const prepared = await prepareOpenRouterManualWarm({ chatId, message: { id: reply.messageId, role: "assistant" }, profile,
			route: { kind: "pin", wire: { model: "example/model", provider: { only: ["route"], allow_fallbacks: false }, service_tier: "default" },
				endpoint: parseOpenRouterEndpoints({ data: { id: "example/model", endpoints: [{ tag: "route", provider_name: "Fixture", pricing: {} }] } }).endpoints[0]! },
			chatRuntime: runtime.chatRuntime });
		// ORR-108 widened prepare's answer with a named refusal; this fixture's plain request has
		// nothing the preparation can refuse, so the candidate is the only answer here.
		if (!prepared || !("messagesBytes" in prepared)) throw new Error("Expected the prepared warm candidate");
		const candidate = prepared;
		expect(candidate?.messagesBytes).toContain("current user content");
		expect(candidate?.messagesBytes).toContain("script injection");
		expect(candidate?.messagesBytes).toContain("activated lore content");
		expect(candidate?.messagesBytes).not.toContain("selected answer excluded");
		expect(candidate?.routeTag).toBe("route");
		expect((await stores.chats.getById(chatId))?.scriptState).toEqual(beforeChat?.scriptState);
		expect(await stores.traces.getTracesByChat(chatId)).toEqual(beforeTraces);
		await runtime.chatRuntime.appendMessageVariant(chatId, reply.messageId, { content: "untraced", latencyMs: 1 });
		expect(await stores.traces.getTracesByChat(chatId)).toEqual(beforeTraces);
	});

	it("greeting trace stays null (no model wrote it)", async () => {
		const ctx = await createTestRuntime();
		const { runtime, chatId, stores } = ctx;
		cleanups.push(ctx.cleanup);

		const snapshot = await runtime.getSnapshot(chatId);
		const greeting = snapshot.messages.find((m) => m.role === "assistant")!;
		const traces = await stores.traces.getTracesByChat(chatId, undefined, greeting.id);
		expect(traces.length).toBeGreaterThanOrEqual(1);
		for (const trace of traces) {
			expect(trace.variantId).toBeNull();
		}
	});
});
