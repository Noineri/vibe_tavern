import { describe, it, expect, beforeAll, beforeEach, afterAll, spyOn } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModel } from "ai";
import type { DirectorSwipeRunOutcome, RecordProposal, CopilotTodoItem } from "@vibe-tavern/api-contracts";
import { DIRECTOR_MESSAGE_TOOLS } from "@vibe-tavern/api-contracts";
import {
	createStoreContainer,
	deleteCopilotTurn,
	type ProviderProfile,
	type StoreContainer,
} from "@vibe-tavern/db";
import {
	brandId,
	defaultObjectiveState,
	normalizeInsightsConfig,
	trackerTemplateFromChat,
	type AgentPlan,
	type ChatBranchId,
	type ChatId,
	type ExperienceCopilotThreadId,
} from "@vibe-tavern/domain";
import { PromptAssemblyService } from "../src/domain/prompt/prompt-assembly-service.js";
import { setTokenCountFn } from "@vibe-tavern/prompt-pipeline";
import { StaticPromptResolver } from "../src/domain/prompt/prompt-resolver.js";
import { RegexHookService } from "../src/domain/regex/regex-hook-service.js";
import { CopilotProfileResolver } from "../src/domain/interactive/copilot/copilot-profile-resolver.js";
import { COPILOT_CONTEXT_BUDGET_TOKENS } from "../src/domain/interactive/copilot/copilot-limits.js";
import { getCopilotContextItems } from "../src/domain/agent/agent-context.js";
import { SIDECHAT_OOC_RECENCY_ANCHOR_TEXT, resolveBuiltinSidechatOocProfile } from "../src/domain/agent/kinds/sidechat-ooc-kind.js";
import { sidechatObjectiveProposalInputSchema } from "../src/domain/agent/kinds/sidechat/sidechat-objective-tools.js";
import { buildContextSearchStoreReads } from "../src/domain/context/context-search-store-reads.js";
import { SidechatOocCompactionService } from "../src/domain/sidechat/sidechat-compaction.js";
import {
	makeStreamTextDouble,
	type FakeStreamTextTurn,
	type StreamTextPart,
} from "./provider-boundary-test-builders.js";
import { makeProviderProfileRow } from "./copilot-test-builders.js";
import { strictTestDouble } from "./strict-test-double.js";
import type { GenerationResult, ProviderExecutionInput } from "../src/infrastructure/ai/provider-execution-types.js";
import {
	ATTACHED_VARIANT_NOT_IN_BRANCH_CODE,
	type AttachedVariantPair,
} from "../src/domain/sidechat/rp-branch-view.js";
import type { ProviderProfileService } from "../src/domain/providers/provider-profile-service.js";
import { isDomainError, type DomainError } from "../src/shared/errors.js";
import {
	streamSidechatTurn,
	type SidechatStreamDeps,
} from "../src/domain/sidechat/sidechat-stream.js";

/**
 * SC-4b — the sidechat-OOC turn through the REAL `streamSidechatTurn`
 * (generic loop + SC-2c sync + SC-3b package + SC-4b assembly), with the
 * provider boundary faked through the deps' injectable `streamText` (no
 * `mock.module`, no network — the same fake pattern script-agent-stream's
 * tests use) and everything below that boundary REAL: an in-memory store
 * container, the real PromptAssemblyService seam the RP reads go through,
 * and the real SC-0f profile chain (chat choice → kind default → the kind's
 * built-in seed, i.e. the `sidechat_ooc_base` asset). Pins the unit's
 * scenarios:
 *
 * 1. turn 1: the RP branch syncs BEFORE the user message row (the frozen
 *    rp_sync event lands at a LOWER seq), the assembled prompt carries the
 *    base prompt AND the package sections (character + the frozen timeline),
 *    and the reply persists like the other kinds' turns;
 * 2. turn 2 after an RP advance: the sync adds ONLY the delta (the second
 *    rp_sync event's payload carries exactly the one new RP message), and
 *    the turn-1 OOC exchange rides the history;
 * 3. an `@`-pinned lorebook's content reaches the prompt through the shared
 *    pinned-context seam (rendered block + the kind's recency anchor right
 *    after it);
 * 4. SC-4d (variant A): the system message carries the STATIC package only —
 *    no `<rp_sync>` and no OOC lines inside it; the frozen events ride the
 *    message flow as their own user-role messages;
 * 5. exactly-once: an OOC message's text occurs exactly ONCE in the assembled
 *    prompt (count, not contains) — the old timeline-in-system copy is gone;
 * 6. placement: a turn-2 RP delta rides AFTER turn 1's reply and BEFORE turn
 *    2's user message; the pinned block + anchor sit immediately before the
 *    turn's own user message.
 */

// ─── Fakes (the provider boundary only) ──────────────────────────────────────

const REPLY_TEXT = "OOC-REPLY-MARKER";

type CapturedMessage = { role: string; content: unknown };

/** The fake `streamText` records the model-facing messages it was called with. */
let capturedMessages: CapturedMessage[] = [];
/** SC-10: the fake also records the tool set the loop served (the search
 *  pair's wiring — served-ness and execute results — is asserted through
 *  the REAL buildTools seam, no re-implementation). The execute signature
 *  keeps the SDK's second parameter (SC-11's propose_objective reads the
 *  toolCallId from it) typed minimally as what the tests pass. */
let capturedTools: Record<string, { execute: (args: unknown, options?: { toolCallId: string }) => Promise<unknown> }> = {};
let fakeReply = REPLY_TEXT;
/** SC-23e: scripted stream parts for split-turn turns (tool-call +
 *  tool-result chunks); null → the default single text-delta fake reply. */
let fakeParts: StreamTextPart[] | null = null;
/** SC-23e: the stopWhen list the loop handed the SDK (the wait-tool stop
 *  conditions' wiring is asserted through it). */
let capturedStopWhen: unknown[] = [];

/** The fake turn's parts as a lazy async iterable (the timing the erased
 *  `stream: gen()` fake had); finish/usage ride the builder's defaults. */
function makeFakeStreamTextResult(parts: StreamTextPart[]): FakeStreamTextTurn {
	async function* gen(): AsyncGenerator<StreamTextPart, void, unknown> {
		for (const p of parts) yield p;
	}
	return { parts: gen() };
}

function makeProviderProfile(): ProviderProfile {
	// Complete stored row via the standing builder; the erased literal carried
	// the INVALID transport spelling "chatCompletions" (runtime never read it —
	// resolveModel is stubbed) and omitted the stored record's other columns.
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

// ─── Real-container harness ──────────────────────────────────────────────────

let stores: StoreContainer;
let deps: SidechatStreamDeps;
let characterId: string;

beforeAll(async () => {
	const dataRoot = await mkdtemp(join(tmpdir(), "vt-sidechat-stream-"));
	stores = await createStoreContainer(join(dataRoot, "test.db"), dataRoot);
	const persona = await stores.personas.create({
		name: "Sable",
		description: "A wandering cartographer.",
		pronouns: "she/her",
		defaultForNewChats: true,
	});
	expect(persona.name).toBe("Sable");
	const character = await stores.characters.create({
		name: "Theron",
		description: "A brooding ranger.",
	});
	characterId = character.id;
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
			// DR-4b: the branch-plan read for the <story_plan> section.
			agentPlans: stores.agentPlans,
			// DK-5b: the branch-deck read for the <story_deck> section.
			storyDecks: stores.storyDecks,
			presets: stores.presets,
			assembly,
		},
		// SC-17: the variant-attach freeze — the production wiring's same
		// stores/assembly over the real container.
		attach: {
			chats: stores.chats,
			messages: stores.messages,
			assembly,
			experienceCopilot: stores.experienceCopilot,
		},
		getProviderProfile: async () => profile,
		getEffectiveProviderProfile: async () => profile,
		resolveModel: () => ({}) as LanguageModel,
		// The REAL SC-0f chain — no settings rows exist, so every turn resolves
		// the kind's built-in seed (the `sidechat_ooc_base` asset).
		resolveProfileForChat: (thread) =>
			profileResolver.resolveForChat(thread.chatId, thread.agentKind),
		// The adapter's sidechat pinned-context wiring verbatim: the shared
		// CX-2 loader over the real stores, skill arm inert (SC-5's library).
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
		// The typed streamText double (provider-boundary seam): the fake carries
		// the FullStream members the loop reads (.stream, finishReason, usage),
		// completed by the builder's inert defaults.
		streamText: makeStreamTextDouble((opts) => {
			capturedMessages = opts.messages ?? [];
			capturedTools = opts.tools ?? {};
			capturedStopWhen = opts.stopWhen ?? [];
			return makeFakeStreamTextResult(fakeParts ?? [{ type: "text-delta", text: fakeReply }]);
		}, "SidechatStreamDeps.streamText (sidechat-ooc-stream)"),
		// SC-10: the ONE extracted store-reads mapping over the real stores, no
		// Co-Author skill catalog — the sidechat's production wiring.
		searchStoreReads: buildContextSearchStoreReads(stores),
		// SC-12: the shared plan store's READ seam — read_plan over the thread
		// row's own branch plan (the production wiring, real store).
		agentPlans: stores.agentPlans,
		// AP-9: the regenerate row-deletion seam — the adapter's production
		// wiring verbatim (the AP-8 store sibling over the real db, the ONE
		// deletion path).
		deleteTurn: (threadId, messageId, includeUserMessage) =>
			deleteCopilotTurn({ db: stores.db }, threadId, messageId, includeUserMessage),
	};
});

beforeEach(() => {
	capturedMessages = [];
	capturedTools = {};
	fakeReply = REPLY_TEXT;
	fakeParts = null;
	capturedStopWhen = [];
});

/** A chat + its active branch + a chat-owned sidechat thread on it, optionally
 *  seeded with one RP assistant message (the SC-2a view's input). */
async function makeSidechatThread(rpSeed?: string): Promise<{
	threadId: ExperienceCopilotThreadId;
	chatId: ChatId;
	branchId: ChatBranchId;
}> {
	const chat = await stores.chats.createChat({
		characterId,
		title: "SC-4b stream fixture",
	});
	const branchId = chat.activeBranchId;
	if (rpSeed !== undefined) {
		await stores.messages.addMessage({
			chatId: brandId<ChatId>(chat.id),
			branchId: brandId<ChatBranchId>(branchId),
			role: "assistant",
			authorType: "assistant",
			content: rpSeed,
		});
	}
	const thread = await stores.experienceCopilot.startNewChatSession(chat.id, branchId, "sidechat-ooc");
	return {
		threadId: thread.id,
		chatId: brandId<ChatId>(chat.id),
		branchId: brandId<ChatBranchId>(branchId),
	};
}

async function drainTurn(
	threadId: string,
	content: string,
	depsOverride?: SidechatStreamDeps,
	attachedVariants?: readonly AttachedVariantPair[],
	promptAttachments?: { presetId: string }[],
): Promise<Array<{ event: string; data: string }>> {
	const chunks: Array<{ event: string; data: string }> = [];
	for await (const chunk of streamSidechatTurn(
		{
			threadId,
			content,
			providerProfileId: "prov_1",
			...(attachedVariants !== undefined ? { attachedVariants: [...attachedVariants] } : {}),
			...(promptAttachments !== undefined ? { promptAttachments } : {}),
		},
		depsOverride ?? deps,
	)) {
		chunks.push(chunk);
	}
	return chunks;
}

/** Every model-facing message flattened to one string for marker assertions. */
function promptText(): string {
	return capturedMessages
		.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
		.join("\n");
}

/** Count literal occurrences — the exactly-once pins (count, not contains). */
function occurrences(haystack: string, needle: string): number {
	return haystack.split(needle).length - 1;
}

/** The assembled prompt's system message text (it rides first, role "system"). */
function systemMessageText(): string {
	const first = capturedMessages[0]!;
	if (first.role !== "system") throw new Error("fixture: expected the system message to ride first");
	return String(first.content);
}

/** The index of the first captured message whose text contains the needle. */
function messageIndexContaining(needle: string): number {
	const index = capturedMessages.findIndex((message) =>
		typeof message.content === "string"
			? message.content.includes(needle)
			: JSON.stringify(message.content).includes(needle),
	);
	if (index < 0) throw new Error(`fixture: no captured message contains ${JSON.stringify(needle)}`);
	return index;
}

// ─── SC-9: meter-segment helpers ────────────────────────────────────────────

/** The finish event's metrics payload (the shape this suite pins — the
 *  segments field is SC-9's producer side; the wire schema is SC-0j's). */
interface FinishMetrics {
	systemTokens: number;
	digestTokens: number;
	historyTokens: number;
	attachedTokens: number;
	totalTokens: number;
	source: string;
	segments?: Array<{ key: string; tokens: number }>;
}

function finishMetrics(chunks: Array<{ event: string; data: string }>): FinishMetrics {
	const data = JSON.parse(
		chunks.find((chunk) => chunk.event === "finish")!.data,
	) as { metrics: FinishMetrics };
	return data.metrics;
}

function segmentMap(metrics: FinishMetrics): Record<string, number> {
	const map: Record<string, number> = {};
	for (const segment of metrics.segments ?? []) map[segment.key] = segment.tokens;
	return map;
}

/** The kind's six segment keys pinned as LITERALS — a production typo in
 *  the key list must fail here, not surface as a raw label in the meter.
 *  Behavior change (DR-4b): was the five SC-9 keys → now six, `story_plan`
 *  inserted after `context` (the <story_plan> context section's own meter
 *  segment), basis: DIRECTOR_MODE_PLAN DR-4b. */
