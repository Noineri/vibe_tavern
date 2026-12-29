/**
 * Step 1 characterization tests (SIDECHAT_ATTACHMENT_AND_TOOL_DISPLAY_REPORT):
 * pin CURRENT message ownership, model inputs, cancellation, retry, missing
 * targets, duplicate names, and session isolation before changing behavior.
 *
 * T1: real stores, real PromptAssemblyService, real streamSidechatTurn. Only
 * the provider boundary (`streamText`) and asset loader seam are injected.
 */
import { beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModel } from "ai";
import {
	createStoreContainer,
	deleteCopilotTurn,
	type ProviderProfile,
	type StoreContainer,
} from "@vibe-tavern/db";
import {
	brandId,
	type Attachment,
	type ChatBranchId,
	type ChatId,
	type ExperienceCopilotThreadId,
} from "@vibe-tavern/domain";
import { toMessageWire } from "../src/api/adapters/experience-copilot-wire-mappers.js";
import { getCopilotContextItems } from "../src/domain/agent/agent-context.js";
import { buildContextSearchStoreReads } from "../src/domain/context/context-search-store-reads.js";
import { CopilotProfileResolver } from "../src/domain/interactive/copilot/copilot-profile-resolver.js";
import { PromptAssemblyService } from "../src/domain/prompt/prompt-assembly-service.js";
import { StaticPromptResolver } from "../src/domain/prompt/prompt-resolver.js";
import { RegexHookService } from "../src/domain/regex/regex-hook-service.js";
import {
	streamSidechatTurn,
	type SidechatStreamDeps,
} from "../src/domain/sidechat/sidechat-stream.js";
import type { ExperienceCopilotStreamRequest } from "../src/domain/interactive/copilot/experience-copilot-stream-contract.js";
import { makeProviderProfileRow } from "./copilot-test-builders.js";
import {
	makeStreamTextDouble,
	type StreamTextPart,
} from "./provider-boundary-test-builders.js";

type CapturedMessage = { role: string; content: unknown };

function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function makeProviderProfile(): ProviderProfile {
	return makeProviderProfileRow({
		id: "prov_1",
		name: "Test",
		providerPreset: "openai",
		endpoint: "http://test",
		apiKey: "key",
		defaultModel: "test-model",
		contextBudget: null,
		pinContextBudget: false,
		maxTokens: 2000,
		temperature: 0.3,
	});
}

function fileAttachment(overrides: Partial<Attachment> = {}): Attachment {
	return {
		id: "att_file_1",
		assetId: "asset_file_1",
		type: "file",
		name: "notes.md",
		mimeType: "text/markdown",
		sizeBytes: 32,
		tokenCount: 10,
		...overrides,
	};
}

function flattenMessages(messages: readonly CapturedMessage[]): string {
	return messages
		.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
		.join("\n");
}

function occurrences(haystack: string, needle: string): number {
	return haystack.split(needle).length - 1;
}

let stores: StoreContainer;
let deps: SidechatStreamDeps;
let defaultCharacterId: string;
let capturedMessages: CapturedMessage[] = [];
let assetContents = new Map<string, string>();
let assetCalls: string[] = [];
let streamGate: Promise<void> | null = null;
let streamStarted: ReturnType<typeof deferred<void>> | null = null;

