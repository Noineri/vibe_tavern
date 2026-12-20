import { describe, expect, test, beforeEach, afterEach, afterAll } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	characters,
	chats,
	chatBranches,
	createStoreContainer,
	messages,
	OpenRouterRequestStore,
	type OpenRouterSettlement,
	type PromptTrace,
	type StoreContainer,
} from "@vibe-tavern/db";
import { OpenRouterCacheObservationLearner, openRouterPoolKey } from "../src/domain/chat/openrouter-cache-observation-learner.js";
import { OPENROUTER_FINGERPRINT_FORMAT_VERSION } from "../src/domain/chat/openrouter-prefix-fingerprint.js";
import { runOpenRouterCacheBackfill, type OpenRouterCacheBackfillStats } from "../src/infrastructure/ai/openrouter-cache-backfill.js";

// The step-3b backfill (IMPLICIT_CACHE_HIT_WINDOW_REPORT, Fix step 3): one
// startup pass over existing local history — prompt traces joined to ledger
// rows by an exact response id — recording a pair only where identity, prefix
// and receipt verify, through the REAL step-1 fingerprint, step-2 decision and
// step-3 learner. Every rule-1 refusal, the idempotency, the marker, the
// no-text rule and the offline rule are pinned here, on real databases built
// through createStoreContainer — never a raw handle, never the owner's data.

const MODEL = "anthropic/test";
const PROVIDER = "Route-A";
const TIER = "default";
const PROFILE = "profile";
const REV = "rev-1";
/** Planted prompt text: no stored row may ever carry it. */
const SECRET_PROMPT = "PROMPT-TEXT-THAT-MUST-NOT-BE-PERSISTED";
/** The pool the default fixture pair lands in (model|provider|tier|kind|contextBand|prefixBand):
 *  a one-turn-longer later member over the same ~5 KB first message. */
const POOL_KEY = openRouterPoolKey({ model: MODEL, provider: PROVIDER, serviceTier: TIER, kind: "growing-history", contextBand: "16k-32k", prefixBand: "4k-16k" });
const MARKER_NAME = "openrouter-cache-backfill-v1";

/** A request payload whose first message shares ~5 KB across a pair's members
 *  — past the 4,000-byte shared-prefix floor — and carrying the planted marker
 *  text that must never persist. A larger later member is a growing history. */
function payload(turns: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
	const list: unknown[] = [];
	for (let index = 0; index < turns; index++) {
		list.push(index === 0
			? { role: "user", content: `${SECRET_PROMPT}${"x".repeat(5000)}` }
			: { role: "user", content: `a later turn ${index}` });
	}
	return { messages: list, ...extra };
}

function iso(ms: number): string {
	return new Date(ms).toISOString();
}

interface SendOptions {
	requestId: string;
	messageId: string;
	/** Dispatch stamp for the ledger row (epoch ms). */
	sentAtMs: number;
	/** The chat the row and trace belong to (the per-chat fixture uses a second one). */
	chatId?: string;
	/** The branch the row and trace belong to (the isolation fixtures use a second one). */
	branchId?: string;
	/** The response id the trace's steps carry; null = steps carry none. */
	responseId?: string | null;
	/** The ledger row's generation id; defaults to the trace's response id. */
	generationId?: string | null;
	turns: number;
	/** The trace column's model. */
	model?: string;
	/** A `model` key planted INSIDE the payload (the assembled payloads
	 *  normally carry none — the refusal fixtures plant a disagreeing one). */
	payloadModel?: string;
	inputTokens?: number | null;
	cacheReadTokens?: number;
	purpose?: "chat" | "warm";
}

interface Fixture {
	stores: StoreContainer;
	requests: OpenRouterRequestStore;
	learner: OpenRouterCacheObservationLearner;
	run(): Promise<OpenRouterCacheBackfillStats>;
}