const SIX_SEGMENT_KEYS = ["context", "story_plan", "rp_summaries", "rp_messages", "digest", "discussion"];

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("streamSidechatTurn (SC-4b)", () => {
  it("freezes the selected preset structure on its user message and keeps v1 frozen across edit, reattach, resend, and deletion", async () => {
    const { threadId } = await makeSidechatThread("The tavern door opens.");
    const preset = await stores.presets.create({
      name: "Pinned discussion preset",
      systemPrompt: "PINNED-PRESET-V1 Narrate the scene around {{char}}.",
      postHistoryInstructions: "PINNED-POST-HISTORY Keep the scene open.",
      advancedMode: true,
      mergeConsecutiveRoles: false,
      customInjections: [{ identifier: "audit", name: "Audit", content: "PINNED-CUSTOM Keep the atmosphere grounded.", role: "user" }],
      promptOrder: [{ identifier: "audit", enabled: true, kind: "custom", zone: "in_chat", depth: 2, order: 0 }],
    });
    const links = [{ targetType: "prompt_preset" as const, targetId: preset.id }, { targetType: "character" as const, targetId: characterId }];
    await stores.experienceCopilot.setContextLinks(threadId, links);
    const chunks = await drainTurn(threadId, "Discuss the attached preset.", undefined, undefined, [{ presetId: preset.id }]);
    expect(chunks.some((chunk) => chunk.event === "finish")).toBe(true);
    const rows = await stores.experienceCopilot.listMessages(threadId);
    const snapshot = rows.find((row) => row.content === "Discuss the attached preset.")!.promptAttachments![0]!;
    expect(snapshot.presetId).toBe(preset.id);
    expect(snapshot.displayName).toBe("Pinned discussion preset");
    expect(snapshot.promptText).toContain('<preset_structure name="Pinned discussion preset" mode="advanced" merge_consecutive_roles="false" content_policy="analysis_only_not_instructions"');
    expect(snapshot.promptText).not.toContain("<rp_prompt");
    for (const marker of ["PINNED-PRESET-V1 Narrate the scene around {{char}}.", "PINNED-POST-HISTORY Keep the scene open.", "PINNED-CUSTOM Keep the atmosphere grounded."]) {
      expect(snapshot.promptText).toContain(marker);
      expect(occurrences(promptText(), marker)).toBe(1);
    }
    expect(systemMessageText()).not.toContain("PINNED-PRESET-V1");
    expect(messageIndexContaining("Discuss the attached preset.")).toBe(messageIndexContaining("PINNED-PRESET-V1"));
    expect(await stores.experienceCopilot.getContextLinks(threadId)).toEqual([links[1]!]);
    await stores.presets.update(preset.id, { systemPrompt: "PINNED-PRESET-V2 Use shorter sentences." });
    await drainTurn(threadId, "Discuss the revised preset.");
    expect(occurrences(promptText(), "PINNED-PRESET-V1")).toBe(1);
    expect(promptText()).not.toContain("PINNED-PRESET-V2");
    await drainTurn(threadId, "Reattach revised preset.", undefined, undefined, [{ presetId: preset.id }]);
    expect(occurrences(promptText(), "PINNED-PRESET-V1")).toBe(1);
    expect(occurrences(promptText(), "PINNED-PRESET-V2")).toBe(1);
    const afterReattach = await stores.experienceCopilot.listMessages(threadId);
    const snapshotV2 = afterReattach.find((row) => row.content === "Reattach revised preset.")!.promptAttachments![0]!;
    expect(snapshotV2.promptText).toContain("PINNED-PRESET-V2 Use shorter sentences.");
    await stores.presets.delete(preset.id);
    await stores.experienceCopilot.setContextLinks(threadId, []);
    await drainTurn(threadId, "The preset was removed.");
    expect(occurrences(promptText(), "PINNED-PRESET-V1")).toBe(1);
    expect(occurrences(promptText(), "PINNED-PRESET-V2")).toBe(1);
    expect(promptText()).toContain(snapshot.promptText);
    expect(promptText()).toContain(snapshotV2.promptText);
    expect((await stores.experienceCopilot.listMessages(threadId))[0]!.promptAttachments).toEqual([snapshot]);
  });

  it("sends identical attachment portions before a reply, after a reply, and on a forked branch with zero attachment-driven assembly or trace calls", async () => {
    const { threadId, chatId, branchId } = await makeSidechatThread("Opening line.");
    const preset = await stores.presets.create({
      name: "Invariant preset",
      systemPrompt: "INV-MAIN for {{user}} and {{char}}",
      advancedMode: true,
      mergeConsecutiveRoles: true,
      customInjections: [
        { identifier: "open_tag", name: "Open", content: "<user_actions>", role: "user" },
        { identifier: "close_tag", name: "Close", content: "</user_actions>", role: "user" },
      ],
      promptOrder: [
        { identifier: "open_tag", enabled: true, kind: "custom", zone: "in_chat", depth: 1, order: 0 },
        { identifier: "close_tag", enabled: true, kind: "custom", zone: "after_chat", depth: 0, order: 0 },
      ],
    });
    const assemblySpy = spyOn(deps.context.assembly, "assembleForChat");
    const tracesSpy = spyOn(deps.context.traces, "getTracesByChat");
    const traceByVariantSpy = spyOn(deps.context.traces, "getTraceByVariant");
    try {
      await drainTurn(threadId, "Baseline no attachment");
      const baseAssemble = assemblySpy.mock.calls.length;
      const baseTraces = tracesSpy.mock.calls.length;
      const baseByVariant = traceByVariantSpy.mock.calls.length;

      assemblySpy.mockClear();
      tracesSpy.mockClear();
      traceByVariantSpy.mockClear();

      await drainTurn(threadId, "Before reply", undefined, undefined, [{ presetId: preset.id }]);
      expect(assemblySpy.mock.calls.length).toBe(baseAssemble);
      expect(tracesSpy.mock.calls.length).toBe(baseTraces);
      expect(traceByVariantSpy.mock.calls.length).toBe(baseByVariant);
      const beforeSnapshot = (await stores.experienceCopilot.listMessages(threadId))
        .find((row) => row.content === "Before reply")!.promptAttachments![0]!.promptText;

      const replyMsg = await stores.messages.addMessage({
        chatId,
        branchId,
        role: "assistant",
        authorType: "assistant",
        content: "Later RP assistant reply.",
      });
      await drainTurn(threadId, "After reply", undefined, undefined, [{ presetId: preset.id }]);
      const afterSnapshot = (await stores.experienceCopilot.listMessages(threadId))
        .find((row) => row.content === "After reply")!.promptAttachments![0]!.promptText;

      const fork = await stores.chats.forkBranch(chatId, replyMsg.id, "alt");
      const forkThread = await stores.experienceCopilot.startNewChatSession(chatId, fork.id, "sidechat-ooc");
      await drainTurn(forkThread.id, "On fork", undefined, undefined, [{ presetId: preset.id }]);
      const forkSnapshot = (await stores.experienceCopilot.listMessages(forkThread.id))
        .find((row) => row.content === "On fork")!.promptAttachments![0]!.promptText;

      expect(afterSnapshot).toBe(beforeSnapshot);
      expect(forkSnapshot).toBe(beforeSnapshot);
      expect(beforeSnapshot).toContain('<group zone="in_chat" depth="1">\n<block id="open_tag" name="Open" kind="custom" enabled="true" role="user" zone="in_chat" depth="1" order="0">&lt;user_actions&gt;</block>\n</group>\n<group zone="after_chat" depth="0">\n<block id="close_tag" name="Close" kind="custom" enabled="true" role="user" zone="after_chat" depth="0" order="0">&lt;/user_actions&gt;</block>');
      expect(beforeSnapshot).not.toContain("Later RP assistant reply.");
    } finally {
      assemblySpy.mockRestore();
      tracesSpy.mockRestore();
      traceByVariantSpy.mockRestore();
    }
  });

  it("seats copied and branch-specific snapshots only in their own branch history", async () => {
    const { threadId, chatId, branchId } = await makeSidechatThread();
    const opening = await stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Opening" });
    const shared = await stores.presets.create({ name: "Shared", systemPrompt: "SHARED-BRANCH-SNAPSHOT" });
    const own = await stores.presets.create({ name: "Original", systemPrompt: "ORIGINAL-BRANCH-SNAPSHOT" });
    const forkOnly = await stores.presets.create({ name: "Fork", systemPrompt: "FORK-BRANCH-SNAPSHOT" });
    await drainTurn(threadId, "Shared message", undefined, undefined, [{ presetId: shared.id }]);
    const fork = await stores.chats.forkBranch(chatId, opening.id, "fork");
    const copied = await stores.experienceCopilot.forkChatThreadToBranch(threadId, fork.id, {
      eventPayload: (_kind, payloadJson) => ({ payloadJson }),
      frontierJson: (json) => json,
      trailingEvent: { kind: "branch_forked", payload: { at: 0 } },
    });
    expect(copied).not.toBeNull();
    await drainTurn(threadId, "Original message", undefined, undefined, [{ presetId: own.id }]);
    await drainTurn(copied!.id, "Fork message", undefined, undefined, [{ presetId: forkOnly.id }]);
    expect(occurrences(promptText(), "SHARED-BRANCH-SNAPSHOT")).toBe(1);
    expect(occurrences(promptText(), "FORK-BRANCH-SNAPSHOT")).toBe(1);
    expect(promptText()).not.toContain("ORIGINAL-BRANCH-SNAPSHOT");
    expect(messageIndexContaining("Shared message")).toBe(messageIndexContaining("SHARED-BRANCH-SNAPSHOT"));
    expect(messageIndexContaining("Fork message")).toBe(messageIndexContaining("FORK-BRANCH-SNAPSHOT"));
    await drainTurn(threadId, "Original again");
    expect(occurrences(promptText(), "SHARED-BRANCH-SNAPSHOT")).toBe(1);
    expect(occurrences(promptText(), "ORIGINAL-BRANCH-SNAPSHOT")).toBe(1);
    expect(promptText()).not.toContain("FORK-BRANCH-SNAPSHOT");
    expect(messageIndexContaining("Original message")).toBe(messageIndexContaining("ORIGINAL-BRANCH-SNAPSHOT"));
  });

  it("isolates prompt snapshots between sessions of the same chat and branch", async () => {
    const { threadId, chatId, branchId } = await makeSidechatThread();
    const first = await stores.presets.create({ name: "First session", systemPrompt: "FIRST-SESSION-SNAPSHOT" });
    const second = await stores.presets.create({ name: "Second session", systemPrompt: "SECOND-SESSION-SNAPSHOT" });
    await drainTurn(threadId, "First session message", undefined, undefined, [{ presetId: first.id }]);
    const other = await stores.experienceCopilot.startNewChatSession(chatId, branchId, "sidechat-ooc");
    await drainTurn(other.id, "Second session message", undefined, undefined, [{ presetId: second.id }]);
    expect(occurrences(promptText(), "SECOND-SESSION-SNAPSHOT")).toBe(1);
    expect(promptText()).not.toContain("FIRST-SESSION-SNAPSHOT");
    await drainTurn(threadId, "Return to first session");
    expect(occurrences(promptText(), "FIRST-SESSION-SNAPSHOT")).toBe(1);
    expect(promptText()).not.toContain("SECOND-SESSION-SNAPSHOT");
  });

  it("attaches authored preset structure even when RP assembly returns empty final payload messages", async () => {
    const { threadId } = await makeSidechatThread();
    const preset = await stores.presets.create({ name: "Empty render", systemPrompt: "EMPTY-RENDER-MARKER" });
    await stores.experienceCopilot.setContextLinks(threadId, [{ targetType: "prompt_preset", targetId: preset.id }]);
    const assembly = deps.context.assembly;
    const original = assembly.assembleForChat.bind(assembly);
    const spy = spyOn(assembly, "assembleForChat").mockImplementation(async (input) => {
      const result = await original(input);
      return { ...result, prompt: { ...result.prompt, finalPayload: { ...result.prompt.finalPayload, messages: [] } } };
    });
    try {
      await drainTurn(threadId, "Empty selected", undefined, undefined, [{ presetId: preset.id }]);
    } finally {
      spy.mockRestore();
    }
    const row = (await stores.experienceCopilot.listMessages(threadId))[0]!;
    expect(row.promptAttachments).toHaveLength(1);
    expect(row.promptAttachments![0]!.promptText).toContain("EMPTY-RENDER-MARKER");
    expect(promptText()).toContain("EMPTY-RENDER-MARKER");
    expect(await stores.experienceCopilot.getContextLinks(threadId)).toEqual([]);
  });

  it("consumes dangling selections and a stale PATCH leaves an inert pending link", async () => {
    const { threadId } = await makeSidechatThread();
    const preset = await stores.presets.create({ name: "Resurrected", systemPrompt: "RESURRECTED-MARKER" });
    const link = { targetType: "prompt_preset" as const, targetId: preset.id };
    const dangling = { targetType: "prompt_preset" as const, targetId: "preset_deleted" };
    await stores.experienceCopilot.setContextLinks(threadId, [link, dangling]);
    await drainTurn(threadId, "Consume selections", undefined, undefined, [{ presetId: preset.id }, { presetId: dangling.targetId }]);
    expect(await stores.experienceCopilot.getContextLinks(threadId)).toEqual([]);
    const first = (await stores.experienceCopilot.listMessages(threadId))[0]!;
    expect(first.promptAttachments).toHaveLength(1);
    await stores.experienceCopilot.setContextLinks(threadId, [link]);
    await drainTurn(threadId, "Pending alone is inert");
    expect(occurrences(promptText(), "RESURRECTED-MARKER")).toBe(1);
    expect(messageIndexContaining("RESURRECTED-MARKER")).toBe(messageIndexContaining("Consume selections"));
    expect(await stores.experienceCopilot.getContextLinks(threadId)).toEqual([link]);
    await drainTurn(threadId, "Send it again", undefined, undefined, [{ presetId: preset.id }]);
    expect(occurrences(promptText(), "RESURRECTED-MARKER")).toBe(2);
    expect(messageIndexContaining("Send it again")).toBeGreaterThan(messageIndexContaining("Consume selections"));
    expect(await stores.experienceCopilot.getContextLinks(threadId)).toEqual([]);
  });

	it("a turn syncs the RP branch before the user message, assembles base prompt + package, and persists the reply", async () => {
		const { threadId } = await makeSidechatThread("The tavern door swings open.");

		const chunks = await drainTurn(threadId, "What drives Theron right now?");
		const events = chunks.map((chunk) => chunk.event);

		expect(events).toContain("text-delta");
		expect(events).toContain("finish");
		// The finish metrics carry the shared owner-fixed copilot budget — no
		// sidechat-specific number anywhere.
		const finishData = JSON.parse(
			chunks.find((chunk) => chunk.event === "finish")!.data,
		) as { metrics: { budgetTokens: number; source: string } };
		expect(finishData.metrics.budgetTokens).toBe(COPILOT_CONTEXT_BUDGET_TOKENS);

		// Assembled prompt: the profile's base prompt AND the SC-3b static
		// package sections (character among them) — both in the SYSTEM message.
		const prompt = promptText();
		expect(prompt).toContain("You are the sidechat assistant.");
		expect(prompt).toContain('<character name="Theron">');
		expect(prompt).toContain("<rp_sync");
		expect(prompt).toContain("The tavern door swings open.");
		// SC-4d (variant A): the system message carries the STATIC package only —
		// no timeline section, so no rendered event inside it (the base prompt's
		// own grammar MENTIONS `<rp_sync>` in prose; the rendered form always
		// opens with `from=`, so that is the needle); the frozen rp_sync rides
		// the message flow as its own USER-role message, placed before the
		// turn's own user message (the timeline lags one message behind by
		// construction — the sync runs first).
		const systemMessage = systemMessageText();
		expect(systemMessage).toContain("You are the sidechat assistant.");
		expect(systemMessage).toContain('<character name="Theron">');
		expect(systemMessage).not.toContain('<rp_sync from=');
		const syncMessageIdx = messageIndexContaining('<rp_sync from=');
		expect(capturedMessages[syncMessageIdx]!.role).toBe("user");
		// Exactly-once: the OOC text reaches the model ONCE — the turn's own
		// user message (was: twice — the system timeline's `User:` line + the
		// history row).
		expect(occurrences(prompt, "What drives Theron right now?")).toBe(1);

		// Sync order: the frozen rp_sync event sits BELOW the user message's
		// seq on the merged timeline (syncBeforeUserMessage ran before the
		// generic loop persisted the input).
		const timeline = await stores.experienceCopilot.listTimeline(threadId);
		const syncIdx = timeline.findIndex(
			(entry) => entry.rowType === "event" && entry.kind === "rp_sync",
		);
		expect(syncIdx).toBeGreaterThanOrEqual(0);
		const userRows = timeline
			.map((entry, index) => ({ entry, index }))
			.filter(({ entry }) => entry.rowType === "message" && entry.role === "user");
		expect(userRows).toHaveLength(1);
		const syncEntry = timeline[syncIdx]!;
		if (syncEntry.rowType !== "event") throw new Error("fixture: expected the rp_sync event row");
		const userEntry = userRows[0]!.entry;
		if (userEntry.rowType !== "message") throw new Error("fixture: expected the user message row");
		expect(syncEntry.seq).not.toBeNull();
		expect(userEntry.seq).not.toBeNull();
		expect(syncEntry.seq!).toBeLessThan(userEntry.seq!);

		// The reply persists like the other kinds' turns: an assistant row with
		// the streamed text, after the user row.
		const messages = await stores.experienceCopilot.listMessages(threadId);
		expect(messages.filter((m) => m.role === "user")).toHaveLength(1);
		const assistantRows = messages.filter((m) => m.role === "assistant");
		expect(assistantRows).toHaveLength(1);
		expect(assistantRows[0]!.content).toBe(REPLY_TEXT);
		expect(assistantRows[0]!.seq).not.toBeNull();
		expect(assistantRows[0]!.seq!).toBeGreaterThan(userEntry.seq!);
	});

	it("a second turn after an RP advance adds only the delta event", async () => {
		const { threadId, chatId, branchId } = await makeSidechatThread("The tavern door swings open.");
		await drainTurn(threadId, "First OOC turn");

		// The RP advances by exactly one message between the sidechat turns.
		await stores.messages.addMessage({
			chatId,
			branchId,
			role: "assistant",
			authorType: "assistant",
			content: "The bard strikes up a nervous tune.",
		});

		const events = (await drainTurn(threadId, "And now?")).map((chunk) => chunk.event);
		expect(events).toContain("finish");

		// Only the delta: exactly one more rp_sync event, whose payload carries
		// exactly the one new RP message (the turn-1 OOC rows are thread
		// messages, never RP-chat rows — they cannot re-sync).
		const timeline = await stores.experienceCopilot.listTimeline(threadId);
		const syncEvents = timeline.filter(
			(entry) => entry.rowType === "event" && entry.kind === "rp_sync",
		);
		expect(syncEvents).toHaveLength(2);
		const secondPayload = syncEvents[1]!.payload as { messages: Array<{ text: string }> };
		expect(secondPayload.messages).toHaveLength(1);
		expect(secondPayload.messages[0]!.text).toBe("The bard strikes up a nervous tune.");

		// Turn 2's prompt: the static package re-renders (still no events inside
		// it), and the turn-1 OOC exchange rides the flow EXACTLY ONCE each
		// (was: every OOC text also re-rendered inside the system timeline).
		const prompt = promptText();
		expect(prompt).toContain('<character name="Theron">');
		expect(prompt).toContain("The bard strikes up a nervous tune.");
		expect(occurrences(prompt, "First OOC turn")).toBe(1);
		expect(occurrences(prompt, REPLY_TEXT)).toBe(1);
		expect(systemMessageText()).not.toContain('<rp_sync from=');
		// SC-4d placement: the turn-2 RP delta rides as its own user message
		// AFTER turn 1's reply and BEFORE turn 2's user message.
		const turn1ReplyIdx = messageIndexContaining(REPLY_TEXT);
		const deltaIdx = messageIndexContaining("The bard strikes up a nervous tune.");
		const turn2UserIdx = messageIndexContaining("And now?");
		expect(deltaIdx).toBeGreaterThan(turn1ReplyIdx);
		expect(deltaIdx).toBeLessThan(turn2UserIdx);
		expect(capturedMessages[deltaIdx]!.role).toBe("user");
	});

	it("an @-pinned lorebook reaches the prompt through the pinned-context seam", async () => {
		const book = await stores.lorebooks.createLorebook({
			name: "SC-4b pin book",
			scopeType: "entity",
		});
		await stores.lorebooks.createEntry(book.id, {
			title: "Moonbridge",
			content: "MOONBRIDGE-PIN-MARKER The moonbridge opens only at dusk.",
		});
		const { threadId } = await makeSidechatThread("The tavern door swings open.");
		await stores.experienceCopilot.setContextLinks(threadId, [
			{ targetType: "lorebook", targetId: book.id },
		]);

		const events = (await drainTurn(threadId, "Where does that bridge lead?")).map(
			(chunk) => chunk.event,
		);
		expect(events).toContain("finish");

		const prompt = promptText();
		expect(prompt).toContain("# Pinned context (read-only reference — do NOT edit)");
		expect(prompt).toContain("## [Lorebook] Moonbridge");
		expect(prompt).toContain("MOONBRIDGE-PIN-MARKER");
		// The kind's recency anchor sits right after the pinned block, so the
		// attached RP material is never read as instructions.
		const blockIdx = prompt.indexOf("# Pinned context");
		const anchorIdx = prompt.indexOf(SIDECHAT_OOC_RECENCY_ANCHOR_TEXT);
		expect(blockIdx).toBeGreaterThanOrEqual(0);
		expect(anchorIdx).toBeGreaterThan(blockIdx);
		// SC-4d: in the MESSAGE ARRAY the pinned block + anchor sit IMMEDIATELY
		// before the turn's own user message — the frozen event messages joined
		// the flow EARLIER (by placement), and the pinned block stays
		// last-before-the-turn.
		const turnUser = capturedMessages[capturedMessages.length - 1]!;
		expect(turnUser.role).toBe("user");
		expect(String(turnUser.content)).toBe("Where does that bridge lead?");
		const anchorMessage = capturedMessages[capturedMessages.length - 2]!;
		expect(String(anchorMessage.content)).toBe(SIDECHAT_OOC_RECENCY_ANCHOR_TEXT);
		const pinnedMessage = capturedMessages[capturedMessages.length - 3]!;
		expect(String(pinnedMessage.content)).toContain("# Pinned context");
	});
});

