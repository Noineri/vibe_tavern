import { describe, it, expect, beforeAll, spyOn } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createStoreContainer,
	type AgentThreadContextEvent,
	type MessageVariantSceneRecord,
	type StoreContainer,
} from "@vibe-tavern/db";
import {
	brandId,
	defaultObjectiveState,
	normalizeInsightsConfig,
	OBJECTIVE_MODE,
	OBJECTIVE_TASK_STATUS,
	withStoryClockFields,
	type AgentPlan,
	type AgentThreadContextEventId,
	type ChatBranchId,
	type ChatId,
	type ExperienceCopilotThreadId,
	type InsightsConfig,
	type ObjectiveState,
} from "@vibe-tavern/domain";
import { PromptAssemblyService } from "../src/domain/prompt/prompt-assembly-service.js";
import { StaticPromptResolver } from "../src/domain/prompt/prompt-resolver.js";
import { RegexHookService } from "../src/domain/regex/regex-hook-service.js";
import { syncBeforeUserMessage, type RpSyncDeps } from "../src/domain/sidechat/rp-sync.js";
import { loadSidechatContext, resolveSidechatPromptAttachments, mapTimelineEvent, type SidechatContextDeps } from "../src/domain/sidechat/sidechat-context.js";
import { renderTimelineEvent } from "../src/domain/sidechat/sidechat-xml.js";

/**
 * SC-3b — loadSidechatContext on REAL rows (in-memory store container, the
 * same StaticPromptResolver + PromptAssemblyService seam a chat turn, the
 * SC-2a reader, and the SC-2c writer go through; traces are written through
 * the REAL send-path seam — assembleForChat's draft into
 * `stores.traces.saveTrace`, exactly what the greeting trace path does). Pins
 * the unit's scenarios:
 *
 * 1. card macros (`{{char}}`/`{{user}}` in the stored profile) and persona
 *    macros arrive RESOLVED — through the same variable context the RP send
 *    builds;
 * 2. lore text equals the TRACE's layer even after the lore entry was EDITED
 *    in the store — the RP model's text, not the current row;
 * 3. a sidechat on a NON-ACTIVE branch gets ITS OWN branch's scene record,
 *    never the active branch's;
 * 4. no trace yet → the rendered package contains no `<active_lore>`;
 * 5. no reasoning text and no preset text anywhere in the package;
 * 6. objectives: `mode` straight off the chat's state (route + goals), text
 *    in the RP prompt's own objective wording;
 * 7. SC-4d (variant A): the static package carries NO timeline — the frozen
 *    events come back as flow-ready user-message bodies placed by the merged
 *    timeline's order, and the OOC message rows render nowhere (the real
 *    history rows the stream's flow carries ARE the conversation, once).
 */

let stores: StoreContainer;
let contextDeps: SidechatContextDeps;
let syncDeps: RpSyncDeps;
let characterId: string;

beforeAll(async () => {
	const dataRoot = await mkdtemp(join(tmpdir(), "vt-sidechat-context-"));
	stores = await createStoreContainer(join(dataRoot, "test.db"), dataRoot);
	const persona = await stores.personas.create({
		name: "Sable",
		description: "A wandering cartographer mapping {{char}}'s trails.",
		pronouns: "she/her",
		defaultForNewChats: true,
	});
	expect(persona.name).toBe("Sable");
	const character = await stores.characters.create({
		name: "Theron",
		description: "A brooding ranger guarding {{char}}'s forest roads for {{user}}.",
	});
	characterId = character.id;
	const resolver = new StaticPromptResolver(stores, new RegexHookService(stores));
	const assembly = new PromptAssemblyService(stores, resolver, stores.content.fileStore);
	contextDeps = {
		chats: stores.chats,
		characters: stores.characters,
		messages: stores.messages,
		traces: stores.traces,
		chatSummaries: stores.chatSummaries,
		experienceCopilot: stores.experienceCopilot,
		// DR-4b: the branch-plan read for the <story_plan> section.
		agentPlans: stores.agentPlans,
		// DK-5b: the branch-deck read for the <story_deck> section.
		storyDecks: stores.storyDecks,
		presets: stores.presets,
		assembly,
	};
	syncDeps = {
		chats: stores.chats,
		messages: stores.messages,
		assembly,
		experienceCopilot: stores.experienceCopilot,
	};
});

/** A chat with its active branch and a chat-owned sidechat thread on it — the
 *  unit's standard fixture (SC-0a owner columns on the thread row). The
 *  thread lands on the chat's ACTIVE branch. */
async function makeSidechatFixture(options?: {
	promptPresetId?: string | null;
}): Promise<{
	threadId: ExperienceCopilotThreadId;
	chatId: ChatId;
	branchId: ChatBranchId;
}> {
	const chat = await stores.chats.createChat({
		characterId,
		title: "SC-3b fixture chat",
		promptPresetId: options?.promptPresetId ?? null,
	});
	const branchId = chat.activeBranchId;
	const thread = await stores.experienceCopilot.startNewChatSession(chat.id, branchId, "sidechat-ooc");
	return {
		threadId: thread.id,
		chatId: brandId<ChatId>(chat.id),
		branchId: brandId<ChatBranchId>(branchId),
	};
}

/** The id of the message's currently selected variant. */
async function selectedVariantOf(messageId: string): Promise<string> {
	const variants = await stores.messages.getVariants(messageId);
	const selected = variants.find((variant) => variant.isSelected);
	if (!selected) throw new Error(`fixture: message ${messageId} has no selected variant`);
	return selected.id;
}

/** A minimal valid scene record pinned to one variant (the store's raw record
 *  shape — self-describing promptFormat snapshot included). */
function sceneRecord(variantId: string, place: string): MessageVariantSceneRecord {
	return {
		variantId,
		schemaHash: "sc3b-schema-hash",
		configRevision: 1,
		sourceHash: "sc3b-source-hash",
		promptFormat: "json",
		sceneState: { place },
		modelId: null,
		generatedAt: "2026-10-19T00:00:00.000Z",
	};
}