async function setup(): Promise<Fixture> {
	const root = await mkdtemp(join(tmpdir(), "vt-cache-backfill-"));
	const stores = await createStoreContainer(":memory:", root);
	const stamp = iso(Date.now());
	stores.db.insert(characters).values({ id: "character-chat", name: "Backfill", createdAt: stamp, updatedAt: stamp }).run();
	stores.db.insert(chats).values({ id: "chat", characterId: "character-chat", activeBranchId: "branch", title: "Backfill", createdAt: stamp, updatedAt: stamp }).run();
	stores.db.insert(chatBranches).values({ id: "branch", chatId: "chat", label: "Branch", createdAt: stamp }).run();
	// FK targets for the two fixture traces.
	stores.db.insert(messages).values([
		{ id: "msg-1", chatId: "chat", branchId: "branch", role: "assistant", authorType: "assistant", position: 1, content: "", state: "completed", createdAt: stamp, updatedAt: stamp },
		{ id: "msg-2", chatId: "chat", branchId: "branch", role: "assistant", authorType: "assistant", position: 2, content: "", state: "completed", createdAt: stamp, updatedAt: stamp },
	]).run();
	const requests = new OpenRouterRequestStore(stores.db);
	const learner = new OpenRouterCacheObservationLearner(stores.openRouterCache);
	return {
		stores,
		requests,
		learner,
		run: () => runOpenRouterCacheBackfill({ chats: stores.chats, traces: stores.traces, requests, learner, db: stores.db }),
	};
}

/** One historical send through the REAL store paths: the ledger row (dispatch
 *  + settle) and the prompt trace, both written the way the live server writes
 *  them. Returns the trace's save stamp — the pass's completion stand-in — so
 *  a later send can order itself strictly after it. */
async function send(fixture: Fixture, options: SendOptions): Promise<number> {
	const {
		requestId, messageId, sentAtMs, turns,
		chatId = "chat",
		branchId = "branch",
		responseId = `gen-${requestId}`,
		generationId = responseId,
		model = MODEL,
		payloadModel,
		inputTokens = 16_000,
		cacheReadTokens = 8_000,
		purpose = "chat",
	} = options;
	fixture.requests.dispatch({
		requestId, providerProfileId: PROFILE, keyRevision: REV, chatId, branchId,
		purpose, sentAt: iso(sentAtMs), freeAttempt: false,
	});
	const settlement: OpenRouterSettlement = { provider: PROVIDER, serviceTier: TIER, pinMismatch: false, firstResponseAt: sentAtMs };
	if (generationId !== null) settlement.generationId = generationId;
	if (inputTokens !== null) settlement.inputTokens = inputTokens;
	if (cacheReadTokens !== undefined) settlement.cacheReadTokens = cacheReadTokens;
	fixture.requests.settle(requestId, settlement);
	const trace: PromptTrace = await fixture.stores.traces.saveTrace({
		chatId,
		branchId,
		messageId,
		model,
		presetName: "preset",
		assembledLayers: [],
		tokenAccounting: {},
		finalPayload: payload(turns, payloadModel === undefined ? {} : { model: payloadModel }),
		activatedLoreEntries: [],
		activatedLoreDetail: [],
		retrievedMemories: [],
		scriptInjections: [],
		latencyMs: 60_000,
		providerResponse: responseId === null
			? { mode: "stream", steps: [{ usage: { inputTokens: 16 } }] }
			: { mode: "stream", steps: [{ response: { id: responseId }, usage: { inputTokens: 16 } }] },
	});
	return Date.parse(trace.createdAt);
}

/** The standard verifiable pair: two chat sends of one branch, the second one
 *  turn longer, dispatched exactly when the first trace was saved — a growing
 *  history with a zero gap (same stamp passes the decision's non-strict
 *  overlap rule), in POOL_KEY. The later dispatch stamp must never sit in the
 *  future of the later trace's own save: an in-memory save lands within
 *  milliseconds, and a row stamped ahead of its trace is a contradiction the
 *  pass refuses. */
async function sendStandardPair(fixture: Fixture): Promise<void> {
	const sentAt1 = Date.now() - 30_000;
	const created1 = await send(fixture, { requestId: "req-1", messageId: "msg-1", sentAtMs: sentAt1, turns: 2 });
	await send(fixture, { requestId: "req-2", messageId: "msg-2", sentAtMs: created1, turns: 3 });
}

function pairRows(fixture: Fixture) {
	return fixture.stores.openRouterCache.listPoolObservations(POOL_KEY);
}

