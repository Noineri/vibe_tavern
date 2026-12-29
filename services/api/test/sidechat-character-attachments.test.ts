/**
 * Step 5 tests (SIDECHAT_ATTACHMENT_AND_TOOL_DISPLAY_REPORT):
 * pin `@` character file snapshots end to end through real StoreContainer,
 * real AssetService, real PromptAssemblyService, real streamSidechatTurn,
 * real forkBranchSidechat, and real attachment deletion ref-counting.
 *
 * L1 notes:
 * - temporary storage uses mkdtemp(join(tmpdir(), "vt-sidechat-char-att-"));
 * - no global monkey-patches, no bare sleeps, no absolute repo paths;
 * - provider boundary uses makeStreamTextDouble.
 */
import { beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModel } from "ai";
import { experienceCopilotStreamRequestSchema } from "@vibe-tavern/api-contracts";
import {
	createStoreContainer,
	deleteCopilotTurn,
	type ProviderProfile,
	type StoreContainer,
} from "@vibe-tavern/db";
import {
	brandId,
	characterSnapshotFileName,
	type Attachment,
	type ChatBranchId,
	type ChatId,
	type ExperienceCopilotThreadId,
} from "@vibe-tavern/domain";
import { createAgentAttachmentActions } from "../src/api/adapters/experience-copilot-attachment-actions.js";
import { toMessageWire } from "../src/api/adapters/experience-copilot-wire-mappers.js";
import { getCopilotContextItems } from "../src/domain/agent/agent-context.js";
import { AssetService } from "../src/domain/asset/asset-service.js";
import { buildContextSearchStoreReads } from "../src/domain/context/context-search-store-reads.js";
import { CopilotProfileResolver } from "../src/domain/interactive/copilot/copilot-profile-resolver.js";
import { PromptAssemblyService } from "../src/domain/prompt/prompt-assembly-service.js";
import { StaticPromptResolver } from "../src/domain/prompt/prompt-resolver.js";
import { RegexHookService } from "../src/domain/regex/regex-hook-service.js";
import { forkBranchSidechat } from "../src/domain/sidechat/branch-sidechat-fork.js";
import {
	streamSidechatTurn,
	type SidechatStreamDeps,
} from "../src/domain/sidechat/sidechat-stream.js";
import { resolveSidechatCharacterAttachments } from "../src/domain/sidechat/sidechat-character-attachments.js";
import type { ExperienceCopilotStreamRequest } from "../src/domain/interactive/copilot/experience-copilot-stream-contract.js";
import { makeProviderProfileRow } from "./copilot-test-builders.js";
import { makeStreamTextDouble, type StreamTextPart } from "./provider-boundary-test-builders.js";

type CapturedMessage = { role: string; content: unknown };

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

function flattenMessages(messages: readonly CapturedMessage[]): string {
	return messages
		.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
		.join("\n");
}

function occurrences(haystack: string, needle: string): number {
	return haystack.split(needle).length - 1;
}

let dataRoot: string;
let stores: StoreContainer;
let assets: AssetService;
let deps: SidechatStreamDeps;
let defaultCharacterId: string;
let capturedMessages: CapturedMessage[] = [];
let cleanedAssetIds: string[] = [];

beforeAll(async () => {
	dataRoot = await mkdtemp(join(tmpdir(), "vt-sidechat-char-att-"));
	stores = await createStoreContainer(join(dataRoot, "test.db"), dataRoot);
	assets = new AssetService(join(dataRoot, "assets"));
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
		getCharacterById: (id) => stores.characters.getById(id),
		uploadTextAttachment: ({ name, content, mimeType }) =>
			assets.upload(new File([content], name, { type: mimeType })),
		cleanupAsset: (assetId) => {
			cleanedAssetIds.push(assetId);
			assets.cleanup(assetId);
		},
		resolveVisionAssets: async () => ({
			cachedModels: [],
			visionModel: null,
			assetLoader: (assetId) => assets.loadBuffer(assetId),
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
			async function* gen(): AsyncGenerator<StreamTextPart, void, unknown> {
				if (opts.abortSignal?.aborted) throw new Error("aborted");
				yield { type: "text-delta", id: "delta-1", text: "OOC-OK" };
			}
			return { parts: gen() };
		}, "SidechatStreamDeps.streamText (sidechat-character-attachments)"),
		searchStoreReads: buildContextSearchStoreReads(stores),
		agentPlans: stores.agentPlans,
		deleteTurn: (threadId, messageId, includeUserMessage) =>
			deleteCopilotTurn({ db: stores.db }, threadId, messageId, includeUserMessage),
	};
});