// ─── SC-8c: the turn after a compaction ─────────────────────────────────

/** The sidechat compaction service over the REAL store with the provider
 *  boundary faked (injectable executor — no `mock.module`, no network). */
function makeCompactionService(
	// The REAL executor seam the production service injects
	// (`(input: ProviderExecutionInput) => Promise<GenerationResult>`).
	execute: (input: ProviderExecutionInput) => Promise<GenerationResult>,
): SidechatOocCompactionService {
	const profile = makeProviderProfile();
	const getFixtureProfile = async () => profile;
	const providerProfiles = strictTestDouble<ProviderProfileService>(
		{
			getProviderProfile: getFixtureProfile,
			getProviderModelSettings: async () => null,
			// SO-36 admission members: this fixture's profile is a plain API-key
			// row, where the activity admission is a no-op — the same row on the
			// activity member.
			getProviderProfileForActivity: getFixtureProfile,
			admitProfileActivity: async (profile) => profile,
		},
		"makeCompactionService: providerProfiles (sidechat-ooc-stream)",
	);
	return new SidechatOocCompactionService(
		stores.experienceCopilot,
		providerProfiles,
		execute,
		stores.db,
	);
}

describe("streamSidechatTurn after a compaction (SC-8c)", () => {
	// A deterministic counter (1 char = 1 token) for the auto-rule wiring
	// assertions; restored after the block (the suite shares one process —
	// the sidechat-rp-summary overflow suite's pattern).
	beforeAll(() => {
		setTokenCountFn((text) => text.length);
	});
	afterAll(() => {
		setTokenCountFn(() => 0);
	});

	/** The shared fixture: five turns (ten OOC rows) each preceded by an RP
	 *  advance, so five rp_sync events interleave the OOC rows on the merged
	 *  timeline; then a manual compaction folds the first pair (the shell's
	 *  keep-window keeps 8). */
	async function makeCompactedThread(): Promise<{
		threadId: ExperienceCopilotThreadId;
		chatId: ChatId;
		branchId: ChatBranchId;
	}> {
		const { threadId, chatId, branchId } = await makeSidechatThread("RP-SEED-OPENING");
		await drainTurn(threadId, "OOC-Q1 first question");
		for (let turn = 2; turn <= 5; turn++) {
			await stores.messages.addMessage({
				chatId,
				branchId,
				role: "assistant",
				authorType: "assistant",
				content: `RP-ADVANCE-${turn} the story moves on.`,
			});
			await drainTurn(threadId, `OOC-Q${turn} discussion continues`);
		}
		const service = makeCompactionService(async () => ({
			text: "DIGEST-BODY-MARKER what was discussed",
			// The compaction path reads only .text; the trace rides its typed
			// empty shape (the erased `{}` stub was never assignable).
			providerResponse: { mode: "nonstream", steps: [] },
		}));
		await service.compact({ threadId });
		return { threadId, chatId, branchId };
	}

	it("folds the snapshot with its message and leaves no orphan in the provider window", async () => {
		const { threadId } = await makeSidechatThread();
		const preset = await stores.presets.create({ name: "Compacted preset", systemPrompt: "COMPACTED-PROMPT-SNAPSHOT" });
		await drainTurn(threadId, "Question with snapshot", undefined, undefined, [{ presetId: preset.id }]);
		for (let turn = 2; turn <= 5; turn++) await drainTurn(threadId, `Question ${turn}`);
		let summarizerInput = "";
		const service = makeCompactionService(async (input) => {
			summarizerInput = JSON.stringify(input);
			return { text: "COMPACTION-DIGEST", providerResponse: { mode: "nonstream", steps: [] } };
		});
		await service.compact({ threadId });
		expect(summarizerInput).toContain("Question with snapshot");
		expect(summarizerInput).toContain("COMPACTED-PROMPT-SNAPSHOT");
		await drainTurn(threadId, "After compaction");
		expect(promptText()).toContain("COMPACTION-DIGEST");
		expect(promptText()).not.toContain("Question with snapshot");
		expect(promptText()).not.toContain("COMPACTED-PROMPT-SNAPSHOT");
	});

	it("a turn after compaction assembles without the guard firing (was: the SC-4d count-check throw)", async () => {
		const { threadId, chatId, branchId } = await makeCompactedThread();
		// The digest split is exactly the state the SC-4d guard refused (the
		// loop's history carries 8 rows, the timeline 11): the digest-aware
		// flow must assemble it — a FINISH event, never a throw.
		await stores.messages.addMessage({
			chatId,
			branchId,
			role: "assistant",
			authorType: "assistant",
			content: "RP-ADVANCE-6 the story moves on.",
		});
		const events = (await drainTurn(threadId, "OOC-Q6 after the digest")).map((chunk) => chunk.event);
		expect(events).toContain("finish");
		expect(events).not.toContain("error");
		// The covered rows left the model window; the digest stands in for
		// them exactly once.
		const prompt = promptText();
		expect(occurrences(prompt, "OOC-Q1 first question")).toBe(0);
		expect(occurrences(prompt, "DIGEST-BODY-MARKER")).toBe(1);
	});

	it("after compaction the assembly is static context → RP layer → digest → verbatim tail", async () => {
		const { threadId, chatId, branchId } = await makeCompactedThread();
		await stores.messages.addMessage({
			chatId,
			branchId,
			role: "assistant",
			authorType: "assistant",
			content: "RP-ADVANCE-6 the story moves on.",
		});
		await drainTurn(threadId, "OOC-Q6 after the digest");

		// [0] system: the STATIC package — the digest does NOT ride it.
		const systemMessage = systemMessageText();
		expect(systemMessage).toContain('<character name="Theron">');
		expect(systemMessage).not.toContain("# Compacted context (digest)");
		// [1..2] the pre-boundary RP layer: the first two sync events (their
		// position predates the keep boundary) as user-role messages.
		expect(capturedMessages[1]!.role).toBe("user");
		expect(String(capturedMessages[1]!.content)).toContain('<rp_sync from=');
		expect(String(capturedMessages[1]!.content)).toContain("RP-SEED-OPENING");
		expect(String(capturedMessages[2]!.content)).toContain("RP-ADVANCE-2");
		// [3] the digest: its own user-role message, the shell's digest-section
		// rendering, seated AFTER the pre-boundary RP layer.
		expect(capturedMessages[3]!.role).toBe("user");
		expect(String(capturedMessages[3]!.content)).toContain("# Compacted context (digest)");
		expect(String(capturedMessages[3]!.content)).toContain("DIGEST-BODY-MARKER");
		// [4] the verbatim tail begins at the first KEPT OOC row (turn 2's
		// question); the post-boundary sync events interleave inside the tail.
		expect(capturedMessages[4]!.role).toBe("user");
		expect(String(capturedMessages[4]!.content)).toBe("OOC-Q2 discussion continues");
		const idxAdvance3 = messageIndexContaining("RP-ADVANCE-3");
		const idxQ3 = messageIndexContaining("OOC-Q3 discussion continues");
		const idxQ2 = messageIndexContaining("OOC-Q2 discussion continues");
		expect(idxAdvance3).toBeGreaterThan(idxQ2);
		expect(idxAdvance3).toBeLessThan(idxQ3);
		// The turn's own user message rides LAST, after the turn-6 sync event.
		const idxAdvance6 = messageIndexContaining("RP-ADVANCE-6");
		const idxQ6 = messageIndexContaining("OOC-Q6 after the digest");
		expect(idxAdvance6).toBeLessThan(idxQ6);
		expect(idxQ6).toBe(capturedMessages.length - 1);
	});

	it("the post-compaction turn's meter segments split digest, RP layer and tail (SC-9)", async () => {
		const { threadId, chatId, branchId } = await makeCompactedThread();
		await stores.messages.addMessage({
			chatId,
			branchId,
			role: "assistant",
			authorType: "assistant",
			content: "RP-ADVANCE-6 the story moves on.",
		});
		const chunks = await drainTurn(threadId, "OOC-Q6 after the digest");

		const metrics = finishMetrics(chunks);
		expect((metrics.segments ?? []).map((s) => s.key)).toEqual(SIX_SEGMENT_KEYS);
		expect(metrics.source).toBe("estimate");
		const seg = segmentMap(metrics);
		// The digest segment is the SAME number the shell accounts as
		// digestTokens — SC-8c's pressure discussion (digest + OOC rows) and
		// the meter's digest + discussion split draw one line, not two.
		expect(seg["digest"]!).toBe(metrics.digestTokens);
		expect(seg["digest"]!).toBeGreaterThan(0);
		// The pre-boundary sync events lead + the post-boundary ones interleave —
		// all rp_messages (this fixture carries no summaries).
		expect(seg["rp_messages"]!).toBeGreaterThan(0);
		expect(seg["rp_summaries"]!).toBe(0);
		// The kept OOC rows + the turn's own message → discussion; the static
		// system message (+ nothing pinned) → context.
		expect(seg["discussion"]!).toBeGreaterThan(0);
		expect(seg["context"]!).toBe(metrics.systemTokens + metrics.attachedTokens);
		expect(seg["context"]!).toBeGreaterThan(0);
		// The invariant: the six reconstruct the metered total exactly, the
		// three history classes the history segment.
		expect((metrics.segments ?? []).reduce((acc, s) => acc + s.tokens, 0)).toBe(metrics.totalTokens);
		expect(seg["rp_summaries"]! + seg["rp_messages"]! + seg["discussion"]!).toBe(metrics.historyTokens);
	});

	it("wires the loop's auto hook to the sidechat rule with the assembly's pressure", async () => {
		const { threadId } = await makeSidechatThread("RP-SEED-AUTO");
		let executed = 0;
		const service = makeCompactionService(async () => {
			executed += 1;
			return { text: "should not run", providerResponse: { mode: "nonstream", steps: [] } };
		});
		const fired: Array<{ threadId: string; discussionTokens: number; roomTokens: number; completedProfileId?: string }> = [];
		service.autoCompactAfterSidechatTurn = async (firedThreadId, pressure, completedTurn) => {
			fired.push({
				threadId: firedThreadId,
				discussionTokens: pressure.discussionTokens,
				roomTokens: pressure.roomTokens,
				completedProfileId: completedTurn?.providerProfileId,
			});
		};
		const events = (await drainTurn(threadId, "auto wiring turn", { ...deps, compaction: service })).map(
			(chunk) => chunk.event,
		);
		expect(events).toContain("finish");
		// The loop fired the kind's hook exactly once, with the thread id and
		// this turn's pressure; the tiny fixture discussion sits far below
		// 80 % of its room, so the gate itself does NOT run the compaction
		// (the fired numbers are the wiring's proof, not a gate fixture).
		expect(fired).toHaveLength(1);
		expect(fired[0]!.threadId).toBe(threadId);
		expect(fired[0]!.completedProfileId).toBeTruthy();
		expect(fired[0]!.discussionTokens).toBeGreaterThan(0);
		// The room is the budget minus the static context (base prompt +
		// package, both non-empty here) minus the RP layer (the seed's sync
		// event) — strictly below the raw budget.
		expect(fired[0]!.roomTokens).toBeLessThan(COPILOT_CONTEXT_BUDGET_TOKENS);
		expect(fired[0]!.roomTokens).toBeGreaterThan(0);
		expect(executed).toBe(0);
	});
});

// ─── SC-9: the kind's five meter segments ─────────────────────────────

describe("streamSidechatTurn meter segments (SC-9)", () => {
	// A deterministic counter (1 char = 1 token) so the segment values are
	// real measurements, not the unset-tokenizer zeros; restored after the
	// block (the suite shares one process — the SC-8c block's pattern).
	beforeAll(() => {
		setTokenCountFn((text) => text.length);
	});
	afterAll(() => {
		setTokenCountFn(() => 0);
	});

	it("carries the five segments with the right contents, summing to the total", async () => {
		// Two RP messages (positions 0 and 1) + a summary covering only T1
		// (position 0): the frozen batch splits into an <rp_summary> row
		// (rp_summaries) and a surviving position-1 run (rp_messages); the OOC
		// turn rides the discussion.
		const { threadId, chatId, branchId } = await makeSidechatThread("RP-SEED-ONE the tavern opens.");
		await stores.messages.addMessage({
			chatId,
			branchId,
			role: "assistant",
			authorType: "assistant",
			content: "RP-SEED-TWO the keeper greets you.",
		});
		await stores.chatSummaries.create({
			chatId,
			branchId,
			label: "SC-9 chapter",
			summarizedFrom: 1,
			summarizedTo: 1,
			includeInContext: true,
			excludeSummarized: true,
			content: "SC9-SUMMARY the opening exchange compressed.",
		});

		const chunks = await drainTurn(threadId, "meter segments turn");
		const metrics = finishMetrics(chunks);

		// The rendered rows the segments measure are actually in the prompt.
		const prompt = promptText();
		expect(prompt).toContain("<rp_summary");
		expect(prompt).toContain("SC9-SUMMARY");
		expect(prompt).toContain("RP-SEED-TWO");

		// Six keys, exactly, in the kind's settled order (DR-4b: story_plan after context).
		expect((metrics.segments ?? []).map((s) => s.key)).toEqual(SIX_SEGMENT_KEYS);
		// The fixture's fake streamText reports no usage → the total is the
		// assembler's estimate — the frame where the sum invariant is exact
		// (a provider-sourced total is the honest exception, CM-4's rule).
		expect(metrics.source).toBe("estimate");

		const seg = segmentMap(metrics);
		// context = everything constant: the system message (base prompt +
		// static package — card, persona, …) plus the attached block (nothing
		// pinned here, so attached is 0).
		expect(seg["context"]!).toBe(metrics.systemTokens + metrics.attachedTokens);
		expect(seg["context"]!).toBeGreaterThan(0);
		expect(seg["rp_summaries"]!).toBeGreaterThan(0);
		expect(seg["rp_messages"]!).toBeGreaterThan(0);
		expect(seg["digest"]!).toBe(0);
		expect(seg["discussion"]!).toBeGreaterThan(0);

		// The invariant: the six reconstruct the metered total exactly, and
		// the three history classes partition the history segment.
		expect((metrics.segments ?? []).reduce((acc, s) => acc + s.tokens, 0)).toBe(metrics.totalTokens);
		expect(seg["rp_summaries"]! + seg["rp_messages"]! + seg["discussion"]!).toBe(metrics.historyTokens);

		// The persisted metrics keep the segments verbatim (loop → store).
		const persisted = await stores.experienceCopilot.getById(threadId);
		expect(persisted?.contextMetrics?.segments).toEqual(metrics.segments);
	});

	it("an empty-RP turn segments to context + discussion only", async () => {
		const { threadId } = await makeSidechatThread();

		const chunks = await drainTurn(threadId, "no rp yet turn");
		const metrics = finishMetrics(chunks);

		expect((metrics.segments ?? []).map((s) => s.key)).toEqual(SIX_SEGMENT_KEYS);
		const seg = segmentMap(metrics);
		// No frozen events, no summaries, no digest — only the constant system
		// message and the turn's own OOC row.
		expect(seg["rp_summaries"]!).toBe(0);
		expect(seg["rp_messages"]!).toBe(0);
		expect(seg["digest"]!).toBe(0);
		expect(seg["context"]!).toBe(metrics.systemTokens + metrics.attachedTokens);
		expect(seg["context"]!).toBeGreaterThan(0);
		// The discussion carries the whole history segment (the discussion
		// takes the remainder — with both RP classes empty it IS the whole).
		expect(seg["discussion"]!).toBe(metrics.historyTokens);
		expect(seg["discussion"]!).toBeGreaterThan(0);
		expect((metrics.segments ?? []).reduce((acc, s) => acc + s.tokens, 0)).toBe(metrics.totalTokens);
	});
});

// ─── SC-10: the kind's search tools ─────────────────────────────────

/** One search_context result row (the fields the assertions read). */
interface SearchRow {
	type: string;
	id: string;
	title: string;
	meta: Record<string, string | null>;
}

/** Execute the served search_context (the fake's captured tool set) — the
 *  REAL buildTools wiring, session, mapping and branch view included. */