describe("runOpenRouterCacheBackfill — the verified pair", () => {
	test("two traces and two ledger rows that join exactly produce one pair through the real decision and learner", async () => {
		const fixture = await setup();
		await sendStandardPair(fixture);
		const stats = await fixture.run();
		expect(stats.skippedByMarker).toBe(false);
		expect(stats.markedComplete).toBe(true);
		expect(stats.tracesVerified).toBe(2);
		expect(stats.pairsRecorded).toBe(1);
		expect(stats.pairsBlocked).toBe(0);
		// The row lands in its pool and band, counts derived from it — the
		// step-3 learner's own shapes, fed by the real step-2 verdict.
		const rows = pairRows(fixture);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			requestId: "req-2",
			elapsedBand: "under-1m",
			hit: true,
			cachedTokens: 8_000,
			inputTokens: 16_000,
			gapMs: 0,
		});
		expect(rows[0]?.poolKey).toBe(POOL_KEY);
		expect(fixture.learner.counts(POOL_KEY)).toEqual([
			{ band: "under-1m", hits: 1, eligible: 1, cachedTokens: 8_000, inputTokens: 16_000 },
		]);
		expect(fixture.stores.openRouterCache.getLatestObservation("branch")?.requestId).toBe("req-2");
	});

	test("a verified pair the step-2 decision refuses records nothing — the verdict is the real decision's", async () => {
		const fixture = await setup();
		const sentAt1 = Date.now() - 30_000;
		const created1 = await send(fixture, { requestId: "req-1", messageId: "msg-1", sentAtMs: sentAt1, turns: 2, cacheReadTokens: 0 });
		await send(fixture, { requestId: "req-2", messageId: "msg-2", sentAtMs: created1, turns: 3 });
		const stats = await fixture.run();
		// Both requests verify — the refusal is the decision's own rule 2
		// (the previous request reported no cached tokens: previous-missed).
		expect(stats.tracesVerified).toBe(2);
		expect(stats.pairsRefusedByDecision).toBe(1);
		expect(stats.pairsRecorded).toBe(0);
		expect(pairRows(fixture)).toHaveLength(0);
	});
});