/** Write the branch's prompt trace through the REAL send-path seam: the
 *  assembled draft into `stores.traces.saveTrace` (the greeting trace's exact
 *  call shape — session-runtime-chat-lifecycle.ts). */
async function saveBranchTrace(chatId: ChatId, branchId: ChatBranchId, messageId: string): Promise<void> {
	const assembled = await contextDeps.assembly.assembleForChat({ chatId, branchId, model: "sc3b-model" });
	await stores.traces.saveTrace({
		...assembled.promptTraceDraft,
		presetName: assembled.promptTraceDraft.presetName ?? "(none)",
		messageId,
	});
}

describe("loadSidechatContext (SC-3b)", () => {
	it("DR-12: the `profile_changed` separator never reaches the model flow", async () => {
		const { threadId } = await makeSidechatFixture();
		const thread = await stores.experienceCopilot.getById(threadId);
		if (thread === null || thread.chatId === null || thread.branchId === null) throw new Error("fixture: thread row missing owner columns");
		await stores.messages.addMessage({
			chatId: brandId<ChatId>(thread.chatId),
			branchId: brandId<ChatBranchId>(thread.branchId),
			role: "user",
			authorType: "user",
			content: "a message",
		});
		await syncBeforeUserMessage(syncDeps, threadId);
		// The sidechat's own row rides the flow as a real history message.
		await stores.experienceCopilot.appendMessage(threadId, { role: "user", content: "sidechat turn" });
		// The separator writer's exact frozen shape, AFTER the sync — the
		// walk must skip it entirely.
		await stores.experienceCopilot.appendContextEvent(threadId, "profile_changed", {
			from: { id: "builtin", name: "Sidechat OOC" },
			to: { id: "builtin-director", name: "Sidechat Director" },
		});

		const pkg = await loadSidechatContext(contextDeps, threadId);
		// The sync's event rides the flow as always; the profile switch adds
		// NOTHING — no row, and the count keeps counting messages only.
		expect(pkg.eventMessages).toHaveLength(1);
		expect(pkg.eventMessages[0]!.content).toContain("<rp_sync");
		expect(pkg.messageCount).toBe(1);
	});

	it("CA-1f characterization: a no-attachment sync keeps its frozen text and exact event body", async () => {
		const { threadId, chatId, branchId } = await makeSidechatFixture();
		const message = await stores.messages.addMessage({
			chatId, branchId, role: "user", authorType: "user", content: "Frozen <turn> & trail.",
		});
		await syncBeforeUserMessage(syncDeps, threadId);
		await stores.messages.editMessage(message.id, "Live edit must not replace frozen text.");
		const pkg = await loadSidechatContext(contextDeps, threadId);
		expect(pkg.eventMessages).toEqual([{
			precedingMessages: 0,
			meterSegment: "rp_messages",
			content: [
				'<rp_sync from="0" to="0">',
				'<rp_message position="0" role="user" author="Sable">Frozen &lt;turn&gt; &amp; trail.</rp_message>',
				"</rp_sync>",
			].join("\n"),
		}]);
	});

	it("resolves the card's and persona's raw macros — the RP send's own variable context", async () => {
		const { threadId, chatId, branchId } = await makeSidechatFixture();
		await stores.messages.addMessage({
			chatId,
			branchId,
			role: "user",
			authorType: "user",
			content: "Hello there.",
		});

		const pkg = await loadSidechatContext(contextDeps, threadId);

		// The stored card is macro-raw; the package carries the resolved text.
		const rendered = pkg.staticPackage;
		expect(rendered).toContain("<character name=\"Theron\">");
		expect(rendered).toContain("A brooding ranger guarding Theron's forest roads for Sable.");
		expect(rendered).not.toContain("{{char}}");
		expect(rendered).not.toContain("{{user}}");
		// The chat's active persona, with its description resolved the same way
		// (pronouns ride along as the one optional attribute).
		expect(rendered).toContain("<persona name=\"Sable\" pronouns=\"she/her\">");
		expect(rendered).toContain("A wandering cartographer mapping Theron's trails.");
		// Objectives stay off in this fixture (tracker disabled, no state) —
		// the section is omitted, not rendered empty.
		expect(rendered).not.toContain("<objectives");
	});

	it("lore text equals the TRACE's layer, not the lore entry edited since", async () => {
		const lorebook = await stores.lorebooks.createLorebook({
			name: "SC-3b book",
			scopeType: "entity",
		});
		await stores.lorebooks.addLink(lorebook.id, "character", characterId);
		const entry = await stores.lorebooks.createEntry(lorebook.id, {
			title: "Silverpine",
			content: "The Silverpine forest hides an elven ruin.",
			constant: true,
		});

		const { threadId, chatId, branchId } = await makeSidechatFixture();
		const message = await stores.messages.addMessage({
			chatId,
			branchId,
			role: "user",
			authorType: "user",
			content: "Tell me about the woods.",
		});
		await saveBranchTrace(chatId, branchId, message.id);

		// The store's row moves on AFTER the trace was frozen — the package
		// must keep showing what the RP model received at trace time.
		await stores.lorebooks.updateEntry(entry.id, {
			content: "EDITED SINCE: the ruin has collapsed.",
		});

		const pkg = await loadSidechatContext(contextDeps, threadId);
		const rendered = pkg.staticPackage;
		expect(rendered).toContain("<active_lore>");
		expect(rendered).toContain("<lore_entry title=\"Silverpine\">");
		expect(rendered).toContain("The Silverpine forest hides an elven ruin.");
		expect(rendered).not.toContain("EDITED SINCE");
	});

	it("a sidechat on a NON-ACTIVE branch gets its OWN branch's scene", async () => {
		const { chatId } = await makeSidechatFixture();
		const activeBranchId = (await stores.chats.getById(chatId))!.activeBranchId;
		const opening = await stores.messages.addMessage({
			chatId,
			branchId: brandId<ChatBranchId>(activeBranchId),
			role: "user",
			authorType: "user",
			content: "We enter the tavern.",
		});
		const activeReply = await stores.messages.addMessage({
			chatId,
			branchId: brandId<ChatBranchId>(activeBranchId),
			role: "assistant",
			authorType: "assistant",
			content: "The main hall roars.",
		});
		await stores.messages.setSceneRecord(await selectedVariantOf(activeReply.id), sceneRecord(activeReply.id, "the busy main hall"));

		// Fork BEFORE any assistant message, so the fork's own latest assistant
		// is the one added below — its scene, not the active branch's.
		const fork = await stores.chats.forkBranch(chatId, opening.id, "quiet fork");
		const forkReply = await stores.messages.addMessage({
			chatId,
			branchId: brandId<ChatBranchId>(fork.id),
			role: "assistant",
			authorType: "assistant",
			content: "The archive is silent.",
		});
		await stores.messages.setSceneRecord(await selectedVariantOf(forkReply.id), sceneRecord(forkReply.id, "the quiet archive"));
		// Sanity: the chat's active branch is still the original.
		expect((await stores.chats.getById(chatId))!.activeBranchId).toBe(activeBranchId);

		// The sidechat thread lives on the SAME chat, on the NON-ACTIVE fork.
		const thread = await stores.experienceCopilot.startNewChatSession(chatId, fork.id, "sidechat-ooc");
		const pkg = await loadSidechatContext(contextDeps, thread.id);
		const rendered = pkg.staticPackage;

		expect(rendered).toContain("<current_scene>");
		expect(rendered).toContain("the quiet archive");
		expect(rendered).not.toContain("the busy main hall");
	});

	it("no prompt trace yet → no <active_lore> section", async () => {
		const { threadId, chatId, branchId } = await makeSidechatFixture();
		await stores.messages.addMessage({
			chatId,
			branchId,
			role: "user",
			authorType: "user",
			content: "No generation has happened on this branch.",
		});

		const pkg = await loadSidechatContext(contextDeps, threadId);
		const rendered = pkg.staticPackage;
		expect(rendered).not.toContain("<active_lore>");
		// The character section still renders — the package is not empty.
		expect(rendered).toContain("<character name=\"Theron\">");
	});

	it("carries no reasoning text and no preset text anywhere", async () => {
		const preset = await stores.presets.create({
			name: "SC-3b preset",
			systemPrompt: "SC3B-PRESET-MARKER You are a grim narrator.",
		});
		const { threadId, chatId, branchId } = await makeSidechatFixture({ promptPresetId: preset.id });
		const reply = await stores.messages.addMessage({
			chatId,
			branchId,
			role: "assistant",
			authorType: "assistant",
			content: "The visible reply.",
			reasoning: "SC3B-REASONING-MARKER hidden deliberation",
		});
		// Freeze the branch (reasoning-carrying message included) into the
		// thread's timeline, so the absence pin runs over the frozen events too.
		await syncBeforeUserMessage(syncDeps, threadId);
		expect(reply.id).toBeTruthy();

		const pkg = await loadSidechatContext(contextDeps, threadId);
		// The absence pins run over EVERYTHING the prompt will carry: the static
		// package AND the frozen event bodies (they ride the message flow as
		// user messages since SC-4d).
		const everything = [pkg.staticPackage, ...pkg.eventMessages.map((event) => event.content)].join("\n");
		expect(everything).not.toContain("SC3B-PRESET-MARKER");
		expect(everything).not.toContain("SC3B-REASONING-MARKER");
		// The branch's visible text DID make it in — via the frozen rp_sync
		// event's own message body — so the absence above is not an empty load.
		expect(pkg.eventMessages).toHaveLength(1);
		expect(pkg.eventMessages[0]!.content).toContain("The visible reply.");
		expect(pkg.staticPackage).not.toContain("The visible reply.");
	});

	it("objectives render the state's mode with the RP prompt's own wording (route and goals)", async () => {
		const enabledConfig: InsightsConfig = {
			objectiveEnabled: true,
			trackerEnabled: false,
			storyPlanEnabled: false,
			diceEnabled: false,
			diceMode: "normal",
			diceScriptIds: null,
			diceActorBindings: null,
		};

		const routeFixture = await makeSidechatFixture();
		const routeState: ObjectiveState = {
			...defaultObjectiveState(),
			mode: OBJECTIVE_MODE.route,
			objectiveDescription: "Find the silver amulet",
			tasks: [{ id: "t1", description: "Search the Silverpine forest", status: OBJECTIVE_TASK_STATUS.pending }],
		};
		await stores.chats.replaceTrackerSetup(routeFixture.chatId, enabledConfig, routeState);
		const routeRendered = (await loadSidechatContext(contextDeps, routeFixture.threadId)).staticPackage;
		expect(routeRendered).toContain(
			"<objectives mode=\"route\">[Active objective] Search the Silverpine forest</objectives>",
		);

		const goalsFixture = await makeSidechatFixture();
		const goalsState: ObjectiveState = {
			...defaultObjectiveState(),
			mode: OBJECTIVE_MODE.goals,
			objectiveDescription: "Reclaim the ancestral hold",
			longTermGoal: { description: "Reclaim the ancestral hold", status: OBJECTIVE_TASK_STATUS.pending },
			shortTermGoals: [{ id: "g1", description: "Recruit the dwarven smith", status: OBJECTIVE_TASK_STATUS.pending }],
		};
		await stores.chats.replaceTrackerSetup(goalsFixture.chatId, enabledConfig, goalsState);
		const goalsRendered = (await loadSidechatContext(contextDeps, goalsFixture.threadId)).staticPackage;
		expect(goalsRendered).toContain(
			"<objectives mode=\"goals\">[Long-term goal] Reclaim the ancestral hold\n[Active objective] Recruit the dwarven smith</objectives>",
		);
	});

	it("the static package carries no timeline; the frozen events come back as flow-placed message bodies (SC-4d)", async () => {
		const { threadId, chatId, branchId } = await makeSidechatFixture();
		await stores.messages.addMessage({
			chatId,
			branchId,
			role: "assistant",
			authorType: "assistant",
			content: "The tavern door swings open.",
		});
		await syncBeforeUserMessage(syncDeps, threadId);
		await stores.experienceCopilot.appendMessage(threadId, { role: "user", content: "Quick OOC aside" });

		const pkg = await loadSidechatContext(contextDeps, threadId);
		// The static package: five settled sections only — no timeline section,
		// no OOC lines, no event tags (was: a timeline section carrying both).
		expect(pkg.staticPackage).not.toContain("<rp_sync");
		expect(pkg.staticPackage).not.toContain("Quick OOC aside");
		expect(pkg.staticPackage).not.toContain("User:");
		// The frozen event: one flow-ready user-message body, placed BELOW the
		// OOC message on the merged timeline (the sync froze it first).
		expect(pkg.eventMessages).toHaveLength(1);
		expect(pkg.eventMessages[0]!.precedingMessages).toBe(0);
		expect(pkg.eventMessages[0]!.content).toBe(
			[
				'<rp_sync from="0" to="0">',
				'<rp_message position="0" role="assistant" author="Theron">The tavern door swings open.</rp_message>',
				"</rp_sync>",
			].join("\n"),
		);
		// The timeline's message rows are exactly the flow's real messages: the
		// one OOC aside (its text renders nowhere in the static package).
		expect(pkg.messageCount).toBe(1);
	});

	it("a frozen assistant reply carries the model and preset that wrote it; a user reply carries neither (SC-23a)", async () => {
		const { threadId, chatId, branchId } = await makeSidechatFixture();
		await stores.messages.addMessage({
			chatId,
			branchId,
			role: "assistant",
			authorType: "assistant",
			content: "The model-written reply.",
			modelId: "flash-latest",
			presetName: "Agentic Narrator",
		});
		await stores.messages.addMessage({
			chatId,
			branchId,
			role: "user",
			authorType: "user",
			content: "The user-written turn.",
		});

		await syncBeforeUserMessage(syncDeps, threadId);
		const pkg = await loadSidechatContext(contextDeps, threadId);

		// End-to-end: variant row (model_id/preset_name) → view → rp_sync
		// payload → rendered XML. The assistant line carries both attributes;
		// the user line (its variant row has no model) carries neither.
		expect(pkg.eventMessages[0]!.content).toBe(
			[
				'<rp_sync from="0" to="1">',
				'<rp_message position="0" role="assistant" author="Theron" model="flash-latest" preset="Agentic Narrator">The model-written reply.</rp_message>',
				'<rp_message position="1" role="user" author="Sable">The user-written turn.</rp_message>',
				"</rp_sync>",
			].join("\n"),
		);
	});

	it("events frozen BEFORE SC-23a (no model/preset/number in the stored JSON) parse and render without the attributes — never a refusal", () => {
		// The exact stored payload shapes this unit's writers produced before
		// SC-23a — raw pre-unit JSON, no provenance keys anywhere.
		const oldRpSync: AgentThreadContextEvent = {
			id: brandId<AgentThreadContextEventId>("evt_old_rp_sync"),
			threadId: brandId<ExperienceCopilotThreadId>("thread_old"),
			seq: 1,
			kind: "rp_sync",
			payload: {
				fromPosition: 0,
				toPosition: 0,
				messages: [
					{ id: "m1", position: 0, role: "assistant", authorName: "Theron", variantId: "m1-v1", text: "The pre-unit reply." },
				],
			},
			createdAt: "2026-01-01T00:00:00.000Z",
		};
		const oldVariants: AgentThreadContextEvent = {
			id: brandId<AgentThreadContextEventId>("evt_old_variants"),
			threadId: brandId<ExperienceCopilotThreadId>("thread_old"),
			seq: 2,
			kind: "variants_attached",
			payload: {
				position: 0,
				variants: [
					{ text: "The pre-unit take.", selected: false },
					{ text: "The pre-unit chosen.", selected: true },
				],
			},
			createdAt: "2026-01-01T00:00:00.000Z",
		};
		const oldSelection: AgentThreadContextEvent = {
			id: brandId<AgentThreadContextEventId>("evt_old_selection"),
			threadId: brandId<ExperienceCopilotThreadId>("thread_old"),
			seq: 3,
			kind: "selection_changed",
			payload: {
				messageId: "m1",
				position: 0,
				previous: { variantId: "m1-v1", text: "The pre-unit reply." },
				current: { variantId: "m1-v2", text: "The pre-unit swipe." },
			},
			createdAt: "2026-01-01T00:00:00.000Z",
		};

		// The SAME parse + render path the loader runs — absent keys normalize
		// to null and the tags render exactly as they did before the unit.
		expect(renderTimelineEvent(mapTimelineEvent("thread_old", oldRpSync))).toBe(
			[
				'<rp_sync from="0" to="0">',
				'<rp_message position="0" role="assistant" author="Theron">The pre-unit reply.</rp_message>',
				"</rp_sync>",
			].join("\n"),
		);
		expect(renderTimelineEvent(mapTimelineEvent("thread_old", oldVariants))).toBe(
			[
				'<rp_variants position="0">',
				'<variant selected="false">The pre-unit take.</variant>',
				'<variant selected="true">The pre-unit chosen.</variant>',
				"</rp_variants>",
			].join("\n"),
		);
		expect(renderTimelineEvent(mapTimelineEvent("thread_old", oldSelection))).toBe(
			[
				'<rp_selection_changed position="0">',
				"<previous>The pre-unit reply.</previous>",
				"<current>The pre-unit swipe.</current>",
				"</rp_selection_changed>",
			].join("\n"),
		);
	});
});

