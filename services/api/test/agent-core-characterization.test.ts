/**
 * Agent-core characterization pins (AGENT_SHELL_PLAN, unit AS-1 — TEST-ONLY).
 *
 * These pins exist so the upcoming AS-2 extraction moves code WITHOUT SILENT
 * DRIFT: a pin that passes while real behavior changed is worse than no pin.
 * Therefore every comparison below is byte-exact (no whitespace/timestamp
 * normalization) and every fixture is a committed file, not an inline string.
 *
 * What is REUSED from existing pins (not duplicated here):
 * - experience-copilot-prompt.test.ts — zero-plan/zero-digest/zero-attached
 *   byte-identity (SHA-256 `667bf04b…`; re-captured 2026-10-16 with this
 *   file's fixture for an intentional prompt change — base.md gained the
 *   observation limits + specialist-skill routing, interactive-visual.md the
 *   HTML/CSS-first rule and the wiring-only note; re-captured again 2026-10-17
 *   when base.md gained the scope-ownership / user-setup-steps constraint
 *   after a copilot session removed a requested model seat), the SS-4B untrusted skip-note
 *   contains-pins, and the plan-section rendering contains-pins.
 * - experience-copilot-tools.test.ts — "all ten tools are present by default"
 *   (builder-level key list) and the full SS-4B refusal/marker suite.
 * - experience-copilot-stream.test.ts — the fake-provider + fake-store seam
 *   pattern this file mirrors, and the TF-3 persistence-order pin.
 *
 * What is NEWLY pinned here:
 * (a) A fixed experience input (script row, rules, visual, a 3-turn history
 *     with one tool call, an agent plan, the builtin profile) produces a
 *     system message BYTE-IDENTICAL to the committed fixture
 *     `fixtures/agent-core-system-prompt.md` (exact equality).
 *     S2-0a: the fixture is the prompt assembled over STAND-IN assets
 *     (`fixtures/copilot-prompt-stand-in-assets.ts`, one marker text per asset
 *     `.md`), so it pins how the prompt is assembled — section order, the
 *     code-built blocks — and stays green when only asset prose changes.
 *     The "carries every fixed input" smoke test below still runs over the
 *     REAL assets, as before.
 * (b) The tool-name list the STREAM passes to the model for the builtin
 *     profile, taken from the real code path (captured `streamText` opts —
 *     never hand-written from docs).
 * (c) The SSE event sequence (TYPES AND ORDER only) for one turn whose fake
 *     provider calls edit_buffer then answers.
 * (d) The UNTRUSTED variant (rulesTrusted=false, SCRIPT_SAFETY SS-4B):
 *     trusted vs untrusted snapshots differ, no contract summary renders,
 *     the tool surface is unchanged, run_test refuses, and the untrusted
 *     stream turn keeps the same event order.
 */

import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { join } from "node:path";
import { setTokenCountFn } from "@vibe-tavern/prompt-pipeline";
import type { LanguageModel } from "ai";
import { brandId, type AgentPlan, type ExperienceCopilotMessageId } from "@vibe-tavern/domain";
import type {
  ProviderProfile,
  ScriptRow,
  ExperienceVisualRow,
  ExperienceCopilotStore,
  ExperienceCopilotThread,
  ExperienceCopilotMessage,
  AppendMessageInput,
} from "@vibe-tavern/db";
import { assembleExperienceCopilotPrompt } from "../src/domain/interactive/copilot/experience-copilot-prompt.js";
import { withStandInAssets } from "./fixtures/copilot-prompt-stand-in-assets.js";
import { makeProviderProfileRow } from "./copilot-test-builders.js";
import type { AgentHistoryMessage as ExperienceCopilotHistoryMessage } from "../src/domain/agent/agent-prompt.js";
import { resolveBuiltinCopilotProfile } from "../src/domain/interactive/copilot/experience-copilot-module.js";
import {
  buildExperienceCopilotTools,
  type ExperienceCopilotRunTestDigest,
} from "../src/domain/interactive/copilot/experience-copilot-tools.js";
import {
  streamExperienceCopilot,
  type ExperienceCopilotStreamDeps,
  type ExperienceCopilotStreamEvent,
} from "../src/domain/interactive/copilot/experience-copilot-stream.js";
import { strictTestDouble } from "./strict-test-double.js";
import { makeStreamTextDouble, type FakeStreamTextTurn, type StreamTextCall, type StreamTextPart } from "./provider-boundary-test-builders.js";