describe("runOpenRouterCacheBackfill — the rule-1 refusals", () => {
	test("a trace without a response id produces none", async () => {
		const fixture = await setup();
		const sentAt1 = Date.now() - 30_000;
		const created1 = await send(fixture, { requestId: "req-1", messageId: "msg-1", sentAtMs: sentAt1, turns: 2 });
		await send(fixture, { requestId: "req-2", messageId: "msg-2", sentAtMs: created1, turns: 3, responseId: null, generationId: "gen-req-2" });
		const stats = await fixture.run();
		expect(stats.refusedMissingResponseId).toBe(1);
		expect(stats.tracesVerified).toBe(1); // the first request verifies alone — a cold start
		expect(stats.pairsRecorded).toBe(0);
		expect(pairRows(fixture)).toHaveLength(0);
	});

	test("a response id two traces claim produces none — both stay unknown", async () => {
		const fixture = await setup();
		const sentAt1 = Date.now() - 30_000;
		const created1 = await send(fixture, { requestId: "req-1", messageId: "msg-1", sentAtMs: sentAt1, turns: 2 });
		// Two traces carry the same response id — which payload the row's
		// receipt belongs to is unknowable, so both refuse.
		await send(fixture, { requestId: "req-2", messageId: "msg-2", sentAtMs: created1, turns: 3, responseId: "gen-dup" });
		await send(fixture, { requestId: "req-3", messageId: "msg-2", sentAtMs: created1 + 2_000, turns: 3, responseId: "gen-dup" });
		const stats = await fixture.run();
		expect(stats.refusedAmbiguousId).toBe(2);
		expect(stats.pairsRecorded).toBe(0);
		expect(pairRows(fixture)).toHaveLength(0);
	});

	test("a row without usage produces none", async () => {
		const fixture = await setup();
		const sentAt1 = Date.now() - 30_000;
		const created1 = await send(fixture, { requestId: "req-1", messageId: "msg-1", sentAtMs: sentAt1, turns: 2 });
		await send(fixture, { requestId: "req-2", messageId: "msg-2", sentAtMs: created1, turns: 3, inputTokens: null });
		const stats = await fixture.run();
		expect(stats.refusedNoUsage).toBe(1);
		expect(stats.pairsRecorded).toBe(0);
		expect(pairRows(fixture)).toHaveLength(0);
	});

	test("a trace without a final request payload produces none", async () => {
		const fixture = await setup();
		const sentAt1 = Date.now() - 30_000;
		const created1 = await send(fixture, { requestId: "req-1", messageId: "msg-1", sentAtMs: sentAt1, turns: 2 });
		// The trace exists, its steps carry the response id and the row settles
		// with usage — but its stored finalPayload carries no `messages` array,
		// so there is nothing to hash: the trace refuses and the pair stays
		// unknown.
		fixture.requests.dispatch({ requestId: "req-2", providerProfileId: PROFILE, keyRevision: REV, chatId: "chat", branchId: "branch", purpose: "chat", sentAt: iso(created1), freeAttempt: false });
		fixture.requests.settle("req-2", { generationId: "gen-req-2", provider: PROVIDER, serviceTier: TIER, inputTokens: 16_000, cacheReadTokens: 8_000, firstResponseAt: created1, pinMismatch: false });
		await fixture.stores.traces.saveTrace({
			chatId: "chat", branchId: "branch", messageId: "msg-2", model: MODEL, presetName: "preset",
			assembledLayers: [], tokenAccounting: {}, finalPayload: {}, activatedLoreEntries: [],
			activatedLoreDetail: [], retrievedMemories: [], scriptInjections: [], latencyMs: 60_000,
			providerResponse: { mode: "stream", steps: [{ response: { id: "gen-req-2" }, usage: { inputTokens: 16 } }] },
		});
		const stats = await fixture.run();
		expect(stats.refusedNoPayload).toBe(1);
		expect(stats.tracesVerified).toBe(1); // the first request verifies alone — a cold start
		expect(stats.pairsRecorded).toBe(0);
		expect(pairRows(fixture)).toHaveLength(0);
	});

	test("a trace whose payload and row disagree on the model produces none", async () => {
		const fixture = await setup();
		const sentAt1 = Date.now() - 30_000;
		const created1 = await send(fixture, { requestId: "req-1", messageId: "msg-1", sentAtMs: sentAt1, turns: 2 });
		await send(fixture, { requestId: "req-2", messageId: "msg-2", sentAtMs: created1, turns: 3, payloadModel: "other/model" });
		const stats = await fixture.run();
		expect(stats.refusedModelMismatch).toBe(1);
		expect(stats.pairsRecorded).toBe(0);
		expect(pairRows(fixture)).toHaveLength(0);
	});

	test("a trace and row that disagree on the times produce none", async () => {
		const fixture = await setup();
		const sentAt1 = Date.now() - 30_000;
		const created1 = await send(fixture, { requestId: "req-1", messageId: "msg-1", sentAtMs: sentAt1, turns: 2 });
		// The row claims a dispatch stamp far AFTER its trace was saved — the
		// two records contradict each other about when the request happened.
		await send(fixture, { requestId: "req-2", messageId: "msg-2", sentAtMs: created1 + 1_000_000, turns: 3 });
		const stats = await fixture.run();
		expect(stats.refusedTimesDisagree).toBe(1);
		expect(stats.pairsRecorded).toBe(0);
		expect(pairRows(fixture)).toHaveLength(0);
	});

	test("a row whose first response is missing produces none", async () => {
		const fixture = await setup();
		const sentAt1 = Date.now() - 30_000;
		const created1 = await send(fixture, { requestId: "req-1", messageId: "msg-1", sentAtMs: sentAt1, turns: 2 });
		const sentAt2 = created1 + 1_000;
		fixture.requests.dispatch({ requestId: "req-2", providerProfileId: PROFILE, keyRevision: REV, chatId: "chat", branchId: "branch", purpose: "chat", sentAt: iso(sentAt2), freeAttempt: false });
		// Settled without a first-response stamp: the success path always
		// carries one, so its absence is missing evidence.
		fixture.requests.settle("req-2", { generationId: "gen-req-2", provider: PROVIDER, serviceTier: TIER, inputTokens: 16_000, cacheReadTokens: 8_000, pinMismatch: false });
		await fixture.stores.traces.saveTrace({
			chatId: "chat", branchId: "branch", messageId: "msg-2", model: MODEL, presetName: "preset",
			assembledLayers: [], tokenAccounting: {}, finalPayload: payload(3), activatedLoreEntries: [],
			activatedLoreDetail: [], retrievedMemories: [], scriptInjections: [], latencyMs: 60_000,
			providerResponse: { mode: "stream", steps: [{ response: { id: "gen-req-2" }, usage: { inputTokens: 16 } }] },
		});
		const stats = await fixture.run();
		expect(stats.refusedTimesDisagree).toBe(1);
		expect(stats.pairsRecorded).toBe(0);
		expect(pairRows(fixture)).toHaveLength(0);
	});

	test("two verified requests sharing one millisecond produce none — the stamps cannot order them", async () => {
		const fixture = await setup();
		const tie = Date.now() - 30_000;
		await send(fixture, { requestId: "req-1", messageId: "msg-1", sentAtMs: tie, turns: 2 });
		await send(fixture, { requestId: "req-2", messageId: "msg-2", sentAtMs: tie, turns: 3 });
		const stats = await fixture.run();
		expect(stats.tracesVerified).toBe(2);
		expect(stats.pairsBlocked).toBe(1);
		expect(stats.pairsRecorded).toBe(0);
		expect(pairRows(fixture)).toHaveLength(0);
	});

	test("an intervening ledger row blocks the pair — the live collector would have paired with it", async () => {
		const fixture = await setup();
		const sentAt1 = Date.now() - 30_000;
		const created1 = await send(fixture, { requestId: "req-1", messageId: "msg-1", sentAtMs: sentAt1, turns: 2 });
		// A warm read between the two sends: verified by no trace (warm rows
		// carry no payload), so the true previous member of req-2's pair is
		// unknown and the pair must stay unknown too.
		fixture.requests.dispatch({ requestId: "warm-1", providerProfileId: PROFILE, keyRevision: REV, chatId: "chat", branchId: "branch", purpose: "warm", sentAt: iso(sentAt1 + 1_000), freeAttempt: false });
		fixture.requests.settle("warm-1", { generationId: "gen-warm-1", provider: PROVIDER, serviceTier: TIER, inputTokens: 16_000, cacheReadTokens: 8_000, firstResponseAt: sentAt1 + 1_000, pinMismatch: false });
		await send(fixture, { requestId: "req-2", messageId: "msg-2", sentAtMs: created1, turns: 3 });
		const stats = await fixture.run();
		expect(stats.tracesVerified).toBe(2);
		expect(stats.pairsBlocked).toBe(1);
		expect(stats.pairsRecorded).toBe(0);
		expect(pairRows(fixture)).toHaveLength(0);
	});

	test("an intervening row whose sentAt cannot be parsed blocks the pair — doubt is never a green light", async () => {
		const fixture = await setup();
		const sentAt1 = Date.now() - 30_000;
		const created1 = await send(fixture, { requestId: "req-1", messageId: "msg-1", sentAtMs: sentAt1, turns: 2 });
		// The row exists between the two members but its dispatch stamp is
		// unreadable: it cannot be placed inside or outside the pair, so by the
		// module's own rule (any doubt leaves the pair unknown) it blocks.
		fixture.requests.dispatch({ requestId: "warm-bad", providerProfileId: PROFILE, keyRevision: REV, chatId: "chat", branchId: "branch", purpose: "warm", sentAt: "not-a-stamp", freeAttempt: false });
		fixture.requests.settle("warm-bad", { generationId: "gen-warm-bad", provider: PROVIDER, serviceTier: TIER, inputTokens: 16_000, cacheReadTokens: 8_000, pinMismatch: false });
		await send(fixture, { requestId: "req-2", messageId: "msg-2", sentAtMs: created1, turns: 3 });
		const stats = await fixture.run();
		expect(stats.tracesVerified).toBe(2);
		expect(stats.pairsBlocked).toBe(1);
		expect(stats.pairsRecorded).toBe(0);
		expect(pairRows(fixture)).toHaveLength(0);
	});
});

