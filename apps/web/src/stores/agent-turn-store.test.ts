import { describe, expect, it, beforeEach, afterAll } from "bun:test";
import {
  extractHistoricalTurnActivities,
  extractPersistedAgentActivities,
  parseAgentAskState,
  parseTodoToolArgs,
  parseTodoToolResult,
  useAgentTurnStore,
  wireToToolSource,
} from "./agent-turn-store.js";
import type { AppMessage } from "../api/types.js";
import type { CopilotTodoItem, ExperienceCopilotMessageWire, RecordProposal } from "@vibe-tavern/api-contracts";
import { agentThreadKey } from "../lib/agent-host-registry.js";

const originalTurnState = useAgentTurnStore.getState();
afterAll(() => useAgentTurnStore.setState(originalTurnState));

describe("useAgentTurnStore", () => {
  beforeEach(() => {
    // Reset to a clean state before each case (the store is process-global).
    useAgentTurnStore.setState({ turnsByThread: {}, feedByThread: {}, todoByThread: {} });
  });

  it("resolveProposalActivity rewrites the live activity's proposal payload (remount-resurrection guard)", () => {
    // The 2026-11 incident: a resolved proposal re-offered accept/reject on
    // every chat re-entry. The live store's cached activity held the ORIGINAL
    // pending payload forever (nothing updated it on Accept/Reject), and the
    // history dedupe in AgentMessageList prefers the live copy — so the stale
    // pending card kept rendering after remount. resolveProposalActivity is
    // the card→host handover: it patches the cached activity to the server's
    // final row, so the live copy and the refetched history agree.
    const pending = {
      kind: "record" as const,
      id: "tc-plan",
      recordType: "story-plan",
      op: "update" as const,
      targetId: "b1",
      payload: {},
      status: "pending" as const,
    };
    useAgentTurnStore.getState().upsertActivity("sidechat", "thread-1", {
      toolCallId: "tc-plan",
      toolName: "propose_plan",
      status: "done",
      summary: JSON.stringify(pending),
    });

    const resolved = { ...pending, status: "applied" as const };
    useAgentTurnStore.getState().resolveProposalActivity("sidechat", "thread-1", "tc-plan", resolved);

    const activity = useAgentTurnStore
      .getState()
      .getActivities("sidechat", "thread-1")
      .find((a) => a.toolCallId === "tc-plan");
    expect(activity).toBeDefined();
    // The summary parses back to the RESOLVED proposal (the live fallback's
    // raw shape — parseAgentToolOutput passes it through unwrapped).
    expect(JSON.parse(activity!.summary!)).toMatchObject({ id: "tc-plan", status: "applied" });
    // The card's other fields survive untouched.
    expect(activity!.toolName).toBe("propose_plan");
    expect(activity!.status).toBe("done");

    // A foreign toolCallId is a no-op, never a throw (history-rendered card,
    // live store already cleared).
    useAgentTurnStore.getState().resolveProposalActivity("sidechat", "thread-1", "tc-other", resolved);
    expect(
      useAgentTurnStore.getState().getActivities("sidechat", "thread-1"),
    ).toHaveLength(1);
  });

  it("rebuilds only the latest committed non-streaming turn with tool names and proposals", () => {
    const messages = [
      { id: "user_old", role: "user", content: "old" },
      { id: "tool_old", role: "tool", toolCallId: "call_old", content: "{}" },
      { id: "user_new", role: "user", content: "edit the rules" },
      {
        id: "assistant_call",
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_new", name: "write_buffer", args: { buffer: "rules" } }],
      },
      {
        id: "tool_new",
        role: "tool",
        toolCallId: "call_new",
        content: JSON.stringify({
          target: "rules",
          proposed: "---\nname: A\n---\n# RULES\nUpdated",
          summary: "Updated rules",
        }),
      },
      { id: "assistant_final", role: "assistant", content: "Done" },
    ] as AppMessage[];

    expect(extractPersistedAgentActivities(messages)).toEqual([{
      toolCallId: "call_new",
      toolName: "write_buffer",
      args: { buffer: "rules" },
      status: "done",
      target: "rules",
      proposed: "---\nname: A\n---\n# RULES\nUpdated",
      summary: "Updated rules",
    }]);
  });

  it("recognizes a read_skill_file result as a done read (not an error card)", () => {
    // A read result is {path, content} — it must NOT fall through the proposal
    // schema (which would flag it error). The extractor keys off the carrier
    // tool name and emits a done read activity carrying readPath.
    const messages = [
      { id: "user_new", role: "user", content: "use general-writing" },
      {
        id: "assistant_call",
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_read", name: "read_skill_file", args: { path: "general-writing/SKILL.md" } }],
      },
      {
        id: "tool_read",
        role: "tool",
        toolCallId: "call_read",
        content: JSON.stringify({ path: "general-writing/SKILL.md", content: "# General Writing\nWrite vivid prose." }),
      },
      { id: "assistant_final", role: "assistant", content: "Done" },
    ] as AppMessage[];

    expect(extractPersistedAgentActivities(messages)).toEqual([{
      toolCallId: "call_read",
      toolName: "read_skill_file",
      args: { path: "general-writing/SKILL.md" },
      status: "done",
      readPath: "general-writing/SKILL.md",
    }]);
  });

  it("a read activity coexists with a later proposal in the same turn", () => {
    const messages = [
      { id: "user_new", role: "user", content: "polish it" },
      {
        id: "assistant_read",
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_read", name: "read_skill_file", args: { path: "general-writing/SKILL.md" } }],
      },
      {
        id: "tool_read",
        role: "tool",
        toolCallId: "call_read",
        content: JSON.stringify({ path: "general-writing/SKILL.md", content: "# General Writing" }),
      },
      {
        id: "assistant_write",
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_write", name: "write_buffer", args: { buffer: "rules" } }],
      },
      {
        id: "tool_write",
        role: "tool",
        toolCallId: "call_write",
        content: JSON.stringify({ target: "rules", proposed: "---\n# RULES\nBold", summary: "sharpen" }),
      },
      { id: "assistant_final", role: "assistant", content: "Done" },
    ] as AppMessage[];

    const acts = extractPersistedAgentActivities(messages);
    expect(acts).toHaveLength(2);
    expect(acts[0]).toMatchObject({ toolName: "read_skill_file", status: "done", readPath: "general-writing/SKILL.md" });
    expect(acts[1]).toMatchObject({ toolName: "write_buffer", status: "done", target: "rules", proposed: expect.stringContaining("Bold") });
  });

  it("retains the operation input (args) for edit and write tools", () => {
    // The carrier assistant toolCalls entry carries the operation INPUT (args);
    // the extractor correlates it with the tool result so a later operation card
    // can render a scoped SEARCH/REPLACE or buffer-write preview.
    const editArgs = { edits: [{ search: "old", replace: "new" }], summary: "swap" };
    const writeArgs = { content: "# fresh rules", summary: "fill scenario" };
    const messages = [
      { id: "user_new", role: "user", content: "work" },
      {
        id: "assistant_call",
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "call_edit", name: "edit_buffer", args: editArgs },
          { id: "call_write", name: "write_buffer", args: writeArgs },
        ],
      },
      { id: "tool_edit", role: "tool", toolCallId: "call_edit", content: JSON.stringify({ target: "rules", proposed: "---\n# RULES\nnew", summary: "swap" }) },
      { id: "tool_write", role: "tool", toolCallId: "call_write", content: JSON.stringify({ target: "visual", proposed: "---\n# VISUAL\n# fresh", summary: "fill scenario" }) },
    ] as AppMessage[];

    const acts = extractPersistedAgentActivities(messages);
    expect(acts).toHaveLength(2);
    expect(acts[0]).toMatchObject({ toolCallId: "call_edit", toolName: "edit_buffer", args: editArgs });
    expect(acts[1]).toMatchObject({ toolCallId: "call_write", toolName: "write_buffer", args: writeArgs });
  });

  it("routes run_test/simulate/suggest results to a done-with-raw-content card", () => {
    // The read-only, non-proposal tools (run_test, run_simulate,
    // suggest_visual_binding) return digest shapes that never enter proposal
    // aggregation. The extractor's fallback branch emits a graceful done card
    // whose summary is the raw tool-result content.
    const runTestContent = JSON.stringify({ passed: true, failures: [] });
    const runSimContent = JSON.stringify({ simulated: true, turnCount: 3 });
    const suggestVisualContent = JSON.stringify({ target: "mood", confidence: 0.9 });
    const messages = [
      { id: "user_new", role: "user", content: "run the tests" },
      {
        id: "assistant_call",
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "call_test", name: "run_test", args: { testName: "smoke" } },
          { id: "call_sim", name: "run_simulate", args: { turns: 3 } },
          { id: "call_vis", name: "suggest_visual_binding", args: { field: "mood" } },
        ],
      },
      { id: "tool_test", role: "tool", toolCallId: "call_test", content: runTestContent },
      { id: "tool_sim", role: "tool", toolCallId: "call_sim", content: runSimContent },
      { id: "tool_vis", role: "tool", toolCallId: "call_vis", content: suggestVisualContent },
      { id: "assistant_final", role: "assistant", content: "Done" },
    ] as AppMessage[];

    expect(extractPersistedAgentActivities(messages)).toEqual([
      {
        toolCallId: "call_test",
        toolName: "run_test",
        args: { testName: "smoke" },
        status: "done",
        summary: runTestContent,
      },
      {
        toolCallId: "call_sim",
        toolName: "run_simulate",
        args: { turns: 3 },
        status: "done",
        summary: runSimContent,
      },
      {
        toolCallId: "call_vis",
        toolName: "suggest_visual_binding",
        args: { field: "mood" },
        status: "done",
        summary: suggestVisualContent,
      },
    ]);
  });

  it("reconstructs operation input from selected-variant fields used by the real snapshot", () => {
    // The commit path may not flatten variant-scoped tool fields onto the
    // AppMessage. Both assistant toolCalls and tool-result toolCallId live on
    // the selected variant. The extractor must follow that real wire shape;
    // otherwise valid persisted args become "operation details unavailable".
    const editArgs = { edits: [{ search: "old", replace: "new" }], summary: "swap" };
    const messages = [
      { id: "user_new", role: "user", content: "work", variants: [], selectedVariantIndex: null },
      {
        id: "assistant_call",
        role: "assistant",
        content: "",
        variants: [{
          id: "variant_call",
          variantIndex: 0,
          isSelected: true,
          toolCalls: [{ id: "call_edit", name: "edit_buffer", args: editArgs }],
          toolCallId: null,
        }],
        selectedVariantIndex: 0,
      },
      {
        id: "tool_edit",
        role: "tool",
        content: JSON.stringify({ target: "rules", proposed: "---\n# RULES\nnew", summary: "swap" }),
        variants: [{
          id: "variant_result",
          variantIndex: 0,
          isSelected: true,
          toolCallId: "call_edit",
        }],
        selectedVariantIndex: 0,
      },
    ] as AppMessage[];

    expect(extractPersistedAgentActivities(messages)).toEqual([{
      toolCallId: "call_edit",
      toolName: "edit_buffer",
      args: editArgs,
      status: "done",
      target: "rules",
      proposed: "---\n# RULES\nnew",
      summary: "swap",
    }]);
  });

  it("inserts a new activity for a thread", () => {
    const store = useAgentTurnStore.getState();
    store.upsertActivity("experience", "thread_1", { toolCallId: "call_1", toolName: "write_buffer", status: "streaming" });
    expect(useAgentTurnStore.getState().getActivities("experience", "thread_1")).toEqual([
      { toolCallId: "call_1", toolName: "write_buffer", status: "streaming" },
    ]);
  });

  it("accumulates multiple activities for a thread in insertion order", () => {
    const store = useAgentTurnStore.getState();
    store.upsertActivity("experience", "thread_1", { toolCallId: "call_a", toolName: "write_buffer", status: "streaming" });
    store.upsertActivity("experience", "thread_1", { toolCallId: "call_b", toolName: "edit_buffer", status: "streaming" });
    const acts = useAgentTurnStore.getState().getActivities("experience", "thread_1");
    expect(acts.map((a) => a.toolCallId)).toEqual(["call_a", "call_b"]);
  });

  it("merges by toolCallId so a streaming placeholder is finalized in place by tool-result", () => {
    // Simulates the real event order: tool-call (streaming) → tool-result (done + proposal).
    const store = useAgentTurnStore.getState();
    store.upsertActivity("experience", "thread_1", { toolCallId: "call_1", toolName: "write_buffer", status: "streaming" });
    store.upsertActivity("experience", "thread_1", {
      toolCallId: "call_1",
      toolName: "write_buffer",
      status: "done",
      target: "rules",
      proposed: "---\n# RULES\nBold.",
      summary: "Made the rules more assertive.",
    });
    const acts = useAgentTurnStore.getState().getActivities("experience", "thread_1");
    expect(acts).toHaveLength(1);
    expect(acts[0]).toEqual({
      toolCallId: "call_1",
      toolName: "write_buffer",
      status: "done",
      target: "rules",
      proposed: "---\n# RULES\nBold.",
      summary: "Made the rules more assertive.",
    });
  });

  it("a tool-result merge preserves the args captured by the earlier tool-call event", () => {
    // Streaming path: onToolCall captures args; onToolResult later merges result
    // fields without re-passing args. The store's merge-by-toolCallId must not
    // erase the already-captured input.
    const store = useAgentTurnStore.getState();
    const editArgs = { edits: [{ search: "a", replace: "b" }], summary: "s" };
    store.upsertActivity("experience", "thread_1", { toolCallId: "call_1", toolName: "edit_buffer", args: editArgs, status: "streaming" });
    store.upsertActivity("experience", "thread_1", {
      toolCallId: "call_1",
      toolName: "edit_buffer",
      status: "done",
      target: "rules",
      proposed: "---\n# RULES\nb",
      summary: "s",
    });
    const acts = useAgentTurnStore.getState().getActivities("experience", "thread_1");
    expect(acts).toHaveLength(1);
    expect(acts[0].args).toStrictEqual(editArgs);
    expect(acts[0].status).toBe("done");
  });

  it("clearTurn drops the thread's activities", () => {
    const store = useAgentTurnStore.getState();
    store.upsertActivity("experience", "thread_1", { toolCallId: "call_1", toolName: "write_buffer", status: "done" });
    store.upsertActivity("experience", "thread_2", { toolCallId: "call_2", toolName: "edit_buffer", status: "done" });
    useAgentTurnStore.getState().clearTurn("experience", "thread_1");
    expect(useAgentTurnStore.getState().getActivities("experience", "thread_1")).toEqual([]);
    // Other threads are untouched.
    expect(useAgentTurnStore.getState().getActivities("experience", "thread_2")).toHaveLength(1);
  });

  it("clearTurn on a thread with no activities is a no-op (state ref unchanged)", () => {
    useAgentTurnStore.getState().upsertActivity("experience", "thread_1", { toolCallId: "call_1", toolName: "write_buffer", status: "done" });
    const before = useAgentTurnStore.getState().turnsByThread;
    useAgentTurnStore.getState().clearTurn("experience", "thread_unknown");
    expect(useAgentTurnStore.getState().turnsByThread).toBe(before);
  });

  it("getActivities returns [] for an unknown thread", () => {
    expect(useAgentTurnStore.getState().getActivities("experience", "never")).toEqual([]);
  });
});

