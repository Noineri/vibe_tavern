/**
 * StoryCalendarView (DIRECTOR_DECK_CALENDAR_PLAN DK-9, mockup §5/§8) — the
 * story curtain's CALENDAR tab body:
 *
 *  - the OFF state (no marked day field, §8): the calendar-event icon, the
 *    title + explanation, «Включить время» — the write goes through the
 *    EXISTING tracker config PATCH (schema gains the three canonical clock
 *    fields; trackerEnabled rides along only when the tracker was off, and
 *    the cost hint under the button is shown exactly then);
 *  - the header buttons write the latest valid scene record through the
 *    EXISTING scene edit route — «→ Дальше» one part forward (night wraps to
 *    the next day's morning), «+1 день» same part next day; disabled with
 *    the hint while there is no record yet, and while locked;
 *  - grid placement: dated chips sit in their (day, part) cells (a null
 *    part ranks with morning), completed chips struck through, the current
 *    cell ringed (data-cell-state), past cells muted, the day range runs
 *    day 1 .. max(today, last dated) + 1;
 *  - today scrolled into view on mount (scrollLeft > 0 when the grid
 *    overflows);
 *  - assign from an empty cell: desktop the popover with the caption +
 *    undated pending options — picking one PUTs the plan with that event's
 *    `at` set (the SAME write the editor uses); phone the ActionSheet with
 *    the same caption and «Отмена»;
 *  - a CHIP opens the plan editor at that event (the onOpenEvent seam);
 *  - the undated list below the grid; the injection-off muted line exactly
 *    when tracker.injectLastN is 0.
 *
 * Runner: bun:test + happy-dom; the i18n seam's identity `t`; fetch-level
 * routing (the real useAgentPlan / editSceneAction /
 * updateInsightsConfigAction seams against canned payloads); the snapshot
 * store seeded per test (the scene-zone seeding pattern — messages carry
 * the sceneTracker records); per-test chat/branch ids keep the module-global
 * plan cache entries disjoint. The mobile hook is a module seam (the
 * scene-zone pattern) flipped per phone test.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import type { ComponentProps } from "react";
import type { DragEndEvent, DragStartEvent } from "@dnd-kit/core";
import { testFetch } from "@vibe-tavern/test-fetch";
import { useDomEnv } from "../../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../../test/i18n-context-seam.js";
import type { AgentPlan } from "@vibe-tavern/api-contracts";
import { normalizeInsightsConfig } from "@vibe-tavern/domain";
import type { MessageVariantId, SceneTrackerDsl } from "@vibe-tavern/domain";
import type { AppMessage, AppSnapshot } from "../../../api/types.js";
import { wireBranch, wireChat, wireMessage, wireVariant } from "../../../../test/wire-fixtures.js";

useDomEnv();
const { act, fireEvent, render, waitFor, within } = await import("@testing-library/react");

installI18nContextSeam();

let isMobile = false;
const onOpenEvent = mock((taskId: string) => {});
const realMobileHook = { ...(await import("../../../hooks/use-mobile.js")) };
mock.module("../../../hooks/use-mobile.js", () => ({ ...realMobileHook, useIsMobile: () => isMobile }));

const realDndKit = { ...(await import("@dnd-kit/core")) };
type RealDndContextProps = ComponentProps<typeof realDndKit.DndContext>;
type RealDragOverlayProps = ComponentProps<typeof realDndKit.DragOverlay>;
const RealDndContext = realDndKit.DndContext;
let dndHandlers: RealDndContextProps | null = null;
mock.module("@dnd-kit/core", () => ({
  ...realDndKit,
  DndContext: (props: RealDndContextProps) => {
    dndHandlers = props;
    return <RealDndContext {...props} />;
  },
  DragOverlay: (props: RealDragOverlayProps) => <>{props.children}</>,
}));

const { useSnapshotStore } = await import("../../../stores/snapshot-store.js");
const { SCENE_CLOCK_MARKER } = await import("@vibe-tavern/domain");

let StoryCalendarView: typeof import("./StoryCalendarView.js").StoryCalendarView;
beforeAll(async () => {
  ({ StoryCalendarView } = await import("./StoryCalendarView.js"));
});

// ── Fixtures ────────────────────────────────────────────────────────────────

const CLOCK_SCHEMA: SceneTrackerDsl = {
  mood: { $type: "string", label: "Mood" },
  story_day: { $type: "number", clock: SCENE_CLOCK_MARKER.day, label: "Story day" },
  story_time: { $type: "string", clock: SCENE_CLOCK_MARKER.part, label: "Part of day" },
  story_date: { $type: "string", clock: SCENE_CLOCK_MARKER.label, label: "Date label" },
};
const PLAIN_SCHEMA: SceneTrackerDsl = { mood: { $type: "string", label: "Mood" } };
const REVISION = 4;
// The tracker config rides the domain's persisted-column seam: schemaHash is
// RECOMPUTED from the schema (never accepted as input), so the records below
// derive their hash from the SAME seam and the freshness match is real — the
// literal "clock-h1" the erased config carried was fake on both sides (the
// scene-zone seeding pattern, step 7b).
const CLOCK_TRACKER = normalizeInsightsConfig({ tracker: { schema: CLOCK_SCHEMA, revision: REVISION, injectLastN: 1 } }).tracker;
const SCHEMA_HASH = CLOCK_TRACKER?.schemaHash ?? "";

type SceneRecord = NonNullable<AppMessage["sceneTracker"]>;
type SceneState = SceneRecord["sceneState"];

// The branded-id fixture edge (the snapshot-store.test idiom — typed
// branders instead of never-casts).
const asVariantId = (id: string): MessageVariantId => id as MessageVariantId;
type Timestamp = SceneRecord["generatedAt"];
const asTimestamp = (value: string): Timestamp => value as Timestamp;

function record(variantId: string, sceneState: SceneState): SceneRecord {
  return {
    variantId: asVariantId(variantId),
    schemaHash: SCHEMA_HASH,
    configRevision: REVISION,
    sourceHash: "s1",
    sceneState,
    modelId: null,
    generatedAt: asTimestamp("2026-01-01T00:00:00.000Z"),
  };
}

function msg(id: string, opts: { rec?: SceneRecord | null } = {}): AppMessage {
  return wireMessage(id, {
    content: `content ${id}`,
    variants: [wireVariant(id, 0, { content: `content ${id}`, isSelected: true })],
    selectedVariantIndex: 0,
    sceneTracker: opts.rec === undefined ? null : opts.rec,
  });
}

function task(id: string, title: string, status: AgentPlan["tasks"][number]["status"], at?: AgentPlan["tasks"][number]["at"]): AgentPlan["tasks"][number] {
  return { id, title, body: "", status, ...(at !== undefined ? { at } : {}) };
}

/** The §5 board: day 1 morning done (struck), day 4 evening pending, an
 *  active undated event, one undated pending (the assign option), day 5
 *  morning pending (the far column). */