describe("runOpenRouterCacheBackfill — once, and idempotent", () => {
	test("a rerun after a crash before the marker records nothing new — pairs are recorded by id", async () => {
		const fixture = await setup();
		await sendStandardPair(fixture);
		const first = await fixture.run();
		expect(first.pairsRecorded).toBe(1);
		const countsBefore = fixture.learner.counts(POOL_KEY);
		// A crash before the marker left the pass undone: the next boot reruns
		// it. Recording is idempotent by pair id, so the counts stand.
		fixture.stores.db.$client.query("DELETE FROM app_data_migrations WHERE name = ?").run(MARKER_NAME);
		const second = await fixture.run();
		expect(second.skippedByMarker).toBe(false);
		expect(second.pairsRecorded).toBe(1);
		expect(pairRows(fixture)).toHaveLength(1);
		expect(fixture.learner.counts(POOL_KEY)).toEqual(countsBefore);
	});

	test("the completion marker stops a second run", async () => {
		const fixture = await setup();
		await sendStandardPair(fixture);
		const first = await fixture.run();
		expect(first.markedComplete).toBe(true);
		const second = await fixture.run();
		expect(second.skippedByMarker).toBe(true);
		expect(second.chatsScanned).toBe(0);
		expect(second.tracesConsidered).toBe(0);
		expect(pairRows(fixture)).toHaveLength(1);
	});
});