beforeEach(() => {
	capturedMessages = [];
	cleanedAssetIds = [];
});

async function makeThread(rpSeed = "The gate opens."): Promise<{
	threadId: ExperienceCopilotThreadId;
	chatId: ChatId;
	branchId: ChatBranchId;
}> {
	const chat = await stores.chats.createChat({ characterId: defaultCharacterId, title: "Char snapshot fixture", promptPresetId: null });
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
		characterAttachments?: { characterId: string }[];
		promptAttachments?: { presetId: string }[];
		regenerate?: boolean;
	},
	signal?: AbortSignal,
): Promise<Array<{ event: string; data: string }>> {
	const events: Array<{ event: string; data: string }> = [];
	const request: ExperienceCopilotStreamRequest & { attachments?: Attachment[] } = {
		threadId: input.threadId,
		providerProfileId: "prov_1",
		...(input.content !== undefined ? { content: input.content } : {}),
		...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
		...(input.characterAttachments !== undefined ? { characterAttachments: input.characterAttachments } : {}),
		...(input.promptAttachments !== undefined ? { promptAttachments: input.promptAttachments } : {}),
		...(input.regenerate !== undefined ? { regenerate: input.regenerate } : {}),
	};
	for await (const event of streamSidechatTurn(request, deps, signal)) {
		events.push(event);
	}
	return events;
}