const PLAN: AgentPlan = {
  goal: "A stray cat became a young man overnight",
  constraints: [],
  tasks: [
    task("ev1", "The morning after", "completed", { day: 1, part: "morning" }),
    task("ev2", "The fridge raid", "active"),
    task("ev3", "The vet visit", "pending", { day: 4, part: "evening" }),
    task("ev4", "House rules", "pending"),
    task("ev5", "The neighbour noticed", "pending", { day: 5, part: "morning" }),
  ],
};
const EMPTY_PLAN: AgentPlan = { goal: "", constraints: [], tasks: [] };

// ── The snapshot seed ───────────────────────────────────────────────────────

interface SeedOptions {
  schema?: SceneTrackerDsl;
  trackerEnabled?: boolean;
  injectLastN?: number;
  messages: AppMessage[];
}

function seed({ schema = CLOCK_SCHEMA, trackerEnabled = true, injectLastN = 1, messages }: SeedOptions): void {
  const snap: AppSnapshot = {
    chats: [],
    allCharacters: [],
    activeChat: wireChat({
      insightsConfig: normalizeInsightsConfig({
        objectiveEnabled: false,
        trackerEnabled,
        tracker: { schema, revision: REVISION, injectLastN },
      }),
    }),
    activeBranch: wireBranch(),
    branches: [],
    messages,
    summaries: [],
    promptTrace: null,
    // The wire type carries no null for character (the erased cast hid that);
    // `undefined` keeps the key present — ingestSnapshot's `?? null` maps it
    // to the same empty store slot the original null produced.
    character: undefined,
    persona: null,
  };
  useSnapshotStore.getState().ingestSnapshot(snap);
}

// ── fetch routing (plan GET/PUT · scene edit · insights config PATCH) ───────

const originalFetch = globalThis.fetch;
const plansByBranch = new Map<string, AgentPlan>();
const planPuts: Array<{ branchId: string; body: AgentPlan }> = [];
const sceneEdits: Array<{ body: { target: { messageId: string; variantId: string }; sceneState: Record<string, unknown> } }> = [];
const insightPatches: Array<{ body: { insightsConfig?: { tracker?: { schema: SceneTrackerDsl }; trackerEnabled?: boolean } } }> = [];
let configSchema: SceneTrackerDsl = CLOCK_SCHEMA;
let configTrackerEnabled = true;
let planGetGate: Promise<void> | null = null;