beforeAll(async () => {
	const dataRoot = await mkdtemp(join(tmpdir(), "vt-sidechat-ownership-"));
	stores = await createStoreContainer(join(dataRoot, "test.db"), dataRoot);
	await stores.personas.create({
		name: "Sable",
		description: "A wandering cartographer.",
		pronouns: "she/her",
		defaultForNewChats: true,
	});
	defaultCharacterId = (await stores.characters.create({
		name: "Theron",
		description: "Default host character.",
	})).id;
	const resolver = new StaticPromptResolver(stores, new RegexHookService(stores));
	const assembly = new PromptAssemblyService(stores, resolver, stores.content.fileStore);
	const profileResolver = new CopilotProfileResolver(stores);
	const profile = makeProviderProfile();
	deps = {
		store: stores.experienceCopilot,
		sync: {
			chats: stores.chats,
			messages: stores.messages,
			assembly,
			experienceCopilot: stores.experienceCopilot,
		},
		context: {
			chats: stores.chats,
			characters: stores.characters,
			messages: stores.messages,
			traces: stores.traces,
			chatSummaries: stores.chatSummaries,
			experienceCopilot: stores.experienceCopilot,
			agentPlans: stores.agentPlans,
			storyDecks: stores.storyDecks,
			presets: stores.presets,
			assembly,
		},
		attach: {
			chats: stores.chats,
			messages: stores.messages,
			assembly,
			experienceCopilot: stores.experienceCopilot,
		},
		resolveVisionAssets: async () => ({
			cachedModels: [],
			visionModel: null,
			assetLoader: async (assetId: string) => {
				assetCalls.push(assetId);
				const text = assetContents.get(assetId);
				return text === undefined ? null : Buffer.from(text, "utf8");
			},
		}),
		getProviderProfile: async () => profile,
		getEffectiveProviderProfile: async () => profile,
		resolveModel: () => ({}) as LanguageModel,
		resolveProfileForChat: (thread) => profileResolver.resolveForChat(thread.chatId, thread.agentKind),
		resolveContextItems: (links) =>
			getCopilotContextItems(links, {
				characters: stores.characters,
				personas: stores.personas,
				lorebooks: stores.lorebooks,
				scripts: stores.scripts,
				skills: {
					readCatalogEntry: async () => null,
					readFile: async () => null,
				},
			}),
		db: stores.db,
		streamText: makeStreamTextDouble((opts) => {
			capturedMessages = opts.messages ?? [];
			const gate = streamGate;
			const started = streamStarted;
			async function* gen(): AsyncGenerator<StreamTextPart, void, unknown> {
				started?.resolve();
				if (gate) await gate;
				if (opts.abortSignal?.aborted) throw new Error("aborted");
				yield { type: "text-delta", id: "delta-1", text: "OOC-OK" };
			}
			return { parts: gen() };
		}, "SidechatStreamDeps.streamText (sidechat-message-ownership)"),
		searchStoreReads: buildContextSearchStoreReads(stores),
		agentPlans: stores.agentPlans,
		deleteTurn: (threadId, messageId, includeUserMessage) =>
			deleteCopilotTurn({ db: stores.db }, threadId, messageId, includeUserMessage),
	};
});

beforeEach(() => {
	capturedMessages = [];
	assetContents = new Map([["asset_file_1", "FILE-BODY-SENTINEL"]]);
	assetCalls = [];
	streamGate = null;
	streamStarted = null;
});

async function makeThread(rpSeed = "The tavern door opens."): Promise<{
	threadId: ExperienceCopilotThreadId;
	chatId: ChatId;
	branchId: ChatBranchId;
}> {
	const chat = await stores.chats.createChat({ characterId: defaultCharacterId, title: "Ownership fixture", promptPresetId: null });
	const branchId = chat.activeBranchId;
	await stores.messages.addMessage({
		chatId: brandId<ChatId>(chat.id),
		branchId: brandId<ChatBranchId>(branchId),
		role: "assistant",
		authorType: "assistant",
		content: rpSeed,
	});
	const thread = await stores.experienceCopilot.startNewChatSession(chat.id, branchId, "sidechat-ooc");
	return { threadId: thread.id, chatId: brandId<ChatId>(chat.id), branchId: brandId<ChatBranchId>(branchId) };
}

async function runTurn(
	input: {
		threadId: ExperienceCopilotThreadId;
		content?: string;
		attachments?: Attachment[];
		promptAttachments?: { presetId: string }[];
		regenerate?: boolean;
	},
	signal?: AbortSignal,
	depsOverride?: SidechatStreamDeps,
): Promise<Array<{ event: string; data: string }>> {
	const events: Array<{ event: string; data: string }> = [];
	const request: ExperienceCopilotStreamRequest & { attachments?: Attachment[] } = {
		threadId: input.threadId,
		providerProfileId: "prov_1",
		...(input.content !== undefined ? { content: input.content } : {}),
		...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
		...(input.promptAttachments !== undefined ? { promptAttachments: input.promptAttachments } : {}),
		...(input.regenerate !== undefined ? { regenerate: input.regenerate } : {}),
	};
	for await (const event of streamSidechatTurn(
		request,
		depsOverride ?? deps,
		signal,
	)) {
		events.push(event);
	}
	return events;
}

