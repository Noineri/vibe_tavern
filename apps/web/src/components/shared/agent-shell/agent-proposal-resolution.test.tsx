/**
 * Proposal resolution must update the covered history, not only the live turn.
 * Real card -> HTTP resolution -> list callback -> real feed reconciliation;
 * only fetch is doubled. Remounting the list keeps the same feed controller.
 *
 * L1: relative imports only; fetch and touched stores restored in afterAll;
 * waits observe resolved state (no sleeps); no platform/order assumptions;
 * no module mocks; assertions read settled pages/cards; no DB/heavy setup.
 */
import { afterAll, beforeEach, expect, test } from "bun:test";
import { testFetch } from "@vibe-tavern/test-fetch";
import type { ExperienceCopilotMessageWire, RecordProposal } from "@vibe-tavern/api-contracts";
import { useDomEnv } from "../../../../test/dom-env.js";
import { agentFeedPageFromMessages } from "../../../../test/agent-feed-page.js";

useDomEnv();
const { act, fireEvent, render, waitFor } = await import("@testing-library/react");
const { AgentMessageList } = await import("./AgentMessageList.js");
const { AgentFeedFeedbackProvider } = await import("./agent-feed-scroller.js");
const { useAgentShellFeed } = await import("./use-agent-shell-feed.js");
const { TooltipProvider } = await import("../Tooltip.js");
const { getAgentHost } = await import("../../../lib/agent-host-registry.js");
const { useAgentTurnStore } = await import("../../../stores/agent-turn-store.js");
const { useDirectorSwipeDraftStore } = await import("../../../stores/director-swipe-draft-store.js");
await import("../../chat/sidechat/sidechat-host.js");

const KIND = "sidechat-ooc", THREAD = "resolved-proposal-thread", TOOL_CALL = "resolved-edit";
const originalFetch = globalThis.fetch;
const stores = [useAgentTurnStore, useDirectorSwipeDraftStore] as const;
const restores = stores.map((store) => {
  const original = store.getState();
  return () => { Reflect.apply(store.setState, store, [original, true]); };
});
beforeEach(() => {
  globalThis.fetch = originalFetch;
  restores.forEach((restore) => restore());
  useAgentTurnStore.setState({ turnsByThread: {}, feedByThread: {} });
});
afterAll(() => { globalThis.fetch = originalFetch; restores.forEach((restore) => restore()); });

const PENDING: RecordProposal = {
  kind: "record", id: TOOL_CALL, recordType: "message-edit", op: "update", targetId: "rp-message",
  status: "pending",
  payload: {
    source: { messageId: "rp-message", variantId: "rp-variant", position: 1, variantNumber: 1 },
    sourceText: "She stands.", instruction: "Correct her pose.", candidate: "She sits.",
    editor: { modelId: "editor", finishReason: "stop" },
  },
};
function row(id: string, role: ExperienceCopilotMessageWire["role"], content: string, seq: number): ExperienceCopilotMessageWire {
  return { id, threadId: THREAD, role, content, toolCallsJson: null, toolCallId: role === "tool" ? TOOL_CALL : null,
    reasoning: null, reasoningDurationMs: null, createdAt: new Date(Date.UTC(2026, 10, 18, 0, 0, seq)).toISOString() };
}