// ─── Determinism ─────────────────────────────────────────────────────────────
// Char-length token counting (mirrors experience-copilot-prompt.test.ts) so
// token accounting is a pure function of the fixed input. Restored to the
// unset-equivalent in afterAll: estimateTokens is process-global under
// bun:test and sibling files expect the unset behavior.
beforeEach(() => {
  setTokenCountFn((text: string) => text.length);
});
afterAll(() => {
  setTokenCountFn(() => 0);
});

// ─── Fixed experience input (fully deterministic: fixed ids, no timestamps,
// no digests, no randomness — the rules body never touches context.random) ───

const COUNTER_RULES = `context.experience.register({
  apiVersion: 1,
  manifest: { id: "counter", name: "Counter" },
  capabilities: [],
  create() { return { count: 0 }; },
  project(context) { return { count: context.state.count }; },
  actions() { return [{ type: "increment" }]; },
  reduce(context, action) {
    if (action.type === "increment") return { state: { count: context.state.count + 1 }, status: "active", events: [] };
    return { state: context.state, status: "active", events: [] };
  }
});`;

const VISUAL_SOURCE = `// AS-1 fixed visual buffer
canvas.text('count: ' + projection.count);`;

function makeScriptRow(overrides: Partial<ScriptRow> = {}): ScriptRow {
  return {
    id: "script_as1_1",
    name: "AS-1 Counter",
    description: "Fixed script row for the AS-1 characterization pins.",
    code: COUNTER_RULES,
    enabled: true,
    scriptKind: "interactive",
    origin: "in_app",
    firstEnabledAt: null,
    creationIntentId: null,
    scopeType: "global",
    sortOrder: 0,
    characterId: null,
    personaId: null,
    chatId: null,
    defaultVisualId: "vis_as1_1",
    copilotProfileId: null,
    extensions: {},
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const VISUAL_ROW: ExperienceVisualRow = {
  id: "vis_as1_1",
  name: "AS-1 Card",
  source: VISUAL_SOURCE,
  sourceHash: "as1-fixed-hash",
  apiVersion: 1,
  compatibleManifestIds: [],
  scopeType: "global",
  characterId: null,
  personaId: null,
  chatId: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const BOUND_VISUALS = [{ id: "vis_as1_1", name: "AS-1 Card", kind: "card" }] as const;

// Three turns: user request, assistant + one run_test tool call, tool result,
// then the user's follow-up. Fixed toolCallId; fixed tool-result payload.
const HISTORY_3TURN: ExperienceCopilotHistoryMessage[] = [
  { role: "user", content: "Help me build a counter experience." },
  {
    role: "assistant",
    content: "I'll validate the current rules first.",
    toolCalls: [
      { type: "tool-call", toolCallId: "call_as1_1", toolName: "run_test", input: {} },
    ],
  },
  {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "call_as1_1",
        toolName: "run_test",
        output: { type: "text", value: '{"ok":true,"status":"active","revision":0}' },
      },
    ],
  },
  { role: "user", content: "Great, now add a reset action." },
];

const PLAN: AgentPlan = {
  goal: "Build the counter experience",
  constraints: ["Keep the reducer deterministic"],
  tasks: [
    { id: "as1-rules", title: "Write the rules buffer", body: "AS-1 ACTIVE BODY", status: "active" },
    { id: "as1-reset", title: "Add the reset action", body: "AS-1 PENDING BODY", status: "pending" },
  ],
};

const FIXTURE_PATH = join(import.meta.dir, "fixtures", "agent-core-system-prompt.md");

/**
 * The committed fixture, line endings normalized to `\n` — the same
 * normalization `loadPromptAsset` applies to the assets. A Windows checkout
 * with `core.autocrlf=true` materializes this file with CRLF while the
 * assembled prompt is LF; the pin is about content, not the checkout's EOL.
 */
async function readFixture(): Promise<string> {
  return (await Bun.file(FIXTURE_PATH).text()).replace(/\r\n?/g, "\n");
}

// ─── Fake provider + fake store (mirrors experience-copilot-stream.test.ts) ──
// `streamText` is a deps seam (never mock.module("ai")); each test sets
// `streamTextImpl` and makeDeps injects it.

let streamTextImpl: ((options: StreamTextCall) => FakeStreamTextTurn) | undefined;
let capturedStreamOpts: { tools?: Record<string, unknown>; messages?: Array<{ role: string; content: unknown }> } | null = null;

beforeEach(() => {
  streamTextImpl = undefined;
  capturedStreamOpts = null;
});

function createFakeStore(
  thread: ExperienceCopilotThread,
): ExperienceCopilotStore & { messages: ExperienceCopilotMessage[] } {
  const messages: ExperienceCopilotMessage[] = [];
  let counter = 0;
  const now = () => new Date(Date.parse("2026-01-01T00:00:00.000Z") + counter++ * 1000).toISOString();
  // The strict double keeps the provided member shapes compiler-checked and
  // makes every unprovided member a labeled throw instead of a silent
  // `undefined` read (the erasure class this replaces).
  return strictTestDouble<ExperienceCopilotStore & { messages: ExperienceCopilotMessage[] }>(
    {
      messages,
      async getActive() { return null; },
      async getById() { return thread; },
      async listSessions() { return [thread]; },
      async startNewSession() { return thread; },
      async activate() { return thread; },
      async archive() { return thread; },
      async listMessages() { return [...messages]; },
      async appendMessage(_threadId: string, input: AppendMessageInput) {
        const msg: ExperienceCopilotMessage = {
          id: brandId<ExperienceCopilotMessageId>(`msg_as1_${counter++}`),
          threadId: thread.id,
          role: input.role,
          content: input.content ?? "",
          toolCallsJson: input.toolCallsJson ?? null,
          toolCallId: input.toolCallId ?? null,
          reasoning: input.reasoning ?? null,
          reasoningDurationMs: input.reasoningDurationMs ?? null,
          seq: null,
          createdAt: now(),
        };
        messages.push(msg);
        return msg;
      },
      async updateContextMetrics() {},
      async getAutoCompact() { return true; },
      async setAutoCompact() {},
      async updateTodo() {},
      async setToolResultOutput() { return null; },
    },
    "AS-1 fake copilot store",
  );
}

function makeProfile(): ProviderProfile {
  return makeProviderProfileRow({
    id: "prov_as1",
    name: "AS-1 Test",
    providerPreset: "openai",
    endpoint: "http://test",
    apiKey: "key",
    defaultModel: "test-model",
    contextBudget: null,
    pinContextBudget: false,
    bindPerModel: false,
    modelFreeOnly: false,
    modelGroupByOwner: false,
    maxTokens: 2000,
    temperature: 0.3,
    topP: 1,
    topK: 0,
    minP: 0,
    topA: 0,
    typicalP: 1,
    tfsZ: 1,
    repeatLastN: 0,
    mirostat: 0,
    mirostatTau: 5,
    mirostatEta: 0.1,
    dryMultiplier: 0,
    dryBase: 1.75,
    dryAllowedLength: 2,
    xtcThreshold: 0.1,
    xtcProbability: 0,
    frequencyPenalty: 0,
    presencePenalty: 0,
    repetitionPenalty: 1,
    stopSequences: [],
    seed: null,
    reasoningEffort: "auto",
    showReasoning: false,
    streamResponse: true,
    customSamplers: false,
    proxyMode: "inherit",
    proxyId: null,
    isActive: true,
    visionModel: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
}

function makeThread(scriptId: string | null = "script_as1_1"): ExperienceCopilotThread {
  return {
    id: "thread_as1_1",
    scriptId,
    draftSessionId: null,
    title: "AS-1 thread",
    archivedAt: null,
    contextMetrics: null,
    contextLinks: [],
    todo: [],
    lastProviderProfileId: null,
    lastModel: null,
    autoCompact: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function makeDeps(
  store: ExperienceCopilotStore,
  overrides: Partial<ExperienceCopilotStreamDeps> = {},
): ExperienceCopilotStreamDeps {
  const profile = makeProfile();
  return {
    store,
    agentPlans: {
      get: async () => PLAN,
      save: async () => {},
    },
    getScript: async () => null,
    getBoundVisualIds: async () => [],
    getVisual: async () => null,
    getProviderProfile: async () => profile,
    getEffectiveProviderProfile: async () => profile,
    resolveModel: () => ({}) as LanguageModel,
    // The deps seam declares `streamText?:` — the per-test impl (undefined on
    // non-streaming pins) rides the optionality cast-free, wrapped in the
    // typed streamText double that adapts the fake turn to the SDK's result
    // shape the generic loop consumes.
    ...(streamTextImpl !== undefined
      ? { streamText: makeStreamTextDouble(streamTextImpl, "AS-1 streamText") }
      : {}),
    ...overrides,
  };
}

function capturingFake(parts: StreamTextPart[]): (options: StreamTextCall) => FakeStreamTextTurn {
  return (options) => {
    capturedStreamOpts = options;
    return { parts };
  };
}

async function collect(
  stream: AsyncGenerator<ExperienceCopilotStreamEvent>,
): Promise<Array<{ event: string; data: unknown }>> {
  const events: Array<{ event: string; data: unknown }> = [];
  for await (const chunk of stream) {
    events.push({ event: chunk.event, data: JSON.parse(chunk.data) });
  }
  return events;
}

// Stable summary: event types in order; tool events carry the tool NAME
// (stable), never ids/args/outputs/deltas (volatile).
function summarizeEvents(events: Array<{ event: string; data: unknown }>): string[] {
  return events.map((e) => {
    if (e.event === "tool-call" || e.event === "tool-result") {
      return `${e.event}:${(e.data as { toolName: string }).toolName}`;
    }
    return e.event;
  });
}

// The fake stream parts, typed to the SDK's real part union (the shapes the
// loop's mapper walks): `text-delta` requires an `id`, and the tool parts
// carry the typed call/result members (`input` on a result is required by the
// SDK union but never read by the pinned paths).
const textDelta = (text: string): StreamTextPart => ({ type: "text-delta", id: "as1-text", text });
const toolCall = (toolCallId: string, toolName: string, args: Record<string, unknown>): StreamTextPart =>
  ({ type: "tool-call", toolCallId, toolName, input: args });
const toolResult = (toolCallId: string, toolName: string, output: unknown): StreamTextPart =>
  ({ type: "tool-result", toolCallId, toolName, input: {}, output });

// The AI-SDK tool-call context argument: annotated directly with the tool's
// own execute parameter type — no tool under test reads beyond the required
// `toolCallId`/`messages`/`context` members (the `context` value is typed
// `any` at the SDK's ToolSet boundary; the executes close over their opts).
type CopilotToolCallCtx = Parameters<
  NonNullable<(ReturnType<typeof buildExperienceCopilotTools>)["run_test"]["execute"]>
>[1];
const toolCtx: CopilotToolCallCtx = { toolCallId: "t", messages: [], context: undefined };

// ─── (a) Fixed input → byte-identical system message ─────────────────────────

describe("AS-1 (a) — fixed experience input pins the assembled system message", () => {
  /** Real assets by default; `overStandIns` swaps in the S2-0a marker texts. */
  async function assembleTrusted(overStandIns = false): Promise<string> {
    const run = async () => {
      const profile = await resolveBuiltinCopilotProfile();
      const result = await assembleExperienceCopilotPrompt({
        history: HISTORY_3TURN,
        rules: makeScriptRow().code,
        visual: VISUAL_SOURCE,
        boundVisuals: [...BOUND_VISUALS],
        step: "visual",
        profile,
        plan: PLAN,
      });
      return result.systemMessage;
    };
    return overStandIns ? withStandInAssets(run) : run();
  }

  test("assembly is deterministic: two consecutive assemblies are byte-identical", async () => {
    expect(await assembleTrusted()).toBe(await assembleTrusted());
  });

  test("system message over the stand-in assets is byte-identical to the committed fixture file", async () => {
    const systemMessage = await assembleTrusted(true);
    expect(systemMessage).toBe(await readFixture());
  });

  test("the pinned assembly carries every fixed input (smoke over the snapshot)", async () => {
    const systemMessage = await assembleTrusted();
    expect(systemMessage).toContain("MINI-APP ASSISTANT");
    expect(systemMessage).toContain("Authoring step: **visual**");
    expect(systemMessage).toContain("canvas.text");
    expect(systemMessage).toContain("AS-1 Card");
    expect(systemMessage).toContain("choose method: absent");
    expect(systemMessage).toContain("Goal: Build the counter experience");
    expect(systemMessage).toContain("AS-1 ACTIVE BODY");
    expect(systemMessage).not.toContain("AS-1 PENDING BODY");
  });
});

// ─── (b) Tool-name list the stream passes to the model (builtin profile) ─────

describe("AS-1 (b) — stream tool surface for the builtin profile", () => {
  test("the stream passes all ten tools (post plan-mode: plan/read_plan/todo)", async () => {
    const script = makeScriptRow();
    const store = createFakeStore(makeThread(script.id));
    streamTextImpl = capturingFake([textDelta("ok")]);

    await collect(
      streamExperienceCopilot(
        { threadId: "thread_as1_1", content: "tweak the visual", providerProfileId: "prov_as1" },
        makeDeps(store, {
          getScript: async (id) => (id === script.id ? script : null),
          getBoundVisualIds: async () => [VISUAL_ROW.id],
          getVisual: async (id) => (id === VISUAL_ROW.id ? VISUAL_ROW : null),
        }),
      ),
    );

    expect(capturedStreamOpts).not.toBeNull();
    // From the real code path (captured streamText opts) — never hand-written.
    expect(Object.keys(capturedStreamOpts!.tools ?? {}).sort()).toEqual([
      "ask_user",
      "edit_buffer",
      "plan",
      "read_plan",
      "read_skill_file",
      "run_simulate",
      "run_test",
      "suggest_visual_binding",
      "todo",
      "write_buffer",
    ]);
  });
});

// ─── (c) SSE event sequence for an edit_buffer turn ──────────────────────────

describe("AS-1 (c) — SSE event types and order for one edit_buffer turn", () => {
  test("tool-call edit_buffer then answer: exact event-type order", async () => {
    const script = makeScriptRow();
    const store = createFakeStore(makeThread(script.id));
    streamTextImpl = capturingFake([
      textDelta("I'll add the reset action."),
      toolCall("tc_as1_edit", "edit_buffer", {
        target: "rules",
        edits: [{ search: "increment", replace: "increment" }],
        summary: "noop edit pin",
      }),
      toolResult("tc_as1_edit", "edit_buffer", {
        target: "rules",
        proposed: COUNTER_RULES,
        summary: "noop edit pin",
      }),
      textDelta("Done — review the diff."),
    ]);

    const events = await collect(
      streamExperienceCopilot(
        { threadId: "thread_as1_1", content: "add a reset action", providerProfileId: "prov_as1" },
        makeDeps(store, {
          getScript: async (id) => (id === script.id ? script : null),
          getBoundVisualIds: async () => [VISUAL_ROW.id],
          getVisual: async (id) => (id === VISUAL_ROW.id ? VISUAL_ROW : null),
        }),
      ),
    );

    expect(summarizeEvents(events)).toEqual([
      "user-message-saved",
      "text-delta",
      "tool-call:edit_buffer",
      "tool-result:edit_buffer",
      "text-delta",
      "finish",
    ]);
  });
});

// ─── (d) UNTRUSTED variant (rulesTrusted=false, SCRIPT_SAFETY SS-4B) ─────────
// The prompt-level skip-note and the run_test/run_simulate refusal shapes are
// pinned in detail by experience-copilot-prompt.test.ts ("SS-4B: contract
// derivation is SKIPPED…") and experience-copilot-tools.test.ts ("SS-4B trust
// gate…"); this file pins only the AS-1 matrix: snapshot inequality, the
// unchanged tool surface, one refusal call, and the untrusted event order.

describe("AS-1 (d) — untrusted variant (imported, never-enabled script)", () => {
  async function assembleUntrusted(): Promise<string> {
    // Over the stand-in assets, like the trusted fixture it is compared with.
    return withStandInAssets(async () => {
      const profile = await resolveBuiltinCopilotProfile();
      const result = await assembleExperienceCopilotPrompt({
        history: HISTORY_3TURN,
        rules: makeScriptRow().code,
        visual: VISUAL_SOURCE,
        boundVisuals: [...BOUND_VISUALS],
        step: "visual",
        profile,
        plan: PLAN,
        rulesTrusted: false,
      });
      return result.systemMessage;
    });
  }

  test("no contract summary renders and the snapshot differs from the trusted one", async () => {
    const fixture = await readFixture();
    const untrusted = await assembleUntrusted();
    expect(untrusted).toContain("Discovered experience definition");
    expect(untrusted).toContain("not derived: script is imported and not yet enabled");
    expect(untrusted).not.toContain("choose method:");
    expect(untrusted).not.toBe(fixture);
  });

  test("the tool surface is unchanged by trust; run_test refuses without running code", async () => {
    const tools = buildExperienceCopilotTools({ rules: COUNTER_RULES, rulesTrusted: false });
    expect(Object.keys(tools).sort()).toEqual([
      "ask_user",
      "edit_buffer",
      "plan",
      "read_plan",
      "read_skill_file",
      "run_simulate",
      "run_test",
      "suggest_visual_binding",
      "todo",
      "write_buffer",
    ]);
    // COUNTER_RULES would return ok:true on the trusted path — refusal proves
    // the sandbox never ran. The ToolSet boundary erases the concrete tool
    // generics to the SDK's `any`-instantiated Tool, so the execute result
    // narrows once here to the run_test digest's REAL exported type.
    const runTestExecute = tools.run_test.execute;
    if (!runTestExecute) throw new Error("run_test execute is not wired — the probe contract is broken");
    const digest = (await runTestExecute({}, toolCtx)) as ExperienceCopilotRunTestDigest;
    expect(digest.ok).toBe(false);
    expect(digest.errorCode).toBe("script_not_trusted");
  });

  test("an untrusted stream turn keeps the same event order; the system skips the contract", async () => {
    const script = makeScriptRow({ origin: "imported", firstEnabledAt: null });
    const store = createFakeStore(makeThread(script.id));
    streamTextImpl = capturingFake([
      textDelta("I cannot run your code until you enable the script."),
      toolCall("tc_as1_ask", "ask_user", { question: "Enable the script first?" }),
      toolResult("tc_as1_ask", "ask_user", { status: "awaiting_answer", question: "Enable the script first?" }),
      textDelta("Let me know once it is enabled."),
    ]);

    const events = await collect(
      streamExperienceCopilot(
        { threadId: "thread_as1_1", content: "test my imported game", providerProfileId: "prov_as1" },
        makeDeps(store, {
          getScript: async (id) => (id === script.id ? script : null),
          getBoundVisualIds: async () => [VISUAL_ROW.id],
          getVisual: async (id) => (id === VISUAL_ROW.id ? VISUAL_ROW : null),
        }),
      ),
    );

    expect(summarizeEvents(events)).toEqual([
      "user-message-saved",
      "text-delta",
      "tool-call:ask_user",
      "tool-result:ask_user",
      "text-delta",
      "finish",
    ]);
    const system = (capturedStreamOpts!.messages ?? []).find((m) => m.role === "system");
    expect(system).toBeDefined();
    expect(system!.content as string).toContain("not derived: script is imported and not yet enabled");
    expect(system!.content as string).not.toContain("choose method:");
  });
});