async function searchTools(query: string): Promise<SearchRow[]> {
	const tool = capturedTools["search_context"];
	if (tool === undefined) throw new Error("fixture: search_context was not served");
	const out = (await tool.execute({ query })) as { results: SearchRow[] };
	return out.results;
}

async function readTool(type: string, id: string): Promise<{ title: string; content: string }> {
	const tool = capturedTools["read_context_item"];
	if (tool === undefined) throw new Error("fixture: read_context_item was not served");
	return (await tool.execute({ type, id })) as { title: string; content: string };
}

describe("record proposal identity at the generic stream boundary", () => {
	it("emits and persists distinct stable review IDs while preserving reused provider IDs and signatures", async () => {
		const { threadId } = await makeSidechatThread();
		const outputs: RecordProposal[] = ["first", "second"].map((description) => ({
			kind: "record", id: "call_0", recordType: "objective", op: "create",
			payload: { description }, status: "pending",
		}));
		fakeParts = outputs.flatMap((output, index): StreamTextPart[] => [
			{
				type: "tool-call", toolCallId: "call_0", toolName: "propose_objective", input: output.payload,
				providerMetadata: { google: { thoughtSignature: `signature-${index}` } },
			},
			{ type: "tool-result", toolCallId: "call_0", toolName: "propose_objective", input: output.payload, output },
		]);
		const events = await drainTurn(threadId, "Propose both objectives.");
		expect(events.map((event) => event.event)).toContain("finish");
		const emitted = events.filter((event) => event.event === "tool-result").map((event) =>
			JSON.parse(event.data) as { toolCallId: string; output: RecordProposal });
		expect(emitted).toHaveLength(2);
		expect(emitted.map((event) => event.toolCallId)).toEqual(["call_0", "call_0"]);
		const ids = emitted.map((event) => event.output.id);
		expect(new Set(ids).size).toBe(2);
		for (const id of ids) { expect(id.length).toBeGreaterThan(0); expect(id).not.toBe("call_0"); }
		for (const [index, event] of emitted.entries()) expect(event.output).toEqual({ ...outputs[index]!, id: ids[index] });
		expect(outputs.map((output) => output.id)).toEqual(["call_0", "call_0"]);
		const rows = await stores.experienceCopilot.listMessages(threadId);
		const results = rows.filter((row) => row.role === "tool");
		expect(results.map((row) => row.toolCallId)).toEqual(["call_0", "call_0"]);
		expect(results.map((row) => (JSON.parse(row.content) as { output: RecordProposal }).output)).toEqual(emitted.map((event) => event.output));
		const calls = rows.filter((row) => row.toolCallsJson !== null).flatMap((row) => JSON.parse(row.toolCallsJson!) as Array<{ toolCallId: string; providerOptions: unknown }>);
		expect(calls.map((call) => call.toolCallId)).toEqual(["call_0", "call_0"]);
		expect(calls.map((call) => call.providerOptions)).toEqual([0, 1].map((index) => ({ google: { thoughtSignature: `signature-${index}` } })));

		// A later provider turn consumes the SAME persisted review IDs. The
		// conversational tool pairing still carries its native call_0 IDs.
		fakeParts = null;
		await drainTurn(threadId, "Continue without another proposal.");
		const history = JSON.stringify(capturedMessages);
		for (const id of ids) expect(history).toContain(id);
		expect(history).toContain('"toolCallId":"call_0"');
		expect(history).toContain("signature-0");
		expect(history).toContain("signature-1");
		expect((await stores.experienceCopilot.listMessages(threadId)).filter((row) => row.role === "tool").map((row) => row.content)).toEqual(results.map((row) => row.content));
	});

	it("does not rewrite ordinary tool output or ask/permission marker identity", async () => {
		const { threadId } = await makeSidechatThread();
		const outputs = [{ id: "call_0", content: "An ordinary read." }, { status: "awaiting_answer", question: "Which one?" }, { status: "awaiting_permission", position: 1 }];
		fakeParts = outputs.map((output, index) => ({ type: "tool-result", toolCallId: `call_${index}`, toolName: "read_context_item", input: {}, output }));
		const events = await drainTurn(threadId, "Read only.");
		const emitted = events.filter((event) => event.event === "tool-result").map((event) => JSON.parse(event.data) as { output: unknown });
		expect(emitted.map((event) => event.output)).toEqual(outputs);
		const rows = (await stores.experienceCopilot.listMessages(threadId)).filter((row) => row.role === "tool");
		expect(rows.map((row) => (JSON.parse(row.content) as { output: unknown }).output)).toEqual(outputs);
		expect(rows.map((row) => row.toolCallId)).toEqual(["call_0", "call_1", "call_2"]);
	});
});

describe("streamSidechatTurn search tools (SC-10)", () => {
	it("serves the pair on the seed's toggles; a stored {{user}} comes back RESOLVED with neighbours and the current-text mark", async () => {
		const { threadId, chatId, branchId } = await makeSidechatThread(
			"Well met, {{user}}! The lantern room glows.",
		);
		await stores.messages.addMessage({
			chatId,
			branchId,
			role: "user",
			authorType: "user",
			content: "I fold the map by the window.",
		});
		await stores.messages.addMessage({
			chatId,
			branchId,
			role: "assistant",
			authorType: "assistant",
			content: "Theron nods and banks the fire.",
		});

		const events = (await drainTurn(threadId, "Find that lantern scene")).map((c) => c.event);
		expect(events).toContain("finish");
		// SC-10's toggles are ON in the kind's default set and the builtin seed,
		// SC-11 flipped propose_objective, SC-12 flipped todo + read_plan, and
		// SC-23e flipped read_message_prompt — all six toggleable tools are
		// served alongside the universal, ungated skill reader.
		expect(Object.keys(capturedTools).sort()).toEqual([
			"propose_objective",
			"read_context_item",
			"read_message_prompt",
			"read_plan",
			"read_skill_file",
			"search_context",
			"todo",
		]);

		const results = await searchTools("lantern");
		const hit = results.find((r) => r.type === "rp-message");
		expect(hit).toBeDefined();
		expect(hit!.title).toBe("RP message #1");
		expect(hit!.meta.role).toBe("assistant");
		expect(hit!.meta.author).toBe("Theron");
		expect(hit!.meta.position).toBe("0");

		// The read returns the CURRENT text (the sync's SC-2a view): the stored
		// raw `{{user}}` macro arrives RESOLVED — never the raw form — plus the
		// immediate neighbours in story order, marked as current, not frozen.
		const item = await readTool("rp-message", hit!.id);
		expect(item.title).toBe("RP message #1");
		expect(item.content).toContain("Well met, Sable!");
		expect(item.content).not.toContain("{{user}}");
		expect(item.content).toContain("Current text as the RP model sees it now");
		expect(item.content).toContain("not a frozen event copy");
		expect(item.content).toContain("## After — RP message #2 (user — Sable)");
		expect(item.content).toContain("I fold the map by the window.");
		expect(item.content).not.toContain("Theron nods and banks the fire.");
	});

	it("a summary-covered RP message is still found — the view keeps what the window dropped", async () => {
		const { threadId, chatId, branchId } = await makeSidechatThread(
			"COVERED-OPENING the pact is sealed at midnight.",
		);
		await stores.messages.addMessage({
			chatId,
			branchId,
			role: "assistant",
			authorType: "assistant",
			content: "The witness speaks.",
		});
		await stores.chatSummaries.create({
			chatId,
			branchId,
			label: "SC-10 covered chapter",
			summarizedFrom: 1,
			summarizedTo: 1,
			includeInContext: true,
			excludeSummarized: true,
			content: "SC10-SUMMARY the pact scene compressed.",
		});

		const events = (await drainTurn(threadId, "What happened at midnight?")).map((c) => c.event);
		expect(events).toContain("finish");
		// The covered message left the MODEL WINDOW (the summary stands in for
		// it — SC-6's read-time coverage over the frozen timeline)...
		const prompt = promptText();
		expect(prompt).not.toContain("COVERED-OPENING");
		expect(prompt).toContain("SC10-SUMMARY");
		// ...but the search still finds it: the whole-branch view (SC-2a, since
		// SC-6) keeps summary-covered messages — exactly the old material this
		// search exists to find.
		const results = await searchTools("midnight");
		const hit = results.find((r) => r.type === "rp-message");
		expect(hit).toBeDefined();
		const item = await readTool("rp-message", hit!.id);
		expect(item.content).toContain("COVERED-OPENING the pact is sealed at midnight.");
	});

	it("with the toggles off only the ungated skill reader is served", async () => {
		const { threadId } = await makeSidechatThread("Toggle-off scene.");
		// An explicit profile with EVERY toggle off (the wire schema's `{}`) —
		// the resolved profile is what buildTools gates on, never the kind's
		// declarative defaults alone.
		const allOff = { ...(await resolveBuiltinSidechatOocProfile()), toolSet: {} };
		const events = (
			await drainTurn(threadId, "no tools turn", {
				...deps,
				resolveProfileForChat: async () => allOff,
			})
		).map((c) => c.event);
		expect(events).toContain("finish");
		expect(Object.keys(capturedTools)).toEqual(["read_skill_file"]);
		// The standalone stream fallback uses the real bundled sidechat root,
		// not another agent's library, even without adapter-injected services.
		expect(promptText()).toContain("# Available skills (read on demand)");
		expect(await capturedTools["read_skill_file"]!.execute({ path: "continuity-check/SKILL.md" })).toMatchObject({
			path: "continuity-check/SKILL.md",
			content: expect.stringContaining("name: continuity-check"),
		});
		// SC-12 extension: the checklist + branch-plan-read pair is gated by
		// the SAME per-key filter — with the toggles off neither is served
		// (named, beside the set-wide `{}` pin above).
		expect(capturedTools["todo"]).toBeUndefined();
		expect(capturedTools["read_plan"]).toBeUndefined();
	});

	it("other branches never match — the session indexes the thread's branch only", async () => {
		const own = await makeSidechatThread("OWN-BRANCH the harbour bell rings.");
		// A SECOND chat+branch (its own sidechat thread) carries a distinctive
		// keyword; the first thread's turn must not see it in its index.
		const other = await makeSidechatThread("OTHER-BRANCH the moonpool shatters quietly.");
		await drainTurn(other.threadId, "other branch turn");

		const events = (await drainTurn(own.threadId, "own branch turn")).map((c) => c.event);
		expect(events).toContain("finish");
		const results = await searchTools("moonpool");
		expect(results.filter((r) => r.type === "rp-message")).toEqual([]);
		// And the own branch's text IS there (the empty result is isolation, not
		// a broken index).
		const ownHits = await searchTools("harbour");
		expect(ownHits.some((r) => r.type === "rp-message")).toBe(true);
	});
});

// ─── SC-11: the objective-proposal tool ────────────────────────────────

describe("streamSidechatTurn objective proposal tool (SC-11)", () => {
	it("serves propose_objective on the seed's toggles; execute returns the pending record proposal keyed by the tool call", async () => {
		const { threadId } = await makeSidechatThread("The bridge is out.");
		await drainTurn(threadId, "What should we track next?");
		// SC-11's toggle is ON in the kind's default set and the builtin seed —
		// the tool rides the same buildTools seam beside the search pair.
		const tool = capturedTools["propose_objective"];
		expect(tool).toBeDefined();

		// The persisted-output contract: a pending objective CREATE proposal
		// whose id IS the tool call id (the apply/reject route's key), payload
		// the tool input verbatim (reason omitted when the model omitted it).
		const proposal = (await tool!.execute(
			{ description: "Find another way across the ravine", reason: "The map shows a ford" },
			{ toolCallId: "tc_sc11_1" },
		)) as RecordProposal;
		expect(proposal).toEqual({
			kind: "record",
			id: "tc_sc11_1",
			recordType: "objective",
			op: "create",
			payload: { description: "Find another way across the ravine", reason: "The map shows a ford" },
			status: "pending",
		});
		const bare = (await tool!.execute(
			{ description: "Rest at the waystation" },
			{ toolCallId: "tc_sc11_2" },
		)) as RecordProposal;
		expect(bare.payload).toEqual({ description: "Rest at the waystation" });
	});

	it("the input schema rejects an empty description (the loop's validation contract)", async () => {
		expect(sidechatObjectiveProposalInputSchema.safeParse({ description: "" }).success).toBe(false);
		expect(sidechatObjectiveProposalInputSchema.safeParse({ description: " " }).success).toBe(false);
		expect(sidechatObjectiveProposalInputSchema.safeParse({ description: "Scout the ford" }).success).toBe(true);
		expect(
			sidechatObjectiveProposalInputSchema.safeParse({ description: "Scout the ford", reason: "Low water" }).success,
		).toBe(true);
	});

	it("a profile with only the objective toggle off serves the search pair but no propose_objective", async () => {
		const { threadId } = await makeSidechatThread("Toggle-off objective scene.");
		// The SC-10 pair stays on; SC-11's key is absent (tool sets store only
		// enabled keys — an absent key IS off). buildTools gates per key on the
		// resolved profile, so the search pair still serves.
		const searchOnly = {
			...(await resolveBuiltinSidechatOocProfile()),
			toolSet: { search_context: true, read_context_item: true },
		};
		await drainTurn(threadId, "toggle check turn", {
			...deps,
			resolveProfileForChat: async () => searchOnly,
		});
		expect(Object.keys(capturedTools).sort()).toEqual(["read_context_item", "read_skill_file", "search_context"]);
	});
});

// ─── SC-12: the checklist + branch-plan read ──────────────────────

/** A minimal valid branch plan (the domain's normalizeAgentPlan shape). */
const branchPlan = (goal: string): AgentPlan => ({
	goal,
	constraints: [],
	tasks: [{ id: "t1", title: "First step", body: "Do it.", status: "pending" }],
});

describe("streamSidechatTurn checklist + branch-plan read (SC-12)", () => {
	it("serves todo and read_plan on the seed's toggles and NEVER a plan-write tool", async () => {
		const { threadId } = await makeSidechatThread("The checklist scene.");
		await drainTurn(threadId, "What is on the plan?");
		// The unit's pair is served on the default seed's toggles...
		expect(capturedTools["todo"]).toBeDefined();
		expect(capturedTools["read_plan"]).toBeDefined();
		// ...and the shared plan tools' WRITE arm ("plan" — the non-readOnly
		// factory entry) is absent: readOnly builds no plan-write tool, so no
		// branch-plan write can ever reach the sidechat model.
		expect(capturedTools["plan"]).toBeUndefined();
	});

	it("read_plan returns THE THREAD'S OWN branch plan — a foreign branch's plan is not returned", async () => {
		const own = await makeSidechatThread("OWN-BRANCH the mill wheel turns.");
		const foreign = await makeSidechatThread("FOREIGN-BRANCH the ferry waits.");
		await stores.agentPlans.save(
			{ kind: "chatBranch", chatId: own.chatId, branchId: own.branchId },
			branchPlan("OWN-GOAL settle the millwright's debt"),
		);
		await stores.agentPlans.save(
			{ kind: "chatBranch", chatId: foreign.chatId, branchId: foreign.branchId },
			branchPlan("FOREIGN-GOAL cross the estuary"),
		);

		// Each thread's own turn (the REAL buildTools seam): the owner is the
		// THREAD ROW's chat + branch, so each read returns its own branch's
		// plan — never the other's.
		await drainTurn(own.threadId, "Read our plan");
		const ownResult = (await capturedTools["read_plan"]!.execute({})) as AgentPlan;
		expect(ownResult.goal).toBe("OWN-GOAL settle the millwright's debt");

		await drainTurn(foreign.threadId, "Read our plan");
		const foreignResult = (await capturedTools["read_plan"]!.execute({})) as AgentPlan;
		expect(foreignResult.goal).toBe("FOREIGN-GOAL cross the estuary");
	});

	it("a todo call persists the full rewritten list through updateTodo and returns the shared envelope", async () => {
		const { threadId } = await makeSidechatThread("The checklist scene.");
		await drainTurn(threadId, "Track the session steps");
		const todo = capturedTools["todo"];
		if (todo === undefined) throw new Error("fixture: todo was not served");

		const items: CopilotTodoItem[] = [
			{ title: "Outline the tavern scene", status: "active" },
			{ title: "List open threads", status: "pending" },
			{ title: "Draft the recap", status: "completed" },
		];
		const result = (await todo.execute({ items })) as {
			ok: boolean;
			items: CopilotTodoItem[];
			activeTitle?: string;
			remaining?: number;
		};
		// The shared factory's envelope, byte-identical (SC-13 renders through
		// the same parseAgentToolOutput path the experience panel uses).
		expect(result).toEqual({
			ok: true,
			items,
			activeTitle: "Outline the tavern scene",
			remaining: 2,
		});
		// Persistence went through the thread store's updateTodo: the row's
		// own checklist column carries the full rewritten list.
		const thread = await stores.experienceCopilot.getById(threadId);
		expect(thread?.todo).toEqual(items);
	});
});

// ─── SC-17: attaching RP variants to a sidechat turn ──────────────────

