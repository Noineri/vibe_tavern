/**
 * ObjectiveZone — INS-6 characterization.
 *
 * Pins the zone's own behavior: the collapsed summary reflects the live active
 * task + progress; clicking it expands (writing `objectiveOpen`); the expanded
 * route exposes regenerate/check actions and renders per-task rows; node click
 * cycles status; description click → inline rename. The visible-gate
 * backstop renders null when objective is off or no active task exists.
 *
 * The header-level concerns this zone plugs INTO — avatar growth, separators,
 * the 0-zone identity-only fallback, render-isolation across messages — live in
 * AssistantContextHeader.test.tsx + message-block-isolation.test.tsx (both run
 * green with this zone registered). This file covers the zone's OWN contract.
 *
 * Runner: bun:test + happy-dom. The snapshot store + header-zone-expansion
 * store are exercised for real (seeded/reset per test); `useT` + the objective
 * actions are mocked.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { useDomEnv } from "../../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../../test/i18n-context-seam.js";
import { type ReactNode } from "react";
import type { AgentPlan } from "@vibe-tavern/api-contracts";
import { ingestAgentPlan } from "../../../hooks/use-agent-plan.js";

useDomEnv();
const { act, fireEvent, render: rtlRender, waitFor } = await import("@testing-library/react");
import { useSnapshotStore } from "../../../stores/snapshot-store.js";
import { useHeaderZoneExpansionStore } from "../../../stores/header-zone-expansion.js";
import type { InsightsCompletionPatchResponse, ObjectiveState } from "../../../api/types.js";
import { brandId, normalizeInsightsConfig, type ChatBranchId, type ChatId } from "@vibe-tavern/domain";
import { wireChat, wireMessage } from "../../../../test/wire-fixtures.js";

const mocks = {
  updateObjectiveTaskAction: mock(),
  updateObjectiveLongTermGoalAction: mock(),
  updateObjectiveShortTermGoalAction: mock(),
  selectObjectiveShortTermGoalAction: mock(),
  generateObjectiveTasksAction: mock(),
  checkObjectiveCompletionAction: mock(),
  refreshInsightsCompletion: mock(),
  toastError: mock(),
};
const realChatApi = await import("../../../api/chat-api.js");
const realChatActions = await import("../../../stores/api-actions/chat-actions.js");
const { TooltipProvider } = await import("../../shared/Tooltip.js");
function render(node: ReactNode) {
  return rtlRender(node, { wrapper: ({ children }) => <TooltipProvider delayDuration={0}>{children}</TooltipProvider> });
}

mock.module("sonner", () => ({ toast: { error: mocks.toastError } }));

installI18nContextSeam();

mock.module("../../../api/chat-api.js", () => ({
	...realChatApi,
	refreshInsightsCompletion: mocks.refreshInsightsCompletion,
}));

mock.module("../../../stores/api-actions/chat-actions.js", () => ({
  ...realChatActions,
  updateObjectiveTaskAction: mocks.updateObjectiveTaskAction,
  updateObjectiveLongTermGoalAction: mocks.updateObjectiveLongTermGoalAction,
  updateObjectiveShortTermGoalAction: mocks.updateObjectiveShortTermGoalAction,
  selectObjectiveShortTermGoalAction: mocks.selectObjectiveShortTermGoalAction,
  generateObjectiveTasksAction: mocks.generateObjectiveTasksAction,
  checkObjectiveCompletionAction: mocks.checkObjectiveCompletionAction,
}));

let AssistantContextHeader: typeof import("../AssistantContextHeader.js").AssistantContextHeader;
let ObjectiveZone: typeof import("./objective-zone.js").ObjectiveZone;
let cancelInsightsCompletionRefresh: typeof import("../../../stores/api-actions/insights-completion-actions.js").cancelInsightsCompletionRefresh;
let startInsightsCompletionRefresh: typeof import("../../../stores/api-actions/insights-completion-actions.js").startInsightsCompletionRefresh;
beforeAll(async () => {
  ({ AssistantContextHeader } = await import("../AssistantContextHeader.js"));
  ({ ObjectiveZone } = await import("./objective-zone.js"));
  ({ cancelInsightsCompletionRefresh, startInsightsCompletionRefresh } = await import("../../../stores/api-actions/insights-completion-actions.js"));
});

afterEach(() => {
  useSnapshotStore.setState({ activeChat: null });
  useHeaderZoneExpansionStore.setState({ open: {} });
  mocks.updateObjectiveTaskAction.mockReset();
  mocks.updateObjectiveLongTermGoalAction.mockReset();
  mocks.updateObjectiveShortTermGoalAction.mockReset();
  mocks.selectObjectiveShortTermGoalAction.mockReset();
  mocks.generateObjectiveTasksAction.mockReset();
  mocks.checkObjectiveCompletionAction.mockReset();
  mocks.refreshInsightsCompletion.mockReset();
  mocks.toastError.mockReset();
  cancelInsightsCompletionRefresh(brandId<ChatId>("c1"));
});

function seedState(state: ObjectiveState, objectiveEnabled: boolean, branchId?: string) {
  useSnapshotStore.setState({
    activeChat: wireChat({
      id: brandId<ChatId>("c1"),
      ...(branchId !== undefined ? { activeBranchId: brandId<ChatBranchId>(branchId) } : {}),
      insightsConfig: normalizeInsightsConfig({ objectiveEnabled, trackerEnabled: false }),
      insightsObjectiveState: state,
    }),
  });
}

const ROUTE: ObjectiveState = {
  mode: "route",
  objectiveDescription: "Find the amulet",
  longTermGoal: null,
  shortTermGoals: [],
  tasks: [
    { id: "t1", description: "Ask the innkeeper", status: "completed" },
    { id: "t2", description: "Enter the forest", status: "active" },
    { id: "t3", description: "Find the cave", status: "pending" },
  ],
  autoCheckFrequency: 0,
  autoCheckEventCount: 0,
  contextWindow: 10,
  injectionDepth: 1,
  generatePrompt: "",
  checkPrompt: "",
  injectPrompt: "",
  useChatModel: true,
  providerProfileId: null,
  model: null,
};

const GOALS: ObjectiveState = {
  ...ROUTE,
  mode: "goals",
  tasks: [],
  longTermGoal: { description: "Free the city", status: "pending" },
  shortTermGoals: [
    { id: "s1", description: "Secure supplies", status: "completed" },
    { id: "s2", description: "Reach the gate", status: "active" },
    { id: "s3", description: "Find an ally", status: "pending" },
  ],
};

describe("ObjectiveZone (INS-6)", () => {
  beforeEach(() => {
    mocks.updateObjectiveTaskAction.mockResolvedValue(undefined);
    mocks.updateObjectiveLongTermGoalAction.mockResolvedValue(undefined);
    mocks.updateObjectiveShortTermGoalAction.mockResolvedValue(undefined);
    mocks.selectObjectiveShortTermGoalAction.mockResolvedValue(undefined);
    mocks.generateObjectiveTasksAction.mockResolvedValue(undefined);
    mocks.checkObjectiveCompletionAction.mockResolvedValue(undefined);
  });

  it("collapsed: shows the active task + progress and expands on click", () => {
    seedState(ROUTE, true);
    const { getByText, container, queryByText } = render(
      <ObjectiveZone chatId="c1" messageId="m1" />,
    );
    // Active task = "Enter the forest" (first active); progress = 1/3 completed.
    expect(getByText("Enter the forest")).toBeTruthy();
    expect(getByText("1/3")).toBeTruthy();
    // Collapsed → route label not yet shown.
    expect(queryByText("obj_zone_route")).toBeNull();

    // Click the summary → writes objectiveOpen for THIS message only.
    fireEvent.click(getByText("Enter the forest"));
    expect(useHeaderZoneExpansionStore.getState().open.m1?.objectiveOpen).toBe(true);

    // Now expanded → route label + all tasks visible.
    expect(getByText("obj_zone_route")).toBeTruthy();
    expect(getByText("Ask the innkeeper")).toBeTruthy();
    expect(getByText("Find the cave")).toBeTruthy();
    // Verify the zone rendered DOM (not null).
    expect(container.firstChild).not.toBeNull();
  });

  it("goals mode shows long-term + selected short-term and edits the expanded goal list", () => {
    seedState(GOALS, true);
    const view = render(<ObjectiveZone chatId="c1" messageId="m1" />);
    expect(view.getByText("Free the city")).toBeTruthy();
    expect(view.getByText("Reach the gate")).toBeTruthy();
    expect(view.getByText("1/3")).toBeTruthy();

    fireEvent.click(view.getByText("Reach the gate"));
    expect(view.getByText("obj_zone_goals")).toBeTruthy();
    expect(view.getByText("obj_zone_long_term:")).toBeTruthy();
    expect(view.getByText("Find an ally")).toBeTruthy();

    // Controls: long-term, completed, active, pending. Pending click selects it.
    fireEvent.click(view.getAllByLabelText("obj_cycle_status")[3]!);
    expect(mocks.selectObjectiveShortTermGoalAction).toHaveBeenCalledWith("c1", "s3");

    fireEvent.click(view.getByText("Free the city"));
    const longInput = view.getByDisplayValue("Free the city") as HTMLInputElement;
    fireEvent.change(longInput, { target: { value: "Keep the city free" } });
    fireEvent.blur(longInput);
    expect(mocks.updateObjectiveLongTermGoalAction).toHaveBeenCalledWith("c1", { description: "Keep the city free" });

    fireEvent.click(view.getByText("Reach the gate"));
    const shortInput = view.getByDisplayValue("Reach the gate") as HTMLInputElement;
    fireEvent.change(shortInput, { target: { value: "Reach the eastern gate" } });
    fireEvent.blur(shortInput);
    expect(mocks.updateObjectiveShortTermGoalAction).toHaveBeenCalledWith("c1", "s2", { description: "Reach the eastern gate" });
  });

  it("expanded: regenerate and check buttons dispatch the existing objective actions", async () => {
    seedState(ROUTE, true);
    useHeaderZoneExpansionStore.setState({ open: { m1: { objectiveOpen: true } } });
    const { getByLabelText } = render(<ObjectiveZone chatId="c1" messageId="m1" />);

    const regenerate = getByLabelText("obj_zone_regenerate");
    fireEvent.click(regenerate);
    expect(mocks.generateObjectiveTasksAction).toHaveBeenCalledWith("c1", expect.any(AbortSignal));
    // While busy==="generate" the regenerate button morphs into Stop and is NEVER
    // disabled — waiting on `disabled === false` passes instantly with generate
    // still in flight, and the check click then races a still-committed
    // busy==="generate" (check disabled → React swallows the click, see
    // shouldPreventMouseEvent). Wait for the label flip back instead: it pins
    // busy===null as COMMITTED state, exactly like the Stop test below.
    await waitFor(() => expect(getByLabelText("obj_zone_regenerate")).toBeTruthy());

    fireEvent.click(getByLabelText("obj_zone_check"));
    expect(mocks.checkObjectiveCompletionAction).toHaveBeenCalledWith("c1", expect.any(AbortSignal));
  });

  it("expanded: regenerate switches to a cancellable Stop action and aborts on unmount", async () => {
    seedState(ROUTE, true);
    useHeaderZoneExpansionStore.setState({ open: { m1: { objectiveOpen: true } } });
    let receivedSignal: AbortSignal | undefined;
    mocks.generateObjectiveTasksAction.mockImplementation((_chatId: string, signal: AbortSignal) => {
      receivedSignal = signal;
      return new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    const view = render(<ObjectiveZone chatId="c1" messageId="m1" />);

    fireEvent.click(view.getByLabelText("obj_zone_regenerate"));
    fireEvent.click(view.getByLabelText("obj_stop_button"));
    expect(receivedSignal?.aborted).toBe(true);
    await waitFor(() => expect(view.getByLabelText("obj_zone_regenerate")).toBeTruthy());

    fireEvent.click(view.getByLabelText("obj_zone_regenerate"));
    view.unmount();
    expect(receivedSignal?.aborted).toBe(true);
  });

  it("expanded: clicking a node cycles the task status via updateObjectiveTaskAction", () => {
    seedState(ROUTE, true);
    // Pre-open the zone (simulate a prior toggle).
    useHeaderZoneExpansionStore.setState({ open: { m1: { objectiveOpen: true } } });
    const { getAllByLabelText } = render(<ObjectiveZone chatId="c1" messageId="m1" />);
    // Route renders in order: t1 (completed), t2 (active), t3 (pending).
    // nodes[1] = t2 (active) → cycles to completed.
    const nodes = getAllByLabelText("obj_cycle_status");
    fireEvent.click(nodes[1]!);
    expect(mocks.updateObjectiveTaskAction).toHaveBeenCalledWith("c1", "t2", { status: "completed" });
  });

  it("expanded: click a task description → inline rename → blur saves via updateObjectiveTaskAction", () => {
    seedState(ROUTE, true);
    useHeaderZoneExpansionStore.setState({ open: { m1: { objectiveOpen: true } } });
    const { getByText, getByDisplayValue } = render(<ObjectiveZone chatId="c1" messageId="m1" />);
    // The active task's description is a <button>; click it to enter edit mode.
    fireEvent.click(getByText("Enter the forest"));
    const input = getByDisplayValue("Enter the forest") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Enter the dark forest" } });
    fireEvent.blur(input);
    expect(mocks.updateObjectiveTaskAction).toHaveBeenCalledWith("c1", "t2", { description: "Enter the dark forest" });
  });

  it("reports status-cycle failures instead of swallowing them", async () => {
    mocks.updateObjectiveTaskAction.mockRejectedValueOnce(new Error("status save failed"));
    seedState(ROUTE, true);
    useHeaderZoneExpansionStore.setState({ open: { m1: { objectiveOpen: true } } });
    const { getAllByLabelText } = render(<ObjectiveZone chatId="c1" messageId="m1" />);

    fireEvent.click(getAllByLabelText("obj_cycle_status")[1]!);

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("status save failed"));
  });

  it("reports inline-rename failures instead of swallowing them", async () => {
    mocks.updateObjectiveTaskAction.mockRejectedValueOnce("rename save failed");
    seedState(ROUTE, true);
    useHeaderZoneExpansionStore.setState({ open: { m1: { objectiveOpen: true } } });
    const { getByText, getByDisplayValue } = render(<ObjectiveZone chatId="c1" messageId="m1" />);

    fireEvent.click(getByText("Enter the forest"));
    const input = getByDisplayValue("Enter the forest") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Enter the dark forest" } });
    fireEvent.blur(input);

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("obj_action_failed"));
  });

  it("visible-gate backstop: renders nothing when objective is disabled", () => {
    seedState(ROUTE, false);
    const { container } = render(<ObjectiveZone chatId="c1" messageId="m1" />);
    expect(container.firstChild).toBeNull();
  });

  it("visible-gate backstop: renders nothing when no active task (route all completed/abandoned)", () => {
    const done: ObjectiveState = {
      ...ROUTE,
      tasks: [
        { id: "t1", description: "Done A", status: "completed" },
        { id: "t2", description: "Done B", status: "abandoned" },
      ],
    };
    seedState(done, true);
    const { container } = render(<ObjectiveZone chatId="c1" messageId="m1" />);
    expect(container.firstChild).toBeNull();
  });
});

describe("Objective slot + real AssistantContextHeader", () => {
  it("reacts absent → present → absent with no orphan divider or zone DOM", () => {
    const exhausted: ObjectiveState = {
      ...ROUTE,
      tasks: ROUTE.tasks.map((task) => ({ ...task, status: "completed" as const })),
    };
    seedState(exhausted, true);

    const { container } = render(
      <AssistantContextHeader
        author={{
          name: "Aria",
          avatarAssetId: null,
          avatarCropJson: null,
          avatarSrc: null,
          avatarNode: undefined,
        }}
        slotCtx={{
          chatId: "c1",
          messageId: "m1",
          messageRole: "assistant",
          variantIndex: 0,
          isStreaming: false,
          extras: {},
        }}
        isMobile={false}
        isEditing={false}
        isGenerating={false}
        onToggleMobileMenu={() => {}}
      />,
    );

    expect(container.textContent).toContain("Aria");
    expect(container.textContent).not.toContain("Enter the forest");
    expect(container.querySelector('[aria-label="obj_zone_expand"]')).toBeNull();
    expect(container.querySelector('[class*="bg-border"]')).toBeNull();

    act(() => seedState(ROUTE, true));

    expect(container.textContent).toContain("Enter the forest");
    expect(container.querySelector('[aria-label="obj_zone_expand"]')).not.toBeNull();
    expect(container.querySelector('[class*="bg-border"]')).not.toBeNull();

    act(() => seedState(exhausted, true));

    expect(container.textContent).not.toContain("Enter the forest");
    expect(container.querySelector('[aria-label="obj_zone_expand"]')).toBeNull();
    expect(container.querySelector('[class*="bg-border"]')).toBeNull();
  });

  it("mounts the real zone when an asynchronous completion-refresh patch arrives", async () => {
    const exhausted: ObjectiveState = {
      ...ROUTE,
      tasks: ROUTE.tasks.map((task) => ({ ...task, status: "completed" as const })),
    };
    seedState(exhausted, true);
    useSnapshotStore.getState().ingestSnapshot({
      messages: [
        wireMessage("m1", {
          chatId: brandId<ChatId>("c1"),
          branchId: brandId<ChatBranchId>("b1"),
          position: 1,
          content: "Committed reply",
        }),
      ],
    });

    let resolveRefresh: (response: InsightsCompletionPatchResponse) => void = () => {};
    mocks.refreshInsightsCompletion.mockReturnValueOnce(new Promise<InsightsCompletionPatchResponse>((resolve) => {
      resolveRefresh = resolve;
    }));

    const { container } = render(
      <AssistantContextHeader
        author={{ name: "Aria", avatarAssetId: null, avatarCropJson: null, avatarSrc: null, avatarNode: undefined }}
        slotCtx={{ chatId: "c1", messageId: "m1", messageRole: "assistant", variantIndex: 0, isStreaming: false, extras: {} }}
        isMobile={false}
        isEditing={false}
        isGenerating={false}
        onToggleMobileMenu={() => {}}
      />,
    );

    expect(container.textContent).not.toContain("Enter the forest");
    expect(container.querySelector('[class*="bg-border"]')).toBeNull();

    act(() => startInsightsCompletionRefresh(brandId<ChatId>("c1"), { branchId: "b1", messageId: "m1" }));
    expect(container.textContent).not.toContain("Enter the forest");

    await act(async () => {
      resolveRefresh({
        target: { chatId: "c1", branchId: "b1", messageId: "m1" },
        patch: { objectiveState: ROUTE },
      });
    });

    await waitFor(() => expect(container.textContent).toContain("Enter the forest"));
    expect(container.querySelector('[aria-label="obj_zone_expand"]')).not.toBeNull();
    expect(container.querySelector('[class*="bg-border"]')).not.toBeNull();
  });
});

// ─── The zone vs the story plan (DIRECTOR_MODE_PLAN DR-13, §8/P3) ─────────
// behavior addition: while the ACTIVE branch plan has events (the SAME
// useAgentPlan cache seam — seeded through `ingestAgentPlan`, the proposal-
// card pattern), the slot does not resolve: the header is identity-only and
// the tracker line lives on the story strip (its manual check moved to the
// curtain, DR-11). Without plan events the zone is exactly as today (the
// INS-6 pins above, untouched — their seeds carry no branch, the no-owner
// case).

const PLAN_WITH_EVENTS: AgentPlan = {
  goal: "Cat becomes human",
  constraints: [],
  tasks: [
    { id: "ev1", title: "Morning after the transformation", body: "", status: "completed" },
    { id: "ev2", title: "House rules", body: "", status: "active" },
  ],
};
const EMPTY_PLAN: AgentPlan = { goal: "", constraints: [], tasks: [] };

function headerHarness() {
  return render(
    <AssistantContextHeader
      author={{
        name: "Aria",
        avatarAssetId: null,
        avatarCropJson: null,
        avatarSrc: null,
        avatarNode: undefined,
      }}
      slotCtx={{
        chatId: "c1",
        messageId: "m1",
        messageRole: "assistant",
        variantIndex: 0,
        isStreaming: false,
        extras: {},
      }}
      isMobile={false}
      isEditing={false}
      isGenerating={false}
      onToggleMobileMenu={() => {}}
    />,
  );
}

describe("Objective slot vs the story plan (DR-13 §8)", () => {
  it("plan with events: the slot does not resolve — identity-only header, no zone DOM", () => {
    seedState(ROUTE, true, "b-dr13-hid");
    ingestAgentPlan({ kind: "chatBranch", chatId: "c1", branchId: "b-dr13-hid" }, PLAN_WITH_EVENTS);
    const { container } = headerHarness();

    expect(container.textContent).toContain("Aria");
    expect(container.textContent).not.toContain("Enter the forest");
    expect(container.querySelector('[aria-label="obj_zone_expand"]')).toBeNull();
    expect(container.querySelector('[class*="bg-border"]')).toBeNull();
  });

  it("the zone hides reactively when the plan lands in the cache (the DR-13 subscription seam)", async () => {
    seedState(ROUTE, true, "b-dr13-live");
    const { container } = headerHarness();
    expect(container.querySelector('[aria-label="obj_zone_expand"]')).not.toBeNull();

    act(() => {
      ingestAgentPlan({ kind: "chatBranch", chatId: "c1", branchId: "b-dr13-live" }, PLAN_WITH_EVENTS);
    });

    await waitFor(() => expect(container.querySelector('[aria-label="obj_zone_expand"]')).toBeNull());
    expect(container.textContent).not.toContain("Enter the forest");
    expect(container.querySelector('[class*="bg-border"]')).toBeNull();
  });

  it("an events-empty plan on the active branch keeps today's zone", () => {
    seedState(ROUTE, true, "b-dr13-keep");
    ingestAgentPlan({ kind: "chatBranch", chatId: "c1", branchId: "b-dr13-keep" }, EMPTY_PLAN);
    const { container } = headerHarness();

    expect(container.textContent).toContain("Enter the forest");
    expect(container.querySelector('[aria-label="obj_zone_expand"]')).not.toBeNull();
    expect(container.querySelector('[class*="bg-border"]')).not.toBeNull();
  });
});

it("exposes clipped full text in the button through a measured themed hint", async () => {
  const scrollWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollWidth");
  const clientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
  Object.defineProperty(HTMLElement.prototype, "scrollWidth", { configurable: true, get: () => 300 });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 100 });
  try {
    seedState(GOALS, true);
    const view = render(<ObjectiveZone chatId="c1" messageId="m1" />);
    const text = view.getByText("Free the city");
    expect(text.tagName).toBe("SPAN");
    expect(text.className).toBe("truncate block");
    fireEvent.pointerMove(text, { pointerType: "mouse" });
    expect((await view.findByRole("tooltip")).textContent).toBe("Free the city");
    view.unmount();
    const outer = render(<ObjectiveZone chatId="c1" messageId="m1" />);
    fireEvent.pointerMove(outer.getByLabelText("obj_zone_expand"), { pointerType: "mouse" });
    expect((await outer.findByRole("tooltip")).textContent).toBe("obj_zone_expand");
    outer.unmount();
  } finally {
    if (scrollWidth) Object.defineProperty(HTMLElement.prototype, "scrollWidth", scrollWidth);
    else delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
    if (clientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", clientWidth);
    else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  }
});

// ─── The inline edits vs an IME composition (ZH_CN_LOCALE_PLAN, ZH-24) ──────

/** The zone's three inline-edit inputs are RAW `<input>` elements that handle
 *  keys of their own — the shared primitives' guard never reaches them, so
 *  each carries `isTextComposing` itself (swept mechanically in
 *  lib/is-text-composing.test.ts). A composing Enter/Escape is the input
 *  method's, not the edit's: no blur, no cancel, the draft stays put; the
 *  same keys after the composition act exactly as before. */