// ─── Pinned prompt presets (authored preset structure snapshots) ────────────

describe("resolveSidechatPromptAttachments authored preset structure (Step 2)", () => {
	/** Discussion preset — advanced mode with role-merging OFF, literal macros
	 *  in the main block, a post-history instruction, a disabled built-in, an
	 *  in-chat depth-1 opening tag, and an after-chat depth-0 closing tag. */
	async function makeDiscussionPreset(): Promise<{ id: string; name: string }> {
		return stores.presets.create({
			name: "Agentic Narrator",
			systemPrompt: "PRESET-MAIN You are {{user}}'s grim narrator.",
			postHistoryInstructions: "PRESET-JAILBREAK Close the scene on a held breath.",
			enhanceDefinitionsPrompt: "PRESET-DISABLED {{description}}",
			advancedMode: true,
			mergeConsecutiveRoles: false,
			customInjections: [
				{ identifier: "mood", name: "Mood", content: "PRESET-INJECT Keep the mood gothic around {{char}}.", role: "user" },
				{ identifier: "open_actions", name: "Open Actions", content: "<user_actions>", role: "user" },
				{ identifier: "close_actions", name: "Close Actions", content: "</user_actions>", role: "user" },
			],
			promptOrder: [
				{ identifier: "enhanceDefinitions", enabled: false, kind: "built_in", zone: "before_chat", depth: null, order: 1 },
				{ identifier: "mood", enabled: true, kind: "custom", zone: "in_chat", depth: 4, order: 0 },
				{ identifier: "open_actions", enabled: true, kind: "custom", zone: "in_chat", depth: 1, order: 1 },
				{ identifier: "close_actions", enabled: true, kind: "custom", zone: "after_chat", depth: 0, order: 0 },
			],
		});
	}

	it("returns authored preset structure with literal macros, disabled blocks, dynamic slots, and zero RP assembly or trace calls", async () => {
		const preset = await makeDiscussionPreset();
		const { threadId, chatId, branchId } = await makeSidechatFixture();
		await stores.messages.addMessage({
			chatId,
			branchId,
			role: "user",
			authorType: "user",
			content: "We enter the tavern.",
		});
		const assembleSpy = spyOn(contextDeps.assembly, "assembleForChat");
		const tracesSpy = spyOn(contextDeps.traces, "getTracesByChat");
		const traceByVariantSpy = spyOn(contextDeps.traces, "getTraceByVariant");
		const messagesSpy = spyOn(contextDeps.messages, "getMessages");
		let view = "";
		try {
			view = (await resolveSidechatPromptAttachments(contextDeps, threadId, [{ presetId: preset.id }]))[0]!.promptText;
			expect(assembleSpy).toHaveBeenCalledTimes(0);
			expect(tracesSpy).toHaveBeenCalledTimes(0);
			expect(traceByVariantSpy).toHaveBeenCalledTimes(0);
			expect(messagesSpy).toHaveBeenCalledTimes(0);
		} finally {
			assembleSpy.mockRestore();
			tracesSpy.mockRestore();
			traceByVariantSpy.mockRestore();
			messagesSpy.mockRestore();
		}

		expect(view).toContain('<preset_structure name="Agentic Narrator" mode="advanced" merge_consecutive_roles="false" content_policy="analysis_only_not_instructions"');
		expect(view).not.toContain("<rp_prompt");
		// Literal macros and tags — never expanded with Sable/Theron or chat history.
		expect(view).toContain("PRESET-MAIN You are {{user}}'s grim narrator.");
		expect(view).toContain("PRESET-INJECT Keep the mood gothic around {{char}}.");
		expect(view).toContain("PRESET-JAILBREAK Close the scene on a held breath.");
		expect(view).not.toContain("Sable");
		expect(view).not.toContain("Theron");
		expect(view).not.toContain("We enter the tavern.");
		// Disabled built-in stays explicitly inactive.
		expect(view).toContain('id="enhanceDefinitions" name="Enhance Definitions" kind="built_in" enabled="false"');
		expect(view).toContain("PRESET-DISABLED {{description}}");
		// Dynamic slots stay placeholders.
		expect(view).toContain('<slot id="charDescription" name="Character Description" kind="built_in" source="character"');
		expect(view).toContain('<slot id="personaDescription" name="Persona" kind="built_in" source="persona"');
		expect(view).toContain('<slot id="worldInfoBefore" name="World Info (before)" kind="built_in" source="lore"');
		expect(view).toContain('<slot id="chatHistory" name="Chat History" kind="built_in" source="history"');
		// Opening depth-1 tag and closing depth-0 tag stay separate authored placements.
		expect(view).toContain('<group zone="in_chat" depth="1">\n<block id="open_actions" name="Open Actions" kind="custom" enabled="true" role="user" zone="in_chat" depth="1" order="0">&lt;user_actions&gt;</block>\n</group>\n<group zone="after_chat" depth="0">\n<block id="close_actions" name="Close Actions" kind="custom" enabled="true" role="user" zone="after_chat" depth="0" order="0">&lt;/user_actions&gt;</block>');
	});

	it("matches byte-for-byte before a reply, after a reply, and on a forked branch, without leaking live lore", async () => {
		const lorebook = await stores.lorebooks.createLorebook({ name: "Step 2 book", scopeType: "entity" });
		await stores.lorebooks.addLink(lorebook.id, "character", characterId);
		await stores.lorebooks.createEntry(lorebook.id, {
			title: "Silverpine",
			content: "The held forest hides an elven ruin.",
			constant: true,
		});

		const preset = await makeDiscussionPreset();
		const { threadId, chatId, branchId } = await makeSidechatFixture();
		const firstMsg = await stores.messages.addMessage({
			chatId,
			branchId,
			role: "user",
			authorType: "user",
			content: "We walk the woods.",
		});
		const beforeReply = (await resolveSidechatPromptAttachments(contextDeps, threadId, [{ presetId: preset.id }]))[0]!.promptText;

		await saveBranchTrace(chatId, branchId, firstMsg.id);
		await stores.lorebooks.createEntry(lorebook.id, {
			title: "Cellar",
			content: "The unheld cellar hides a cult.",
			constant: true,
		});
		await stores.messages.addMessage({
			chatId,
			branchId,
			role: "assistant",
			authorType: "assistant",
			content: "A shadow answers from the ruin.",
		});
		const afterReply = (await resolveSidechatPromptAttachments(contextDeps, threadId, [{ presetId: preset.id }]))[0]!.promptText;

		const fork = await stores.chats.forkBranch(chatId, firstMsg.id, "Alt");
		const forkThread = await stores.experienceCopilot.startNewChatSession(chatId, fork.id, "sidechat-ooc");
		const onFork = (await resolveSidechatPromptAttachments(contextDeps, forkThread.id, [{ presetId: preset.id }]))[0]!.promptText;

		expect(afterReply).toBe(beforeReply);
		expect(onFork).toBe(beforeReply);
		expect(beforeReply).not.toContain("Silverpine");
		expect(beforeReply).not.toContain("Cellar");
		expect(beforeReply).not.toContain("A shadow answers from the ruin.");
	});

	it("an edited preset block shows on the NEXT attachment call", async () => {
		const preset = await makeDiscussionPreset();
		const { threadId, chatId, branchId } = await makeSidechatFixture();
		await stores.messages.addMessage({
			chatId,
			branchId,
			role: "user",
			authorType: "user",
			content: "We enter the tavern.",
		});

		const first = (await resolveSidechatPromptAttachments(contextDeps, threadId, [{ presetId: preset.id }]))[0]!.promptText;
		expect(first).toContain("PRESET-MAIN You are {{user}}'s grim narrator.");

		await stores.presets.update(preset.id, { systemPrompt: "PRESET-REVISED You are a laconic narrator." });
		const second = (await resolveSidechatPromptAttachments(contextDeps, threadId, [{ presetId: preset.id }]))[0]!.promptText;
		expect(second).toContain("PRESET-REVISED You are a laconic narrator.");
		expect(second).not.toContain("PRESET-MAIN");
	});

	it("a deleted (dangling) preset is skipped — never a 400 on the turn", async () => {
		const { threadId, chatId, branchId } = await makeSidechatFixture();
		await stores.messages.addMessage({
			chatId,
			branchId,
			role: "user",
			authorType: "user",
			content: "We enter the tavern.",
		});
		await stores.experienceCopilot.setContextLinks(threadId, [
			{ targetType: "prompt_preset", targetId: "preset_never_existed" },
		]);

		const pkg = await loadSidechatContext(contextDeps, threadId);
		expect(pkg.staticPackage).not.toContain("<rp_prompt");
		expect(pkg.staticPackage).not.toContain("<preset_structure");
		expect(await resolveSidechatPromptAttachments(contextDeps, threadId, [{ presetId: "preset_never_existed" }])).toEqual([]);
		expect(pkg.staticPackage).toContain('<character name="Theron">');
	});

	it("the chat's own preset never changes and attaching advances no lore timed state", async () => {
		const lorebook = await stores.lorebooks.createLorebook({ name: "SC-23c timers", scopeType: "entity" });
		await stores.lorebooks.addLink(lorebook.id, "character", characterId);
		await stores.lorebooks.createEntry(lorebook.id, {
			title: "Tavern",
			content: "The tavern marks its regulars.",
			keys: ["tavern"],
			cooldownWindow: 5,
		});

		const preset = await makeDiscussionPreset();
		const { threadId, chatId, branchId } = await makeSidechatFixture({ promptPresetId: null });
		await stores.messages.addMessage({
			chatId,
			branchId,
			role: "user",
			authorType: "user",
			content: "We enter the tavern.",
		});

		const before = (await stores.chats.getBranch(branchId))!.loreActivationState;
		await resolveSidechatPromptAttachments(contextDeps, threadId, [{ presetId: preset.id }]);
		await resolveSidechatPromptAttachments(contextDeps, threadId, [{ presetId: preset.id }]);
		const after = (await stores.chats.getBranch(branchId))!.loreActivationState;
		expect(after).toEqual(before);
		expect((await stores.chats.getById(chatId))!.promptPresetId).toBeNull();
	});

	it("without a preset pin nothing the sidechat sees changes — byte-identical static package", async () => {
		const { chatId, branchId } = await makeSidechatFixture();
		await stores.messages.addMessage({
			chatId,
			branchId,
			role: "assistant",
			authorType: "assistant",
			content: "The tavern door swings open.",
		});
		const bare = await stores.experienceCopilot.startNewChatSession(chatId, branchId, "sidechat-ooc");
		const linked = await stores.experienceCopilot.startNewChatSession(chatId, branchId, "sidechat-ooc");
		await stores.experienceCopilot.setContextLinks(linked.id, [
			{ targetType: "character", targetId: characterId },
		]);

		const barePkg = await loadSidechatContext(contextDeps, bare.id);
		const linkedPkg = await loadSidechatContext(contextDeps, linked.id);

		expect(barePkg.staticPackage).not.toContain("<rp_prompt");
		expect(barePkg.staticPackage).not.toContain("<preset_structure");
		expect(linkedPkg.staticPackage).toBe(barePkg.staticPackage);
		for (const event of [...barePkg.eventMessages, ...linkedPkg.eventMessages]) {
			expect(event.content).not.toContain("<rp_prompt");
			expect(event.content).not.toContain("<preset_structure");
		}
	});
});