describe("sidechat message ownership baseline (Step 1)", () => {
	it("pins preset, @character, and normal file separately and together", async () => {
		// 1. Preset alone: message-owned snapshot, consumed from contextLinks on finish.
		const tPreset = await makeThread();
		const preset = await stores.presets.create({
			name: "Own Preset",
			systemPrompt: "OWN-PRESET-V1 for {{char}}.",
		});
		await stores.experienceCopilot.setContextLinks(tPreset.threadId, [
			{ targetType: "prompt_preset", targetId: preset.id },
		]);
		const presetEvents = await runTurn({
			threadId: tPreset.threadId,
			content: "Preset turn",
			promptAttachments: [{ presetId: preset.id }],
		});
		expect(presetEvents.some((e) => e.event === "user-message-saved")).toBe(true);
		expect(presetEvents.some((e) => e.event === "finish")).toBe(true);
		const presetRow = (await stores.experienceCopilot.listMessages(tPreset.threadId))[0]!;
		expect(presetRow.promptAttachments).toHaveLength(1);
		// Step 2: preset structure preserves literal macros without RP assembly.
		expect(presetRow.promptAttachments![0]!.promptText).toContain("OWN-PRESET-V1 for {{char}}.");
		expect(presetRow.attachments).toBeUndefined();
		expect(await stores.experienceCopilot.getContextLinks(tPreset.threadId)).toEqual([]);
		expect(occurrences(flattenMessages(capturedMessages), "OWN-PRESET-V1")).toBe(1);

		// 2. @character alone: persistent thread link, NOT a message attachment.
		const tChar = await makeThread();
		const mentionChar = await stores.characters.create({
			name: "Elara",
			description: "CHAR-MENTION-V1",
		});
		await stores.experienceCopilot.setContextLinks(tChar.threadId, [
			{ targetType: "character", targetId: mentionChar.id },
		]);
		await runTurn({ threadId: tChar.threadId, content: "Character turn" });
		const charRow = (await stores.experienceCopilot.listMessages(tChar.threadId))[0]!;
		expect(charRow.attachments).toBeUndefined();
		expect(charRow.promptAttachments).toBeUndefined();
		expect(await stores.experienceCopilot.getContextLinks(tChar.threadId)).toEqual([
			{ targetType: "character", targetId: mentionChar.id },
		]);
		expect(occurrences(flattenMessages(capturedMessages), "CHAR-MENTION-V1")).toBe(1);

		// 3. Normal file alone: message-owned attachment, loaded via assetLoader.
		const tFile = await makeThread();
		await runTurn({
			threadId: tFile.threadId,
			content: "File turn",
			attachments: [fileAttachment()],
		});
		const fileRow = (await stores.experienceCopilot.listMessages(tFile.threadId))[0]!;
		expect(fileRow.attachments).toEqual([fileAttachment()]);
		expect(fileRow.promptAttachments).toBeUndefined();
		expect(assetCalls).toEqual(["asset_file_1"]);
		expect(occurrences(flattenMessages(capturedMessages), "FILE-BODY-SENTINEL")).toBe(1);

		// 4. All three together; follow-up turn shows live character re-injection.
		const tAll = await makeThread();
		await stores.experienceCopilot.setContextLinks(tAll.threadId, [
			{ targetType: "prompt_preset", targetId: preset.id },
			{ targetType: "character", targetId: mentionChar.id },
		]);
		await runTurn({
			threadId: tAll.threadId,
			content: "Combined turn",
			attachments: [fileAttachment()],
			promptAttachments: [{ presetId: preset.id }],
		});
		const allRow = (await stores.experienceCopilot.listMessages(tAll.threadId))[0]!;
		expect(allRow.attachments).toEqual([fileAttachment()]);
		expect(allRow.promptAttachments).toHaveLength(1);
		expect(await stores.experienceCopilot.getContextLinks(tAll.threadId)).toEqual([
			{ targetType: "character", targetId: mentionChar.id },
		]);
		const combinedPrompt = flattenMessages(capturedMessages);
		expect(occurrences(combinedPrompt, "OWN-PRESET-V1")).toBe(1);
		expect(occurrences(combinedPrompt, "CHAR-MENTION-V1")).toBe(1);
		expect(occurrences(combinedPrompt, "FILE-BODY-SENTINEL")).toBe(1);

		// Baseline character behavior: editing the character changes the next turn's prompt.
		await stores.characters.update(mentionChar.id, { description: "CHAR-MENTION-V2" });
		await runTurn({ threadId: tAll.threadId, content: "Follow-up turn" });
		const followUpPrompt = flattenMessages(capturedMessages);
		expect(occurrences(followUpPrompt, "CHAR-MENTION-V2")).toBe(1);
		expect(followUpPrompt).not.toContain("CHAR-MENTION-V1");
	});

	it("pins missing targets: dangling preset, dangling character, missing file asset", async () => {
		const { threadId } = await makeThread();
		await stores.experienceCopilot.setContextLinks(threadId, [
			{ targetType: "prompt_preset", targetId: "preset_missing" },
			{ targetType: "character", targetId: "char_missing" },
		]);
		assetContents.delete("asset_file_1");
		const events = await runTurn({
			threadId,
			content: "Missing targets turn",
			attachments: [fileAttachment({ id: "att_missing", assetId: "asset_file_1", name: "gone.md" })],
			promptAttachments: [{ presetId: "preset_missing" }],
		});
		expect(events.some((e) => e.event === "finish")).toBe(true);
		const row = (await stores.experienceCopilot.listMessages(threadId))[0]!;
		expect(row.promptAttachments).toBeUndefined();
		// Normal attachment metadata stays on the row even when bytes are missing.
		expect(row.attachments).toHaveLength(1);
		expect(assetCalls).toEqual(["asset_file_1"]);
		expect(await stores.experienceCopilot.getContextLinks(threadId)).toEqual([
			{ targetType: "character", targetId: "char_missing" },
		]);
		expect(flattenMessages(capturedMessages)).toContain("[Attached file: gone.md");
	});

	it("pins duplicate names across presets, characters, and mixed target types", async () => {
		const { threadId } = await makeThread();
		const presetA = await stores.presets.create({ name: "Shared Name", systemPrompt: "DUP-PRESET-A" });
		const presetB = await stores.presets.create({ name: "Shared Name", systemPrompt: "DUP-PRESET-B" });
		const charA = await stores.characters.create({ name: "Shared Name", description: "DUP-CHAR-A" });
		const charB = await stores.characters.create({ name: "Shared Name", description: "DUP-CHAR-B" });
		await stores.experienceCopilot.setContextLinks(threadId, [
			{ targetType: "prompt_preset", targetId: presetA.id },
			{ targetType: "prompt_preset", targetId: presetB.id },
			{ targetType: "character", targetId: charA.id },
			{ targetType: "character", targetId: charB.id },
		]);
		await runTurn({
			threadId,
			content: "Duplicates turn",
			promptAttachments: [{ presetId: presetA.id }, { presetId: presetB.id }],
		});
		const row = (await stores.experienceCopilot.listMessages(threadId))[0]!;
		expect(row.promptAttachments?.map((p) => [p.presetId, p.displayName])).toEqual([
			[presetA.id, "Shared Name"],
			[presetB.id, "Shared Name"],
		]);
		expect(await stores.experienceCopilot.getContextLinks(threadId)).toEqual([
			{ targetType: "character", targetId: charA.id },
			{ targetType: "character", targetId: charB.id },
		]);
		const prompt = flattenMessages(capturedMessages);
		for (const marker of ["DUP-PRESET-A", "DUP-PRESET-B", "DUP-CHAR-A", "DUP-CHAR-B"]) {
			expect(occurrences(prompt, marker)).toBe(1);
		}
	});

	it("pins cancellation before save, pause and abort after user-message-saved, and regenerate retry", async () => {
		const { threadId } = await makeThread();
		const preset = await stores.presets.create({ name: "Gate Preset", systemPrompt: "GATE-PRESET-BODY" });
		await stores.experienceCopilot.setContextLinks(threadId, [
			{ targetType: "prompt_preset", targetId: preset.id },
		]);

		// 1. Pre-save abort saves nothing and keeps contextLinks intact.
		const preAbort = new AbortController();
		preAbort.abort();
		let preEvents: Array<{ event: string; data: string }> = [];
		try {
			preEvents = await runTurn(
				{
					threadId,
					content: "Should not save",
					attachments: [fileAttachment()],
					promptAttachments: [{ presetId: preset.id }],
				},
				preAbort.signal,
			);
		} catch {
			// AbortError expected when aborted before appendMessage.
		}
		expect(preEvents.some((e) => e.event === "user-message-saved")).toBe(false);
		expect(await stores.experienceCopilot.listMessages(threadId)).toEqual([]);
		expect(await stores.experienceCopilot.getContextLinks(threadId)).toEqual([
			{ targetType: "prompt_preset", targetId: preset.id },
		]);

		// 2. Pause right AFTER user-message-saved: row is persisted, link is NOT yet consumed.
		const gate = deferred<void>();
		streamGate = gate.promise;
		streamStarted = deferred<void>();
		const postAbort = new AbortController();
		const collected: Array<{ event: string; data: string }> = [];
		const turnPromise = (async () => {
			try {
				const postRequest: ExperienceCopilotStreamRequest & { attachments?: Attachment[] } = {
					threadId,
					providerProfileId: "prov_1",
					content: "Saved then stopped",
					attachments: [fileAttachment()],
					promptAttachments: [{ presetId: preset.id }],
				};
				for await (const event of streamSidechatTurn(
					postRequest,
					deps,
					postAbort.signal,
				)) {
					collected.push(event);
					if (event.event === "user-message-saved") {
						const midRows = await stores.experienceCopilot.listMessages(threadId);
						expect(midRows).toHaveLength(1);
						expect(midRows[0]!.attachments).toEqual([fileAttachment()]);
						expect(midRows[0]!.promptAttachments).toHaveLength(1);
						expect(await stores.experienceCopilot.getContextLinks(threadId)).toEqual([
							{ targetType: "prompt_preset", targetId: preset.id },
						]);
					}
				}
			} catch {
				// Aborted stream exits with error/abort.
			}
		})();
		await streamStarted.promise;
		postAbort.abort();
		gate.resolve();
		await turnPromise;
		expect(collected.some((e) => e.event === "user-message-saved")).toBe(true);
		expect(collected.some((e) => e.event === "finish")).toBe(false);
		// Row stays persisted, preset link stays unconsumed.
		const afterStopRows = await stores.experienceCopilot.listMessages(threadId);
		expect(afterStopRows).toHaveLength(1);
		expect(await stores.experienceCopilot.getContextLinks(threadId)).toEqual([
			{ targetType: "prompt_preset", targetId: preset.id },
		]);

		// 3. Retry (regenerate) reuses the saved user row without duplicating it or consuming links.
		streamGate = null;
		streamStarted = null;
		const retryEvents = await runTurn({ threadId, regenerate: true });
		expect(retryEvents.some((e) => e.event === "user-message-saved")).toBe(false);
		expect(retryEvents.some((e) => e.event === "finish")).toBe(true);
		const afterRetryRows = await stores.experienceCopilot.listMessages(threadId);
		expect(afterRetryRows.filter((r) => r.role === "user")).toHaveLength(1);
		expect(afterRetryRows[0]!.attachments).toEqual([fileAttachment()]);
		expect(afterRetryRows[0]!.promptAttachments).toHaveLength(1);
		expect(occurrences(flattenMessages(capturedMessages), "GATE-PRESET-BODY")).toBe(1);
		expect(occurrences(flattenMessages(capturedMessages), "FILE-BODY-SENTINEL")).toBe(1);
		expect(await stores.experienceCopilot.getContextLinks(threadId)).toEqual([
			{ targetType: "prompt_preset", targetId: preset.id },
		]);
	});

	it("isolates sessions and preserves stored attachments and snapshots across wire reload", async () => {
		const { threadId, chatId, branchId } = await makeThread();
		const preset = await stores.presets.create({ name: "Wire Preset", systemPrompt: "WIRE-SNAPSHOT-BODY" });
		await runTurn({
			threadId,
			content: "Session A message",
			attachments: [fileAttachment()],
			promptAttachments: [{ presetId: preset.id }],
		});
		const sessionB = await stores.experienceCopilot.startNewChatSession(chatId, branchId, "sidechat-ooc");
		await runTurn({ threadId: sessionB.id, content: "Session B message" });
		expect(flattenMessages(capturedMessages)).not.toContain("WIRE-SNAPSHOT-BODY");
		expect(flattenMessages(capturedMessages)).not.toContain("FILE-BODY-SENTINEL");

		const reloadedA = (await stores.experienceCopilot.listMessages(threadId)).map(toMessageWire);
		expect(reloadedA[0]!.attachments).toEqual([fileAttachment()]);
		expect(reloadedA[0]!.promptAttachments).toHaveLength(1);
		expect(reloadedA[0]!.promptAttachments![0]!.promptText).toContain("WIRE-SNAPSHOT-BODY");
	});
});