// ─── CD-1: real persisted wrapper + historical turn extraction ────────────────

function wire(over: Partial<ExperienceCopilotMessageWire>): ExperienceCopilotMessageWire {
  return {
    id: "w1",
    threadId: "thread-1",
    role: "user",
    content: "hello",
    toolCallsJson: null,
    toolCallId: null,
    reasoning: null,
    reasoningDurationMs: null,
    createdAt: "",
    ...over,
  };
}

describe("record review identity across live state and legacy history", () => {
  beforeEach(() => useAgentTurnStore.setState({ turnsByThread: {}, feedByThread: {}, todoByThread: {} }));
  const kind = "sidechat-ooc";
  const threadId = "thread-1";
  const key = agentThreadKey(kind, threadId);
  const proposal = (id: string): RecordProposal => ({
    kind: "record", id, recordType: "objective", op: "create", payload: { description: `Review ${id}` }, status: "pending",
  });

  it("keeps two proposals with reused native IDs in arrival order and resolves only the selected cached card", () => {
    for (const id of ["review-one", "review-two"]) {
      const store = useAgentTurnStore.getState();
      store.appendActivityRef(kind, threadId, "call_0");
      store.upsertActivity(kind, threadId, { toolCallId: "call_0", toolName: "propose_objective", status: "streaming", args: { description: id } });
      store.appendActivityRef(kind, threadId, "call_0");
      store.upsertActivity(kind, threadId, { toolCallId: "call_0", toolName: "propose_objective", status: "done", summary: JSON.stringify(proposal(id)) });
      store.appendTextDelta(kind, threadId, `after ${id}`);
      store.closeTextSegment(kind, threadId);
    }
    const activities = useAgentTurnStore.getState().getActivities(kind, threadId);
    expect(activities.map((activity) => activity.toolCallId)).toEqual(["review-one", "review-two"]);
    expect(activities.map((activity) => activity.args)).toEqual([{ description: "review-one" }, { description: "review-two" }]);
    const feed = useAgentTurnStore.getState().feedByThread[key]!;
    expect(feed.map((entry) => entry.kind === "activity" ? entry.id : entry.text)).toEqual(["review-one", "after review-one", "review-two", "after review-two"]);
    useAgentTurnStore.getState().resolveProposalActivity(kind, threadId, "review-one", { ...proposal("review-one"), status: "applied" });
    expect(useAgentTurnStore.getState().getActivities(kind, threadId).map((activity) => JSON.parse(activity.summary!).status)).toEqual(["applied", "pending"]);
    useAgentTurnStore.getState().resolveProposalActivity(kind, threadId, "review-two", { ...proposal("review-two"), status: "rejected" });
    expect(useAgentTurnStore.getState().getActivities(kind, threadId).map((activity) => JSON.parse(activity.summary!).status)).toEqual(["applied", "rejected"]);
    expect(useAgentTurnStore.getState().feedByThread[key]).toEqual(feed);
  });

  it("deduplicates replayed result-only frames and preserves one canonical reference and the captured args", () => {
    const store = useAgentTurnStore.getState();
    store.appendActivityRef(kind, threadId, "call_0");
    store.upsertActivity(kind, threadId, { toolCallId: "call_0", toolName: "propose_objective", status: "streaming", args: { description: "original" } });
    for (let replay = 0; replay < 3; replay++) {
      store.appendActivityRef(kind, threadId, "call_0");
      store.upsertActivity(kind, threadId, { toolCallId: "call_0", toolName: "propose_objective", status: "done", summary: JSON.stringify(proposal("review-one")) });
    }
    expect(useAgentTurnStore.getState().getActivities(kind, threadId)).toEqual([{
      toolCallId: "review-one", toolName: "propose_objective", status: "done", args: { description: "original" }, summary: JSON.stringify(proposal("review-one")),
    }]);
    expect(useAgentTurnStore.getState().feedByThread[key]).toEqual([{ kind: "activity", id: "review-one" }]);
  });

  it("does not resurrect a server-resolved proposal when its original pending result replays", () => {
    const store = useAgentTurnStore.getState();
    const pending = { toolCallId: "call_0", toolName: "propose_objective", status: "done" as const, summary: JSON.stringify(proposal("review-one")) };
    store.appendActivityRef(kind, threadId, "call_0");
    store.upsertActivity(kind, threadId, pending);
    store.resolveProposalActivity(kind, threadId, "review-one", { ...proposal("review-one"), status: "applied" });
    store.appendActivityRef(kind, threadId, "call_0");
    store.upsertActivity(kind, threadId, pending);
    const activities = useAgentTurnStore.getState().getActivities(kind, threadId);
    expect(activities).toHaveLength(1);
    expect(JSON.parse(activities[0]!.summary!).status).toBe("applied");
    expect(useAgentTurnStore.getState().feedByThread[key]).toEqual([{ kind: "activity", id: "review-one" }]);
  });

  for (const wrapped of [true, false]) {
    it(`projects legacy proposals to their own row IDs with chronological call metadata (wrapped: ${wrapped})`, () => {
      const output = proposal("call_0");
      const content = (toolName: string) => JSON.stringify(wrapped ? { toolName, output } : output);
      const messages = [
        wire({ id: "user", role: "user" }),
        wire({ id: "carrier-one", role: "assistant", toolCallsJson: JSON.stringify([{ toolCallId: "call_0", toolName: "propose_objective", input: { description: "first" } }]) }),
        wire({ id: "legacy-one", role: "tool", toolCallId: "call_0", content: content("propose_objective") }),
        wire({ id: "carrier-two", role: "assistant", toolCallsJson: JSON.stringify([{ toolCallId: "call_0", toolName: "propose_objective", input: { description: "second" } }]) }),
        wire({ id: "legacy-two", role: "tool", toolCallId: "call_0", content: content("propose_objective") }),
        wire({ id: "carrier-read", role: "assistant", toolCallsJson: JSON.stringify([{ toolCallId: "call_0", toolName: "read_skill_file", input: { path: "writer/SKILL.md" } }]) }),
        wire({ id: "read-row", role: "tool", toolCallId: "call_0", content: JSON.stringify({ toolName: "read_skill_file", output: { path: "writer/SKILL.md", content: "Read only." } }) }),
        wire({ id: "final", role: "assistant", content: "Done." }),
      ];
      const before = JSON.stringify(messages);
      const activities = extractPersistedAgentActivities(messages.map(wireToToolSource));
      expect(activities.map((activity) => activity.toolCallId)).toEqual(["legacy-one", "legacy-two", "call_0"]);
      expect(activities.map((activity) => activity.toolName)).toEqual(["propose_objective", "propose_objective", "read_skill_file"]);
      expect(activities.map((activity) => activity.args)).toEqual([{ description: "first" }, { description: "second" }, { path: "writer/SKILL.md" }]);
      for (const [index, activity] of activities.slice(0, 2).entries()) {
        const parsed = JSON.parse(activity.summary!);
        expect(wrapped ? parsed.output : parsed).toEqual({ ...output, id: index === 0 ? "legacy-one" : "legacy-two" });
      }
      expect(activities[2]!.readPath).toBe("writer/SKILL.md");
      expect(activities.map((activity) => activity.status)).toEqual(["done", "done", "done"]);
      expect(extractHistoricalTurnActivities(messages)[0]!.activities).toEqual(activities);
      expect(JSON.stringify(messages)).toBe(before);
    });
  }

  it("retains independent review IDs when a saved page contains only result rows", () => {
    const messages = ["review-one", "review-two"].map((id, index) => wire({
      id: `row-${index}`, role: "tool", toolCallId: "call_0", content: JSON.stringify({ toolName: "propose_objective", output: proposal(id) }),
    }));
    const activities = extractPersistedAgentActivities(messages.map(wireToToolSource));
    expect(activities.map((activity) => activity.toolCallId)).toEqual(["review-one", "review-two"]);
    expect(activities.map((activity) => activity.summary)).toEqual(messages.map((message) => message.content));
  });
});