describe("runOpenRouterCacheBackfill — per-branch isolation", () => {
	test("one branch's failure abandons nothing: the chat's other branches still record, and the stats name the failed branch", async () => {
		const fixture = await setup();
		// A second branch of the same chat, with the message rows its traces' FKs hang off.
		const stamp = new Date(Date.now()).toISOString();
		fixture.stores.db.insert(chatBranches).values({ id: "branch-2", chatId: "chat", label: "Second", createdAt: stamp }).run();
		fixture.stores.db.insert(messages).values([
			{ id: "msg-b2-1", chatId: "chat", branchId: "branch-2", role: "assistant", authorType: "assistant", position: 1, content: "", state: "completed", createdAt: stamp, updatedAt: stamp },
			{ id: "msg-b2-2", chatId: "chat", branchId: "branch-2", role: "assistant", authorType: "assistant", position: 2, content: "", state: "completed", createdAt: stamp, updatedAt: stamp },
		]).run();
		// A verifiable pair on EACH branch — and the first branch's trace read
		// throws: the corrupt-data shape the per-branch isolation exists for.
		const sentAt1 = Date.now() - 30_000;
		const createdF1 = await send(fixture, { requestId: "req-f1", messageId: "msg-1", sentAtMs: sentAt1, turns: 2 });
		await send(fixture, { requestId: "req-f2", messageId: "msg-2", sentAtMs: createdF1, turns: 3 });
		const createdG1 = await send(fixture, { requestId: "req-g1", messageId: "msg-b2-1", branchId: "branch-2", sentAtMs: sentAt1, turns: 2 });
		await send(fixture, { requestId: "req-g2", messageId: "msg-b2-2", branchId: "branch-2", sentAtMs: createdG1, turns: 3 });
		const traces = fixture.stores.traces;
		const stats = await runOpenRouterCacheBackfill({
			chats: fixture.stores.chats,
			traces: {
				listTraceResponseMeta: (chatId, branchId, createdAfter) => {
					if (branchId === "branch") throw new Error("unreadable trace index");
					return traces.listTraceResponseMeta(chatId, branchId, createdAfter);
				},
				getTrace: (id) => traces.getTrace(id),
			},
			requests: fixture.requests,
			learner: fixture.learner,
			db: fixture.stores.db,
		});
		// The failure is named by BRANCH id (the field's own name), the pass went on, and
		// the second branch's pair recorded through the real decision and learner.
		expect(stats.failedBranchIds).toEqual(["branch"]);
		expect(stats.processedBranchIds).toEqual(["branch", "branch-2"]);
		expect(stats.pairsRecorded).toBe(1);
		expect(stats.markedComplete).toBe(true);
		expect(pairRows(fixture)).toHaveLength(1);
		expect(fixture.learner.counts(POOL_KEY)).toHaveLength(1);
	});
});