for (const legacy of [true, false]) for (const location of ["head", "older"] as const) for (const decision of ["apply", "reject"] as const) {
  test(`${legacy ? "legacy" : "independent"} ${location}: ${decision} revalidates the tool row and cannot resurrect controls after a list remount`, async () => {
    const reference = legacy ? "review-tool" : "review-independent";
    const originalId = legacy ? TOOL_CALL : reference;
    const expectedStatus = decision === "apply" ? "applied" : "rejected";
    let proposal: RecordProposal = { ...PENDING, id: originalId }, epoch = 0;
    const requests: string[] = [];
    const messages = () => [
      row("review-user", "user", "Correct the reply.", 0),
      row("review-tool", "tool", JSON.stringify({ toolName: "propose_message_edit", output: proposal }), 1),
      row("review-assistant", "assistant", "Review the proposed edit.", 2),
      row("next-user", "user", "Next turn.", 3),
      row("next-assistant", "assistant", "Next reply.", 4),
    ];
    globalThis.fetch = testFetch(async (input, init) => {
      const url = new URL(String(input), "http://gateway.test");
      const method = init?.method ?? "GET";
      requests.push(`${method} ${url.pathname}${url.search}`);
      if (method === "POST" && url.pathname.endsWith(`/proposals/${reference}/${decision}`)) {
        proposal = { ...proposal, status: expectedStatus };
        epoch++;
        // Match the real route: storage changes status only; response echoes
        // the stable card reference, including exact-row legacy aliases.
        return Response.json({ proposal: { ...proposal, id: reference } });
      }
      if (method === "GET" && url.pathname.endsWith(`/threads/${THREAD}/feed`)) {
        const all = messages();
        const head = agentFeedPageFromMessages(THREAD, all, { historyEpoch: epoch });
        if (location === "head") return Response.json(head);
        if (url.searchParams.has("before") || url.searchParams.has("aroundMessageId")) {
          return Response.json(agentFeedPageFromMessages(THREAD, all.slice(0, 3), {
            historyEpoch: epoch, head: head.head, hasNewer: true, cursors: { before: null, after: "newer" },
          }));
        }
        return Response.json(agentFeedPageFromMessages(THREAD, all.slice(3), {
          historyEpoch: epoch, hasOlder: true, cursors: { before: "older", after: null },
        }, 3));
      }
      throw new Error(`Unexpected request ${method} ${url.pathname}`);
    });
    let currentFeed: ReturnType<typeof useAgentShellFeed> | undefined;
    function Harness({ listKey }: { listKey: string }) {
      const shellFeed = useAgentShellFeed({ kind: KIND, ownerKey: "proposal-owner", threadId: THREAD, transport: getAgentHost(KIND).transport });
      currentFeed = shellFeed;
      return <TooltipProvider><AgentFeedFeedbackProvider feed={shellFeed.feed}>
        <AgentMessageList key={listKey} kind={KIND} threadId={THREAD} pageWindows={shellFeed.pageWindows} pendingUserContent="" />
      </AgentFeedFeedbackProvider></TooltipProvider>;
    }
    const view = render(<Harness listKey="before-resolution" />);
    try {
      await waitFor(() => expect(currentFeed?.feed.feed).not.toBeNull());
      if (location === "older") {
        await act(async () => { currentFeed!.feed.loadOlder(); });
      }
      await waitFor(() => expect(view.getByTestId("director-message-proposal-card").getAttribute("data-status")).toBe("pending"));
      const before = requests.length;
      fireEvent.click(view.getByTestId(`director-message-proposal-${decision}`));
      await waitFor(() => expect(proposal.status).toBe(expectedStatus));
      await waitFor(() => expect(view.getByTestId("director-message-proposal-card").getAttribute("data-status")).toBe(proposal.status));
      await waitFor(() => {
        const cached = currentFeed?.messages.find((message) => message.id === "review-tool");
        expect(JSON.parse(cached?.content ?? "{}").output?.status).toBe(proposal.status);
        expect(currentFeed?.feed.loadingAround).toBe(false);
        expect(currentFeed?.feed.refreshing).toBe(false);
      });
      expect(requests.slice(before).some((request) => request.includes("aroundMessageId=review-tool"))).toBe(true);
      expect(requests.slice(before).some((request) => request.endsWith(`/threads/${THREAD}/feed`))).toBe(true);
      view.rerender(<Harness listKey="after-new-turn-remount" />);
      expect(view.getByTestId("director-message-proposal-card").getAttribute("data-status")).toBe(proposal.status);
      expect(view.queryByTestId("director-message-proposal-apply")).toBeNull();
      expect(view.queryByTestId("director-message-proposal-reject")).toBeNull();
      expect(requests.filter((request) => request.startsWith("POST"))).toHaveLength(1);
      // The DOM harness can prefix relative URLs with its null origin;
      // pin the complete API route, not that harness-specific prefix.
      expect(requests.filter((request) => request.startsWith("POST")).map((request) => request.slice(request.indexOf("/api/")))).toEqual([
        `/api/agent/threads/${THREAD}/proposals/${reference}/${decision}`,
      ]);
      expect(proposal.id).toBe(originalId);
    } finally { view.unmount(); }
  });
}