describe("persisted tool-content wrapper (persistTurn shape)", () => {
  it("unwraps the {toolName, output} wrapper the backend actually persists", () => {
    // persistTurn serializes {toolName, output} into the tool row's content.
    // The extractor must parse the INNER output, not the wrapper (a wrapper
    // fed to the proposal schema would flag every real proposal as an error).
    const messages = [
      { id: "user_new", role: "user", content: "edit the rules" },
      {
        id: "assistant_call",
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_new", name: "write_buffer", args: { buffer: "rules" } }],
      },
      {
        id: "tool_new",
        role: "tool",
        toolCallId: "call_new",
        content: JSON.stringify({
          toolName: "write_buffer",
          output: { target: "rules", proposed: "# RULES v2", summary: "rewrote" },
        }),
      },
      { id: "assistant_final", role: "assistant", content: "Done" },
    ] as AppMessage[];

    expect(extractPersistedAgentActivities(messages)).toEqual([{
      toolCallId: "call_new",
      toolName: "write_buffer",
      args: { buffer: "rules" },
      status: "done",
      target: "rules",
      proposed: "# RULES v2",
      summary: "rewrote",
    }]);
  });

  it("recovers the tool name from the wrapper when the carrier assistant row is missing", () => {
    const messages = [
      { id: "user_new", role: "user", content: "go" },
      {
        id: "tool_orphan",
        role: "tool",
        toolCallId: "call_orphan",
        content: JSON.stringify({
          toolName: "read_skill_file",
          output: { path: "general-writing/SKILL.md", content: "# write" },
        }),
      },
    ] as AppMessage[];

    expect(extractPersistedAgentActivities(messages)).toEqual([{
      toolCallId: "call_orphan",
      toolName: "read_skill_file",
      args: undefined,
      status: "done",
      readPath: "general-writing/SKILL.md",
    }]);
  });
});

