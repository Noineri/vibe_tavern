/**
 * BR-13b — `ObjectiveService.hasInFlightWork()`, the busy answer's Objective
 * slot, driven against the REAL service with a blocking injected `execute`
 * (the same DI boundary as objective-service.test.ts's auto-check suite; the
 * typed store/runtime doubles come from the shared builders).
 *
 * Pin: an auto-check parked inside its LLM call keeps the busy read true —
 * the check runs on the LLM coordinator lane, and a queued-or-running lane
 * task is in-flight write work; the settle (check + its state commit)
 * releases it. The wait is deterministic: `entered` resolves from INSIDE the
 * injected execute, which runs on the coordinator lane — so once it fires,
 * the lane entry is guaranteed live. Nothing here touches process-global
 * state.
 */
import { describe, expect, it } from "bun:test";
import type { ObjectiveState } from "@vibe-tavern/domain";
import type { PromptAssemblyContext } from "@vibe-tavern/prompt-pipeline";
import type { ProviderProfileService } from "../src/domain/providers/provider-profile-service.js";
import type { GenerationResult, ProviderExecutionInput } from "../src/infrastructure/ai/provider-execution-types.js";
import { ObjectiveService } from "../src/domain/insights/objective-service.js";
import { makeMessageRow, makeObjectiveChatRow, makeObjectiveStores, makeSessionRuntime } from "./insights-test-builders.js";
import { makeProviderProfileRow } from "./copilot-test-builders.js";
import { strictTestDouble } from "./strict-test-double.js";

const context: PromptAssemblyContext = {
  identity: { chatId: "chat_1" },
  character: { id: "char_1", name: "Aria", description: "A fire mage." },
  chat: {
    recentMessages: [{ id: "m1", role: "user", content: "I draw my sword." }],
  },
} as PromptAssemblyContext;

const trigger = () => ({ chatId: "chat_1", branchId: "branch_1", messageId: "message_1" });

/** The persisted state the auto-check gate reads: tracker ON, cadence 1,
 *  one ACTIVE task (the route-mode check target — no target, no check). */
const baseState: Partial<ObjectiveState> = {
  mode: "route",
  objectiveDescription: "Defeat the warlord",
  tasks: [{ id: "t1", description: "Draw the sword", status: "active" }],
  longTermGoal: null,
  shortTermGoals: [],
  autoCheckFrequency: 1,
  contextWindow: 10,
  injectionDepth: 1,
  generatePrompt: "",
  checkPrompt: "",
  injectPrompt: "",
};

/** The service over the shared double builders, with the injected `execute`
 *  the test hands in (the parked provider call). */
function makeService(execute: (input: ProviderExecutionInput) => Promise<GenerationResult>): ObjectiveService {
  let state: Partial<ObjectiveState> = baseState;
  const stores = makeObjectiveStores({
    chats: {
      getById: async () => makeObjectiveChatRow(state, { objectiveEnabled: true }),
      updateInsightsObjectiveState: async (_id, input) => {
        if (input.insightsObjectiveState !== undefined) state = { ...input.insightsObjectiveState };
        return makeObjectiveChatRow(state, { objectiveEnabled: true });
      },
    },
    messages: { getMessages: async () => [makeMessageRow({ id: "a0", role: "assistant", position: 0 })] },
  });
  return new ObjectiveService(
    stores,
    makeSessionRuntime({ chatLifecycle: { buildPipelineContext: async () => ({ context }) } }),
    strictTestDouble<ProviderProfileService>(
      { resolveActiveProviderProfile: async () => makeProviderProfileRow({ id: "prof_1", defaultModel: "gpt-test" }) },
      "ProviderProfileService (objective busy flag)",
    ),
    execute,
    async () => "BASE-INSTRUCTION",
  );
}

describe("ObjectiveService.hasInFlightWork (BR-13b)", () => {
  it("is quiet on a fresh service", () => {
    const service = makeService(async () => ({ text: '{"completed":true}' }) as GenerationResult);
    expect(service.hasInFlightWork()).toBe(false);
  });

  it("is busy while the auto-check's LLM call is parked and quiet after it settles", async () => {
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    let release!: (value: GenerationResult) => void;
    const parked = new Promise<GenerationResult>((resolve) => {
      release = resolve;
    });
    const service = makeService(async () => {
      enteredResolve();
      return parked;
    });
    const check = service.triggerAutoCheck(trigger());
    await entered; // the LLM call runs INSIDE the coordinator lane's task
    expect(service.hasInFlightWork()).toBe(true);
    release({ text: '{"completed":true}' } as GenerationResult);
    await check;
    expect(service.hasInFlightWork()).toBe(false);
  });
});