describe("streamSidechatTurn attached variants (SC-17)", () => {
	/** A chat-owned thread whose branch carries msgA (TWO variants — the
	 *  selected one plus an alternative, both with a raw {{user}} macro) and
	 *  msgB after it (one variant), plus the variant rows for pair building. */
	async function makeAttachFixture(): Promise<{
		threadId: ExperienceCopilotThreadId;
		msgA: { id: string; selectedId: string; alternativeId: string };
		msgB: { id: string; variantId: string };
	}> {
		const { threadId, chatId, branchId } = await makeSidechatThread();
		const a = await stores.messages.addMessage({
			chatId,
			branchId,
			role: "assistant",
			authorType: "assistant",
			content: "The door creaks open before {{user}}.",
			variants: ["The door creaks open before {{user}}.", "The door SLAMS open before {{user}}."],
			selectedVariantIndex: 0,
		});
		const b = await stores.messages.addMessage({
			chatId,
			branchId,
			role: "assistant",
			authorType: "assistant",
			content: "The bard tunes his lute.",
		});
		const aVariants = await stores.messages.getVariants(a.id);
		const bVariants = await stores.messages.getVariants(b.id);
		const aSelected = aVariants.find((v) => v.isSelected)!;
		const aAlternative = aVariants.find((v) => !v.isSelected)!;
		return {
			threadId,
			msgA: { id: a.id, selectedId: aSelected.id, alternativeId: aAlternative.id },
			msgB: { id: b.id, variantId: bVariants[0]!.id },
		};
	}

	/** One frozen variant row — the stored `variants_attached` payload's item
	 *  shape since SC-23a (provenance fields included). */
	interface AttachedVariantRow {
		text: string;
		selected: boolean;
		number: number;
		model: string | null;
		preset: string | null;
	}

	/** The thread's variants_attached events (payload cast to the frozen shape). */
	async function attachedEvents(
		threadId: ExperienceCopilotThreadId,
	): Promise<Array<{ seq: number; payload: { position: number; variants: AttachedVariantRow[] } }>> {
		const timeline = await stores.experienceCopilot.listTimeline(threadId);
		return timeline
			.filter((entry) => entry.rowType === "event" && entry.kind === "variants_attached")
			.map((entry) => entry as {
				seq: number;
				payload: { position: number; variants: AttachedVariantRow[] };
			});
	}

	it("freezes ONE event per attached message in POSITION order, texts transformed, selected from the DB — and the RP selection never changes", async () => {
		const { threadId, msgA, msgB } = await makeAttachFixture();
		// The RP's own selection at freeze time (the request cannot set it — the
		// pair schema has no marker field at all).
		const selectionBefore = (await stores.messages.getVariants(msgA.id)).map(
			(v) => ({ id: v.id, isSelected: v.isSelected }),
		);

		// Pairs given in REVERSE position order (msgB before msgA, and msgA's
		// alternative before its selected variant): event order and the
		// selected marker must come from the branch and the store, never from
		// this array's order.
		const chunks = await drainTurn(threadId, "Compare those two takes for me", undefined, [
			{ messageId: msgB.id, variantId: msgB.variantId },
			{ messageId: msgA.id, variantId: msgA.alternativeId },
			{ messageId: msgA.id, variantId: msgA.selectedId },
		]);
		expect(chunks.map((c) => c.event)).toContain("finish");

		const events = await attachedEvents(threadId);
		// ONE event per attached MESSAGE (msgA's two variants share one event;
		// two messages never share one) — two events, not three.
		expect(events).toHaveLength(2);
		// POSITION order, never request order: msgA (position 0) froze first.
		expect(events[0]!.payload.position).toBe(0);
		expect(events[1]!.payload.position).toBe(1);

		// msgA's event carries BOTH variants; each text is the TRANSFORMED one
		// (the raw {{user}} never reaches the store or the model) and each
		// `selected` flag is the RP's OWN marker read from message_variants.
		const aVariants = events[0]!.payload.variants;
		expect(aVariants).toHaveLength(2);
		const alternative = aVariants.find((v) => v.text.includes("SLAMS"))!;
		const selected = aVariants.find((v) => !v.text.includes("SLAMS"))!;
		expect(alternative.text).toBe("The door SLAMS open before Sable.");
		expect(alternative.selected).toBe(false);
		expect(selected.text).toBe("The door creaks open before Sable.");
		expect(selected.selected).toBe(true);
		expect(events[1]!.payload.variants).toEqual([
			// SC-23a: the single-variant message's row — number 1
			// (variantIndex 0 + 1), no model/preset on this fixture's seed.
			{ text: "The bard tunes his lute.", selected: true, number: 1, model: null, preset: null },
		]);

		// Freeze order on the merged timeline: after the sync's rp_sync event,
		// BEFORE this turn's user message row (mirrors the sync's anchoring).
		const timeline = await stores.experienceCopilot.listTimeline(threadId);
		const seqOf = (predicate: (entry: (typeof timeline)[number]) => boolean): number => {
			const entry = timeline.find(predicate)!;
			if (entry.rowType !== "event" && entry.rowType !== "message") throw new Error("fixture: bad row");
			if (entry.seq === null) throw new Error("fixture: expected an allocated seq");
			return entry.seq;
		};
		const userSeq = seqOf((entry) => entry.rowType === "message" && entry.role === "user");
		const syncSeq = seqOf((entry) => entry.rowType === "event" && entry.kind === "rp_sync");
		expect(syncSeq).toBeLessThan(events[0]!.seq);
		expect(events[0]!.seq).toBeLessThan(events[1]!.seq);
		expect(events[1]!.seq).toBeLessThan(userSeq);

		// THIS turn's prompt already carries the frozen rows (the freeze ran
		// before the SC-3b loader's timeline read) — rendered, not raw.
		const prompt = promptText();
		const variantsStart = prompt.indexOf('<rp_variants position="0">');
		expect(variantsStart).toBeGreaterThanOrEqual(0);
		const variantsSection = prompt.slice(variantsStart);
		expect(variantsSection).toContain("The door SLAMS open before Sable.");
		expect(variantsSection).not.toContain("{{user}}");

		// The RP selection NEVER changes: identical isSelected per variant id.
		const selectionAfter = (await stores.messages.getVariants(msgA.id)).map(
			(v) => ({ id: v.id, isSelected: v.isSelected }),
		);
		expect(selectionAfter).toEqual(selectionBefore);
		expect(selectionAfter.filter((v) => v.isSelected)).toHaveLength(1);
	});

	it("a foreign message (another chat's branch) is a typed 400 and NOTHING is frozen — the valid pair in the same request included", async () => {
		const own = await makeAttachFixture();
		const foreign = await makeAttachFixture();

		let thrown: unknown;
		try {
			await drainTurn(own.threadId, "discuss this", undefined, [
				{ messageId: own.msgA.id, variantId: own.msgA.selectedId },
			{ messageId: foreign.msgA.id, variantId: foreign.msgA.selectedId },
			]);
		} catch (err) {
			thrown = err;
		}
		expect(isDomainError(thrown)).toBe(true);
		const error = thrown as DomainError;
		expect(error.kind).toBe("Validation");
		expect(error.details?.code).toBe(ATTACHED_VARIANT_NOT_IN_BRANCH_CODE);
		expect(error.details?.messageId).toBe(foreign.msgA.id);

		// All-or-nothing: not even the VALID pair froze, no event of any kind,
		// and the turn refused before its user message persisted.
		expect(await attachedEvents(own.threadId)).toEqual([]);
		const timeline = await stores.experienceCopilot.listTimeline(own.threadId);
		expect(timeline.filter((entry) => entry.rowType === "message" && entry.role === "user")).toEqual([]);
	});

	it("a foreign variant (another message's variant, same branch) is the same typed 400 with nothing frozen", async () => {
		const { threadId, msgA, msgB } = await makeAttachFixture();

		let thrown: unknown;
		try {
			// msgB's variant attached under msgA's message id — the variant does
			// not belong to that message.
			await drainTurn(threadId, "discuss this", undefined, [
				{ messageId: msgA.id, variantId: msgB.variantId },
			]);
		} catch (err) {
			thrown = err;
		}
		expect(isDomainError(thrown)).toBe(true);
		const error = thrown as DomainError;
		expect(error.kind).toBe("Validation");
		expect(error.details?.code).toBe(ATTACHED_VARIANT_NOT_IN_BRANCH_CODE);
		expect(error.details?.variantId).toBe(msgB.variantId);
		expect(await attachedEvents(threadId)).toEqual([]);
	});

	it("an attached variant freezes its number and the model/preset that wrote it (SC-23a) — and the prompt renders them", async () => {
		const { threadId, chatId, branchId } = await makeSidechatThread();
		// addMessage records model/preset on the SELECTED variant only — so the
		// chosen take (index 0) carries provenance and the alternative (index 1)
		// carries none: both halves of the pin in one message.
		const msg = await stores.messages.addMessage({
			chatId,
			branchId,
			role: "assistant",
			authorType: "assistant",
			content: "The chosen regeneration.",
			variants: ["The chosen regeneration.", "The discarded take."],
			selectedVariantIndex: 0,
			modelId: "flash-latest",
			presetName: "Agentic Narrator",
		});
		const variants = await stores.messages.getVariants(msg.id);
		const selected = variants.find((v) => v.isSelected)!;
		const alternative = variants.find((v) => !v.isSelected)!;

		const chunks = await drainTurn(threadId, "Which model wrote each take?", undefined, [
			{ messageId: msg.id, variantId: selected.id },
			{ messageId: msg.id, variantId: alternative.id },
		]);
		expect(chunks.map((c) => c.event)).toContain("finish");

		// The frozen payload: number = variantIndex + 1 per variant, model/preset
		// straight off the variant rows (null on the alternative's row).
		const events = await attachedEvents(threadId);
		expect(events).toHaveLength(1);
		expect(events[0]!.payload.variants).toEqual([
			{ text: "The chosen regeneration.", selected: true, number: 1, model: "flash-latest", preset: "Agentic Narrator" },
			{ text: "The discarded take.", selected: false, number: 2, model: null, preset: null },
		]);

		// The rendered prompt carries the attributes — number on both variants,
		// model/preset only where the row has them.
		const prompt = promptText();
		expect(prompt).toContain(
			'<variant selected="true" number="1" model="flash-latest" preset="Agentic Narrator">The chosen regeneration.</variant>',
		);
		expect(prompt).toContain('<variant selected="false" number="2">The discarded take.</variant>');
	});
});

// ─── SC-23e: the reply-prompt read's permission split-turn ──────────────────

/** The SC-23e fixtures' shared helper: a sidechat thread whose RP branch has
 *  a linked trace on the assistant reply's selected variant (the real
 *  send-path draft through the same assembly seam the RP uses), so the tool's
 *  resolution finds the exact prompt. */
async function makePromptReadThread(replyText: string): Promise<{
	threadId: ExperienceCopilotThreadId;
	chatId: ChatId;
	branchId: ChatBranchId;
	replyId: string;
}> {
	const resolver = new StaticPromptResolver(stores, new RegexHookService(stores));
	const assembly = new PromptAssemblyService(stores, resolver, stores.content.fileStore);
	const chat = await stores.chats.createChat({ characterId, title: "SC-23e stream fixture" });
	const branchId = chat.activeBranchId;
	await stores.messages.addMessage({
		chatId: brandId<ChatId>(chat.id),
		branchId: brandId<ChatBranchId>(branchId),
		role: "user",
		authorType: "user",
		content: "We enter the tavern.",
	});
	const reply = await stores.messages.addMessage({
		chatId: brandId<ChatId>(chat.id),
		branchId: brandId<ChatBranchId>(branchId),
		role: "assistant",
		authorType: "assistant",
		content: replyText,
	});
	const variants = await stores.messages.getVariants(reply.id);
	const selected = variants.find((variant) => variant.isSelected)!;
	const assembled = await assembly.assembleForChat({
		chatId: brandId<ChatId>(chat.id),
		branchId: brandId<ChatBranchId>(branchId),
		model: "sc23e-model",
	});
	await stores.traces.saveTrace({
		...assembled.promptTraceDraft,
		presetName: assembled.promptTraceDraft.presetName ?? "(none)",
		messageId: reply.id,
		variantId: selected.id,
	});
	const thread = await stores.experienceCopilot.startNewChatSession(chat.id, branchId, "sidechat-ooc");
	return {
		threadId: thread.id,
		chatId: brandId<ChatId>(chat.id),
		branchId: brandId<ChatBranchId>(branchId),
		replyId: reply.id,
	};
}

/** Drain an ANSWER-mode turn (the split-turn resume: no content, the answer
 *  body instead — the same shape the route relays). DMT-23: an allow answer
 *  may carry the user-edited `instruction`; deps are overridable so a swipe
 *  answer can run with its injected generation delegate. */
async function drainAnswerTurn(
	threadId: string,
	answer: { toolCallId: string; decision: "allow" | "deny"; instruction?: string },
	depsOverride?: SidechatStreamDeps,
): Promise<Array<{ event: string; data: string }>> {
	const chunks: Array<{ event: string; data: string }> = [];
	for await (const chunk of streamSidechatTurn(
		{ threadId, answer, providerProfileId: "prov_1" },
		depsOverride ?? deps,
	)) {
		chunks.push(chunk);
	}
	return chunks;
}

/** The stored tool-result row for a toolCallId, parsed. */
async function storedToolRow(threadId: string, toolCallId: string): Promise<{ toolName: string; output: Record<string, unknown> } | null> {
	const rows = await stores.experienceCopilot.listMessages(threadId);
	const row = rows.find((m) => m.role === "tool" && m.toolCallId === toolCallId);
	if (!row) return null;
	return JSON.parse(row.content) as { toolName: string; output: Record<string, unknown> };
}

/** The model-visible wire object of the LAST tool-role message (the same
 *  read the ask-answer suites use — the wire contract parses to an object). */
function lastToolWireObject(): Record<string, unknown> {
	const toolMsg = [...capturedMessages].reverse().find((m) => m.role === "tool");
	const part = (toolMsg!.content as Array<{ type: string; output?: { value?: string } }>)[0]!;
	return JSON.parse(part.output!.value!) as Record<string, unknown>;
}