describe("runOpenRouterCacheBackfill — per-chat isolation of the branch listing", () => {
	test("a chat whose branch listing throws skips that chat: the pass completes, the marker is written, the other chats' pairs are recorded", async () => {
		const fixture = await setup();
		// A second chat with its own branch, message rows and one verifiable pair;
		// the FIRST chat's branch listing throws — the shape the loop header left
		// unguarded before the final fix unit: the whole pass aborted with no
		// marker, so every boot retried it.
		const stamp = new Date(Date.now()).toISOString();
		fixture.stores.db.insert(characters).values({ id: "character-chat-2", name: "Backfill 2", createdAt: stamp, updatedAt: stamp }).run();
		fixture.stores.db.insert(chats).values({ id: "chat-2", characterId: "character-chat-2", activeBranchId: "branch-c2", title: "Backfill 2", createdAt: stamp, updatedAt: stamp }).run();
		fixture.stores.db.insert(chatBranches).values({ id: "branch-c2", chatId: "chat-2", label: "Second chat", createdAt: stamp }).run();
		fixture.stores.db.insert(messages).values([
			{ id: "msg-c2-1", chatId: "chat-2", branchId: "branch-c2", role: "assistant", authorType: "assistant", position: 1, content: "", state: "completed", createdAt: stamp, updatedAt: stamp },
			{ id: "msg-c2-2", chatId: "chat-2", branchId: "branch-c2", role: "assistant", authorType: "assistant", position: 2, content: "", state: "completed", createdAt: stamp, updatedAt: stamp },
		]).run();
		const sentAt1 = Date.now() - 30_000;
		const created1 = await send(fixture, { requestId: "req-c2-1", messageId: "msg-c2-1", chatId: "chat-2", branchId: "branch-c2", sentAtMs: sentAt1, turns: 2 });
		await send(fixture, { requestId: "req-c2-2", messageId: "msg-c2-2", chatId: "chat-2", branchId: "branch-c2", sentAtMs: created1, turns: 3 });
		const chatsSeam = fixture.stores.chats;
		const stats = await runOpenRouterCacheBackfill({
			chats: {
				listAll: () => chatsSeam.listAll(),
				getBranches: (chatId) => {
					if (chatId === "chat") return Promise.reject(new Error("branch listing exploded"));
					return chatsSeam.getBranches(chatId);
				},
			},
			traces: fixture.stores.traces,
			requests: fixture.requests,
			learner: fixture.learner,
			db: fixture.stores.db,
		});
		// The failing chat is named by id, the pass went ON — the other chat's pair
		// recorded through the real decision and learner — and the marker stands,
		// so no boot retries the pass over one chat's listing.
		expect(stats.failedChatIds).toEqual(["chat"]);
		expect(stats.chatsScanned).toBe(2);
		expect(stats.pairsRecorded).toBe(1);
		expect(stats.markedComplete).toBe(true);
		expect(pairRows(fixture)).toHaveLength(1);
		expect(fixture.learner.counts(POOL_KEY)).toHaveLength(1);
	});
});

describe("runOpenRouterCacheBackfill — nothing prompt-shaped persists", () => {
	test("the stored rows hold hashes, numbers and ids only — no text leaves the traces", async () => {
		const fixture = await setup();
		await sendStandardPair(fixture);
		const stats = await fixture.run();
		expect(stats.pairsRecorded).toBe(1);
		const rows = pairRows(fixture);
		expect(rows).toHaveLength(1);
		// The row's contents, asserted field by field: anonymous pool
		// statistics, never payload fragments.
		expect(rows[0]).toMatchObject({
			requestId: "req-2",
			poolKey: `${MODEL}|${PROVIDER}|${TIER}|growing-history|16k-32k|4k-16k`,
			elapsedBand: "under-1m",
			hit: true,
			cachedTokens: 8_000,
			inputTokens: 16_000,
			gapMs: 0,
		});
		const dump = JSON.stringify({
			pairs: rows,
			latest: fixture.stores.openRouterCache.listLatestObservations(),
		});
		expect(dump).not.toContain(SECRET_PROMPT);
		expect(dump).not.toContain("a later turn");
		// The persisted latest observation's fingerprint is its format
		// version, truncated hashes and byte counts only.
		const latest = fixture.stores.openRouterCache.getLatestObservation("branch");
		expect(latest?.fingerprintJson.version).toBe(OPENROUTER_FINGERPRINT_FORMAT_VERSION);
		expect(latest?.fingerprintJson.head.every((hash) => /^[0-9a-f]{32}$/.test(hash))).toBe(true);
	});
});

describe("runOpenRouterCacheBackfill — offline", () => {
	const realFetch = globalThis.fetch;
	let calls = 0;

	beforeEach(() => {
		calls = 0;
		// Bun's fetch type carries a preconnect member — the stub counts and
		// refuses both the call and the preconnect, so any network reach fails
		// loudly and the counter catches either path.
		globalThis.fetch = Object.assign(
			async () => {
				calls += 1;
				throw new Error("the backfill must not touch the network");
			},
			{
				preconnect: () => {
					calls += 1;
					throw new Error("the backfill must not touch the network");
				},
			},
		);
	});
	afterEach(() => {
		globalThis.fetch = realFetch;
	});
	afterAll(() => {
		globalThis.fetch = realFetch;
	});

	test("the fixture transport receives no call during the pass", async () => {
		const fixture = await setup();
		await sendStandardPair(fixture);
		const stats = await fixture.run();
		expect(stats.pairsRecorded).toBe(1);
		expect(calls).toBe(0);
	});
});