describe("wireToToolSource", () => {
  it("maps toolCallsJson entries {toolCallId, toolName, input} to {id, name, args}", () => {
    const source = wireToToolSource(
      wire({
        role: "assistant",
        content: "",
        toolCallsJson: JSON.stringify([
          { type: "tool-call", toolCallId: "c1", toolName: "edit_buffer", input: { buffer: "rules" } },
        ]),
      }),
    );
    expect(source.toolCalls).toEqual([{ id: "c1", name: "edit_buffer", args: { buffer: "rules" } }]);
  });

  it("degrades to no toolCalls on invalid JSON", () => {
    const source = wireToToolSource(wire({ role: "assistant", toolCallsJson: "{not json" }));
    expect(source.toolCalls).toBeUndefined();
  });
});

describe("extractHistoricalTurnActivities", () => {
  it("returns one audit entry per turn, anchored before each turn's final assistant reply", () => {
    const messages = [
      wire({ id: "u1", role: "user", content: "first request" }),
      wire({
        id: "carrier1",
        role: "assistant",
        content: "",
        toolCallsJson: JSON.stringify([
          { type: "tool-call", toolCallId: "c1", toolName: "write_buffer", input: { buffer: "rules" } },
        ]),
      }),
      wire({
        id: "tool1",
        role: "tool",
        toolCallId: "c1",
        content: JSON.stringify({
          toolName: "write_buffer",
          output: { target: "rules", proposed: "# R1", summary: "first pass" },
        }),
      }),
      wire({ id: "a1", role: "assistant", content: "first reply" }),
      wire({ id: "u2", role: "user", content: "second request" }),
      wire({
        id: "carrier2",
        role: "assistant",
        content: "",
        toolCallsJson: JSON.stringify([
          { type: "tool-call", toolCallId: "c2", toolName: "edit_buffer", input: { buffer: "visual" } },
        ]),
      }),
      wire({
        id: "tool2",
        role: "tool",
        toolCallId: "c2",
        content: JSON.stringify({
          toolName: "edit_buffer",
          output: { target: "visual", proposed: "# V2", summary: "second pass" },
        }),
      }),
      wire({ id: "a2", role: "assistant", content: "second reply" }),
    ];

    const turns = extractHistoricalTurnActivities(messages);
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({ anchorId: "a1", placement: "before" });
    expect(turns[0]!.activities).toHaveLength(1);
    expect(turns[0]!.activities[0]).toMatchObject({ toolCallId: "c1", toolName: "write_buffer", status: "done", target: "rules" });
    expect(turns[1]).toMatchObject({ anchorId: "a2", placement: "before" });
    expect(turns[1]!.activities[0]).toMatchObject({ toolCallId: "c2", toolName: "edit_buffer", target: "visual" });
  });

  it("anchors after the user bubble when the turn ended without an assistant reply", () => {
    const messages = [
      wire({ id: "u1", role: "user", content: "do it" }),
      wire({
        id: "tool1",
        role: "tool",
        toolCallId: "c1",
        content: JSON.stringify({
          toolName: "run_test",
          output: { passed: false, failures: ["x"] },
        }),
      }),
      // No final assistant row (the turn failed mid-tools).
    ];

    const turns = extractHistoricalTurnActivities(messages);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ anchorId: "u1", placement: "after" });
    expect(turns[0]!.activities[0]).toMatchObject({ toolCallId: "c1", toolName: "run_test", status: "done" });
  });

  it("emits nothing for toolless turns and skips digest rows as anchors", () => {
    const messages = [
      wire({ id: "u1", role: "user", content: "hi" }),
      wire({ id: "a1", role: "assistant", content: "hello" }),
      wire({ id: "d1", role: "digest", content: "compacted", toolCallId: "u1" }),
    ];
    expect(extractHistoricalTurnActivities(messages)).toEqual([]);
  });
});