describe("sidechat character file snapshots (Step 5)", () => {
	it("sends and reloads a character snapshot, ordinary file, and preset together once", async () => {
		const { threadId } = await makeThread();
		const character = await stores.characters.create({ name: "Mixed Character", description: "MIXED-CHARACTER-CONTENT" });
		const preset = await stores.presets.create({ name: "Mixed Preset", systemPrompt: "MIXED-PRESET-CONTENT {{char}}" });
		const uploadedFile = await assets.upload(new File(["MIXED-FILE-CONTENT"], "notes.md", { type: "text/markdown" }));
		const file: Attachment = {
			id: "mixed-file",
			assetId: uploadedFile.assetId,
			type: "file",
			name: "notes.md",
			mimeType: "text/markdown",
			sizeBytes: "MIXED-FILE-CONTENT".length,
			tokenCount: uploadedFile.tokenCount,
		};

		const events = await runTurn({
			threadId,
			content: "Compare these materials",
			attachments: [file],
			characterAttachments: [{ characterId: character.id }],
			promptAttachments: [{ presetId: preset.id }],
		});
		expect(events.some((event) => event.event === "finish")).toBe(true);
		const providerMessages = flattenMessages(capturedMessages);
		for (const marker of ["MIXED-CHARACTER-CONTENT", "MIXED-FILE-CONTENT", "MIXED-PRESET-CONTENT"]) {
			expect(occurrences(providerMessages, marker)).toBe(1);
		}
		expect(providerMessages).toContain("{{char}}");
		expect(await stores.experienceCopilot.getContextLinks(threadId)).toEqual([]);

		const reloaded = (await stores.experienceCopilot.listMessages(threadId)).map(toMessageWire);
		const userRow = reloaded.find((row) => row.role === "user")!;
		expect(userRow.attachments).toHaveLength(2);
		expect(userRow.attachments!.find((attachment) => attachment.assetId === file.assetId)).toEqual(file);
		const characterFile = userRow.attachments!.find((attachment) => attachment.name === "Mixed Character.md")!;
		expect((await assets.loadBuffer(characterFile.assetId))!.toString("utf8")).toContain("MIXED-CHARACTER-CONTENT");
		expect(userRow.promptAttachments).toHaveLength(1);
		expect(userRow.promptAttachments![0]!.promptText).toContain("MIXED-PRESET-CONTENT {{char}}");
	});

	it("sanitizes snapshot filenames and accepts character-only wire requests", () => {
		expect(characterSnapshotFileName("Elara")).toBe("Elara.md");
		expect(characterSnapshotFileName("../../etc/passwd")).toBe("etc-passwd.md");
		expect(characterSnapshotFileName("<Alex>: Hero")).toBe("Alex- Hero.md");
		expect(characterSnapshotFileName("   ")).toBe("character.md");
		expect(characterSnapshotFileName("a".repeat(150))).toBe(`${"a".repeat(120)}.md`);

		const charOnly = experienceCopilotStreamRequestSchema.safeParse({
			providerProfileId: "prov_1",
			characterAttachments: [{ characterId: "ch_1" }],
		});
		expect(charOnly.success).toBe(true);
		const empty = experienceCopilotStreamRequestSchema.safeParse({ providerProfileId: "prov_1" });
		expect(empty.success).toBe(false);
	});

	it("snapshots allowed profile.md fields once, omits secrets/paths/storage_id, and survives edits and deletion", async () => {
		const { threadId } = await makeThread();
		const target = await stores.characters.create({
			name: "Elara <Scout>",
			description: "CHAR-SNAP-V1",
			defaultScenario: "Watchtower at dusk.",
			mesExample: "<START>\n{{user}}: Ready?\n{{char}}: Always.",
			creatorNotes: "Public card note.",
			tags: ["scout", "ally"],
			extensions: {
				creator: "Author",
				character_version: "1.0",
				secret_api_key: "SUPER-SECRET-TOKEN",
				private_storage_path: "vault/private/secret.json",
			},
			avatarAssetId: "avatar_secret_ref",
		});
		await stores.characters.saveStOriginal(target.id, { secret_original_blob: "RAW-ORIGINAL-SECRET" });

		const events = await runTurn({
			threadId,
			characterAttachments: [{ characterId: target.id }],
		});
		expect(events.some((e) => e.event === "user-message-saved")).toBe(true);
		expect(events.some((e) => e.event === "finish")).toBe(true);

		// No permanent contextLinks row created.
		expect(await stores.experienceCopilot.getContextLinks(threadId)).toEqual([]);

		// Saved message owns an ordinary markdown file attachment with tokenCount.
		const savedRow = toMessageWire((await stores.experienceCopilot.listMessages(threadId))[0]!);
		expect(savedRow.content).toBe("");
		expect(savedRow.attachments).toHaveLength(1);
		const att = savedRow.attachments![0]!;
		expect(att.type).toBe("file");
		expect(att.mimeType).toBe("text/markdown");
		expect(att.name).toBe("Elara -Scout.md");
		expect(att.tokenCount).toBeGreaterThan(0);

		// Asset bytes contain canonical profile.md and exclude private/secret/storage metadata.
		const storedText = (await assets.loadBuffer(att.assetId))!.toString("utf8");
		expect(storedText).toContain("CHAR-SNAP-V1");
		expect(storedText).toContain("Watchtower at dusk.");
		expect(storedText).toContain("Public card note.");
		expect(storedText).toContain("creator: Author");
		expect(storedText).not.toContain("storage_id");
		expect(storedText).not.toContain("SUPER-SECRET-TOKEN");
		expect(storedText).not.toContain("vault/private/secret.json");
		expect(storedText).not.toContain(dataRoot);
		expect(storedText).not.toContain("RAW-ORIGINAL-SECRET");
		expect(storedText).not.toContain("avatar_secret_ref");

		// Model receives the snapshot once inside the user turn.
		expect(occurrences(flattenMessages(capturedMessages), "CHAR-SNAP-V1")).toBe(1);

		// Editing and then deleting the original character does not alter the saved snapshot or replay.
		await stores.characters.update(target.id, { description: "CHAR-SNAP-V2" });
		await runTurn({ threadId, content: "Follow-up after edit" });
		const afterEditPrompt = flattenMessages(capturedMessages);
		expect(occurrences(afterEditPrompt, "CHAR-SNAP-V1")).toBe(1);
		expect(afterEditPrompt).not.toContain("CHAR-SNAP-V2");

		await stores.characters.delete(target.id);
		await runTurn({ threadId, content: "Follow-up after delete" });
		expect(occurrences(flattenMessages(capturedMessages), "CHAR-SNAP-V1")).toBe(1);

		// Edit-last resend keeps the original frozen asset without re-fetching or duplicating.
		const firstUser = (await stores.experienceCopilot.listMessages(threadId)).filter((m) => m.role === "user")[0]!;
		await deleteCopilotTurn({ db: stores.db }, threadId, firstUser.id, true);
		await runTurn({ threadId, content: "Edited turn", attachments: [att] });
		const editedUsers = (await stores.experienceCopilot.listMessages(threadId)).filter((m) => m.role === "user");
		expect(editedUsers.at(-1)!.attachments).toEqual([att]);
		expect(occurrences(flattenMessages(capturedMessages), "CHAR-SNAP-V1")).toBe(1);
		expect(cleanedAssetIds).toEqual([]);
	});

	it("keeps duplicate-name characters distinct, dedupes identical IDs, preserves persistent pins, and rejects dangling character-only turns", async () => {
		const { threadId } = await makeThread();
		const alexA = await stores.characters.create({ name: "Alex", description: "DUP-SNAP-A" });
		const alexB = await stores.characters.create({ name: "Alex", description: "DUP-SNAP-B" });
		const pinned = await stores.characters.create({ name: "Pinned", description: "PERSISTENT-PIN-V1" });
		await stores.experienceCopilot.setContextLinks(threadId, [{ targetType: "character", targetId: pinned.id }]);

		await runTurn({
			threadId,
			content: "Compare both",
			characterAttachments: [{ characterId: alexA.id }, { characterId: alexA.id }, { characterId: alexB.id }],
		});

		const userRow = (await stores.experienceCopilot.listMessages(threadId))[0]!;
		expect(userRow.attachments).toHaveLength(2);
		expect(userRow.attachments!.map((a) => a.name)).toEqual(["Alex.md", "Alex.md"]);
		expect(userRow.attachments![0]!.assetId).not.toBe(userRow.attachments![1]!.assetId);
		const prompt = flattenMessages(capturedMessages);
		expect(occurrences(prompt, "DUP-SNAP-A")).toBe(1);
		expect(occurrences(prompt, "DUP-SNAP-B")).toBe(1);
		expect(occurrences(prompt, "PERSISTENT-PIN-V1")).toBe(1);
		// Only the pre-existing persistent pin stays in contextLinks.
		expect(await stores.experienceCopilot.getContextLinks(threadId)).toEqual([
			{ targetType: "character", targetId: pinned.id },
		]);

		// Regenerate reuses saved snapshot without duplication.
		await runTurn({ threadId, regenerate: true });
		const afterRegenUsers = (await stores.experienceCopilot.listMessages(threadId)).filter((m) => m.role === "user");
		expect(afterRegenUsers).toHaveLength(1);
		expect(afterRegenUsers[0]!.attachments).toHaveLength(2);
		expect(occurrences(flattenMessages(capturedMessages), "DUP-SNAP-A")).toBe(1);
		expect(occurrences(flattenMessages(capturedMessages), "DUP-SNAP-B")).toBe(1);

		// Dangling character-only send fails validation without creating an empty row.
		const beforeCount = (await stores.experienceCopilot.listMessages(threadId)).length;
		await expect(runTurn({ threadId, characterAttachments: [{ characterId: "char_missing" }] })).rejects.toThrow();
		expect((await stores.experienceCopilot.listMessages(threadId)).length).toBe(beforeCount);
	});

	it("cleans up unreferenced snapshot assets on pre-save abort and preserves shared assets across branch copy", async () => {
		const { threadId, chatId, branchId } = await makeThread();
		const target = await stores.characters.create({ name: "Mira", description: "FORK-SNAP-BODY" });

		// 1. Pre-save abort inside resolveSidechatCharacterAttachments cleans up uploaded asset.
		const abort = new AbortController();
		const created: string[] = [];
		await expect(
			resolveSidechatCharacterAttachments(
				{
					experienceCopilot: deps.context.experienceCopilot,
					characters: deps.context.characters,
					getCharacterById: deps.getCharacterById,
					uploadTextAttachment: async (file) => {
						const res = await deps.uploadTextAttachment!(file);
						abort.abort();
						return res;
					},
				},
				threadId,
				[{ characterId: target.id }],
				{ signal: abort.signal, onAssetCreated: (id) => created.push(id) },
			),
		).rejects.toThrow();
		expect(created).toHaveLength(1);
		expect(await assets.loadBuffer(created[0]!)).not.toBeNull();
		// Real streamSidechatTurn cleanup removes it when user row did not save.
		const streamAbort = new AbortController();
		const preSavedAssets: string[] = [];
		await expect((async () => {
			for await (const _e of streamSidechatTurn(
				{ threadId, providerProfileId: "prov_1", characterAttachments: [{ characterId: target.id }] } as ExperienceCopilotStreamRequest,
				{
					...deps,
					uploadTextAttachment: async (file) => {
						const res = await deps.uploadTextAttachment!(file);
						preSavedAssets.push(res.assetId);
						streamAbort.abort();
						return res;
					},
				},
				streamAbort.signal,
			)) {
				// consume
			}
		})()).rejects.toThrow();
		expect(preSavedAssets).toHaveLength(1);
		expect(cleanedAssetIds).toContain(preSavedAssets[0]!);
		expect(await assets.loadBuffer(preSavedAssets[0]!)).toBeNull();
		expect(await stores.experienceCopilot.listMessages(threadId)).toEqual([]);

		// 2. Branch fork copies the snapshot attachment and shares the physical asset safely.
		await runTurn({ threadId, content: "Fork turn", characterAttachments: [{ characterId: target.id }] });
		const sourceUser = (await stores.experienceCopilot.listMessages(threadId))[0]!;
		const sourceAtt = sourceUser.attachments![0]!;
		const forkPoint = (await stores.messages.getMessages(branchId))[0]!;
		const forkedBranch = await stores.chats.forkBranch(chatId, forkPoint.id, "Fork");
		const copied = await forkBranchSidechat(
			{
				chats: stores.chats,
				messages: stores.messages,
				experienceCopilot: stores.experienceCopilot,
				plans: stores.agentPlans,
				decks: stores.storyDecks,
			},
			chatId,
			branchId,
			forkedBranch.id,
		);
		expect(copied).toHaveLength(1);
		const forkedUser = (await stores.experienceCopilot.listMessages(copied[0]!.threadId))[0]!;
		expect(forkedUser.attachments).toEqual([sourceAtt]);

		const actions = createAgentAttachmentActions({
			db: stores.db,
			store: stores.experienceCopilot,
			uiSettings: stores.uiSettings,
			assetLoader: (id) => assets.loadBuffer(id),
			cleanup: (id) => assets.cleanup(id),
		});
		// Deleting from forked branch leaves the source branch's asset bytes intact.
		await actions.deleteAttachment(copied[0]!.threadId, forkedUser.id, sourceAtt.id);
		expect((await assets.loadBuffer(sourceAtt.assetId))?.toString("utf8")).toContain("FORK-SNAP-BODY");
		// Deleting the last reference removes the physical asset.
		await actions.deleteAttachment(threadId, sourceUser.id, sourceAtt.id);
		expect(await assets.loadBuffer(sourceAtt.assetId)).toBeNull();
	});
});