describe("ObjectiveZone inline edit — IME composition guard (ZH-24)", () => {
  it("route task: a composing Enter commits nothing, a composing Escape cancels nothing; both act after the composition", () => {
    seedState(ROUTE, true);
    useHeaderZoneExpansionStore.setState({ open: { m1: { objectiveOpen: true } } });
    const { getByText, getByDisplayValue, queryByDisplayValue } = render(<ObjectiveZone chatId="c1" messageId="m1" />);
    fireEvent.click(getByText("Enter the forest"));
    const input = getByDisplayValue("Enter the forest") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Enter the dark forest" } });
    // Both composition signals: the isComposing flag and Safari's keyCode 229.
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    // Still editing, draft intact — nothing committed, nothing cancelled.
    expect(getByDisplayValue("Enter the dark forest")).toBeTruthy();
    expect(mocks.updateObjectiveTaskAction).not.toHaveBeenCalled();
    // Escape after the composition cancels the edit (stored task back).
    fireEvent.keyDown(input, { key: "Escape" });
    expect(queryByDisplayValue("Enter the dark forest")).toBeNull();
    expect(getByText("Enter the forest")).toBeTruthy();
    expect(mocks.updateObjectiveTaskAction).not.toHaveBeenCalled();
    // Enter after the composition blurs the field — the existing blur path
    // commits the rename.
    fireEvent.click(getByText("Enter the forest"));
    const again = getByDisplayValue("Enter the forest") as HTMLInputElement;
    fireEvent.change(again, { target: { value: "Enter the dark forest" } });
    fireEvent.keyDown(again, { key: "Enter" });
    expect(mocks.updateObjectiveTaskAction).toHaveBeenCalledWith("c1", "t2", { description: "Enter the dark forest" });
  });

  it("goals mode: the long-term and short-term inline edits ignore a composing Enter; both commit after the composition", () => {
    seedState(GOALS, true);
    useHeaderZoneExpansionStore.setState({ open: { m1: { objectiveOpen: true } } });
    const view = render(<ObjectiveZone chatId="c1" messageId="m1" />);
    // Long-term goal row.
    fireEvent.click(view.getByText("Free the city"));
    const longInput = view.getByDisplayValue("Free the city") as HTMLInputElement;
    fireEvent.change(longInput, { target: { value: "Keep the city free" } });
    fireEvent.keyDown(longInput, { key: "Enter", isComposing: true });
    fireEvent.keyDown(longInput, { key: "Enter", keyCode: 229 });
    expect(view.getByDisplayValue("Keep the city free")).toBeTruthy();
    expect(mocks.updateObjectiveLongTermGoalAction).not.toHaveBeenCalled();
    fireEvent.keyDown(longInput, { key: "Enter" });
    expect(mocks.updateObjectiveLongTermGoalAction).toHaveBeenCalledWith("c1", { description: "Keep the city free" });
    // Short-term goal row.
    fireEvent.click(view.getByText("Reach the gate"));
    const shortInput = view.getByDisplayValue("Reach the gate") as HTMLInputElement;
    fireEvent.change(shortInput, { target: { value: "Reach the eastern gate" } });
    fireEvent.keyDown(shortInput, { key: "Enter", isComposing: true });
    expect(view.getByDisplayValue("Reach the eastern gate")).toBeTruthy();
    expect(mocks.updateObjectiveShortTermGoalAction).not.toHaveBeenCalled();
    fireEvent.keyDown(shortInput, { key: "Enter" });
    expect(mocks.updateObjectiveShortTermGoalAction).toHaveBeenCalledWith("c1", "s2", { description: "Reach the eastern gate" });
  });
});