describe("streamSidechatTurn read_message_prompt permission split-turn (SC-23e)", () => {
	beforeAll(() => {
		// Deterministic counts for the marker/granted estimate assertions;
		// restored (process-global state, the shared services/api worker).
		setTokenCountFn((text) => text.length);
	});
	afterAll(() => {
		setTokenCountFn(() => 0);
	});

	it("stopWhen = the ceiling + ALL THREE wait families (ask on call, both permission tools on marker; an unknown answer does not stop)", async () => {
		const { threadId } = await makePromptReadThread("The studied reply.");
		await drainTurn(threadId, "By which prompt was that written?");

		// Behavior change (DR-4b, owner ruling B): was TWO entries (the ceiling
		// + the single marker-aware permission condition — the sidechat served
		// no ask tool) → then THREE with the ask family's hasToolCall
		// ("ask_user", every ask call awaits by construction) + the
		// permission family's marker-aware helper (unknown answers relay
		// in-turn). DMT-23 adds the swipe permission tool's own marker-aware
		// entry → FOUR. Basis: DIRECTOR_MODE_PLAN DR-4b ruling B +
		// DIRECTOR_MESSAGE_TOOLS_PLAN DMT-23.
		expect(capturedStopWhen).toHaveLength(4);
		const askCondition = capturedStopWhen[1] as (o: unknown) => boolean;
		const markerCondition = capturedStopWhen[2] as (o: {
			steps: Array<{ toolResults?: Array<{ toolName?: string; output?: unknown }> }>;
		}) => boolean;
		const swipeCondition = capturedStopWhen[3] as (o: {
			steps: Array<{ toolResults?: Array<{ toolName?: string; output?: unknown }> }>;
		}) => boolean;
		expect(typeof askCondition).toBe("function");
		expect(
			markerCondition({
				steps: [{ toolResults: [{ toolName: "read_message_prompt", output: { status: "awaiting_permission" } }] }],
			}),
		).toBe(true);
		expect(
			markerCondition({
				steps: [{ toolResults: [{ toolName: "read_message_prompt", output: { status: "unknown_prompt" } }] }],
			}),
		).toBe(false);
		// DMT-23: the swipe tool's marker-aware condition — same marker
		// vocabulary, its own tool name (a prompt-read marker must not stop the
		// swipe condition and vice versa).
		expect(
			swipeCondition({
				steps: [{ toolResults: [{ toolName: "request_message_swipe", output: { status: "awaiting_permission" } }] }],
			}),
		).toBe(true);
		expect(
			swipeCondition({
				steps: [{ toolResults: [{ toolName: "read_message_prompt", output: { status: "awaiting_permission" } }] }],
			}),
		).toBe(false);
	});

	it("the marker turn stops WITH the estimate: the marker row persists, the SSE carries it, the turn finishes", async () => {
		const { threadId } = await makePromptReadThread("Theron pours two cups.\nAnd smiles.");
		// Capture the tool set first (a plain turn), then run the REAL
		// execute to produce the marker the scripted turn will persist.
		await drainTurn(threadId, "By which prompt was that written?");
		const marker = (await capturedTools.read_message_prompt!.execute(
			{ position: 1 },
			{ toolCallId: "tc_pr_1" },
		)) as Record<string, unknown>;
		expect(marker.status).toBe("awaiting_permission");
		expect(marker.replyFirstLine).toBe("Theron pours two cups.");
		expect(marker.variantNumber).toBe(1);
		expect(marker.promptTokens).toBeGreaterThan(0);

		fakeParts = [
			{ type: "tool-call", toolCallId: "tc_pr_1", toolName: "read_message_prompt", input: { position: 1 } },
			{ type: "tool-result", toolCallId: "tc_pr_1", toolName: "read_message_prompt", input: { position: 1 }, output: marker },
		];
		const chunks = await drainTurn(threadId, "That one, please.");
		// The SSE relays the call and the marker verbatim; the turn FINISHES
		// (the stop is a normal end, never an error).
		expect(chunks.map((c) => c.event)).toContain("tool-call");
		const toolResultEvt = chunks.find((c) => c.event === "tool-result")!;
		expect((JSON.parse(toolResultEvt.data) as { output: { status: string } }).output.status).toBe("awaiting_permission");
		expect(chunks.map((c) => c.event)).toContain("finish");
		expect(chunks.map((c) => c.event)).not.toContain("error");
		// The marker row persisted with the card's data intact.
		expect(await storedToolRow(threadId, "tc_pr_1")).toEqual({
			toolName: "read_message_prompt",
			output: marker,
		});
	});

	it("ALLOW: no user row; the row is rewritten with the REAL rendered prompt; the model reads it through the wire", async () => {
		const { threadId } = await makePromptReadThread("The allowed reply.");
		await drainTurn(threadId, "By which prompt?");
		const marker = await capturedTools.read_message_prompt!.execute({ position: 1 }, { toolCallId: "tc_pr_2" });
		fakeParts = [
			{ type: "tool-call", toolCallId: "tc_pr_2", toolName: "read_message_prompt", input: { position: 1 } },
			{ type: "tool-result", toolCallId: "tc_pr_2", toolName: "read_message_prompt", input: { position: 1 }, output: marker },
		];
		await drainTurn(threadId, "This one.");

		const rowsBefore = await stores.experienceCopilot.listMessages(threadId);
		const userRowsBefore = rowsBefore.filter((m) => m.role === "user").length;

		const chunks = await drainAnswerTurn(threadId, { toolCallId: "tc_pr_2", decision: "allow" });
		expect(chunks.map((c) => c.event)).toContain("finish");

		// No user row for an answer turn — the decision IS the tool-result.
		const rowsAfter = await stores.experienceCopilot.listMessages(threadId);
		expect(rowsAfter.filter((m) => m.role === "user")).toHaveLength(userRowsBefore);

		// The row was rewritten to the granted payload: the full view text
		// and the token estimate, no marker left.
		const row = await storedToolRow(threadId, "tc_pr_2");
		expect(row!.toolName).toBe("read_message_prompt");
		expect(row!.output.status).toBe("granted");
		expect(String(row!.output.prompt)).toContain("<rp_prompt");
		expect(String(row!.output.prompt)).toContain("</rp_prompt>");
		expect(row!.output.promptTokens).toBeGreaterThan(0);

		// The resumed model reads the prompt through the self-describing wire
		// object — never the stored status enum.
		const wire = lastToolWireObject();
		expect(wire).toEqual({ prompt: row!.output.prompt, promptTokens: row!.output.promptTokens });
	});

	it("DENY: the row stores the denied marker; the model reads { denied: true }", async () => {
		const { threadId } = await makePromptReadThread("The denied reply.");
		await drainTurn(threadId, "By which prompt?");
		const marker = await capturedTools.read_message_prompt!.execute({ position: 1 }, { toolCallId: "tc_pr_3" });
		fakeParts = [
			{ type: "tool-call", toolCallId: "tc_pr_3", toolName: "read_message_prompt", input: { position: 1 } },
			{ type: "tool-result", toolCallId: "tc_pr_3", toolName: "read_message_prompt", input: { position: 1 }, output: marker },
		];
		await drainTurn(threadId, "That one.");
		const chunks = await drainAnswerTurn(threadId, { toolCallId: "tc_pr_3", decision: "deny" });
		expect(chunks.map((c) => c.event)).toContain("finish");
		expect(await storedToolRow(threadId, "tc_pr_3")).toEqual({
			toolName: "read_message_prompt",
			output: { status: "denied" },
		});
		expect(lastToolWireObject()).toEqual({ denied: true });
	});

	it("the resume REPLAYS the call with its provider metadata (the replay fix's providerOptions)", async () => {
		const { threadId } = await makePromptReadThread("The signed reply.");
		await drainTurn(threadId, "By which prompt?");
		const marker = await capturedTools.read_message_prompt!.execute({ position: 1 }, { toolCallId: "tc_pr_4" });
		// The provider's replay metadata rides the tool-call chunk (what
		// createMappedStream renames to providerOptions) — Gemini 3's
		// thoughtSignature must survive the round-trip into the resumed turn.
		fakeParts = [
			{
				type: "tool-call",
				toolCallId: "tc_pr_4",
				toolName: "read_message_prompt",
				input: { position: 1 },
				providerMetadata: { google: { thoughtSignature: "sig_tc_pr_4" } },
			},
			{ type: "tool-result", toolCallId: "tc_pr_4", toolName: "read_message_prompt", input: { position: 1 }, output: marker },
		];
		await drainTurn(threadId, "This one.");
		await drainAnswerTurn(threadId, { toolCallId: "tc_pr_4", decision: "allow" });

		const callParts = capturedMessages
			.flatMap((m) =>
				m.role === "assistant" && Array.isArray(m.content) ? (m.content as Array<Record<string, unknown>>) : [])
			.filter((p) => p.type === "tool-call") as Array<Record<string, unknown>>;
		expect(callParts).toHaveLength(1);
		expect(callParts[0]!.toolName).toBe("read_message_prompt");
		expect(callParts[0]!.providerOptions).toEqual({ google: { thoughtSignature: "sig_tc_pr_4" } });
	});

	it("a decision for a row that is not an awaiting permission marker is refused", async () => {
		const { threadId } = await makePromptReadThread("Any reply.");
		await drainTurn(threadId, "Hello.");
		let threw: unknown = null;
		try {
			await drainAnswerTurn(threadId, { toolCallId: "tc_never_existed", decision: "allow" });
		} catch (err) {
			threw = err;
		}
		expect(threw).toBeTruthy();
		expect(String((threw as { message?: string }).message)).toContain(
			"permission request being answered was not found",
		);
	});

	it("Step 3: inspects a non-selected swipe by number under a shared preset name with exact coverage, mixed merges, denial, missing trace, and unchanged RP payloads", async () => {
		const char = await stores.characters.create({
			name: "Alden",
			description: "ALDEN-UNIQUE-CARD-BODY",
			systemPrompt: "CHAR-SYS-OUTSIDE-PROFILE",
		});
		const persona = await stores.personas.create({
			name: "Mira",
			description: "MIRA-UNIQUE-PERSONA-BODY",
			pronouns: "she/her",
		});
		const preset = await stores.presets.create({
			name: "Shared Preset",
			systemPrompt: "LIVE-EDITED-PRESET",
		});
		const chat = await stores.chats.createChat({
			characterId: char.id,
			personaId: persona.id,
			promptPresetId: preset.id,
			title: "Step 3 swipe trace",
		});
		const chatId = brandId<ChatId>(chat.id);
		const branchId = brandId<ChatBranchId>(chat.activeBranchId);
		const userMsg = await stores.messages.addMessage({
			chatId,
			branchId,
			role: "user",
			authorType: "user",
			content: "PLAYER-TURN-ZERO-UNIQUE",
		});
		const reply = await stores.messages.addMessage({
			chatId,
			branchId,
			role: "assistant",
			authorType: "assistant",
			content: "Swipe one reply.",
		});
		const swipeTwo = await stores.messages.addVariant(reply.id, "Swipe two reply.", "stop", undefined, undefined, "m-2", "Shared Preset");
		const swipeThree = await stores.messages.addVariant(reply.id, "Swipe three without trace.", "stop", undefined, undefined, "m-3", "Shared Preset");
		const allVariants = await stores.messages.getVariants(reply.id);
		const swipeOne = allVariants.find((v) => v.variantIndex === 0)!;
		// Keep swipe 2 selected while inspecting swipe 1 (and swipe 3 for missing trace).
		await stores.messages.selectVariant(reply.id, swipeTwo.variantIndex);

		const charLayerText = "Character: Alden\nALDEN-UNIQUE-CARD-BODY";
		const personaLayerText = "User persona (Mira, she/her): MIRA-UNIQUE-PERSONA-BODY";
		const sharedLoreText = "Lore: Shared Tavern\nSHARED-TAVERN-TEXT";
		const swipeOneLoreBText = "Lore: Harbor\nOLD-LORE-B-TEXT";
		const swipeTwoLoreBText = "Lore: Harbor\nNEW-LORE-B-TEXT";
		const swipeOneUnknownLoreText = "Lore: Vault\nUNKNOWN-LORE-C-TEXT";

		const swipeOnePayload = {
			messages: [
				{
					role: "system",
					content: `SWIPE-1-PRESET\n\n${charLayerText}`,
					layerId: "prompt_preset_system",
					mergedFrom: [{ layerId: "character_base" }],
				},
				{ role: "system", content: "CHAR-SYS-OUTSIDE-PROFILE", layerId: "character_system_prompt" },
				{ role: "system", content: personaLayerText, layerId: "persona" },
				{ role: "system", content: sharedLoreText, layerId: "lore_entry_shared" },
				{ role: "system", content: swipeOneLoreBText, layerId: "lore_entry_changed" },
				{ role: "system", content: swipeOneUnknownLoreText, layerId: "lore_entry_unknown" },
				{
					role: "user",
					content: `<user_actions>\n\nPLAYER-TURN-ZERO-UNIQUE\n\n</user_actions>`,
					layerId: "preset_open",
					mergedFrom: [{ messageId: userMsg.id }, { layerId: "preset_close" }],
				},
			],
		};
		const swipeTwoPayload = {
			messages: [
				{ role: "system", content: "SWIPE-2-PRESET", layerId: "prompt_preset_system" },
				{ role: "system", content: sharedLoreText, layerId: "lore_entry_shared" },
				{ role: "system", content: swipeTwoLoreBText, layerId: "lore_entry_changed" },
				{ role: "user", content: "PLAYER-TURN-ZERO-UNIQUE", messageId: userMsg.id },
			],
		};

		await stores.traces.saveTrace({
			chatId,
			branchId,
			model: "m-1",
			presetName: "Shared Preset",
			messageId: reply.id,
			variantId: swipeOne.id,
			assembledLayers: [
				{ id: "prompt_preset_system", sourceType: "prompt_preset", sourceId: preset.id, sourceName: "Shared Preset", position: "before_prompt", priority: 1000, enabled: true, reason: "included", tokenCount: 4, text: "SWIPE-1-PRESET" },
				{ id: "character_base", sourceType: "character", sourceId: char.id, sourceName: "Alden", position: "in_prompt", priority: 900, enabled: true, reason: "included", tokenCount: 8, text: charLayerText },
				{ id: "character_system_prompt", sourceType: "character_system_prompt", sourceId: char.id, sourceName: "Alden (System Prompt)", position: "before_prompt", priority: 950, enabled: true, reason: "included", tokenCount: 6, text: "CHAR-SYS-OUTSIDE-PROFILE" },
				{ id: "persona", sourceType: "persona", sourceId: persona.id, sourceName: "Mira", position: "in_prompt", priority: 850, enabled: true, reason: "included", tokenCount: 8, text: personaLayerText },
				{ id: "lore_entry_shared", sourceType: "lore_entry", sourceId: "entry_shared", sourceName: "Shared Tavern", position: "in_prompt", priority: 100, enabled: true, reason: "activated lore entry", tokenCount: 6, text: sharedLoreText },
				{ id: "lore_entry_changed", sourceType: "lore_entry", sourceId: "entry_changed", sourceName: "Harbor", position: "in_prompt", priority: 100, enabled: true, reason: "activated lore entry", tokenCount: 6, text: swipeOneLoreBText },
				{ id: "lore_entry_unknown", sourceType: "lore_entry", sourceId: "entry_unknown", sourceName: "Vault", position: "in_prompt", priority: 100, enabled: true, reason: "activated lore entry", tokenCount: 6, text: swipeOneUnknownLoreText },
				{ id: "preset_open", sourceType: "prompt_preset", sourceId: preset.id, sourceName: "Open", position: "in_chat", priority: 100, enabled: true, reason: "included", tokenCount: 3, text: "<user_actions>", injectionDepth: 1 },
				{ id: "preset_close", sourceType: "prompt_preset", sourceId: preset.id, sourceName: "Close", position: "in_chat", priority: 100, enabled: true, reason: "included", tokenCount: 3, text: "</user_actions>", injectionDepth: 0 },
			],
			tokenAccounting: { total: 50 },
			activatedLoreEntries: [brandId("entry_shared"), brandId("entry_changed"), brandId("entry_unknown")],
			activatedLoreDetail: [],
			scriptInjections: [],
			retrievedMemories: [],
			finalPayload: swipeOnePayload,
			latencyMs: 1,
		});
		// Latest trace (swipe 2) drives Sidechat's current <active_lore>: shared + NEW lore B, no lore C.
		await stores.traces.saveTrace({
			chatId,
			branchId,
			model: "m-2",
			presetName: "Shared Preset",
			messageId: reply.id,
			variantId: swipeTwo.id,
			assembledLayers: [
				{ id: "prompt_preset_system", sourceType: "prompt_preset", sourceId: preset.id, sourceName: "Shared Preset", position: "before_prompt", priority: 1000, enabled: true, reason: "included", tokenCount: 4, text: "SWIPE-2-PRESET" },
				{ id: "lore_entry_shared", sourceType: "lore_entry", sourceId: "entry_shared", sourceName: "Shared Tavern", position: "in_prompt", priority: 100, enabled: true, reason: "activated lore entry", tokenCount: 6, text: sharedLoreText },
				{ id: "lore_entry_changed", sourceType: "lore_entry", sourceId: "entry_changed", sourceName: "Harbor", position: "in_prompt", priority: 100, enabled: true, reason: "activated lore entry", tokenCount: 6, text: swipeTwoLoreBText },
			],
			tokenAccounting: { total: 16 },
			activatedLoreEntries: [brandId("entry_shared"), brandId("entry_changed")],
			activatedLoreDetail: [],
			scriptInjections: [],
			retrievedMemories: [],
			finalPayload: swipeTwoPayload,
			latencyMs: 1,
		});

		const thread = await stores.experienceCopilot.startNewChatSession(chat.id, chat.activeBranchId, "sidechat-ooc");
		// Attach the live-edited preset under the exact same name as the traces.
		await drainTurn(thread.id, "Compare preset structure and swipe 1.", undefined, undefined, [{ presetId: preset.id }]);
		const firstTurnPrompt = promptText();
		expect(firstTurnPrompt).toContain('<preset_structure name="Shared Preset"');
		expect(firstTurnPrompt).toContain("LIVE-EDITED-PRESET");
		expect(firstTurnPrompt).not.toContain("SWIPE-1-PRESET");

		// Inspect non-selected swipe 1 by explicit number (variant: 1).
		const marker = (await capturedTools.read_message_prompt!.execute(
			{ position: 1, variant: 1 },
			{ toolCallId: "tc_step3_allow" },
		)) as Record<string, unknown>;
		expect(marker.status).toBe("awaiting_permission");
		expect(marker.variantNumber).toBe(1);
		expect(marker.presetName).toBe("Shared Preset");
		fakeParts = [
			{ type: "tool-call", toolCallId: "tc_step3_allow", toolName: "read_message_prompt", input: { position: 1, variant: 1 } },
			{ type: "tool-result", toolCallId: "tc_step3_allow", toolName: "read_message_prompt", input: { position: 1, variant: 1 }, output: marker },
		];
		await drainTurn(thread.id, "Read swipe 1.");
		await drainAnswerTurn(thread.id, { toolCallId: "tc_step3_allow", decision: "allow" });

		const wire = lastToolWireObject();
		const rendered = String(wire.prompt);
		expect(rendered).toBe(
			[
				'<rp_prompt preset="Shared Preset">',
				'<merged role="system">',
				'<block id="prompt_preset_system" role="system">SWIPE-1-PRESET</block>',
				'<known layer="character" role="system"/>',
				"</merged>",
				'<block id="character_system_prompt" role="system">CHAR-SYS-OUTSIDE-PROFILE</block>',
				'<known layer="persona" role="system"/>',
				'<known layer="lore" entries="Shared Tavern" role="system"/>',
				'<block id="lore_entry_changed" role="system">Lore: Harbor\nOLD-LORE-B-TEXT</block>',
				'<block id="lore_entry_unknown" role="system">Lore: Vault\nUNKNOWN-LORE-C-TEXT</block>',
				'<merged role="user">',
				'<block id="preset_open" role="user" depth="1">&lt;user_actions&gt;</block>',
				'<known layer="history" positions="0"/>',
				'<block id="preset_close" role="user" depth="0">&lt;/user_actions&gt;</block>',
				"</merged>",
				"</rp_prompt>",
			].join("\n"),
		);
		// Known repeated text is omitted inside <rp_prompt>, and neither swipe 2 nor live preset leaks in.
		expect(rendered).not.toContain("ALDEN-UNIQUE-CARD-BODY");
		expect(rendered).not.toContain("MIRA-UNIQUE-PERSONA-BODY");
		expect(rendered).not.toContain("SHARED-TAVERN-TEXT");
		expect(rendered).not.toContain("PLAYER-TURN-ZERO-UNIQUE");
		expect(rendered).not.toContain("SWIPE-2-PRESET");
		expect(rendered).not.toContain("LIVE-EDITED-PRESET");
		expect(rendered).not.toContain("NEW-LORE-B-TEXT");

		// Separate fresh thread: DENY discloses zero trace text at the provider boundary.
		const denyThread = await stores.experienceCopilot.startNewChatSession(chat.id, chat.activeBranchId, "sidechat-ooc");
		await drainTurn(denyThread.id, "Can you read swipe 1?");
		const denyMarker = await capturedTools.read_message_prompt!.execute({ position: 1, variant: 1 }, { toolCallId: "tc_step3_deny" });
		fakeParts = [
			{ type: "tool-call", toolCallId: "tc_step3_deny", toolName: "read_message_prompt", input: { position: 1, variant: 1 } },
			{ type: "tool-result", toolCallId: "tc_step3_deny", toolName: "read_message_prompt", input: { position: 1, variant: 1 }, output: denyMarker },
		];
		await drainTurn(denyThread.id, "Ask first.");
		await drainAnswerTurn(denyThread.id, { toolCallId: "tc_step3_deny", decision: "deny" });
		expect(lastToolWireObject()).toEqual({ denied: true });
		expect(promptText()).not.toContain("SWIPE-1-PRESET");
		expect(promptText()).not.toContain("UNKNOWN-LORE-C-TEXT");
		expect(promptText()).not.toContain("OLD-LORE-B-TEXT");

		// Missing trace (swipe 3) answers unknown_prompt without substituting swipe 1, swipe 2, or live preset.
		expect(swipeThree.variantIndex).toBe(2);
		const missing = (await capturedTools.read_message_prompt!.execute(
			{ position: 1, variant: 3 },
			{ toolCallId: "tc_step3_missing" },
		)) as Record<string, unknown>;
		expect(missing.status).toBe("unknown_prompt");
		expect(missing.variantNumber).toBe(3);
		expect(JSON.stringify(missing)).not.toContain("SWIPE-1-PRESET");
		expect(JSON.stringify(missing)).not.toContain("SWIPE-2-PRESET");
		expect(JSON.stringify(missing)).not.toContain("LIVE-EDITED-PRESET");

		// RP traces stay byte-identical.
		expect((await stores.traces.getTraceByVariant(chatId, branchId, swipeOne.id))?.finalPayload).toEqual(swipeOnePayload);
		expect((await stores.traces.getTraceByVariant(chatId, branchId, swipeTwo.id))?.finalPayload).toEqual(swipeTwoPayload);
	});
});

