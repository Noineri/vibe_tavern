import { describe, expect, it, mock } from "bun:test";
import { useDomEnv } from "../../../../test/dom-env.js";
import type { AgentPlan } from "@vibe-tavern/api-contracts";
import type { StoryClock } from "@vibe-tavern/domain";

useDomEnv();

const { act, fireEvent, render, waitFor, within } = await import("@testing-library/react");
const { AgentPlanPanel } = await import("./AgentPlanPanel.js");
const { registerOverlayPortal } = await import("../modal-helpers.js");

const PLAN: AgentPlan = {
  goal: "Ship the editor",
  constraints: ["Use shared primitives"],
  tasks: [
    { id: "done", title: "Define plan", body: "Completed body", status: "completed" },
    { id: "active", title: "Build editor", body: "Active task details", status: "active" },
    { id: "pending", title: "Wire chat", body: "Pending body", status: "pending" },
    { id: "abandoned", title: "Old path", body: "Abandoned body", status: "abandoned" },
  ],
};

function renderPanel(plan: AgentPlan = PLAN) {
  return render(<AgentPlanPanel plan={plan} onOpenEditor={mock()} locked={false} />);
}

describe("AgentPlanPanel", () => {
  it("renders the active task summary with the live glyph and remaining count", () => {
    const { getByTestId } = renderPanel();
    const panel = getByTestId("agent-plan-panel");
    expect(panel.getAttribute("data-state")).toBe("collapsed");
    expect(panel.textContent).toContain("Build editor");
    expect(panel.textContent).toContain("· 2 agent_plan_remaining");
    expect(getByTestId("agent-plan-glyph-active")).toBeDefined();
  });

  it("is hidden for the empty plan", () => {
    const { queryByTestId } = renderPanel({ goal: "", constraints: [], tasks: [] });
    expect(queryByTestId("agent-plan-panel")).toBeNull();
  });

  it("shows loading, failure with retry, and empty create in the curtain", () => {
    const plan = { goal: "", constraints: [], tasks: [] };
    const retry = mock();
    const create = mock();
    const view = render(<AgentPlanPanel plan={plan} locked={false} presentation="curtain" onOpenEditor={create} isLoading retry={retry} />);
    expect(view.getByTestId("agent-plan-panel").textContent).toContain("story_curtain_loading");
    fireEvent.click(view.getByTestId("agent-plan-toggle"));
    expect(view.getByTestId("agent-plan-curtain").textContent).toContain("story_curtain_loading");
    view.rerender(<AgentPlanPanel plan={plan} locked={false} presentation="curtain" onOpenEditor={create} error="network" retry={retry} />);
    expect(view.getByTestId("agent-plan-curtain").textContent).toContain("story_curtain_load_error_hint");
    fireEvent.click(view.getByText("story_curtain_retry"));
    expect(retry).toHaveBeenCalledTimes(1);
    view.rerender(<AgentPlanPanel plan={plan} locked={false} presentation="curtain" onOpenEditor={create} retry={retry} />);
    expect(view.getByTestId("agent-plan-curtain").textContent).toContain("story_plan_empty_hint");
    const createBtn = view.getByText("story_plan_empty_create");
    // Must not carry `.empty-cta` (its baked `margin-top: 4px` misaligns with sibling action buttons).
    expect(createBtn.className).not.toContain("empty-cta");
    expect(createBtn.className).toContain("min-h-11");
    expect(createBtn.className).toContain("py-2");
    expect(createBtn.className).toContain("text-[calc(var(--ui-fs)-2px)]");
    fireEvent.click(createBtn);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("collapses onto the first PENDING task when nothing is active (pickCurrentPlanTask clockless fallback)", () => {
    const { getByTestId, getByText } = renderPanel({
      goal: "Ship",
      constraints: [],
      tasks: [
        { id: "p1", title: "First step", body: "", status: "pending" },
        { id: "p2", title: "Second step", body: "", status: "pending" },
      ],
    });
    expect(getByText("First step")).toBeDefined();
    expect(getByTestId("agent-plan-panel").textContent).toContain("· 2 agent_plan_remaining");
    expect(getByTestId("agent-plan-glyph-pending")).toBeDefined();
  });

  it("shows the done label and zero remaining for a fully-resolved plan", () => {
    const { getByTestId, getByText } = renderPanel({
      goal: "Ship",
      constraints: [],
      tasks: [
        { id: "c1", title: "Only step", body: "", status: "completed" },
        { id: "a1", title: "Dropped", body: "", status: "abandoned" },
      ],
    });
    expect(getByText("agent_plan_done")).toBeDefined();
    expect(getByTestId("agent-plan-panel").textContent).toContain("· 0 agent_plan_remaining");
    expect(getByTestId("agent-plan-glyph-completed")).toBeDefined();
  });

  it("shows every task but only the active task body when expanded", () => {
    const { getByTestId, queryByText } = renderPanel();
    fireEvent.click(getByTestId("agent-plan-toggle"));

    const panel = getByTestId("agent-plan-panel");
    expect(panel.getAttribute("data-state")).toBe("expanded");
    expect(panel.textContent).toContain("Define plan");
    expect(panel.textContent).toContain("Build editor");
    expect(panel.textContent).toContain("Wire chat");
    expect(panel.textContent).toContain("Old path");
    expect(panel.textContent).toContain("Active task details");
    expect(queryByText("Completed body")).toBeNull();
    expect(queryByText("Pending body")).toBeNull();
    expect(queryByText("Abandoned body")).toBeNull();
  });

  it("keeps the editor button in collapsed and expanded headers", () => {
    const onOpenEditor = mock();
    const { getByTestId } = render(<AgentPlanPanel plan={PLAN} onOpenEditor={onOpenEditor} locked={false} />);
    expect(getByTestId("agent-plan-open-editor").textContent).toBe("agent_plan_editor");
    fireEvent.click(getByTestId("agent-plan-toggle"));
    fireEvent.click(getByTestId("agent-plan-open-editor"));
    expect(onOpenEditor).toHaveBeenCalledTimes(1);
  });
});

// ─── Page translation (owner follow-up 2026-10-24) ───────────────────────
// behavior change: was → now, basis: AGENT_SHELL_POLISH_PLAN owner follow-up
// 2026-10-24 (page translation). The task titles and the active task's body
// are MODEL text — they opt back in; the header and editor button stay out.
describe("AgentPlanPanel — page translation (follow-up 2026-10-24)", () => {
  it("collapsed current title + expanded task titles and active body carry translate=yes", () => {
    const { container, getByText, getByTestId } = renderPanel();
    expect(getByText("Build editor").getAttribute("translate")).toBe("yes");

    fireEvent.click(getByTestId("agent-plan-toggle"));
    // Container-scoped: the title text now exists in the expanded list.
    const optedIn = [...container.querySelectorAll('[translate="yes"]')].map((el) => el.textContent);
    expect(optedIn).toContain("Build editor");
    expect(optedIn).toContain("Wire chat");
    expect(optedIn).toContain("Active task details");
  });

  it("chrome carries no opt-in: the plan title label and editor button stay untranslated", () => {
    const { getByTestId, getByText } = renderPanel();
    fireEvent.click(getByTestId("agent-plan-toggle"));
    expect(getByText("agent_plan_title").getAttribute("translate")).toBeNull();
    expect(getByTestId("agent-plan-open-editor").getAttribute("translate")).toBeNull();
  });
});

// ─── DR-9: curtain presentation (mockup §5/§9) ─────────────────────────────
// behavior change: none — new OPTIONAL props. Default rendering is pinned
// above (byte-identical); these pin the story plan's curtain: the expanded
// part overlays below the constant row, the close paths, the actions slot,
// the editor-button visibility switch, the premise line, and R4's revert.
describe("AgentPlanPanel — curtain presentation (DR-9)", () => {
  function renderCurtain(over: Partial<Parameters<typeof AgentPlanPanel>[0]> = {}) {
    return render(<AgentPlanPanel plan={PLAN} onOpenEditor={mock()} locked={false} presentation="curtain" {...over} />);
  }

  it("renders the expanded part as an overlay below the CONSTANT row (no layout shift)", async () => {
    const { getByTestId, queryByTestId } = renderCurtain();
    expect(getByTestId("agent-plan-panel").getAttribute("data-state")).toBe("collapsed");
    expect(queryByTestId("agent-plan-curtain")).toBeNull();

    fireEvent.click(getByTestId("agent-plan-toggle"));
    const panel = getByTestId("agent-plan-panel");
    expect(panel.getAttribute("data-state")).toBe("expanded");
    expect(panel.className).toContain("max-w-[780px]");
    expect(panel.className).toContain("md:w-[calc(100%-48px)]");
    const curtain = getByTestId("agent-plan-curtain");
    expect(curtain.className).toContain("glass-blur-under");
    expect(curtain.className).toContain("bg-glass-bg");
    const scroll = getByTestId("agent-plan-curtain-scroll");
    expect(scroll.getAttribute("data-scroll-area")).toBe("thin");
    const viewport = scroll.querySelector<HTMLElement>("[data-scroll-viewport]")!;
    expect(viewport.classList.contains("scrollbar-hide")).toBe(true);
    expect(scroll.querySelector("[data-scroll-content]")?.className).toContain("gap-1");
    // Base UI mounts a scrollbar lazily (overflow observed); happy-dom has no
    // layout, so fake the measurement the way scroll-area.test.tsx does.
    Object.defineProperties(viewport, {
      clientHeight: { value: 100 }, scrollHeight: { value: 1000 },
      clientWidth: { value: 200 }, scrollWidth: { value: 200 },
    });
    await act(async () => {
      viewport.scrollTop = 200;
      fireEvent.scroll(viewport);
    });
    await waitFor(() => expect(scroll.querySelector("[data-scroll-thumb]")).not.toBeNull());
    expect(scroll.querySelector("[data-scroll-track]")?.getAttribute("data-orientation")).toBe("vertical");
    // §5: the story title heads the curtain; the premise rides on top (P2).
    expect(getByTestId("agent-plan-premise")).toBeDefined();
  });

  // behavior change: was → hanging rounded-b-[22px] chin in both open and
  // closed states, now → floating rounded-full pill (Closed B) when collapsed
  // and integrated rounded-b-2xl bottom lip (Variant 1, 0px protrusion) when
  // expanded (owner choice 2026-11-23).
  it("clips the glass/flash underlayer to the floating pill (closed) and integrated bottom lip (open) in every tone", async () => {
    const view = renderCurtain();
    for (const flashTone of [undefined, "success", "accent"] as const) {
      view.rerender(<AgentPlanPanel plan={PLAN} onOpenEditor={mock()} locked={false} presentation="curtain" flashTitle={flashTone === undefined ? undefined : "Event updated"} flashTone={flashTone} />);
      const handle = view.getByTestId("agent-plan-toggle");
      // Closed: floating rounded-full pill with clipped glass underlayer.
      expect(handle.classList.contains("rounded-full")).toBe(true);
      expect(handle.classList.contains("overflow-hidden")).toBe(true);
      expect(handle.classList.contains("glass-blur-under")).toBe(true);
      expect(view.queryByTestId("agent-plan-lip-bar")).toBeNull();

      // Open: integrated bottom lip flush inside the curtain's rounded-b-2xl edge.
      fireEvent.click(handle);
      expect(handle.getAttribute("aria-expanded")).toBe("true");
      expect(handle.classList.contains("rounded-b-2xl")).toBe(true);
      expect(handle.classList.contains("overflow-hidden")).toBe(true);
      expect(view.getByTestId("agent-plan-lip-bar")).toBeDefined();
      expect(view.getByTestId("agent-plan-lip-seam")).toBeDefined();

      // Back to closed.
      fireEvent.click(handle);
      expect(handle.getAttribute("aria-expanded")).toBe("false");
      await waitFor(() => expect(view.queryByTestId("agent-plan-curtain")).toBeNull());
    }
  });

  it("animates to the full curtain height and retains the body until closing finishes", async () => {
    const view = renderCurtain();
    fireEvent.click(view.getByTestId("agent-plan-toggle"));
    const body = view.getByTestId("agent-plan-curtain");
    await waitFor(() => expect(body.style.height).toBe("460px"));
    fireEvent.click(view.getByTestId("agent-plan-toggle"));
    expect(view.getByTestId("agent-plan-curtain")).toBe(body);
    await waitFor(() => expect(view.queryByTestId("agent-plan-curtain")).toBeNull());
  });

  it("omits the premise line when the plan has no goal", () => {
    const { getByTestId, queryByTestId } = renderCurtain({ plan: { goal: "", constraints: [], tasks: PLAN.tasks } });
    fireEvent.click(getByTestId("agent-plan-toggle"));
    expect(queryByTestId("agent-plan-premise")).toBeNull();
  });

  it("ignores outside clicks and nested overlay Escape, and closes explicitly", async () => {
    const { getByTestId, queryByTestId } = renderCurtain();
    fireEvent.click(getByTestId("agent-plan-toggle"));
    fireEvent.mouseDown(document.body);
    expect(getByTestId("agent-plan-curtain")).toBeDefined();
    const portal = document.createElement("div");
    document.body.append(portal);
    const unregister = registerOverlayPortal(portal);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(getByTestId("agent-plan-curtain")).toBeDefined();
    unregister();
    portal.remove();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(queryByTestId("agent-plan-curtain")).toBeNull());
    fireEvent.click(getByTestId("agent-plan-toggle"));
    fireEvent.click(getByTestId("agent-plan-toggle"));
    await waitFor(() => expect(queryByTestId("agent-plan-curtain")).toBeNull());
  });

  it("keeps actions accessible inside the expanded body", () => {
    const { getByTestId, queryByTestId } = renderCurtain({ actions: <span data-testid="curtain-action">Act</span> });
    expect(queryByTestId("curtain-action")).toBeNull();
    fireEvent.click(getByTestId("agent-plan-toggle"));
    expect(getByTestId("agent-plan-curtain-scroll").contains(getByTestId("curtain-action"))).toBe(true);
  });

  it("hides the editor button in the collapsed row when asked; the curtain header keeps it", () => {
    const { getByTestId, queryByTestId } = renderCurtain({ showEditorInCollapsedRow: false });
    expect(queryByTestId("agent-plan-open-editor")).toBeNull();
    fireEvent.click(getByTestId("agent-plan-toggle"));
    expect(getByTestId("agent-plan-open-editor")).toBeDefined();
  });

  it("R4: renders «Вернуть в работу» on completed events and reports the task id", () => {
    const onRevertTask = mock();
    const { getByTestId, queryByTestId } = renderCurtain({ onRevertTask });
    fireEvent.click(getByTestId("agent-plan-toggle"));
    const revert = getByTestId("agent-plan-revert-done");
    expect(revert.textContent).toBe("agent_plan_revert");
    // Only completed events carry it.
    expect(queryByTestId("agent-plan-revert-active")).toBeNull();
    fireEvent.click(revert);
    expect(onRevertTask).toHaveBeenCalledTimes(1);
    expect(onRevertTask).toHaveBeenCalledWith("done");
  });

  it("no revert button in INLINE mode, and none in curtain mode without a handler", () => {
    const onRevertTask = mock();
    const inline = render(<AgentPlanPanel plan={PLAN} onOpenEditor={mock()} locked={false} onRevertTask={onRevertTask} />);
    fireEvent.click(inline.getByTestId("agent-plan-toggle"));
    expect(inline.queryByTestId("agent-plan-revert-done")).toBeNull();

    const bare = renderCurtain();
    fireEvent.click(bare.getByTestId("agent-plan-toggle"));
    expect(bare.queryByTestId("agent-plan-revert-done")).toBeNull();
    expect(onRevertTask).not.toHaveBeenCalled();
  });

  it("the revert button locks with the turn (same lock as the editor)", () => {
    const { getByTestId, getAllByTestId } = renderCurtain({ locked: true, onRevertTask: mock() });
    fireEvent.click(getByTestId("agent-plan-toggle"));
    expect(getByTestId("agent-plan-revert-done").getAttribute("disabled")).toBe("");
    // Both editor instances (the row's and the curtain header's) lock.
    for (const button of getAllByTestId("agent-plan-open-editor")) {
      expect(button.getAttribute("disabled")).toBe("");
    }
  });
});

// ─── DK-10 (mockup §6): dated events — the time chip + the wait mark ──────
// behavior change: none without a threaded clock (byte-identical default —
// pinned above and here); with one, dated rows carry the muted time chip
// (the ONE storyEventTimeLabel derivation) and a PENDING row whose time has
// not come carries the "awaits" mark (the domain's isStoryEventDue — never
// a hand-rolled comparison). The current pick migrates to the domain's
// pickCurrentPlanTask over the SAME threaded clock.
describe("AgentPlanPanel — dated events (DK-10, mockup §6)", () => {
  // Clock reads day 4 · day. `future` (day 4 · evening) ranks after it;
  // `past` (day 2 · morning) is already due; `done` is completed (chip yes,
  // wait never); `free` is undated (always due).
  const CLOCK: StoryClock = { day: 4, part: "day", label: null };
  const DATED_PLAN: AgentPlan = {
    goal: "Cozy comedy",
    constraints: [],
    tasks: [
      { id: "done", title: "Fridge raid", body: "", status: "completed", at: { day: 1, part: "day" } },
      { id: "past", title: "Neighbour noticed", body: "", status: "pending", at: { day: 2, part: "morning" } },
      { id: "future", title: "Vet visit", body: "", status: "pending", at: { day: 4, part: "evening" } },
      { id: "free", title: "House rules", body: "", status: "pending" },
    ],
  };

  function renderDated(plan: AgentPlan = DATED_PLAN, over: Partial<Parameters<typeof AgentPlanPanel>[0]> = {}) {
    return render(<AgentPlanPanel plan={plan} onOpenEditor={mock()} locked={false} presentation="curtain" storyClock={CLOCK} {...over} />);
  }

  it("dated rows carry the time chip; completed rows never get the wait mark", () => {
    const { getByTestId, getAllByTestId } = renderDated();
    fireEvent.click(getByTestId("agent-plan-toggle"));
    // Key-echo i18n: the part-bearing label echoes story_event_at_day_part,
    // the partless one story_event_at_day — the two chip shapes are
    // distinguishable without a locale.
    const chips = getAllByTestId("agent-plan-event-time");
    expect(chips).toHaveLength(3);
    for (const chip of chips) expect(chip.textContent).toBe("story_event_at_day_part");
    // Exactly the not-yet-due pending row (day 4 · evening > day 4 · day).
    expect(getByTestId("agent-plan-event-wait").textContent).toBe("story_event_awaits_time");
    // The completed dated row carries a chip but no wait mark.
    const doneRow = getByTestId("agent-plan-task-completed");
    expect(doneRow.querySelector('[data-testid="agent-plan-event-time"]')).not.toBeNull();
    expect(doneRow.querySelector('[data-testid="agent-plan-event-wait"]')).toBeNull();
  });

  it("a pending due-again event and an undated one never wait", () => {
    const { getByTestId, queryAllByTestId } = renderDated();
    fireEvent.click(getByTestId("agent-plan-toggle"));
    // Only one wait mark exists (the future event) — the past-dated and
    // undated pending rows carry none.
    expect(queryAllByTestId("agent-plan-event-wait")).toHaveLength(1);
  });

  it("no chip and no wait mark without a threaded clock (byte-identical default)", () => {
    const { getByTestId, queryAllByTestId } = render(
      <AgentPlanPanel plan={DATED_PLAN} onOpenEditor={mock()} locked={false} presentation="curtain" />,
    );
    fireEvent.click(getByTestId("agent-plan-toggle"));
    expect(queryAllByTestId("agent-plan-event-time")).toHaveLength(0);
    expect(queryAllByTestId("agent-plan-event-wait")).toHaveLength(0);
  });

  it("the current pick skips a not-yet-due event and equals the old rule when clockless", () => {
    // The not-yet-due event comes FIRST among the pendings: with the clock
    // the domain pick skips it for the first due one; without the clock it
    // wins exactly as the retired local rule did.
    const plan: AgentPlan = {
      goal: "Cozy comedy",
      constraints: [],
      tasks: [
        { id: "future", title: "Vet visit", body: "", status: "pending", at: { day: 4, part: "evening" } },
        { id: "past", title: "Neighbour noticed", body: "", status: "pending", at: { day: 2, part: "morning" } },
      ],
    };
    const withClock = renderDated(plan);
    expect(withClock.getByTestId("agent-plan-panel").textContent).toContain("Neighbour noticed");
    withClock.unmount();

    const clockless = render(
      <AgentPlanPanel plan={plan} onOpenEditor={mock()} locked={false} presentation="curtain" />,
    );
    expect(clockless.getByTestId("agent-plan-panel").textContent).toContain("Vet visit");
  });
});

// ─── DK-15: timeline hierarchy, collapsible premise, and event actions ──────
describe("AgentPlanPanel — DK-15 timeline hierarchy, collapsible premise & actions", () => {
  it("renders collapsible premise, current event badge/body hierarchy, wrapping titles, and add-event button", () => {
    const onOpenEditor = mock();
    const longPlan: AgentPlan = {
      goal: "Uncover the truth behind the velvet curtain.",
      constraints: [],
      tasks: [
        { id: "done", title: "Arrived at the club", body: "Done body", status: "completed" },
        { id: "live", title: "A very long event title that must wrap cleanly across lines without truncation", body: "Secondary-tone description for the active beat.", status: "active" },
        { id: "next", title: "Talk to the owner", body: "Pending body", status: "pending" },
      ],
    };
    const view = render(<AgentPlanPanel plan={longPlan} onOpenEditor={onOpenEditor} locked={false} presentation="curtain" />);
    fireEvent.click(view.getByTestId("agent-plan-toggle"));

    // Collapsible premise disclosure.
    const premiseText = view.getByTestId("agent-plan-premise");
    const details = premiseText.closest("details");
    expect(details).not.toBeNull();
    expect(details!.querySelector("summary")?.textContent).toBe("story_plan_premise_toggle");
    expect(premiseText.textContent).toBe("Uncover the truth behind the velvet curtain.");
    expect(premiseText.getAttribute("translate")).toBe("yes");

    // Current event hierarchy.
    const activeRow = view.getByTestId("agent-plan-task-active");
    expect(activeRow.getAttribute("data-current")).toBe("true");
    expect(view.getByTestId("agent-plan-current-badge").textContent).toBe("story_plan_current_badge");
    const body = view.getByTestId("agent-plan-current-body");
    expect(body.textContent).toBe("Secondary-tone description for the active beat.");
    expect(body.className).toContain("text-t2");
    expect(body.className).toContain("break-words");

    // Long title wraps without truncate.
    const activeTitle = view.getByText(longPlan.tasks[1]!.title);
    expect(activeTitle.className).toContain("break-words");
    expect(activeTitle.className).not.toContain("truncate");

    // Non-current tasks do not render bodies.
    expect(view.queryByText("Done body")).toBeNull();
    expect(view.queryByText("Pending body")).toBeNull();
    expect(view.getByTestId("agent-plan-task-completed").getAttribute("data-current")).toBe("false");

    // Editor button uses aria-label and no bare title attribute.
    const editBtn = view.getByTestId("agent-plan-open-editor");
    expect(editBtn.getAttribute("aria-label")).toBe("story_plan_edit_tooltip");
    expect(editBtn.getAttribute("title")).toBeNull();

    // "+ Add event" button triggers editor open.
    const addBtn = view.getByTestId("story-plan-add-event");
    expect(addBtn.textContent).toContain("story_plan_add_event");
    fireEvent.click(addBtn);
    expect(onOpenEditor).toHaveBeenCalledTimes(1);
  });

  it("keeps action row accessible even when all events are resolved (current === null) and leaves inline mode unchanged", () => {
    const resolvedPlan: AgentPlan = {
      goal: "Premise",
      constraints: [],
      tasks: [{ id: "c1", title: "Finished", body: "Done", status: "completed" }],
    };
    const curtain = render(
      <AgentPlanPanel
        plan={resolvedPlan}
        onOpenEditor={mock()}
        locked={false}
        presentation="curtain"
        actions={<button type="button" data-testid="dummy-dir" aria-label="dir">D</button>}
      />,
    );
    fireEvent.click(curtain.getByTestId("agent-plan-toggle"));
    expect(curtain.getByTestId("agent-plan-event-actions")).toBeDefined();
    expect(curtain.getByTestId("dummy-dir")).toBeDefined();
    expect(curtain.getByTestId("agent-plan-open-editor")).toBeDefined();
    curtain.unmount();

    const inline = render(<AgentPlanPanel plan={PLAN} onOpenEditor={mock()} locked={false} />);
    fireEvent.click(inline.getByTestId("agent-plan-toggle"));
    expect(inline.queryByTestId("agent-plan-current-badge")).toBeNull();
    expect(inline.queryByTestId("story-plan-add-event")).toBeNull();
    expect(inline.container.querySelector("details")).toBeNull();
  });

  it("shows card icon on collapsed pill and card badge with suit on card-backed events", () => {
    const planWithPlayedCard: AgentPlan = {
      goal: "Premise",
      constraints: [],
      tasks: [
        { id: "c_active", title: "Ambush at the gate", body: "Guards close in.", status: "active", cardSuit: "threat" },
        { id: "c_done", title: "Torn note", body: "", status: "completed", cardSuit: "discovery" },
        { id: "c_plain", title: "Normal beat", body: "", status: "pending" },
      ],
    };
    const view = render(
      <AgentPlanPanel plan={planWithPlayedCard} onOpenEditor={mock()} locked={false} presentation="curtain" />,
    );
    expect(view.getByTestId("story-curtain-card-icon")).toBeDefined();

    fireEvent.click(view.getByTestId("agent-plan-toggle"));
    const badges = view.getAllByTestId("agent-plan-card-badge");
    expect(badges).toHaveLength(2);
    expect(badges[0]!.getAttribute("data-card-suit")).toBe("threat");
    expect(badges[0]!.textContent).toContain("story_deck_suit_threat");
    expect(badges[1]!.getAttribute("data-card-suit")).toBe("discovery");
    expect(badges[1]!.textContent).toContain("story_deck_suit_discovery");

    const plainRow = view.getByTestId("agent-plan-task-pending");
    expect(within(plainRow).queryByTestId("agent-plan-card-badge")).toBeNull();
  });
});
