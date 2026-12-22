/**
 * BR-13b — the server's ONE busy answer (server-busy.ts) and the two
 * runtime seams it reads directly.
 *
 * The composition is pinned as a slot matrix: every registry family the
 * answer reads flips it to busy while it has work and leaves it quiet when
 * it has none, and a family the wiring does not hand over contributes "not
 * busy" (the readers are optional by contract — server-busy.ts's header
 * names each family and the candidates deliberately not read). Two slots
 * are additionally pinned against their REAL registries: the shared
 * agent-run registry (a turn parked inside its generator keeps the answer
 * busy; exhaustion releases it) and the chat generation queue's pump lanes
 * (`kick` registers the lane synchronously, so the busy read is
 * deterministic; the lane exits when the queue finds no pending job).
 *
 * No process-global state: every registry and queue here is a locally
 * constructed instance — nothing to snapshot or restore.
 */
import { describe, expect, it } from "bun:test";
import type { StoreContainer } from "@vibe-tavern/db";
import { AgentRunRegistry } from "../src/domain/agent/agent-run-registry.js";
import { ChatGenerationQueue } from "../src/domain/chat/chat-generation-queue.js";
import { strictTestDouble } from "./strict-test-double.js";
import { createServerBusyAnswer, type ServerBusyReaders } from "../src/server/server-busy.js";

/** The reader slots of the busy answer, in the module's own order. */
const BUSY_READER_KEYS = [
	"agentTurnsActive",
	"chatQueueLanesActive",
	"manualSummariesActive",
	"objectiveBackgroundJobsActive",
	"sceneBackgroundJobsActive",
	"storyPlanFollowBacksActive",
] as const satisfies readonly (keyof ServerBusyReaders)[];

describe("createServerBusyAnswer — the slot matrix", () => {
	it("answers busy when any single registry family has work", () => {
		for (const key of BUSY_READER_KEYS) {
			const readers = { [key]: () => true } satisfies ServerBusyReaders;
			expect(createServerBusyAnswer(readers)(), key).toBe(true);
		}
	});

	it("answers not busy when every handed-over family is quiet", () => {
		const readers: ServerBusyReaders = {
			agentTurnsActive: () => false,
			chatQueueLanesActive: () => false,
			manualSummariesActive: () => false,
			objectiveBackgroundJobsActive: () => false,
			sceneBackgroundJobsActive: () => false,
			storyPlanFollowBacksActive: () => false,
		};
		expect(createServerBusyAnswer(readers)()).toBe(false);
	});

	it("a dependency left out answers not busy", () => {
		// Only the agent-turn family wired: the five absent readers must not
		// turn the answer busy — absent means "not busy", never "unknown".
		const answer = createServerBusyAnswer({ agentTurnsActive: () => false });
		expect(answer()).toBe(false);
	});
});

describe("the shared agent-run registry slot — the real registry", () => {
	it("a turn parked inside its generator keeps the answer busy; exhaustion releases it", async () => {
		const registry = new AgentRunRegistry<{ kind: string }>();
		let releaseTurn: () => void = () => {};
		const parked = new Promise<void>((resolve) => {
			releaseTurn = resolve;
		});
		const handle = registry.start("agent:thread-1", { kind: "rp" }, async function* () {
			await parked;
		});
		const answer = createServerBusyAnswer({ agentTurnsActive: () => registry.active().length > 0 });
		// The start reserves the slot synchronously, before any user code runs.
		expect(answer()).toBe(true);
		releaseTurn();
		await handle.done;
		expect(answer()).toBe(false);
	});
});

describe("the chat generation queue slot — the real pump lanes", () => {
	it("a live lane keeps the answer busy; the lane's exit releases it", async () => {
		const queue = new ChatGenerationQueue({
			stores: strictTestDouble<Pick<StoreContainer, "chats" | "messages" | "chatGenerationJobs">>(
				{ chatGenerationJobs: { nextPending: async () => null } },
				"ChatGenerationQueue stores (server-busy)",
			),
			registry: new AgentRunRegistry(),
			start: async () => {
				throw new Error("no pending job exists — nothing may start");
			},
			regenerate: async function* () {
				yield { event: "finish", data: "{}" };
			},
		});
		const answer = createServerBusyAnswer({ chatQueueLanesActive: () => queue.hasActiveLanes() });
		expect(answer()).toBe(false);
		// kick registers the lane synchronously (before its first pump await),
		// so the busy read right after the call is deterministic.
		const lane = queue.kick("chat_1");
		expect(answer()).toBe(true);
		await lane;
		expect(answer()).toBe(false);
	});
});