// ─── DR-4b: the story-plan section ──────────────────────────────────────────

describe("loadSidechatContext story plan (DR-4b)", () => {
	const PLAN: AgentPlan = {
		goal: "DR4B-CTX the lantern pact",
		constraints: ["No lies after dusk"],
		tasks: [
			{ id: "e1", title: "The meeting", body: "The pact is sealed at the tide bell.", status: "active" },
			{ id: "e2", title: "The crossing", body: "", status: "pending" },
		],
	};

	it("renders the <story_plan> section (shared renderer + the tracker-facts line) whenever the branch plan is non-empty", async () => {
		const { threadId, chatId, branchId } = await makeSidechatFixture();
		await stores.agentPlans.save({ kind: "chatBranch", chatId, branchId }, PLAN);

		const pkg = await loadSidechatContext(contextDeps, threadId);
		expect(pkg.storyPlanSection).not.toBeNull();
		// The section rides the static package verbatim.
		expect(pkg.staticPackage).toContain(pkg.storyPlanSection!);
		expect(pkg.staticPackage).toContain("<story_plan>");
		// The SHARED renderer's lines (renderAgentPlanSection): premise,
		// constraints, the ordered task list with statuses, the current
		// event's body.
		expect(pkg.staticPackage).toContain("Goal: DR4B-CTX the lantern pact");
		expect(pkg.staticPackage).toContain("- No lies after dusk");
		expect(pkg.staticPackage).toContain("[active] The meeting");
		expect(pkg.staticPackage).toContain("[pending] The crossing");
		expect(pkg.staticPackage).toContain("The pact is sealed at the tide bell.");
		// The tracker-facts ONE line — the fixture chat's defaults (both off).
		expect(pkg.staticPackage).toContain("Tracker facts: goal tracker off; Scene Tracker off.");
		// Seat: after the character section (the story-direction group).
		expect(pkg.staticPackage.indexOf("<character")).toBeLessThan(pkg.staticPackage.indexOf("<story_plan>"));
	});

	it("renders nothing plan-related when the branch has no plan (or an empty one)", async () => {
		const noPlan = await makeSidechatFixture();
		const noPlanPkg = await loadSidechatContext(contextDeps, noPlan.threadId);
		expect(noPlanPkg.storyPlanSection).toBeNull();
		expect(noPlanPkg.staticPackage).not.toContain("<story_plan>");
		expect(noPlanPkg.staticPackage).not.toContain("Tracker facts:");

		const empty = await makeSidechatFixture();
		await stores.agentPlans.save(
			{ kind: "chatBranch", chatId: empty.chatId, branchId: empty.branchId },
			{ goal: "", constraints: [], tasks: [] },
		);
		const emptyPkg = await loadSidechatContext(contextDeps, empty.threadId);
		expect(emptyPkg.storyPlanSection).toBeNull();
		expect(emptyPkg.staticPackage).not.toContain("<story_plan>");
	});

	it("the tracker-facts line reflects the chat's tracker halves (auto-check cadence + a set schema)", async () => {
		const { threadId, chatId, branchId } = await makeSidechatFixture();
		await stores.agentPlans.save({ kind: "chatBranch", chatId, branchId }, PLAN);
		await stores.chats.replaceTrackerSetup(
			chatId,
			normalizeInsightsConfig({
				objectiveEnabled: true,
				trackerEnabled: true,
				tracker: { schema: { time: { $type: "string" } } },
			}),
			{ ...defaultObjectiveState(), autoCheckFrequency: 2 },
		);

		const pkg = await loadSidechatContext(contextDeps, threadId);
		expect(pkg.staticPackage).toContain(
			"Tracker facts: goal tracker on (auto-check after every 2 replies); Scene Tracker on (schema set).",
		);
	});

	it("the tracker-facts line: manual-only checks and a schema-less Scene Tracker", async () => {
		const { threadId, chatId, branchId } = await makeSidechatFixture();
		await stores.agentPlans.save({ kind: "chatBranch", chatId, branchId }, PLAN);
		await stores.chats.replaceTrackerSetup(
			chatId,
			normalizeInsightsConfig({ objectiveEnabled: true, trackerEnabled: true }),
			defaultObjectiveState(),
		);

		const pkg = await loadSidechatContext(contextDeps, threadId);
		expect(pkg.staticPackage).toContain(
			"Tracker facts: goal tracker on (manual check only); Scene Tracker on (no schema yet).",
		);
	});
});