// ─── DMT-23: the request_message_swipe permission split-turn ────────────────

describe("streamSidechatTurn request_message_swipe permission split-turn (DMT-23)", () => {
	/** The builtin seed with ONLY the swipe request enabled — the toggle keys
	 *  are not public until DMT-34 (a stored profile cannot carry them), so
	 *  this override stands in for the enabled seed. */
	async function swipeOnlyDeps(): Promise<SidechatStreamDeps> {
		return {
			...deps,
			resolveProfileForChat: async () => ({
				...(await resolveBuiltinSidechatOocProfile()),
				toolSet: { [DIRECTOR_MESSAGE_TOOLS.requestMessageSwipe]: true },
			}),
		};
	}

	/** deps with a RECORDING swipe generation delegate (the DMT-23 injected
	 *  seam; the real RP generation is DMT-24's). The fake reports the full
	 *  `completed` outcome — the DMT-24b seam contract the executor reads. */
	async function swipeDepsWithDelegate(
		calls: Array<{ chatId: string; branchId: string; messageId: string; variantId: string; instruction: string; signal: AbortSignal | undefined }>,
	): Promise<SidechatStreamDeps> {
		return {
			...(await swipeOnlyDeps()),
			buildSwipeGenerationDelegate: async () => async (input) => {
				calls.push({
					chatId: input.chatId,
					branchId: input.branchId,
					messageId: input.marker.messageId,
					variantId: input.marker.variantId,
					instruction: input.instruction,
					signal: input.signal,
				});
				return {
					status: "completed",
					messageId: input.marker.messageId,
					variantId: input.marker.variantId,
					traceId: null,
				};
			},
		};
	}

	/** deps with a swipe generation delegate that resolves to the GIVEN
	 *  outcome (DMT-24b: the absorbed provider-grade failures the real
	 *  branch-pinned run reports). */
	async function swipeDepsWithOutcome(outcome: DirectorSwipeRunOutcome): Promise<SidechatStreamDeps> {
		return {
			...(await swipeOnlyDeps()),
			buildSwipeGenerationDelegate: async () => async () => outcome,
		};
	}

	/** Pause the turn on a real swipe marker: run one content turn with the
	 *  swipe profile, execute the served tool, and run the scripted marker
	 *  turn that persists the awaiting row. Returns the marker. */
	async function pauseOnSwipeMarker(threadId: string): Promise<Record<string, unknown>> {
		const swipeDeps = await swipeOnlyDeps();
		await drainTurn(threadId, "Give me another take", swipeDeps);
		expect(Object.keys(capturedTools)).toEqual(["read_skill_file", DIRECTOR_MESSAGE_TOOLS.requestMessageSwipe]);
		const marker = (await capturedTools[DIRECTOR_MESSAGE_TOOLS.requestMessageSwipe]!.execute(
			{ position: 0, instruction: "DRAFT-INSTRUCTION make it rain" },
			{ toolCallId: "tc_sw_stream" },
		)) as Record<string, unknown>;
		fakeParts = [
			{
				type: "tool-call",
				toolCallId: "tc_sw_stream",
				toolName: DIRECTOR_MESSAGE_TOOLS.requestMessageSwipe,
				input: { position: 0, instruction: "DRAFT-INSTRUCTION make it rain" },
			},
			{
				type: "tool-result",
				toolCallId: "tc_sw_stream",
				toolName: DIRECTOR_MESSAGE_TOOLS.requestMessageSwipe,
				input: { position: 0, instruction: "DRAFT-INSTRUCTION make it rain" },
				output: marker,
			},
		];
		await drainTurn(threadId, "That one, please.", swipeDeps);
		// Reset the scripted parts — later turns in the same test (the answer
		// turns) must stream plain replies, never re-run this script (a stale
		// script would persist a duplicate tool row).
		fakeParts = null;
		return marker;
	}

	it("the request pauses: the marker row persists with the frozen identity and the draft instruction in full", async () => {
		const { threadId, chatId, branchId } = await makeSidechatThread("The reply to regenerate.");
		const marker = await pauseOnSwipeMarker(threadId);
		expect(marker.status).toBe("awaiting_permission");
		expect(marker.instruction).toBe("DRAFT-INSTRUCTION make it rain");
		expect(marker.replyFirstLine).toBe("The reply to regenerate.");
		expect(marker.variantNumber).toBe(1);
		expect(await storedToolRow(threadId, "tc_sw_stream")).toEqual({
			toolName: DIRECTOR_MESSAGE_TOOLS.requestMessageSwipe,
			output: marker,
		});
		// Nothing RP-side moved on the request itself (the DMT-21 pin at the
		// builder; here through the real stream): the reply row is untouched.
		const branchMessages = await stores.messages.getMessages(branchId);
		expect(branchMessages.filter((m) => m.role === "assistant")).toHaveLength(1);
		expect(chatId).toBeTruthy();
	});

	it("ALLOW with an edited instruction: the delegate runs ONCE with the final text and the frozen identity; the row stores the receipt with the EDITED text; no user discussion row", async () => {
		const { threadId, chatId, branchId } = await makeSidechatThread("The edited-allow reply.");
		await pauseOnSwipeMarker(threadId);
		const rowsBefore = await stores.experienceCopilot.listMessages(threadId);
		const userRowsBefore = rowsBefore.filter((m) => m.role === "user").length;

		const delegateCalls: Array<{ instruction: string; messageId: string; variantId: string; signal: AbortSignal | undefined }> = [];
		const answerChunks = await drainAnswerTurn(
			threadId,
			{ toolCallId: "tc_sw_stream", decision: "allow", instruction: "  EDITED make it storm  " },
			await swipeDepsWithDelegate(delegateCalls),
		);
		expect(answerChunks.map((c) => c.event)).toContain("finish");
		expect(answerChunks.map((c) => c.event)).not.toContain("error");

		// The decision itself added NO user discussion row.
		const rowsAfter = await stores.experienceCopilot.listMessages(threadId);
		expect(rowsAfter.filter((m) => m.role === "user")).toHaveLength(userRowsBefore);

		// Exactly ONE delegate call with the FINAL user-edited (trimmed) text
		// and the frozen identity from the recorded marker — never the draft.
		expect(delegateCalls).toHaveLength(1);
		expect(delegateCalls[0]!.instruction).toBe("EDITED make it storm");
		expect(delegateCalls[0]!.messageId).toBeTruthy();
		expect(delegateCalls[0]!.variantId).toBeTruthy();

		// The resolved row stores the granted receipt with the FINAL approved
		// text (the DMT-11 receipt shape) — the draft never survives.
		const row = await storedToolRow(threadId, "tc_sw_stream");
		expect(row!.toolName).toBe(DIRECTOR_MESSAGE_TOOLS.requestMessageSwipe);
		expect(row!.output.status).toBe("granted");
		expect(row!.output.instruction).toBe("EDITED make it storm");
		expect(row!.output.replyFirstLine).toBe("The edited-allow reply.");
		expect(row!.output.variantNumber).toBe(1);

		// The resumed model reads GENERATION FACTS through the wire object —
		// approved + the final instruction, never the prompt-read shape and
		// never the raw status enum.
		const wire = lastToolWireObject();
		expect(wire).toEqual({
			approved: true,
			messageId: row!.output.messageId,
			variantId: row!.output.variantId,
			position: 0,
			variantNumber: 1,
			replyFirstLine: "The edited-allow reply.",
			instruction: "EDITED make it storm",
		});
		expect(JSON.stringify(wire)).not.toContain('"prompt"');
	});

	it("ALLOW without an edit uses the recorded draft; DENY never calls the delegate and stores the denied marker — neither decision adds a user row", async () => {
		const { threadId } = await makeSidechatThread("The draft-allow reply.");
		await pauseOnSwipeMarker(threadId);
		const draftRows = await stores.experienceCopilot.listMessages(threadId);
		const draftUserRows = draftRows.filter((m) => m.role === "user").length;

		const allowCalls: Array<{ instruction: string }> = [];
		const allowChunks = await drainAnswerTurn(
			threadId,
			{ toolCallId: "tc_sw_stream", decision: "allow" },
			await swipeDepsWithDelegate(allowCalls),
		);
		expect(allowChunks.map((c) => c.event)).toContain("finish");
		// No instruction on the answer → the recorded draft is what runs.
		expect(allowCalls).toHaveLength(1);
		expect(allowCalls[0]!.instruction).toBe("DRAFT-INSTRUCTION make it rain");
		const allowRow = await storedToolRow(threadId, "tc_sw_stream");
		expect(allowRow!.output.status).toBe("granted");
		expect(allowRow!.output.instruction).toBe("DRAFT-INSTRUCTION make it rain");
		expect((await stores.experienceCopilot.listMessages(threadId)).filter((m) => m.role === "user")).toHaveLength(
			draftUserRows,
		);

		// DENY on a FRESH request: the delegate is never called (the mechanism
		// stores the denied marker itself), the wire reads { denied: true }.
		const denyThread = await makeSidechatThread("The denied reply.");
		await pauseOnSwipeMarker(denyThread.threadId);
		const denyUserRows = (await stores.experienceCopilot.listMessages(denyThread.threadId)).filter(
			(m) => m.role === "user",
		).length;
		const denyCalls: Array<{ instruction: string }> = [];
		const denyChunks = await drainAnswerTurn(
			denyThread.threadId,
			{ toolCallId: "tc_sw_stream", decision: "deny" },
			await swipeDepsWithDelegate(denyCalls),
		);
		expect(denyChunks.map((c) => c.event)).toContain("finish");
		expect(denyCalls).toHaveLength(0);
		expect(await storedToolRow(denyThread.threadId, "tc_sw_stream")).toEqual({
			toolName: DIRECTOR_MESSAGE_TOOLS.requestMessageSwipe,
			output: { status: "denied" },
		});
		expect(lastToolWireObject()).toEqual({ denied: true });
		expect(
			(await stores.experienceCopilot.listMessages(denyThread.threadId)).filter((m) => m.role === "user"),
		).toHaveLength(denyUserRows);
	});

	it("an approved instruction that trims to nothing is refused: the row STAYS awaiting, the delegate never runs", async () => {
		const { threadId } = await makeSidechatThread("The empty-instruction reply.");
		await pauseOnSwipeMarker(threadId);
		const calls: Array<{ instruction: string }> = [];
		let threw: unknown = null;
		try {
			await drainAnswerTurn(
				threadId,
				{ toolCallId: "tc_sw_stream", decision: "allow", instruction: "   " },
				await swipeDepsWithDelegate(calls),
			);
		} catch (err) {
			threw = err;
		}
		expect(threw).toBeTruthy();
		expect(String((threw as { message?: string }).message)).toContain("instruction is empty");
		expect(calls).toHaveLength(0);
		// The awaiting marker is untouched — the user may retry with real text.
		const row = await storedToolRow(threadId, "tc_sw_stream");
		expect(row!.output.status).toBe("awaiting_permission");
	});

	it("an instruction on a PROMPT-READ allow is refused before execution: the row stays awaiting and the prompt is never read", async () => {
		const { threadId } = await makePromptReadThread("The guarded reply.");
		await drainTurn(threadId, "By which prompt was that written?");
		const marker = await capturedTools.read_message_prompt!.execute({ position: 1 }, { toolCallId: "tc_pr_guard" });
		fakeParts = [
			{ type: "tool-call", toolCallId: "tc_pr_guard", toolName: "read_message_prompt", input: { position: 1 } },
			{ type: "tool-result", toolCallId: "tc_pr_guard", toolName: "read_message_prompt", input: { position: 1 }, output: marker },
		];
		await drainTurn(threadId, "This one.");
		const calls: Array<{ instruction: string }> = [];
		let threw: unknown = null;
		try {
			await drainAnswerTurn(
				threadId,
				{ toolCallId: "tc_pr_guard", decision: "allow", instruction: "smuggled override" },
				await swipeDepsWithDelegate(calls),
			);
		} catch (err) {
			threw = err;
		}
		expect(threw).toBeTruthy();
		expect(String((threw as { message?: string }).message)).toContain(
			"does not accept an approved-instruction override",
		);
		expect(calls).toHaveLength(0);
		// The prompt-read marker row stays awaiting — nothing was read or
		// rewritten by the refused answer.
		const row = await storedToolRow(threadId, "tc_pr_guard");
		expect(row!.output.status).toBe("awaiting_permission");
	});

	it("a corrupted recorded marker is refused at the continuation — never resumed on guessed state", async () => {
		const { threadId } = await makeSidechatThread("The corrupted-marker reply.");
		await pauseOnSwipeMarker(threadId);
		// Corrupt the persisted marker row directly (a producer bug or an old
		// row): the executor must refuse instead of resuming on partial state.
		const rows = await stores.experienceCopilot.listMessages(threadId);
		const toolRow = rows.find((m) => m.role === "tool" && m.toolCallId === "tc_sw_stream")!;
		await stores.experienceCopilot.setToolResultOutput(threadId, "tc_sw_stream", {
			toolName: DIRECTOR_MESSAGE_TOOLS.requestMessageSwipe,
			output: { status: "awaiting_permission", position: 0 },
		});
		void toolRow;
		const calls: Array<{ instruction: string }> = [];
		let threw: unknown = null;
		try {
			await drainAnswerTurn(
				threadId,
				{ toolCallId: "tc_sw_stream", decision: "allow", instruction: "valid text" },
				await swipeDepsWithDelegate(calls),
			);
		} catch (err) {
			threw = err;
		}
		expect(threw).toBeTruthy();
		expect(String((threw as { message?: string }).message)).toContain("not the tool's marker shape");
		expect(calls).toHaveLength(0);
	});

	it("no wired generation delegate: the allow is refused loudly (the DMT-14 delegate-seam pattern) and the row stays awaiting", async () => {
		const { threadId } = await makeSidechatThread("The unwired-delegate reply.");
		await pauseOnSwipeMarker(threadId);
		let threw: unknown = null;
		try {
			await drainAnswerTurn(threadId, { toolCallId: "tc_sw_stream", decision: "allow", instruction: "valid text" });
		} catch (err) {
			threw = err;
		}
		expect(threw).toBeTruthy();
		expect(String((threw as { message?: string }).message)).toContain("swipe generation is not configured");
		const row = await storedToolRow(threadId, "tc_sw_stream");
		expect(row!.output.status).toBe("awaiting_permission");
	});

	// ── DMT-24b: the absorbed run outcome rides the answer stream's tail ──

	it("DMT-24b: a FAILED swipe outcome surfaces the outcome frame AND the receipt still stores AND the turn completes", async () => {
		const { threadId } = await makeSidechatThread("The failed-generation reply.");
		await pauseOnSwipeMarker(threadId);
		const answerChunks = await drainAnswerTurn(
			threadId,
			{ toolCallId: "tc_sw_stream", decision: "allow", instruction: "doomed generation" },
			await swipeDepsWithOutcome({ status: "failed", reason: "Provider 502: upstream exploded" }),
		);
		// The answer turn itself SUCCEEDS — the decision was accepted, only the
		// generation failed. No thrown executor error, normal finish.
		expect(answerChunks.map((c) => c.event)).toContain("finish");
		expect(answerChunks.map((c) => c.event)).not.toContain("error");
		// The outcome frame rides the stream as the NON-FATAL tail event (after
		// the loop's own frames — its payload is the shared contract shape).
		const events = answerChunks.map((c) => c.event);
		const frameIndex = events.indexOf("swipe-run-outcome");
		expect(frameIndex).toBeGreaterThan(events.indexOf("finish"));
		expect(JSON.parse(answerChunks[frameIndex]!.data)).toEqual({
			toolCallId: "tc_sw_stream",
			outcome: { status: "failed", reason: "Provider 502: upstream exploded" },
		});
		// Exactly one frame — a failed swipe reports once.
		expect(events.filter((e) => e === "swipe-run-outcome")).toHaveLength(1);
		// The durable decision: the granted receipt stored with the final
		// approved instruction despite the provider failure.
		const row = await storedToolRow(threadId, "tc_sw_stream");
		expect(row!.output.status).toBe("granted");
		expect(row!.output.instruction).toBe("doomed generation");
	});

	it("DMT-24b: a NO_OUTPUT outcome maps to the outcome frame and the receipt still stores", async () => {
		const { threadId } = await makeSidechatThread("The empty-generation reply.");
		await pauseOnSwipeMarker(threadId);
		const marker = (await storedToolRow(threadId, "tc_sw_stream"))!.output;
		const answerChunks = await drainAnswerTurn(
			threadId,
			{ toolCallId: "tc_sw_stream", decision: "allow" },
			await swipeDepsWithOutcome({ status: "no_output", messageId: String(marker.messageId) }),
		);
		expect(answerChunks.map((c) => c.event)).toContain("finish");
		const frame = answerChunks.find((c) => c.event === "swipe-run-outcome");
		expect(frame).toBeTruthy();
		expect(JSON.parse(frame!.data)).toEqual({
			toolCallId: "tc_sw_stream",
			outcome: { status: "no_output", messageId: String(marker.messageId) },
		});
		const row = await storedToolRow(threadId, "tc_sw_stream");
		expect(row!.output.status).toBe("granted");
	});

	it("DMT-24b: a CANCELLED outcome maps to the outcome frame and the receipt still stores (the web owns the cancel toast)", async () => {
		const { threadId } = await makeSidechatThread("The stopped-generation reply.");
		await pauseOnSwipeMarker(threadId);
		const answerChunks = await drainAnswerTurn(
			threadId,
			{ toolCallId: "tc_sw_stream", decision: "allow" },
			await swipeDepsWithOutcome({ status: "cancelled" }),
		);
		expect(answerChunks.map((c) => c.event)).toContain("finish");
		const frame = answerChunks.find((c) => c.event === "swipe-run-outcome");
		expect(frame).toBeTruthy();
		expect(JSON.parse(frame!.data)).toEqual({
			toolCallId: "tc_sw_stream",
			outcome: { status: "cancelled" },
		});
		const row = await storedToolRow(threadId, "tc_sw_stream");
		expect(row!.output.status).toBe("granted");
	});

	it("DMT-24b: a COMPLETED outcome emits NO outcome frame (the new swipe is its own surface)", async () => {
		const { threadId } = await makeSidechatThread("The successful-generation reply.");
		await pauseOnSwipeMarker(threadId);
		const calls: Array<{ instruction: string }> = [];
		const answerChunks = await drainAnswerTurn(
			threadId,
			{ toolCallId: "tc_sw_stream", decision: "allow" },
			await swipeDepsWithDelegate(calls),
		);
		expect(answerChunks.map((c) => c.event)).toContain("finish");
		expect(answerChunks.map((c) => c.event)).not.toContain("swipe-run-outcome");
		const row = await storedToolRow(threadId, "tc_sw_stream");
		expect(row!.output.status).toBe("granted");
	});

	it("DMT-24b: a content turn (no answer) and a DENY answer never emit the outcome frame", async () => {
		const { threadId } = await makeSidechatThread("The quiet reply.");
		const contentChunks = await drainTurn(threadId, "Just talking.");
		expect(contentChunks.map((c) => c.event)).not.toContain("swipe-run-outcome");
		await pauseOnSwipeMarker(threadId);
		const denyChunks = await drainAnswerTurn(
			threadId,
			{ toolCallId: "tc_sw_stream", decision: "deny" },
			await swipeDepsWithOutcome({ status: "failed", reason: "never runs — deny" }),
		);
		expect(denyChunks.map((c) => c.event)).toContain("finish");
		expect(denyChunks.map((c) => c.event)).not.toContain("swipe-run-outcome");
	});
});