describe("feed (TF-4)", () => {
  beforeEach(() => {
    // This describe lives outside the first describe's reset — restore here.
    useAgentTurnStore.setState({ turnsByThread: {}, feedByThread: {}, todoByThread: {} });
  });

  const feedOf = (threadId: string) =>
    useAgentTurnStore.getState().feedByThread[threadId] ?? [];

  it("accumulates deltas into one open text segment (id is a fresh text-N)", () => {
    const { appendTextDelta } = useAgentTurnStore.getState();
    appendTextDelta("experience", "t1", "He");
    appendTextDelta("experience", "t1", "llo");
    const feed = feedOf("t1");
    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({ kind: "text", text: "Hello", closed: false });
    expect(feed[0]!.id).toMatch(/^text-\d+$/);
  });

  it("closeTextSegment closes the open segment; repeat close and close-without-open are noops", () => {
    const s = () => useAgentTurnStore.getState();
    s().closeTextSegment("experience", "t1"); // noop — nothing open
    expect(feedOf("t1")).toEqual([]);
    s().appendTextDelta("experience", "t1", "Hi");
    const opened = feedOf("t1")[0]!;
    expect(opened).toMatchObject({ kind: "text", text: "Hi", closed: false });
    s().closeTextSegment("experience", "t1");
    expect(feedOf("t1")).toEqual([{ kind: "text", id: opened.id, text: "Hi", closed: true }]);
    // repeat close — noop (nothing open now)
    const before = feedOf("t1");
    s().closeTextSegment("experience", "t1");
    expect(feedOf("t1")).toEqual(before);
  });

  it("appendActivityRef appends once per toolCallId (idempotent) and adds new ids", () => {
    const s = () => useAgentTurnStore.getState();
    s().appendTextDelta("experience", "t1", "a");
    s().appendActivityRef("experience", "t1", "c1");
    s().appendActivityRef("experience", "t1", "c1"); // duplicate — noop
    s().appendActivityRef("experience", "t1", "c2");
    const feed = feedOf("t1");
    expect(feed.filter((e) => e.kind === "activity").map((e) => e.id)).toEqual(["c1", "c2"]);
    expect(feed[feed.length - 1]).toEqual({ kind: "activity", id: "c2" });
  });

  it("text after an activity opens a NEW segment (the old one is not written into)", () => {
    const s = () => useAgentTurnStore.getState();
    s().appendTextDelta("experience", "t1", "first");
    s().appendActivityRef("experience", "t1", "c1");
    s().appendTextDelta("experience", "t1", "second");
    const feed = feedOf("t1");
    expect(feed).toHaveLength(3);
    expect(feed[0]).toMatchObject({ kind: "text", text: "first", closed: false });
    expect(feed[1]).toEqual({ kind: "activity", id: "c1" });
    expect(feed[2]).toMatchObject({ kind: "text", text: "second", closed: false });
    expect(feed[0]!.id).not.toBe(feed[2]!.id);
  });

  it("an empty delta is a noop (no empty segment)", () => {
    const s = () => useAgentTurnStore.getState();
    s().appendTextDelta("experience", "t1", "");
    expect(feedOf("t1")).toEqual([]);
    s().appendTextDelta("experience", "t1", "x");
    s().appendTextDelta("experience", "t1", "");
    expect(feedOf("t1")).toHaveLength(1);
    expect(feedOf("t1")[0]).toMatchObject({ kind: "text", text: "x", closed: false });
  });

  it("clearTurn drops both feed and activities for one thread only", () => {
    const s = () => useAgentTurnStore.getState();
    s().upsertActivity("experience", "t1", { toolCallId: "c1", toolName: "write_buffer", status: "done" });
    s().appendTextDelta("experience", "t1", "text");
    s().appendTextDelta("experience", "t2", "other");
    s().clearTurn("experience", "t1");
    expect(useAgentTurnStore.getState().turnsByThread["t1"]).toBeUndefined();
    expect(feedOf("t1")).toEqual([]);
    expect(feedOf("t2")).toHaveLength(1);
    expect(feedOf("t2")[0]).toMatchObject({ kind: "text", text: "other" });
  });

  it("two threads keep independent feeds", () => {
    const s = () => useAgentTurnStore.getState();
    s().appendTextDelta("experience", "t1", "one");
    s().appendTextDelta("experience", "t2", "two");
    expect(feedOf("t1")).toHaveLength(1);
    expect(feedOf("t2")).toHaveLength(1);
    expect(feedOf("t1")[0]).toMatchObject({ kind: "text", text: "one" });
    expect(feedOf("t2")[0]).toMatchObject({ kind: "text", text: "two" });
  });
});