beforeEach(() => {
  plansByBranch.clear();
  planPuts.length = 0;
  sceneEdits.length = 0;
  insightPatches.length = 0;
  configSchema = CLOCK_SCHEMA;
  configTrackerEnabled = true;
  planGetGate = null;
  isMobile = false;
  dndHandlers = null;
  onOpenEvent.mockClear();
  globalThis.fetch = testFetch(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(input), "http://gateway.test").pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    if (/\/plan$/.test(path)) {
      const branchId = path.split("/branches/")[1]?.split("/")[0] ?? "";
      if (method === "GET") {
        if (planGetGate !== null) await planGetGate;
        return new Response(JSON.stringify({ plan: plansByBranch.get(branchId) ?? EMPTY_PLAN }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const body = (JSON.parse(String(init?.body ?? "{}")) as { plan: AgentPlan }).plan;
      planPuts.push({ branchId, body });
      return new Response(JSON.stringify({ plan: body }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (/\/scene\/edit$/.test(path)) {
      const pushed = { body: JSON.parse(String(init?.body ?? "{}")) as { target: { messageId: string; variantId: string }; sceneState: SceneState } };
      sceneEdits.push(pushed);
      // The confirmed patch carries the message with the NEW record (the
      // server's contract) — the store keeps a valid latest record.
      return new Response(JSON.stringify({
        target: { chatId: "chat-1", branchId: "b1", messageId: pushed.body.target.messageId, variantId: pushed.body.target.variantId },
        message: msg("m1", { rec: record("m1-v0", pushed.body.sceneState) }),
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (/\/insights-config$/.test(path)) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { insightsConfig?: { tracker?: { schema: SceneTrackerDsl }; trackerEnabled?: boolean } };
      insightPatches.push({ body });
      if (body.insightsConfig?.tracker?.schema !== undefined) configSchema = body.insightsConfig.tracker.schema;
      if (body.insightsConfig?.trackerEnabled !== undefined) configTrackerEnabled = body.insightsConfig.trackerEnabled;
      // The confirmed snapshot (the same seed, config swapped) — the store
      // ingests it, so post-write assertions can read the new state.
      seed({ schema: configSchema, trackerEnabled: configTrackerEnabled, messages: [msg("m1", { rec: null })] });
      return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ error: { message: `unrouted ${method} ${path}` } }), { status: 404 });
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  useSnapshotStore.setState({ activeChat: null, messagesById: {}, messageOrder: [] });
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

/** Seed the clocked chat (record day 3, evening) + plan and mount. */
async function mountCalendar(over: {
  branchId?: string;
  plan?: AgentPlan;
  sceneState?: SceneState;
  seed?: Partial<SeedOptions>;
  locked?: boolean;
} = {}) {
  const branchId = over.branchId ?? "b1";
  plansByBranch.set(branchId, over.plan ?? PLAN);
  const currentDay = typeof over.sceneState?.story_day === "number"
    ? over.sceneState.story_day
    : over.seed?.messages?.[0]?.sceneTracker?.sceneState?.story_day;
  const effectiveToday = typeof currentDay === "number" ? currentDay : 3;
  seed({
    ...over.seed,
    messages: over.seed?.messages ?? [msg("m1", { rec: record("m1-v0", over.sceneState ?? { story_day: 3, story_time: "evening", story_date: "Tuesday, October 14", mood: "tense" }) })],
  });
  const view = render(
    <StoryCalendarView
      chatId="chat-1"
      branchId={branchId}
      locked={over.locked ?? false}
      onOpenEvent={onOpenEvent}
    />,
  );
  const boardTestId = isMobile ? "story-cal-agenda" : "story-cal-grid";
  // The board exists even while the plan GET is pending; wait for the loaded
  // plan's contents, not the shell (otherwise the assign affordance can be absent).
  await waitFor(() => expect(view.queryByTestId(boardTestId)).not.toBeNull());
  await waitFor(() => {
    const rendered = [...view.container.querySelectorAll("[data-task-id]")]
      .map((element) => element.getAttribute("data-task-id"));
    for (const item of (over.plan ?? PLAN).tasks.filter((tItem) => tItem.at !== undefined)) {
      if (isMobile && item.at!.day < effectiveToday) continue;
      expect(rendered).toContain(item.id);
    }
    const undated = view.getByTestId("story-cal-undated-list");
    const expectedUndated = (over.plan ?? PLAN).tasks.filter((tItem) => tItem.at === undefined);
    expect([...undated.children].map((element) => element.lastElementChild?.textContent)).toEqual(expectedUndated.map((tItem) => tItem.title));
  });
  return view;
}

// ── The off state + the enable write (§8) ─────────────────────────────────────

describe("StoryCalendarView — the off state (§8)", () => {
  it("unmarked schema: the centered off state; the tracker-off hint rides only when the tracker is off; «Включить время» adds the canonical fields and turns the tracker on", async () => {
    seed({ schema: PLAIN_SCHEMA, trackerEnabled: false, messages: [msg("m1")] });
    const view = render(<StoryCalendarView chatId="chat-1" branchId="b-off" locked={false} onOpenEvent={onOpenEvent} />);
    const off = await waitFor(() => view.getByTestId("story-cal-off"));
    expect(off.textContent).toContain("story_cal_off_title");
    expect(off.textContent).toContain("story_cal_off_hint");
    expect(off.querySelector("[data-testid='story-cal-enable']")).not.toBeNull();
    // The tracker is off → the cost hint under the button names it.
    expect(view.getByTestId("story-cal-enable-tracker-hint").textContent).toContain("story_cal_enable_tracker_hint");
    expect(view.queryByTestId("story-cal-grid")).toBeNull();

    fireEvent.click(view.getByTestId("story-cal-enable"));
    await waitFor(() => expect(insightPatches).toHaveLength(1));
    const patch = insightPatches[0]!.body.insightsConfig!;
    // The schema gains the THREE canonical clock fields (the domain adder).
    const schema = patch.tracker?.schema as Record<string, Record<string, unknown>>;
    expect(schema.story_day?.clock).toBe("day");
    expect(schema.story_time?.clock).toBe("part");
    expect(schema.story_date?.clock).toBe("label");
    // The user's own field survives untouched (no clock marker, its label
    // intact).
    expect(schema.mood?.clock).toBeUndefined();
    expect(schema.mood?.label).toBe("Mood");
    // The tracker was off → this click turns it on.
    expect(patch.trackerEnabled).toBe(true);
    view.unmount();

    // The tracker already on: no trackerEnabled in the patch, no hint.
    seed({ schema: PLAIN_SCHEMA, trackerEnabled: true, messages: [msg("m1")] });
    const view2 = render(<StoryCalendarView chatId="chat-1" branchId="b-off2" locked={false} onOpenEvent={onOpenEvent} />);
    await waitFor(() => expect(view2.getByTestId("story-cal-off")).toBeDefined());
    expect(view2.queryByTestId("story-cal-enable-tracker-hint")).toBeNull();
    fireEvent.click(view2.getByTestId("story-cal-enable"));
    await waitFor(() => expect(insightPatches).toHaveLength(2));
    expect(insightPatches[1]!.body.insightsConfig?.trackerEnabled).toBeUndefined();
    expect(insightPatches[1]!.body.insightsConfig?.tracker?.schema).toBeDefined();
  });
});

// ── The header buttons write the record ───────────────────────────────────────

describe("StoryCalendarView — the clock moves (§5/§8)", () => {
  it("«→ Дальше» advances one part (evening → night) through the EXISTING scene edit route", async () => {
    const view = await mountCalendar();
    fireEvent.click(view.getByTestId("story-cal-next-part"));
    await waitFor(() => expect(sceneEdits).toHaveLength(1));
    const { sceneState } = sceneEdits[0]!.body;
    expect(sceneState.story_day).toBe(3);
    expect(sceneState.story_time).toBe("night");
    // The untouched user field rides along (the write is the full record).
    expect(sceneState.mood).toBe("tense");
    // The date label stays out of the write (model-owned display text).
    expect(sceneState.story_date).toBe("Tuesday, October 14");
  });

  it("night wraps to the NEXT day's morning; «+1 день» keeps the part", async () => {
    const view = await mountCalendar({ branchId: "b-night", sceneState: { story_day: 3, story_time: "night" } });
    fireEvent.click(view.getByTestId("story-cal-next-part"));
    await waitFor(() => expect(sceneEdits).toHaveLength(1));
    expect(sceneEdits[0]!.body.sceneState.story_day).toBe(4);
    expect(sceneEdits[0]!.body.sceneState.story_time).toBe("morning");
    view.unmount();

    const view2 = await mountCalendar({ branchId: "b-day", plan: EMPTY_PLAN });
    fireEvent.click(view2.getByTestId("story-cal-add-day"));
    await waitFor(() => expect(sceneEdits).toHaveLength(2));
    expect(sceneEdits[1]!.body.sceneState.story_day).toBe(4);
    expect(sceneEdits[1]!.body.sceneState.story_time).toBe("evening");
  });

  it("no record yet: «День — · —» + the hint, both buttons disabled; locked disables them too", async () => {
    seed({ messages: [msg("m1", { rec: null })] });
    plansByBranch.set("b-norec", EMPTY_PLAN);
    const view = render(<StoryCalendarView chatId="chat-1" branchId="b-norec" locked={false} onOpenEvent={onOpenEvent} />);
    await waitFor(() => expect(view.getByTestId("story-cal-header")).toBeDefined());
    expect(view.getByTestId("story-cal-no-record-hint").textContent).toContain("story_cal_no_record_hint");
    expect(view.getByTestId("story-cal-next-part").getAttribute("disabled")).toBe("");
    expect(view.getByTestId("story-cal-add-day").getAttribute("disabled")).toBe("");
    view.unmount();

    const locked = await mountCalendar({ branchId: "b-locked", locked: true });
    expect(locked.getByTestId("story-cal-next-part").getAttribute("disabled")).toBe("");
    expect(locked.getByTestId("story-cal-add-day").getAttribute("disabled")).toBe("");
    fireEvent.click(locked.getByTestId("story-cal-next-part"));
    expect(sceneEdits).toHaveLength(0);
  });
});

// ── The grid (§5) ──────────────────────────────────────────────────────────────

describe("StoryCalendarView — the grid (§5)", () => {
  it("dated chips sit in their (day, part) cells; completed struck; today ringed; past muted; the range is max(today, last dated) + 1", async () => {
    const view = await mountCalendar();
    // Day range: today 3, last dated 5 → columns 1..6.
    expect(view.queryByTestId("story-cal-day-header-6")).not.toBeNull();
    expect(view.queryByTestId("story-cal-day-header-7")).toBeNull();
    // The chips land in their cells.
    const vetCell = view.getByTestId("story-cal-cell-4-evening");
    const vetChip = within(vetCell).getByTestId("story-cal-chip");
    expect(vetChip.getAttribute("data-task-id")).toBe("ev3");
    const neighbourCell = view.getByTestId("story-cal-cell-5-morning");
    expect(within(neighbourCell).getByTestId("story-cal-chip").getAttribute("data-task-id")).toBe("ev5");
    // The done chip (day 1 morning) is struck through.
    const doneChip = within(view.getByTestId("story-cal-cell-1-morning")).getByTestId("story-cal-chip");
    expect(doneChip.className).toContain("line-through");
    // The current cell (today 3, evening) is ringed; past cells muted; a
    // future cell neither.
    expect(view.getByTestId("story-cal-cell-3-evening").getAttribute("data-cell-state")).toBe("now");
    expect(view.getByTestId("story-cal-cell-2-evening").getAttribute("data-cell-state")).toBe("past");
    expect(view.getByTestId("story-cal-cell-4-evening").getAttribute("data-cell-state")).toBe("open");
    // The today column header carries the «· сегодня» suffix (desktop).
    expect(view.getByTestId("story-cal-day-header-3").textContent).toContain("story_cal_day_today");
    expect(view.getByTestId("story-cal-day-header-2").textContent).toContain("story_cal_day_column");
    // Fluid CSS grid template + min-height >= 40px blank rows + sticky label lane.
    const grid = view.getByTestId("story-cal-grid");
    expect(grid.style.gridTemplateColumns).toContain("minmax(128px, 1fr)");
    expect(view.getByTestId("story-cal-cell-4-morning").className).toContain("min-h-[48px]");
    expect(view.getByTestId("story-cal-cell-3-evening").className).toContain("bg-accent-dim");
    expect(view.getByTestId("story-cal-cell-2-evening").className).toContain("bg-s2/40");
  });

  it("today scrolls into view on mount using measured DOM offsets", async () => {
    const origOffsetLeft = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetLeft");
    const origOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains("sticky") && this.getAttribute("data-testid") === null ? 96 : 140;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "offsetLeft", {
      configurable: true,
      get(this: HTMLElement) {
        return this.getAttribute("data-testid") === "story-cal-day-header-8" ? 912 : 0;
      },
    });
    try {
      const view = await mountCalendar({
        branchId: "b-scroll",
        sceneState: { story_day: 8, story_time: "morning" },
      });
      const viewport = view.container.querySelector<HTMLElement>("[data-scroll-viewport]");
      expect(viewport).not.toBeNull();
      // 912 (measured header.offsetLeft) - 96 (measured corner.offsetWidth) - 8 = 808.
      await waitFor(() => expect(viewport?.scrollLeft).toBe(808));
    } finally {
      if (origOffsetLeft) Object.defineProperty(HTMLElement.prototype, "offsetLeft", origOffsetLeft);
      else delete (HTMLElement.prototype as { offsetLeft?: unknown }).offsetLeft;
      if (origOffsetWidth) Object.defineProperty(HTMLElement.prototype, "offsetWidth", origOffsetWidth);
      else delete (HTMLElement.prototype as { offsetWidth?: unknown }).offsetWidth;
    }
  });

  it("a chip opens the plan editor at that event (the onOpenEvent seam)", async () => {
    const view = await mountCalendar({ branchId: "b-chip" });
    fireEvent.click(within(view.getByTestId("story-cal-cell-4-evening")).getByTestId("story-cal-chip"));
    expect(onOpenEvent).toHaveBeenCalledTimes(1);
    expect(onOpenEvent.mock.calls[0]).toEqual(["ev3"]);
  });
});

// ── Assign from an empty cell (§5 popover / §8 sheet) ─────────────────────────

describe("StoryCalendarView — assigning an undated event", () => {
  it("desktop: the «+» opens the popover with the caption + the undated pending options; picking one PUTs the plan with the `at` stamp", async () => {
    const view = await mountCalendar({ branchId: "b-assign" });
    // The plus exists only on empty open cells with undated pending events.
    fireEvent.click(view.getByTestId("story-cal-plus-4-morning"));
    const popper = await waitFor(() => {
      const el = document.body.querySelector("[data-radix-popper-content-wrapper]");
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    expect(popper.textContent).toContain("story_cal_assign_title");
    const option = within(popper).getByTestId("story-cal-assign-option");
    expect(option.getAttribute("data-task-id")).toBe("ev4");
    expect(popper.textContent).toContain("House rules");
    fireEvent.click(option);
    await waitFor(() => expect(planPuts).toHaveLength(1));
    const saved = planPuts[0]!.body.tasks.find((task) => task.id === "ev4");
    expect(saved?.at).toEqual({ day: 4, part: "morning" });
    // The other tasks ride unchanged.
    expect(planPuts[0]!.body.tasks.find((task) => task.id === "ev3")?.at).toEqual({ day: 4, part: "evening" });
  });

  it("phone (§8): the «+» opens the ActionSheet with the caption + «Отмена»; picking assigns the same write", async () => {
    isMobile = true;
    const gate = Promise.withResolvers<void>();
    planGetGate = gate.promise;
    let mounted = false;
    const mounting = mountCalendar({ branchId: "b-sheet" }).then((view) => {
      mounted = true;
      return view;
    });
    try {
      await waitFor(() => expect(within(document.body).queryByTestId("story-cal-agenda")).not.toBeNull());
      await act(async () => {});
      // Prove the helper cannot mistake the mounted shell for a loaded plan.
      expect(mounted).toBe(false);
      expect(within(document.body).queryByTestId("story-cal-plus-4-morning")).toBeNull();
    } finally {
      gate.resolve();
    }
    const view = await mounting;
    fireEvent.click(view.getByTestId("story-cal-plus-4-morning"));
    // The sheet (a BottomSheet in happy-dom) carries the caption + options
    // (the sheet popup is the `.glass-blur` container — BottomSheet.test's
    // own selector).
    const sheet = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".glass-blur");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(sheet.textContent).toContain("story_cal_assign_title");
    expect(sheet.textContent).toContain("House rules");
    expect(sheet.textContent).toContain("cancel");
    // The ActionSheet rows are the shared primitive's (its label is the row).
    const option = within(sheet).getByText("House rules").closest("button");
    expect(option).not.toBeNull();
    fireEvent.click(option!);
    await waitFor(() => expect(planPuts).toHaveLength(1));
    expect(planPuts[0]!.body.tasks.find((task) => task.id === "ev4")?.at).toEqual({ day: 4, part: "morning" });
  });
});

// ── The undated list + the injection line ──────────────────────────────────────

describe("StoryCalendarView — the undated list + injection (§5/§8)", () => {
  it("the undated events list below the grid, in plan order with status glyphs", async () => {
    const view = await mountCalendar({ branchId: "b-undated" });
    const list = view.getByTestId("story-cal-undated-list");
    expect(view.getByTestId("story-cal-undated-title").textContent).toContain("story_cal_undated_title");
    const titles = [...list.querySelectorAll("li")].map((li) => li.lastElementChild?.textContent);
    expect(titles).toEqual(["The fridge raid", "House rules"]);
    expect(list.querySelectorAll("li").length).toBe(2);
  });

  it("scene injection off: the muted line under the header; on: no line", async () => {
    seed({ injectLastN: 0, messages: [msg("m1", { rec: record("m1-v0", { story_day: 3, story_time: "evening" }) })] });
    plansByBranch.set("b-inject", EMPTY_PLAN);
    const view = render(<StoryCalendarView chatId="chat-1" branchId="b-inject" locked={false} onOpenEvent={onOpenEvent} />);
    await waitFor(() => expect(view.getByTestId("story-cal-header")).toBeDefined());
    expect(view.getByTestId("story-cal-inject-off").textContent).toContain("story_cal_inject_off");
    view.unmount();

    const view2 = await mountCalendar({ branchId: "b-inject2" });
    expect(view2.queryByTestId("story-cal-inject-off")).toBeNull();
  });

  it("undated events click through to onOpenEvent without mutations", async () => {
    const view = await mountCalendar({ branchId: "b-undated-click" });
    const undatedButtons = view.getAllByTestId("story-cal-undated-item");
    expect(undatedButtons.map((btn) => btn.getAttribute("data-undated-task-id"))).toEqual(["ev2", "ev4"]);
    fireEvent.click(undatedButtons[1]!);
    expect(onOpenEvent).toHaveBeenCalledTimes(1);
    expect(onOpenEvent).toHaveBeenCalledWith("ev4");
    expect(planPuts).toHaveLength(0);
    expect(sceneEdits).toHaveLength(0);
  });
});

// ── Mobile vertical day-agenda (DK-18) ─────────────────────────────────────────

describe("StoryCalendarView — mobile day-agenda (DK-18)", () => {
  it("renders today at top, collapses past days behind toggle, and expands on click with localized slots", async () => {
    isMobile = true;
    const view = await mountCalendar({ branchId: "b-agenda" });
    const agenda = view.getByTestId("story-cal-agenda");
    expect(view.queryByTestId("story-cal-grid")).toBeNull();

    // Past days 1–2 collapsed by default; day 3 (today) is first rendered day section.
    expect(view.queryByTestId("story-cal-agenda-day-1")).toBeNull();
    expect(view.queryByTestId("story-cal-agenda-day-2")).toBeNull();
    const sectionsCollapsed = [...agenda.querySelectorAll("section")];
    expect(sectionsCollapsed.map((s) => s.getAttribute("data-testid"))).toEqual([
      "story-cal-agenda-day-3",
      "story-cal-agenda-day-4",
      "story-cal-agenda-day-5",
      "story-cal-agenda-day-6",
    ]);

    const toggle = view.getByTestId("story-cal-past-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("story_cal_past_days_show");
    expect(view.getByTestId("story-cal-day-header-3").textContent).toContain("story_cal_now_status");
    expect(view.getByTestId("story-cal-cell-3-evening").getAttribute("data-cell-state")).toBe("now");

    // Wide slot rows carry localized slot labels + assign text on open empty slots.
    const morning4 = view.getByTestId("story-cal-cell-4-morning");
    expect(morning4.textContent).toContain("story_cal_part_morning_label");
    expect(within(morning4).getByTestId("story-cal-plus-4-morning").textContent).toContain("story_cal_assign_button");

    // Expanding past-days toggle reveals Day 1 and Day 2 above today.
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toContain("story_cal_past_days_hide");
    expect(view.getByTestId("story-cal-agenda-day-1")).not.toBeNull();
    expect(view.getByTestId("story-cal-agenda-day-2")).not.toBeNull();
    const doneChip = within(view.getByTestId("story-cal-cell-1-morning")).getByTestId("story-cal-chip");
    expect(doneChip.className).toContain("line-through");
  });
});

// ── Shared pending write lock across writeClock & assignTask (DK-18) ───────────

describe("StoryCalendarView — shared write lock (DK-18)", () => {
  it("guards concurrent writeClock and assignTask calls until the active request settles", async () => {
    const view = await mountCalendar({ branchId: "b-lock" });
    const baseFetch = globalThis.fetch;
    const gate = Promise.withResolvers<void>();
    let editCalls = 0;
    let putCalls = 0;
    globalThis.fetch = testFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://gateway.test").pathname;
      const method = (init?.method ?? "GET").toUpperCase();
      if (/\/scene\/edit$/.test(path)) {
        editCalls += 1;
        await gate.promise;
        return baseFetch(input, init);
      }
      if (/\/plan$/.test(path) && method === "PUT") {
        putCalls += 1;
        return baseFetch(input, init);
      }
      return baseFetch(input, init);
    });

    // Trigger writeClock and verify header buttons & empty-cell '+' disable immediately.
    fireEvent.click(view.getByTestId("story-cal-next-part"));
    await waitFor(() => expect(editCalls).toBe(1));
    expect(view.getByTestId("story-cal-next-part").getAttribute("disabled")).toBe("");
    expect(view.getByTestId("story-cal-add-day").getAttribute("disabled")).toBe("");
    expect(view.getByTestId("story-cal-plus-4-morning").getAttribute("disabled")).toBe("");

    // Rapid second click while pending does not start a concurrent write.
    fireEvent.click(view.getByTestId("story-cal-add-day"));
    expect(editCalls).toBe(1);
    expect(putCalls).toBe(0);

    gate.resolve();
    await waitFor(() => expect(view.getByTestId("story-cal-next-part").getAttribute("disabled")).toBeNull());
    expect(view.getByTestId("story-cal-plus-4-morning").getAttribute("disabled")).toBeNull();
  });

  it("pending assignTask disables clock buttons and releases the lock even if PUT fails", async () => {
    const view = await mountCalendar({ branchId: "b-lock-assign" });
    const baseFetch = globalThis.fetch;
    const putGate = Promise.withResolvers<void>();
    let putCalls = 0;
    let editCalls = 0;
    globalThis.fetch = testFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://gateway.test").pathname;
      const method = (init?.method ?? "GET").toUpperCase();
      if (/\/plan$/.test(path) && method === "PUT") {
        putCalls += 1;
        await putGate.promise;
        return new Response(null, { status: 500 });
      }
      if (/\/scene\/edit$/.test(path)) {
        editCalls += 1;
      }
      return baseFetch(input, init);
    });

    fireEvent.click(view.getByTestId("story-cal-plus-4-morning"));
    const option = await waitFor(() => document.body.querySelector<HTMLElement>('[data-testid="story-cal-assign-option"]'));
    fireEvent.click(option!);

    await waitFor(() => expect(putCalls).toBe(1));
    expect(view.getByTestId("story-cal-next-part").getAttribute("disabled")).toBe("");
    expect(view.getByTestId("story-cal-add-day").getAttribute("disabled")).toBe("");
    fireEvent.click(view.getByTestId("story-cal-next-part"));
    expect(editCalls).toBe(0);

    putGate.resolve();
    await waitFor(() => expect(view.getByTestId("story-cal-next-part").getAttribute("disabled")).toBeNull());
    expect(view.getByTestId("story-cal-add-day").getAttribute("disabled")).toBeNull();
  });

  it("removes a dated event back to the undated list via the chip unassign button without opening the editor", async () => {
    const view = await mountCalendar({ branchId: "b-unassign" });
    const vetCell = view.getByTestId("story-cal-cell-4-evening");
    const unassignBtn = within(vetCell).getByTestId("story-cal-unassign");
    expect(unassignBtn.getAttribute("data-task-id")).toBe("ev3");
    expect(unassignBtn.getAttribute("aria-label")).toContain("story_cal_unassign_aria");

    fireEvent.click(unassignBtn);
    await waitFor(() => expect(planPuts).toHaveLength(1));
    expect(onOpenEvent).not.toHaveBeenCalled();

    const updated = planPuts[0]!.body;
    expect(updated.tasks.find((task) => task.id === "ev3")?.at).toBeUndefined();
    expect(within(view.getByTestId("story-cal-cell-4-evening")).queryByTestId("story-cal-chip")).toBeNull();
    expect(within(view.getByTestId("story-cal-cell-4-evening")).getByTestId("story-cal-plus-4-evening")).toBeDefined();
    expect(
      view.getAllByTestId("story-cal-undated-item").map((btn) => btn.getAttribute("data-undated-task-id")),
    ).toEqual(["ev2", "ev3", "ev4"]);
  });

  it("mobile agenda also unassigns a scheduled event in one tap", async () => {
    isMobile = true;
    const view = await mountCalendar({ branchId: "b-unassign-mobile" });
    const vetCell = view.getByTestId("story-cal-cell-4-evening");
    fireEvent.click(within(vetCell).getByTestId("story-cal-unassign"));
    await waitFor(() => expect(planPuts).toHaveLength(1));
    expect(onOpenEvent).not.toHaveBeenCalled();
    expect(planPuts[0]!.body.tasks.find((task) => task.id === "ev3")?.at).toBeUndefined();
  });
});

// ── Cross-slot @dnd-kit drag & drop ─────────────────────────────────────────

function makeDragStart(kind: "dated" | "undated", taskItem: AgentPlan["tasks"][number]): DragStartEvent {
  const id = kind === "dated" ? `cal-chip:${taskItem.id}` : `cal-undated:${taskItem.id}`;
  return {
    activatorEvent: new Event("pointerdown"),
    active: {
      id,
      data: { current: { kind, task: taskItem } },
      rect: { current: { initial: null, translated: null } },
    },
  };
}

function makeDragEnd(
  kind: "dated" | "undated",
  taskItem: AgentPlan["tasks"][number],
  target: { kind: "slot"; day: number; part: "morning" | "day" | "evening" | "night" } | { kind: "undated" },
): DragEndEvent {
  const start = makeDragStart(kind, taskItem);
  const overId = target.kind === "slot" ? `cal-slot:${target.day}:${target.part}` : "cal-undated";
  return {
    activatorEvent: start.activatorEvent,
    active: start.active,
    collisions: null,
    delta: { x: 0, y: 0 },
    over: {
      id: overId,
      data: { current: target },
      rect: { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 },
      disabled: false,
    },
  };
}

describe("StoryCalendarView — cross-slot @dnd-kit drag & drop", () => {
  it("moves a dated chip to another open slot and renders DragOverlay + undated drop hint", async () => {
    const view = await mountCalendar({ branchId: "b-dnd-move" });
    const ev3 = PLAN.tasks.find((item) => item.id === "ev3")!;
    expect(dndHandlers).not.toBeNull();

    await act(async () => {
      dndHandlers!.onDragStart?.(makeDragStart("dated", ev3));
    });
    expect(view.getByTestId("story-cal-drag-overlay").textContent).toContain("The vet visit");
    expect(view.getByTestId("story-cal-undated-zone").textContent).toContain("story_cal_drop_undated_hint");

    // Dropping back on the exact source cell is a clean no-op.
    await act(async () => {
      dndHandlers!.onDragEnd?.(makeDragEnd("dated", ev3, { kind: "slot", day: 4, part: "evening" }));
    });
    expect(planPuts).toHaveLength(0);

    // Moving to Day 5 Day updates `at` cleanly.
    await act(async () => {
      dndHandlers!.onDragEnd?.(makeDragEnd("dated", ev3, { kind: "slot", day: 5, part: "day" }));
    });
    await waitFor(() => expect(planPuts).toHaveLength(1));
    expect(planPuts[0]!.body.tasks.find((item) => item.id === "ev3")?.at).toEqual({ day: 5, part: "day" });
  });

  it("assigns an undated task dropped into a cell and unassigns a dated chip dropped onto undated zone", async () => {
    const view = await mountCalendar({ branchId: "b-dnd-undated" });
    const ev4 = PLAN.tasks.find((item) => item.id === "ev4")!;
    const ev3 = PLAN.tasks.find((item) => item.id === "ev3")!;

    await act(async () => {
      dndHandlers!.onDragEnd?.(makeDragEnd("undated", ev4, { kind: "slot", day: 4, part: "morning" }));
    });
    await waitFor(() => expect(planPuts).toHaveLength(1));
    expect(planPuts[0]!.body.tasks.find((item) => item.id === "ev4")?.at).toEqual({ day: 4, part: "morning" });

    // Dropping an already-undated task onto the undated zone is a no-op.
    await act(async () => {
      dndHandlers!.onDragEnd?.(makeDragEnd("undated", ev4, { kind: "undated" }));
    });
    expect(planPuts).toHaveLength(1);

    // Dropping a dated chip onto the undated zone clears `at`.
    await act(async () => {
      dndHandlers!.onDragEnd?.(makeDragEnd("dated", ev3, { kind: "undated" }));
    });
    await waitFor(() => expect(planPuts).toHaveLength(2));
    expect(planPuts[1]!.body.tasks.find((item) => item.id === "ev3")?.at).toBeUndefined();
    view.unmount();
  });

  it("renders dedicated touch-none drag handles on phone agenda and suppresses drops while locked", async () => {
    isMobile = true;
    const phoneView = await mountCalendar({ branchId: "b-dnd-phone" });
    const handles = phoneView.getAllByTestId("story-cal-drag-handle");
    expect(handles.length).toBeGreaterThanOrEqual(4);
    for (const handle of handles) {
      expect(handle.className).toContain("touch-none");
      expect(handle.getAttribute("aria-label")).toContain("story_cal_drag_aria");
    }
    phoneView.unmount();

    const lockedView = await mountCalendar({ branchId: "b-dnd-locked", locked: true });
    expect(lockedView.queryAllByTestId("story-cal-drag-handle")).toHaveLength(0);
    const ev3 = PLAN.tasks.find((item) => item.id === "ev3")!;
    await act(async () => {
      dndHandlers!.onDragEnd?.(makeDragEnd("dated", ev3, { kind: "slot", day: 5, part: "day" }));
    });
    expect(planPuts).toHaveLength(0);
  });
});