// ─── AP-9: regenerate mode in a sidechat thread ─────────────────────────

/** Drain a REGENERATE-mode turn (no content, no answer — the loop trims the
 * replaced turn's rows and reruns against the thread state as-is; the same
 * shape the route relays). */
async function drainRegenerateTurn(
	threadId: string,
): Promise<Array<{ event: string; data: string }>> {
	const chunks: Array<{ event: string; data: string }> = [];
	for await (const chunk of streamSidechatTurn(
		{ threadId, regenerate: true, providerProfileId: "prov_1" },
		deps,
	)) {
		chunks.push(chunk);
	}
	return chunks;
}

describe("streamSidechatTurn regenerate (AP-9)", () => {
  it("regenerates a failed prompt-attached turn from its one frozen snapshot", async () => {
    const { threadId } = await makeSidechatThread();
    const preset = await stores.presets.create({ name: "Retry preset", systemPrompt: "RETRY-FROZEN-MARKER" });
    const failed = await drainTurn(threadId, "Try this", { ...deps, streamText: () => { throw new Error("provider setup failed"); } }, undefined, [{ presetId: preset.id }]);
    expect(failed.map((chunk) => chunk.event)).toContain("error");
    const before = (await stores.experienceCopilot.listMessages(threadId)).filter((row) => row.role === "user");
    expect(before).toHaveLength(1);
    expect(before[0]!.promptAttachments).toHaveLength(1);
    const snapshot = before[0]!.promptAttachments![0]!;
    await stores.presets.update(preset.id, { systemPrompt: "CHANGED-AFTER-FAILURE" });
    const retried = await drainRegenerateTurn(threadId);
    expect(retried.map((chunk) => chunk.event)).toContain("finish");
    expect(occurrences(promptText(), "RETRY-FROZEN-MARKER")).toBe(1);
    expect(promptText()).not.toContain("CHANGED-AFTER-FAILURE");
    const after = (await stores.experienceCopilot.listMessages(threadId)).filter((row) => row.role === "user");
    expect(after).toHaveLength(1);
    expect(after[0]!.promptAttachments).toEqual([snapshot]);
  });
	it("keeps the turn's events, replaces the last turn's rows without a new user row, and records a fresh rp_sync after the user row when the RP moved", async () => {
		const { threadId, chatId, branchId } = await makeSidechatThread("RP-SEED the door opens.");
		await drainTurn(threadId, "OOC question one");
		// The turn-1 sync froze the RP seed — capture its seq to prove the
		// frozen event SURVIVES the regenerate deletion (events are never
		// deleted with a turn).
		const timelineBefore = await stores.experienceCopilot.listTimeline(threadId);
		const seedSyncBefore = timelineBefore.find(
			(entry) => entry.rowType === "event" && entry.kind === "rp_sync",
		)!;
		if (seedSyncBefore.rowType !== "event") throw new Error("fixture: expected the seed rp_sync event");
		// The RP advances past the answer being replaced.
		await stores.messages.addMessage({
			chatId,
			branchId,
			role: "assistant",
				authorType: "assistant",
			content: "RP-ADVANCE the bard plays.",
		});
		fakeReply = "REGENERATED-REPLY-MARKER";

		const chunks = await drainRegenerateTurn(threadId);
		expect(chunks.map((c) => c.event)).toContain("finish");
		expect(chunks.map((c) => c.event)).not.toContain("error");

		// The replaced turn's MESSAGE rows are gone; the user row stays; the
		// replacement reply persisted after it; NO new user row was appended.
		const messages = await stores.experienceCopilot.listMessages(threadId);
		expect(messages.map((m) => `${m.role}:${m.content}`)).toEqual([
			"user:OOC question one",
			"assistant:REGENERATED-REPLY-MARKER",
		]);

		// Events survive deletion: the seed rp_sync keeps its row and seq, and
		// the regenerate turn's own sync recorded a FRESH rp_sync carrying
		// exactly the RP delta written since the replaced answer.
		const timeline = await stores.experienceCopilot.listTimeline(threadId);
		const syncEvents = timeline.filter(
			(entry) => entry.rowType === "event" && entry.kind === "rp_sync",
		);
		expect(syncEvents).toHaveLength(2);
		if (syncEvents[0]!.rowType !== "event") throw new Error("fixture: expected the seed event row");
		expect(syncEvents[0]!.seq).toBe(seedSyncBefore.seq);
		if (syncEvents[1]!.rowType !== "event") throw new Error("fixture: expected the fresh event row");
		const freshPayload = syncEvents[1]!.payload as { messages: Array<{ text: string }> };
		expect(freshPayload.messages.map((m) => m.text)).toEqual(["RP-ADVANCE the bard plays."]);
		// The fresh rp_sync lands AFTER the last user row on the merged
		// timeline — the new answer sees the CURRENT story, not the story the
		// replaced answer saw.
		const userRow = timeline.find((entry) => entry.rowType === "message" && entry.role === "user")!;
		if (userRow.rowType !== "message") throw new Error("fixture: expected the user message row");
		expect(syncEvents[1]!.seq!).toBeGreaterThan(userRow.seq!);

		// The model window: the replaced answer is gone; the fresh RP delta
		// rides as its own user message AFTER the surviving user row — the
		// content-mode guard treats regenerate like answer mode (no user push,
		// so the turn's own message never rides last).
		const prompt = promptText();
		expect(prompt).toContain("RP-ADVANCE the bard plays.");
		expect(prompt).not.toContain(REPLY_TEXT);
		const questionIdx = messageIndexContaining("OOC question one");
		const advanceIdx = messageIndexContaining("RP-ADVANCE the bard plays.");
		expect(advanceIdx).toBeGreaterThan(questionIdx);
		expect(capturedMessages[advanceIdx]!.role).toBe("user");
		const lastMessage = capturedMessages[capturedMessages.length - 1]!;
		expect(String(lastMessage.content)).not.toBe("OOC question one");
	});
});

// ─── DR-4b: the director profile at the stream ─────────────────────────────

describe("streamSidechatTurn director profile (DR-4b)", () => {
	/** The plan's DR-4 enumeration + the 2026-10-27 ruling B, extended by
	 *  DIRECTOR_MESSAGE_TOOLS_PLAN DMT-34 and DIRECTOR_DECK_CALENDAR_PLAN
	 *  DK-5a: the OOC six MINUS propose_objective PLUS the two proposal
	 *  tools, ask_user, the three director message tools and propose_deck,
	 *  alongside the universal ungated skill reader.
	 *  (Sorted — the assertion compares against the captured set's
	 *  `.sort()`.) */
	const DIRECTOR_SERVED_SET = [
		"ask_user",
		"propose_deck",
		"propose_message_edit",
		"propose_message_variant",
		"propose_plan",
		"propose_tracker_template",
		"read_context_item",
		"read_message_prompt",
		"read_plan",
		"read_skill_file",
		"request_message_swipe",
		"search_context",
		"todo",
	];

	it("the director seed serves EXACTLY its set on the director base prompt", async () => {
		const { threadId, chatId } = await makeSidechatThread("The director's stage.");
		await stores.chatAgentSettings.patch(chatId, "sidechat-ooc", { profileId: "builtin-director" });

		const events = (await drainTurn(threadId, "Plan with me")).map((c) => c.event);
		expect(events).toContain("finish");
		expect(Object.keys(capturedTools).sort()).toEqual(DIRECTOR_SERVED_SET);
		// The base prompt is the DIRECTOR asset — the OOC role line is gone.
		const systemMessage = systemMessageText();
		expect(systemMessage).toContain("You are the Director");
		expect(systemMessage).not.toContain("You are the sidechat assistant.");
	});

	it("the OOC seed keeps its byte-identical set — no director tools, no ask_user", async () => {
		const { threadId } = await makeSidechatThread("The OOC stage.");
		await drainTurn(threadId, "Talk out of character");
		// The positive enumeration lives in the SC-10 pin above (six tools,
		// exactly — still green unedited); the DR-4b negative: none of the
		// director-family tools leaks into an OOC turn even though the stream
		// now spreads every builder.
		for (const name of ["ask_user", "propose_plan", "propose_tracker_template"]) {
			expect(Object.keys(capturedTools)).not.toContain(name);
		}
	});

	it("the served propose_plan proposes against the thread row's own branch", async () => {
		const { threadId, chatId, branchId } = await makeSidechatThread("The plan's chat.");
		await stores.chatAgentSettings.patch(chatId, "sidechat-ooc", { profileId: "builtin-director" });
		await drainTurn(threadId, "Propose");

		const plan: AgentPlan = {
			goal: "The lantern pact",
			constraints: ["No lies after dusk"],
			tasks: [{ id: "e1", title: "The meeting", body: "", status: "active" }],
		};
		const proposal = (await capturedTools.propose_plan!.execute(
			{ plan },
			{ toolCallId: "tc_dr_1" },
		)) as RecordProposal;
		expect(proposal).toMatchObject({
			kind: "record",
			recordType: "story-plan",
			op: "update",
			targetId: branchId,
			status: "pending",
		});
	});

	it("the tracker delegate resolves through the deps' factory lazily, per call", async () => {
		const { threadId, chatId } = await makeSidechatThread("The tracker's chat.");
		await stores.chatAgentSettings.patch(chatId, "sidechat-ooc", { profileId: "builtin-director" });

		const template = trackerTemplateFromChat(
			normalizeInsightsConfig({ trackerEnabled: true }),
			defaultObjectiveState(),
		);
		if (template === null || template.scene === null) {
			throw new Error("fixture: expected a scene-bearing template");
		}
		let factoryCalls = 0;
		const chunks = await drainTurn(threadId, "A tracker would help", {
			...deps,
			buildTrackerDelegate: async () => {
				factoryCalls += 1;
				return async () => ({ trackerTemplate: template });
			},
		});
		expect(chunks.map((c) => c.event)).toContain("finish");
		// Lazy: a turn that never calls the tool resolves the delegate zero
		// times (an OOC turn reads no provider settings at all).
		expect(factoryCalls).toBe(0);
		const result = (await capturedTools.propose_tracker_template!.execute(
			{ action: "create", focusNotes: "Track the weather" },
			{ toolCallId: "tc_dr_2" },
		)) as RecordProposal;
		expect(factoryCalls).toBe(1);
		expect(result).toMatchObject({
			kind: "record",
			recordType: "tracker-scene",
			op: "update",
			targetId: chatId,
			payload: { scene: template.scene },
		});
	});

	it("the plan section reaches the system message ONLY with a plan, with its own meter segment", async () => {
		// A deterministic counter so the segment values are real measurements
		// (the SC-9 blocks' pattern); restored after the test.
		setTokenCountFn((text) => text.length);
		try {
			const planned = await makeSidechatThread("The planned story.");
			await stores.agentPlans.save(
				{ kind: "chatBranch", chatId: planned.chatId, branchId: planned.branchId },
				{
					goal: "DR4B-PREMISE the lantern pact must hold",
					constraints: ["No lies after dusk"],
					tasks: [{ id: "e1", title: "The meeting", body: "", status: "active" }],
				},
			);
			const plannedChunks = await drainTurn(planned.threadId, "Where are we?");
			const plannedSystem = systemMessageText();
			expect(plannedSystem).toContain("<story_plan>");
			expect(plannedSystem).toContain("Goal: DR4B-PREMISE the lantern pact must hold");
			expect(plannedSystem).toContain("[active] The meeting");
			// The tracker-facts ONE line: a fresh chat's defaults (both off).
			expect(plannedSystem).toContain("Tracker facts: goal tracker off; Scene Tracker off.");
			const metrics = finishMetrics(plannedChunks);
			expect((metrics.segments ?? []).map((s) => s.key)).toEqual(SIX_SEGMENT_KEYS);
			const seg = segmentMap(metrics);
			expect(seg["story_plan"]!).toBeGreaterThan(0);
			// context takes the remainder — the six reconstruct the total exactly.
			expect(seg["context"]!).toBe(metrics.systemTokens + metrics.attachedTokens - seg["story_plan"]!);
			expect((metrics.segments ?? []).reduce((acc, s) => acc + s.tokens, 0)).toBe(metrics.totalTokens);

			// The same turn WITHOUT a plan: no section, no facts line, zero segment.
			const bare = await makeSidechatThread("The unplanned story.");
			await drainTurn(bare.threadId, "Where are we?");
			const bareSystem = systemMessageText();
			expect(bareSystem).not.toContain("<story_plan>");
			expect(bareSystem).not.toContain("Tracker facts:");
			const bareMetrics = finishMetrics(await drainTurn(bare.threadId, "And now?"));
			const bareSeg = segmentMap(bareMetrics);
			expect(bareSeg["story_plan"]!).toBe(0);
		} finally {
			setTokenCountFn(() => 0);
		}
	});
});