// ─── TAG-7 (restored PM-7) / PM-6: todo, plan + ask extractor branches ──

const TODO_ITEMS: CopilotTodoItem[] = [
  { title: "Draft the rules skeleton", status: "completed" },
  { title: "Write the visual header", status: "active" },
  { title: "Wire the score action", status: "pending" },
];

const TODO_ENVELOPE = {
  ok: true,
  items: TODO_ITEMS,
  activeTitle: "Write the visual header",
  remaining: 2,
};

/** PM-6: a `plan` tool-call's args (object root `{plan}`) and its success
 *  result envelope — the shapes createAgentPlanTools produces. */
const PLAN_ARGS = {
  plan: {
    goal: "Ship the visual",
    constraints: ["Keep it focused"],
    tasks: [
      { id: "task_1", title: "Draft the rules skeleton", body: "", status: "completed" },
      { id: "task_2", title: "Write the visual header", body: "Use the shared frame", status: "active" },
      { id: "task_3", title: "Wire the score action", body: "", status: "pending" },
    ],
  },
};
const PLAN_ENVELOPE = {
  ok: true,
  activeTitle: "Write the visual header",
  remaining: 2,
};

const ASK_ARGS = {
  question: "Which deck suits the tone?",
  options: ["tarot", "playing cards"],
  recommended: "tarot",
};