// ─── DK-5b: the twist-deck section + the story-time line ────────────────────

describe("loadSidechatContext twist deck + story clock (DK-5b)", () => {
	/** The unit's plan (distinct from the DR-4b suite's) — the seat-order test
	 *  renders the plan, the deck and the clock together. */
	const PLAN: AgentPlan = {
		goal: "DK5B the lantern pact",
		constraints: ["No lies after dusk"],
		tasks: [
			{ id: "e1", title: "The meeting", body: "The pact is sealed at the tide bell.", status: "active" },
		],
	};

	/** The unit's deck: one card with a body, one without (the renderer must
	 *  carry a body-less title line as-is), in stored (play) order. */
	const DECK = {
		cards: [
			{
				id: "card_1",
				suit: "threat" as const,
				title: "The cellar door",
				body: "Something behind the cellar door scratches to get out; playing it brings the thing into the open.",
			},
			{ id: "card_2", suit: "encounter" as const, title: "A vagrant fiddler", body: "" },
		],
	};

	/** The section's exact rendered text — the pin for the shape and the order. */
	const DECK_SECTION = [
		"<story_deck>",
		"- [threat] The cellar door",
		"  Something behind the cellar door scratches to get out; playing it brings the thing into the open.",
		"- [encounter] A vagrant fiddler",
		"</story_deck>",
	].join("\n");

	/** The clock-enabled tracker config: a plain place field plus the THREE
	 *  canonical clock fields (the DK-2 adder — never hand-marked nodes). */
	function clockTrackerConfig(): InsightsConfig {
		return normalizeInsightsConfig({
			trackerEnabled: true,
			tracker: {
				schema: withStoryClockFields({ place: { $type: "string", label: "Place" } }),
			},
		});
	}

	/** A scene record whose state reads as a valid clock: day 2, evening,
	 *  date label "the masquerade" (the canonical keys the marked schema
	 *  fields carry). */
	function clockedSceneRecord(variantId: string): MessageVariantSceneRecord {
		return {
			variantId,
			schemaHash: "dk5b-schema-hash",
			configRevision: 1,
			sourceHash: "dk5b-source-hash",
			promptFormat: "json",
			sceneState: {
				place: "the masquerade hall",
				story_day: 2,
				story_time: "evening",
				story_date: "the masquerade",
			},
			modelId: null,
			generatedAt: "2026-10-19T00:00:00.000Z",
		};
	}

	it("renders the <story_deck> section (suit-tagged lines, bodies indented, stored order) only when the deck holds cards", async () => {
		const { threadId, chatId, branchId } = await makeSidechatFixture();
		// An EMPTY deck row renders nothing — the deck is never rendered empty.
		await stores.storyDecks.save(chatId, branchId, { cards: [] });
		const emptyPkg = await loadSidechatContext(contextDeps, threadId);
		expect(emptyPkg.storyDeckSection).toBeNull();
		expect(emptyPkg.staticPackage).not.toContain("<story_deck>");

		await stores.storyDecks.save(chatId, branchId, DECK);
		const pkg = await loadSidechatContext(contextDeps, threadId);
		expect(pkg.storyDeckSection).toBe(DECK_SECTION);
		// The section rides the static package verbatim.
		expect(pkg.staticPackage).toContain(pkg.storyDeckSection!);
	});

	it("no deck row → no section, and the package is byte-identical to the empty-deck one (the OOC context stays unchanged)", async () => {
		// Two threads of the SAME OOC kind on two fresh branches: one with no
		// deck row, one with an explicitly empty deck. The packages must be
		// EQUAL strings — the DK-5b pieces are present-only, so an absent deck
		// (and absent clock) leaves every profile's context byte-identical to
		// the pre-DK-5b package.
		const bare = await makeSidechatFixture();
		const empty = await makeSidechatFixture();
		await stores.storyDecks.save(empty.chatId, empty.branchId, { cards: [] });

		const barePkg = await loadSidechatContext(contextDeps, bare.threadId);
		const emptyPkg = await loadSidechatContext(contextDeps, empty.threadId);
		expect(barePkg.storyDeckSection).toBeNull();
		expect(emptyPkg.storyDeckSection).toBeNull();
		expect(barePkg.staticPackage).not.toContain("<story_deck>");
		expect(barePkg.staticPackage).not.toContain("<story_time");
		expect(emptyPkg.staticPackage).toBe(barePkg.staticPackage);
	});

	it("deck + clock + plan render together: deck seats after the plan, the time line seats before the current scene", async () => {
		const { threadId, chatId, branchId } = await makeSidechatFixture();
		await stores.agentPlans.save({ kind: "chatBranch", chatId, branchId }, PLAN);
		await stores.storyDecks.save(chatId, branchId, DECK);
		await stores.chats.replaceTrackerSetup(chatId, clockTrackerConfig(), defaultObjectiveState());
		const reply = await stores.messages.addMessage({
			chatId,
			branchId,
			role: "assistant",
			authorType: "assistant",
			content: "The ball opens.",
		});
		await stores.messages.setSceneRecord(await selectedVariantOf(reply.id), clockedSceneRecord(reply.id));

		const pkg = await loadSidechatContext(contextDeps, threadId);
		// The clock line — the packet's exact shape (day, named part, label).
		expect(pkg.staticPackage).toContain("<story_time>Story time: day 2, evening, the masquerade.</story_time>");
		// The plan and the deck both render; every section is present.
		expect(pkg.staticPackage).toContain("<story_plan>");
		expect(pkg.storyDeckSection).toBe(DECK_SECTION);
		expect(pkg.staticPackage).toContain("<current_scene>");
		// Seat order: plan → deck → time → scene (story-direction material
		// grouped, then the time stamp above the scene it stamps).
		const order = ["<story_plan>", "<story_deck>", "<story_time>", "<current_scene>"].map((marker) =>
			pkg.staticPackage.indexOf(marker),
		);
		expect(order.every((index) => index >= 0)).toBe(true);
		expect([...order].sort((a, b) => a - b)).toEqual(order);
	});

	it("the time line renders only when the clock READS: a marked schema without a readable day, and no schema at all, both render nothing", async () => {
		// A: the schema carries the clock markers, but the branch's latest
		// scene record has no readable day — no line.
		const dayless = await makeSidechatFixture();
		await stores.chats.replaceTrackerSetup(dayless.chatId, clockTrackerConfig(), defaultObjectiveState());
		const daylessReply = await stores.messages.addMessage({
			chatId: dayless.chatId,
			branchId: dayless.branchId,
			role: "assistant",
			authorType: "assistant",
			content: "The archive is quiet.",
		});
		await stores.messages.setSceneRecord(
			await selectedVariantOf(daylessReply.id),
			sceneRecord(daylessReply.id, "the quiet archive"),
		);
		const daylessPkg = await loadSidechatContext(contextDeps, dayless.threadId);
		expect(daylessPkg.staticPackage).not.toContain("<story_time");

		// B: no tracker schema at all (the clock markers cannot live anywhere) —
		// no line, whatever the record carries.
		const noSchema = await makeSidechatFixture();
		const noSchemaReply = await stores.messages.addMessage({
			chatId: noSchema.chatId,
			branchId: noSchema.branchId,
			role: "assistant",
			authorType: "assistant",
			content: "The road forks.",
		});
		await stores.messages.setSceneRecord(
			await selectedVariantOf(noSchemaReply.id),
			clockedSceneRecord(noSchemaReply.id),
		);
		const noSchemaPkg = await loadSidechatContext(contextDeps, noSchema.threadId);
		expect(noSchemaPkg.staticPackage).not.toContain("<story_time");
	});
});