describe("parseTodoToolArgs (2026-08-21 incident fix: object root `{items}`)", () => {
  it("accepts the object wrapper and returns the list", () => {
    expect(parseTodoToolArgs({ items: TODO_ITEMS })).toEqual(TODO_ITEMS);
    expect(parseTodoToolArgs({ items: [] })).toEqual([]);
  });

  it("returns null for a bare array, `{}`, partial args, and non-objects — silently skipped by the caller", () => {
    // The tool input is an OBJECT root; these shapes fail the model-facing
    // contract and the live preview must not fire on them (the tool-result
    // envelope is the fallback path).
    expect(parseTodoToolArgs(TODO_ITEMS)).toBeNull();
    expect(parseTodoToolArgs({})).toBeNull();
    expect(parseTodoToolArgs({ items: [{ title: "half-streamed" }] })).toBeNull();
    expect(parseTodoToolArgs(null)).toBeNull();
    expect(parseTodoToolArgs("items")).toBeNull();
  });
});

describe("parseTodoToolResult (TAG-7)", () => {
  it("accepts the success envelope and echoes items/remaining/activeTitle", () => {
    expect(parseTodoToolResult(TODO_ENVELOPE)).toEqual({
      items: TODO_ITEMS,
      remaining: 2,
      activeTitle: "Write the visual header",
    });
  });

  it("recomputes remaining/activeTitle from the items when the envelope omits them", () => {
    const parsed = parseTodoToolResult({ ok: true, items: TODO_ITEMS });
    expect(parsed).toEqual({ items: TODO_ITEMS, remaining: 2, activeTitle: "Write the visual header" });
  });

  it("returns null for a failed save (ok:false), a non-array items value, and an item with a bad status", () => {
    expect(parseTodoToolResult({ ok: false, error: "db down" })).toBeNull();
    expect(parseTodoToolResult({ ok: true, items: "not-a-list" })).toBeNull();
    expect(parseTodoToolResult({ ok: true, items: [{ title: "x", status: "nope" }] })).toBeNull();
    expect(parseTodoToolResult("junk")).toBeNull();
  });
});

describe("parseAgentAskState (TAG-7)", () => {
  it("parses the awaiting marker verbatim (question/options/recommended from the output)", () => {
    expect(parseAgentAskState(ASK_ARGS, { status: "awaiting_answer", ...ASK_ARGS })).toEqual({
      question: "Which deck suits the tone?",
      options: ["tarot", "playing cards"],
      recommended: "tarot",
      status: "awaiting_answer",
    });
  });

  it("parses the answered rewrite: status/answer from the output, question/options/recommended recovered from the carrier args", () => {
    expect(parseAgentAskState(ASK_ARGS, { status: "answered", answer: "tarot, definitely" })).toEqual({
      question: "Which deck suits the tone?",
      options: ["tarot", "playing cards"],
      recommended: "tarot",
      status: "answered",
      answer: "tarot, definitely",
    });
  });

  it("parses the skipped rewrite (no answer field)", () => {
    expect(parseAgentAskState(ASK_ARGS, { status: "skipped" })).toEqual({
      question: "Which deck suits the tone?",
      options: ["tarot", "playing cards"],
      recommended: "tarot",
      status: "skipped",
    });
  });

  it("an answered rewrite with no carrier args degrades to an empty question", () => {
    expect(parseAgentAskState(undefined, { status: "answered", answer: "yes" })).toEqual({
      question: "",
      status: "answered",
      answer: "yes",
    });
  });

  it("returns null for an unknown status, an awaiting marker with no question anywhere, and an answered output with no answer", () => {
    expect(parseAgentAskState(ASK_ARGS, { status: "done" })).toBeNull();
    expect(parseAgentAskState(undefined, { status: "awaiting_answer" })).toBeNull();
    expect(parseAgentAskState(ASK_ARGS, { status: "answered" })).toBeNull();
    expect(parseAgentAskState(ASK_ARGS, null)).toBeNull();
  });
});

describe("extractor todo/plan/ask branches (TAG-7, persisted shapes)", () => {
  it("a todo row (wrapped envelope) becomes a done activity carrying the card payload", () => {
    const messages = [
      { id: "u1", role: "user", content: "plan it" },
      {
        id: "carrier",
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_todo", name: "todo", args: TODO_ITEMS }],
      },
      {
        id: "tool_todo",
        role: "tool",
        toolCallId: "call_todo",
        content: JSON.stringify({ toolName: "todo", output: TODO_ENVELOPE }),
      },
    ] as AppMessage[];

    expect(extractPersistedAgentActivities(messages)).toEqual([{
      toolCallId: "call_todo",
      toolName: "todo",
      args: TODO_ITEMS,
      status: "done",
      todo: { items: TODO_ITEMS, remaining: 2, activeTitle: "Write the visual header" },
    }]);
  });

  it("a failed todo save (ok:false) renders the error card with the raw content", () => {
    const messages = [
      { id: "u1", role: "user", content: "plan it" },
      {
        id: "tool_todo",
        role: "tool",
        toolCallId: "call_todo",
        content: JSON.stringify({ toolName: "todo", output: { ok: false, error: "db down" } }),
      },
    ] as AppMessage[];

    const [activity] = extractPersistedAgentActivities(messages);
    expect(activity).toMatchObject({ toolCallId: "call_todo", toolName: "todo", status: "error" });
    expect(activity!.todo).toBeUndefined();
    expect(activity!.summary).toBe(JSON.stringify({ toolName: "todo", output: { ok: false, error: "db down" } }));
  });

  it("a plan row (wrapped success envelope) becomes a done activity with NO raw summary (the card labels it via i18n)", () => {
    const messages = [
      { id: "u1", role: "user", content: "plan it" },
      {
        id: "carrier",
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_plan", name: "plan", args: PLAN_ARGS }],
      },
      {
        id: "tool_plan",
        role: "tool",
        toolCallId: "call_plan",
        content: JSON.stringify({ toolName: "plan", output: PLAN_ENVELOPE }),
      },
    ] as AppMessage[];

    expect(extractPersistedAgentActivities(messages)).toEqual([{
      toolCallId: "call_plan",
      toolName: "plan",
      args: PLAN_ARGS,
      status: "done",
    }]);
  });

  it("a failed plan save (ok:false) renders the error card with the raw content", () => {
    const messages = [
      { id: "u1", role: "user", content: "plan it" },
      {
        id: "tool_plan",
        role: "tool",
        toolCallId: "call_plan",
        content: JSON.stringify({ toolName: "plan", output: { ok: false, error: "db down" } }),
      },
    ] as AppMessage[];

    const [activity] = extractPersistedAgentActivities(messages);
    expect(activity).toMatchObject({ toolCallId: "call_plan", toolName: "plan", status: "error" });
    expect(activity!.summary).toBe(JSON.stringify({ toolName: "plan", output: { ok: false, error: "db down" } }));
  });

  it("ask rows parse into awaiting/answered/skipped ask states (question recovered from carrier args)", () => {
    const awaiting = { status: "awaiting_answer", ...ASK_ARGS };
    const answered = { status: "answered", answer: "tarot, definitely" };
    const skipped = { status: "skipped" };
    const messages = [
      { id: "u1", role: "user", content: "grill me" },
      {
        id: "carrier",
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "c1", name: "ask_user", args: ASK_ARGS },
          { id: "c2", name: "ask_user", args: ASK_ARGS },
          { id: "c3", name: "ask_user", args: ASK_ARGS },
        ],
      },
      { id: "t1", role: "tool", toolCallId: "c1", content: JSON.stringify({ toolName: "ask_user", output: awaiting }) },
      { id: "t2", role: "tool", toolCallId: "c2", content: JSON.stringify({ toolName: "ask_user", output: answered }) },
      { id: "t3", role: "tool", toolCallId: "c3", content: JSON.stringify({ toolName: "ask_user", output: skipped }) },
    ] as AppMessage[];

    const acts = extractPersistedAgentActivities(messages);
    expect(acts.map((a) => a.ask!.status)).toEqual(["awaiting_answer", "answered", "skipped"]);
    expect(acts[0]!.ask).toEqual({
      question: "Which deck suits the tone?",
      options: ["tarot", "playing cards"],
      recommended: "tarot",
      status: "awaiting_answer",
    });
    expect(acts[1]!.ask).toEqual({
      question: "Which deck suits the tone?",
      options: ["tarot", "playing cards"],
      recommended: "tarot",
      status: "answered",
      answer: "tarot, definitely",
    });
    expect(acts[2]!.ask).toMatchObject({ status: "skipped" });
    expect(acts[2]!.ask!.answer).toBeUndefined();
    expect(acts.every((a) => a.status === "done")).toBe(true);
  });
});

describe("todoByThread panel state (TAG-7, restored PM-7)", () => {
  beforeEach(() => {
    useAgentTurnStore.setState({ turnsByThread: {}, feedByThread: {}, todoByThread: {} });
  });

  it("setTodo is a full-rewrite replace (the newest list IS the state)", () => {
    const s = () => useAgentTurnStore.getState();
    s().setTodo("experience", "t1", TODO_ITEMS);
    expect(s().getTodo("experience", "t1")).toEqual(TODO_ITEMS);
    s().setTodo("experience", "t1", [{ title: "Only step", status: "active" }]);
    expect(s().getTodo("experience", "t1")).toEqual([{ title: "Only step", status: "active" }]);
    // Seeding the empty list (a wire todo of []) clears the panel state.
    s().setTodo("experience", "t1", []);
    expect(s().getTodo("experience", "t1")).toEqual([]);
  });

  it("getTodo defaults to [] and threads are isolated", () => {
    const s = () => useAgentTurnStore.getState();
    expect(s().getTodo("experience", "unknown")).toEqual([]);
    s().setTodo("experience", "t1", TODO_ITEMS);
    expect(s().getTodo("experience", "t2")).toEqual([]);
  });

  it("clearTurn does NOT drop todoByThread (session lifetime, not turn lifetime)", () => {
    // Owner ruling (translated): "todo lives for the whole session" — clearTurn
    // fires at every turn start; wiping the panel state there would blank the
    // pinned panel during every generation until the settle refetch re-seeds it.
    const s = () => useAgentTurnStore.getState();
    s().setTodo("experience", "t1", TODO_ITEMS);
    s().upsertActivity("experience", "t1", { toolCallId: "c1", toolName: "todo", status: "done" });
    s().clearTurn("experience", "t1");
    expect(s().getActivities("experience", "t1")).toEqual([]);
    expect(s().getTodo("experience", "t1")).toEqual(TODO_ITEMS);
  });
});
