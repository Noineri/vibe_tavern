import { OverflowTooltip } from "../../shared/OverflowTooltip.js";
/**
 * Objective zone — INS-6.
 *
 * The ONLY Objective component that calls `registerMessageSlot`. Registers
 * into the `assistant_header_zone` slot (roles: ["assistant"], order: 1) so
 * `AssistantContextHeader` resolves it alongside identity and (later) the
 * Scene zone. `visible` returns false unless objective is enabled AND an
 * active task exists — so with objective off (or the route all-completed) the
 * zone is not resolved at all and the header reverts to identity-only / Scene.
 *
 * Two layouts, driven by the per-message `objectiveOpen` flag in the
 * header-zone-expansion store (the header itself reads the aggregate to grow
 * the avatar + draw separators — that machinery lives in AssistantContextHeader,
 * NOT here):
 *   • collapsed — one-line summary: [node][progress][active task][chevron].
 *   • expanded  — route actions (regenerate/check) + a row per task with a
 *                 node-state button (click = cycle status) and inline edit.
 *
 * Objective state is intentionally chat-global: every assistant header is a
 * live view of the same current route, not a historical per-message snapshot.
 * Route changes therefore update every mounted Objective zone. Scene differs:
 * its tracker is selected-variant scoped and must preserve cross-message isolation.
 *
 * Render-isolation (CHAT_FRONTEND_REFACTOR_PLAN contract + INSIGHTS_PLAN §6):
 * the snapshot store replaces `activeChat` WHOLESALE whenever any activeChat
 * field changes (snapshot-store.ts `if (!deepEqual(...)) draft.activeChat = next`),
 * so a selector returning the `ObjectiveState` object would re-render every
 * assistant header on unrelated activeChat mutations (messageCount, title,
 * tracker toggle, …). All subscriptions here return PRIMITIVES (boolean /
 * string), compared by `Object.is` → a zone re-renders only when the watched
 * value actually changes. The expanded route uses a JSON-string blob
 * (primitive) + `useMemo` reconstruction for the same reason. See the CS-6
 * note in CoauthorToolActivitySlot.tsx for why `useShallow` on freshly-rebuilt
 * objects does NOT work here.
 *
 * DR-13 (DIRECTOR_MODE_PLAN §8, P3): while the ACTIVE branch plan has events
 * (the `useAgentPlan` cache seam, read imperatively — see
 * `activePlanHasEvents`), the slot does not resolve at all: the header line
 * would repeat the strip's on every reply, and the manual check moved to the
 * curtain (`story_plan_check_now`, DR-11). Without plan events the zone is
 * exactly as before this unit.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { brandId, type AgentPlanOwner, type ChatId } from "@vibe-tavern/domain";
import { registerMessageSlot, type MessageSlotContext } from "../../../lib/message-slot-registry.js";
import { useSnapshotStore } from "../../../stores/snapshot-store.js";
import { readAgentPlan, subscribeAgentPlan } from "../../../hooks/use-agent-plan.js";
import { useHeaderZoneOpen, useHeaderZoneExpansionStore } from "../../../stores/header-zone-expansion.js";
import {
  checkObjectiveCompletionAction,
  generateObjectiveTasksAction,
  updateObjectiveTaskAction,
  updateObjectiveLongTermGoalAction,
  updateObjectiveShortTermGoalAction,
  selectObjectiveShortTermGoalAction,
} from "../../../stores/api-actions/chat-actions.js";
import { useT } from "../../../i18n/context.js";
import { cn } from "../../../lib/cn.js";
import { isTextComposing } from "../../../lib/is-text-composing.js";
import { Ic } from "../../shared/icons.js";
import { CustomTooltip } from "../../shared/Tooltip.js";
import type { ObjectiveLongTermGoal, ObjectiveState, ObjectiveTask, ObjectiveTaskStatus } from "../../../api/types.js";

const STATUS_ORDER: ObjectiveTaskStatus[] = ["pending", "active", "completed", "abandoned"];

const EMPTY: ObjectiveTask[] = [];

/** Mirrors ObjectiveService.selectActiveTask (first 'active', else 'pending'). */
function pickActiveTask(tasks: ObjectiveTask[]): ObjectiveTask | null {
  return tasks.find((t) => t.status === "active") ?? tasks.find((t) => t.status === "pending") ?? null;
}

/** The current mode's items: short-term goals in goals mode, else the route
 *  tasks. Exported since DR-10a: the story-plan proposal card compares these
 *  (the tracker's current goals) against a proposed plan's event ids — the
 *  ONE derivation of "what the tracker shows now". */
export function currentItems(state: ObjectiveState | undefined): ObjectiveTask[] {
  if (!state) return EMPTY;
  return state.mode === "goals" ? state.shortTermGoals : state.tasks;
}

/** The long-term goal of a goals-mode state, or null. The server guarantees a
 *  stored goal has a non-blank description. */
function goalsModeLongTerm(state: ObjectiveState | undefined): ObjectiveLongTermGoal | null {
  return state?.mode === "goals" ? state.longTermGoal : null;
}

/** An OPEN (not completed/abandoned) long-term goal. Exported since DR-10a:
 *  the story-plan card's replace warning counts an open long-term goal as a
 *  foreign goal (the plan projection nulls the slot — A2/A5). */
export function isOpenLongTerm(goal: ObjectiveLongTermGoal | null): goal is ObjectiveLongTermGoal {
  return goal !== null && goal.status !== "completed" && goal.status !== "abandoned";
}

function getObjectiveVisibilitySnapshot(): string {
  const chat = useSnapshotStore.getState().activeChat;
  const enabled = chat?.insightsConfig.objectiveEnabled ?? false;
  const state = chat?.insightsObjectiveState;
  const mode = state?.mode ?? "route";
  const activeTaskId = enabled ? pickActiveTask(currentItems(state))?.id ?? "" : "";
  const goal = goalsModeLongTerm(state);
  const longTerm = enabled && isOpenLongTerm(goal) ? `${goal.status}:${goal.description}` : "";
  // DR-13: the plan flag participates so plan-cache changes (GET landing,
  // ingested companions) re-run resolution exactly like store changes.
  return `${enabled ? "1" : "0"}:${mode}:${activeTaskId}:${longTerm}:${activePlanHasEvents() ? "1" : "0"}`;
}

/** The active chat + active branch plan owner, or undefined when the store
 *  has no chat/branch — the same owner derivation the story strip and the
 *  DR-10b proposal cards use. */
function activePlanOwner(): AgentPlanOwner | undefined {
  const chat = useSnapshotStore.getState().activeChat;
  const branchId = chat?.activeBranchId ?? null;
  if (!chat || branchId === null) return undefined;
  return { kind: "chatBranch", chatId: chat.id, branchId };
}

/** DR-13 (§8, P3): while the ACTIVE branch plan has events the zone does
 *  NOT resolve — the header line would repeat the strip's on every reply,
 *  and the manual check moved to the curtain (`story_plan_check_now`,
 *  DR-11). The plan comes through the ONE cache seam (`useAgentPlan`'s
 *  chatBranch entry) — `readAgentPlan` is the plain-function read of that
 *  entry and never fetches; in play mode the strip is always mounted and
 *  owns the branch GET. `tasks.length > 0` is the same has-events predicate
 *  DR-10b reads. Deliberately NOT held off while a load runs: this is pure
 *  hiding, so a cached plan (even mid-refresh) stays authoritative — an
 *  isLoading gate would flash the zone back during DR-11's post-check plan
 *  refresh. No branch → no owner → no events → today's zone. */
function activePlanHasEvents(): boolean {
  const owner = activePlanOwner();
  return owner !== undefined && readAgentPlan(owner).tasks.length > 0;
}

function ObjectiveZone({ chatId, messageId }: { chatId: string; messageId: string }) {
  const { t } = useT();
  const open = useHeaderZoneOpen(messageId, "objectiveOpen");
  const toggle = useHeaderZoneExpansionStore((s) => s.toggle);
  const [busy, setBusy] = useState<"generate" | "check" | null>(null);
  const activeAction = useRef<{ chatId: ChatId; which: "generate" | "check"; controller: AbortController } | null>(null);
  const objectiveChatId = brandId<ChatId>(chatId);

  // ── Primitive selectors only (render-isolation — see file header). ──
  const objectiveEnabled = useSnapshotStore((s) => s.activeChat?.insightsConfig.objectiveEnabled ?? false);
  const mode = useSnapshotStore((s) => s.activeChat?.insightsObjectiveState.mode ?? "route");
  const activeId = useSnapshotStore((s) => pickActiveTask(currentItems(s.activeChat?.insightsObjectiveState))?.id ?? null);
  const activeStatus = useSnapshotStore((s) => pickActiveTask(currentItems(s.activeChat?.insightsObjectiveState))?.status ?? null);
  const activeDesc = useSnapshotStore((s) => pickActiveTask(currentItems(s.activeChat?.insightsObjectiveState))?.description ?? null);
  const longTermStatus = useSnapshotStore((s) => goalsModeLongTerm(s.activeChat?.insightsObjectiveState)?.status ?? null);
  const longTermDesc = useSnapshotStore((s) => goalsModeLongTerm(s.activeChat?.insightsObjectiveState)?.description ?? null);
  const progress = useSnapshotStore((s) => {
    const items = currentItems(s.activeChat?.insightsObjectiveState);
    return `${items.filter((x) => x.status === "completed").length}/${items.length}`;
  });

  // ── Expanded route/short-term list — JSON-string primitive so unrelated
  // activeChat mutations do not re-render every mounted assistant header. ──
  const routeBlob = useSnapshotStore((s) => {
    if (!open) return "";
    const items = currentItems(s.activeChat?.insightsObjectiveState);
    return items.length ? JSON.stringify(items.map((item) => [item.id, item.status, item.description] as const)) : "";
  });
  const tasks = useMemo<ObjectiveTask[]>(() => {
    if (!routeBlob) return EMPTY;
    try {
      const parsed = JSON.parse(routeBlob) as [string, ObjectiveTaskStatus, string][];
      return parsed.map(([id, status, description]) => ({ id, status, description }));
    } catch {
      return EMPTY;
    }
  }, [routeBlob]);

  useEffect(() => {
    setBusy(null);
    return () => {
      const current = activeAction.current;
      if (current?.chatId !== objectiveChatId) return;
      activeAction.current = null;
      current.controller.abort();
    };
  }, [objectiveChatId]);

  function stop(which: "generate" | "check") {
    const current = activeAction.current;
    if (!current || current.chatId !== objectiveChatId || current.which !== which) return;
    activeAction.current = null;
    current.controller.abort();
    setBusy(null);
  }

  async function run(which: "generate" | "check", action: (id: ChatId, signal?: AbortSignal) => Promise<void>) {
    if (activeAction.current) return;
    const current = { chatId: objectiveChatId, which, controller: new AbortController() };
    activeAction.current = current;
    setBusy(which);
    try {
      await action(objectiveChatId, current.controller.signal);
    } catch (err) {
      if (current.controller.signal.aborted) return;
      toast.error(err instanceof Error ? err.message : t("obj_action_failed"));
    } finally {
      if (activeAction.current === current) {
        activeAction.current = null;
        setBusy(null);
      }
    }
  }

  // Backstop: `visible` already gates this, but a state race can momentarily
  // leave neither a route target nor any open goals-mode framing.
  if (!objectiveEnabled) return null;
  if (mode === "route" && (!activeId || !activeStatus || !activeDesc)) return null;
  const longTermOpen = Boolean(longTermDesc && longTermStatus !== "completed" && longTermStatus !== "abandoned");
  if (mode === "goals" && !longTermOpen && (!activeId || !activeStatus || !activeDesc)) return null;
  const summaryStatus = activeStatus ?? (longTermOpen ? longTermStatus : null);
  if (!summaryStatus) return null;

  // ── Collapsed: one-line summary (click anywhere to expand). ──
  if (!open) {
    return (
      <CustomTooltip content={t("obj_zone_expand")}>
        <button
          type="button"
          onClick={() => toggle(messageId, "objectiveOpen")}
          aria-label={t("obj_zone_expand")}
          className={cn(
            "group flex w-full min-w-0 items-center gap-1.5 rounded px-1 py-0.5",
            "text-[calc(var(--ui-fs)-3px)] font-medium text-t3 transition-colors hover:text-t2",
          )}
        >
          <NodeGlyph status={summaryStatus} />
          <span className="shrink-0 tabular-nums text-t4">{progress}</span>
          {mode === "goals" && longTermDesc && (
            <span className="min-w-0 truncate text-t4" onPointerMove={(event) => {
              const text = event.currentTarget.firstElementChild;
              if (text && text.scrollWidth - text.clientWidth > 1) event.stopPropagation();
            }}>
              <OverflowTooltip asSpan text={longTermDesc} className="block" />
            </span>
          )}
          {mode === "goals" && longTermDesc && activeDesc && <span className="shrink-0 text-t4">›</span>}
          {activeDesc && <span className="min-w-0 flex-1 truncate">{activeDesc}</span>}
          <Chevron open={false} />
        </button>
      </CustomTooltip>
    );
  }

  // ── Expanded: route actions + vertical task list + inline edit. ──
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex items-center gap-1.5">
        <span className="shrink-0 text-accent"><Ic.target /></span>
        <span className="text-[calc(var(--ui-fs)-4px)] font-semibold uppercase tracking-[0.06em] text-t4">{t(mode === "goals" ? "obj_zone_goals" : "obj_zone_route")}</span>
        <span className="shrink-0 tabular-nums text-t4">{progress}</span>
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          <CustomTooltip content={t(busy === "generate" ? "obj_stop_button" : mode === "goals" ? "obj_zone_regenerate_goals" : "obj_zone_regenerate")}>
            <button
              type="button"
              onClick={() => busy === "generate" ? stop("generate") : void run("generate", generateObjectiveTasksAction)}
              disabled={busy !== null && busy !== "generate"}
              className={cn(
                "flex h-7 w-7 items-center justify-center rounded transition-colors disabled:opacity-40 md:h-5 md:w-5",
                busy === "generate"
                  ? "text-danger hover:bg-danger/10"
                  : "text-t4 hover:bg-s2 hover:text-accent",
              )}
              aria-label={t(busy === "generate" ? "obj_stop_button" : mode === "goals" ? "obj_zone_regenerate_goals" : "obj_zone_regenerate")}
            >
              {busy === "generate" ? <ActionSpinner /> : <Ic.regen />}
            </button>
          </CustomTooltip>
          <CustomTooltip content={t(busy === "check" ? "obj_stop_button" : "obj_zone_check")}>
            <button
              type="button"
              onClick={() => busy === "check" ? stop("check") : void run("check", checkObjectiveCompletionAction)}
              disabled={(busy !== null && busy !== "check") || (busy === null && tasks.length === 0)}
              className="flex h-7 w-7 items-center justify-center rounded text-t4 transition-colors hover:bg-s2 hover:text-success-text disabled:opacity-40 md:h-5 md:w-5"
              aria-label={t(busy === "check" ? "obj_stop_button" : "obj_zone_check")}
            >
              {busy === "check" ? <ActionSpinner /> : <Ic.checkCircle />}
            </button>
          </CustomTooltip>
          <CustomTooltip content={t("obj_zone_collapse")}>
            <button
              type="button"
              onClick={() => toggle(messageId, "objectiveOpen")}
              className="flex h-7 w-7 items-center justify-center rounded text-t4 transition-colors hover:bg-s2 hover:text-t2 md:h-5 md:w-5"
              aria-label={t("obj_zone_collapse")}
            >
              <Chevron open />
            </button>
          </CustomTooltip>
        </div>
      </div>
      {mode === "goals" && longTermDesc && longTermStatus && (
        <LongTermZoneRow chatId={objectiveChatId} goal={{ description: longTermDesc, status: longTermStatus }} />
      )}
      <ol className="flex flex-col">
        {tasks.map((task) => mode === "goals"
          ? <ShortTermZoneRow key={task.id} chatId={objectiveChatId} task={task} />
          : <RouteRow key={task.id} chatId={objectiveChatId} task={task} />)}
      </ol>
    </div>
  );
}

/** A single route row: node-state button (cycles status) + inline-edit description. */
function RouteRow({ chatId, task }: { chatId: ChatId; task: ObjectiveTask }) {
  const { t } = useT();
  const [editing, setEditing] = useState(false);

  async function cycleStatus() {
    const next = STATUS_ORDER[(STATUS_ORDER.indexOf(task.status) + 1) % STATUS_ORDER.length];
    try {
      await updateObjectiveTaskAction(chatId, task.id, { status: next });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("obj_action_failed"));
    }
  }

  async function commitRename(value: string) {
    setEditing(false);
    if (value !== task.description) {
      try {
        await updateObjectiveTaskAction(chatId, task.id, { description: value });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t("obj_action_failed"));
      }
    }
  }

  return (
    <li className="flex items-start gap-1.5 py-0.5">
      <CustomTooltip content={t("obj_cycle_status")}>
        <button
          type="button"
          onClick={() => void cycleStatus()}
          aria-label={t("obj_cycle_status")}
          className={cn(
            "mt-[1px] flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border transition-colors [&_svg]:h-2 [&_svg]:w-2",
            statusClass(task.status),
          )}
        >
          {task.status === "active" && <span className="h-1.5 w-1.5 rounded-full bg-current" />}
          {task.status === "completed" && <Ic.check />}
          {task.status === "abandoned" && <Ic.close />}
        </button>
      </CustomTooltip>
      {editing ? (
        <input
          autoFocus
          defaultValue={task.description}
          onBlur={(e) => void commitRename(e.target.value)}
          onKeyDown={(e) => {
            // A composing key belongs to the input method, not the inline
            // edit — leave the event to the IME (see the shared predicate;
            // ZH_CN_LOCALE_PLAN, ZH-24). The same rule guards the two
            // single-line clones below (LongTermZoneRow, ShortTermZoneRow).
            if (isTextComposing(e)) return;
            if (e.key === "Enter") e.currentTarget.blur();
            if (e.key === "Escape") setEditing(false);
          }}
          className={cn(
            "min-w-0 flex-1 rounded border border-border2 bg-s2 px-1.5 py-0.5",
            "font-ui text-[calc(var(--ui-fs)-3px)] text-t2 outline-none focus:border-accent",
          )}
        />
      ) : (
        <CustomTooltip content={t("obj_edit_task")}>
          <button
            type="button"
            onClick={() => setEditing(true)}
            className={cn(
              "min-w-0 flex-1 truncate text-left font-ui text-[calc(var(--ui-fs)-3px)] transition-colors hover:text-t2",
              task.status === "completed" && "text-success-text line-through",
              task.status === "abandoned" && "text-t4 line-through",
            (task.status === "pending" || task.status === "active") && (task.status === "active" ? "text-t2" : "text-t3"),
          )}
        >
          {task.description}
        </button>
        </CustomTooltip>
      )}
    </li>
  );
}

function LongTermZoneRow({ chatId, goal }: { chatId: ChatId; goal: ObjectiveLongTermGoal }) {
  const { t } = useT();
  const [editing, setEditing] = useState(false);

  async function cycleStatus() {
    const next = STATUS_ORDER[(STATUS_ORDER.indexOf(goal.status) + 1) % STATUS_ORDER.length];
    try {
      await updateObjectiveLongTermGoalAction(chatId, { status: next });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("obj_action_failed"));
    }
  }

  async function commitRename(value: string) {
    setEditing(false);
    const normalized = value.trim();
    if (!normalized || normalized === goal.description) return;
    try {
      await updateObjectiveLongTermGoalAction(chatId, { description: normalized });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("obj_action_failed"));
    }
  }

  return (
    <div className="flex items-start gap-1.5 rounded bg-accent-dim/20 px-1 py-0.5">
      <CustomTooltip content={t("obj_cycle_status")}>
        <button
          type="button"
          onClick={() => void cycleStatus()}
          aria-label={t("obj_cycle_status")}
          className={cn("mt-[1px] flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border transition-colors [&_svg]:h-2 [&_svg]:w-2", statusClass(goal.status))}
        >
          {goal.status === "active" && <span className="h-1.5 w-1.5 rounded-full bg-current" />}
          {goal.status === "completed" && <Ic.check />}
          {goal.status === "abandoned" && <Ic.close />}
        </button>
      </CustomTooltip>
      <span className="shrink-0 font-ui text-[calc(var(--ui-fs)-4px)] font-semibold text-accent">{t("obj_zone_long_term")}:</span>
      {editing ? (
        <input
          autoFocus
          defaultValue={goal.description}
          onBlur={(e) => void commitRename(e.target.value)}
          // ZH-24: the same IME guard as RouteRow's — a composing key is the input method's, not the edit's.
          onKeyDown={(e) => { if (isTextComposing(e)) return; if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape") setEditing(false); }}
          className="min-w-0 flex-1 rounded border border-border2 bg-s2 px-1.5 py-0.5 font-ui text-[calc(var(--ui-fs)-3px)] text-t2 outline-none focus:border-accent"
        />
      ) : (
        <button type="button" onClick={() => setEditing(true)} className="min-w-0 flex-1 truncate text-left font-ui text-[calc(var(--ui-fs)-3px)] text-t2 hover:text-accent">
          {goal.description}
        </button>
      )}
    </div>
  );
}

function ShortTermZoneRow({ chatId, task }: { chatId: ChatId; task: ObjectiveTask }) {
  const { t } = useT();
  const [editing, setEditing] = useState(false);

  async function cycleStatus() {
    try {
      if (task.status === "pending") {
        await selectObjectiveShortTermGoalAction(chatId, task.id);
        return;
      }
      const next = STATUS_ORDER[(STATUS_ORDER.indexOf(task.status) + 1) % STATUS_ORDER.length];
      await updateObjectiveShortTermGoalAction(chatId, task.id, { status: next });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("obj_action_failed"));
    }
  }

  async function commitRename(value: string) {
    setEditing(false);
    const normalized = value.trim();
    if (!normalized || normalized === task.description) return;
    try {
      await updateObjectiveShortTermGoalAction(chatId, task.id, { description: normalized });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("obj_action_failed"));
    }
  }

  return (
    <li className="flex items-start gap-1.5 py-0.5">
      <CustomTooltip content={t("obj_cycle_status")}>
        <button
          type="button"
          onClick={() => void cycleStatus()}
          aria-label={t("obj_cycle_status")}
          className={cn("mt-[1px] flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border transition-colors [&_svg]:h-2 [&_svg]:w-2", statusClass(task.status))}
        >
          {task.status === "active" && <span className="h-1.5 w-1.5 rounded-full bg-current" />}
          {task.status === "completed" && <Ic.check />}
          {task.status === "abandoned" && <Ic.close />}
        </button>
      </CustomTooltip>
      {editing ? (
        <input
          autoFocus
          defaultValue={task.description}
          onBlur={(e) => void commitRename(e.target.value)}
          // ZH-24: the same IME guard as RouteRow's — a composing key is the input method's, not the edit's.
          onKeyDown={(e) => { if (isTextComposing(e)) return; if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape") setEditing(false); }}
          className="min-w-0 flex-1 rounded border border-border2 bg-s2 px-1.5 py-0.5 font-ui text-[calc(var(--ui-fs)-3px)] text-t2 outline-none focus:border-accent"
        />
      ) : (
        <button
          type="button"
          onClick={() => setEditing(true)}
          className={cn(
            "min-w-0 flex-1 truncate text-left font-ui text-[calc(var(--ui-fs)-3px)] transition-colors hover:text-t2",
            task.status === "completed" && "text-success-text line-through",
            task.status === "abandoned" && "text-t4 line-through",
            (task.status === "pending" || task.status === "active") && (task.status === "active" ? "text-t2" : "text-t3"),
          )}
        >
          {task.description}
        </button>
      )}
    </li>
  );
}

function ActionSpinner() {
  return <span className="h-2.5 w-2.5 animate-spin rounded-full border border-current border-t-transparent" />;
}

/** Compact status indicator for the collapsed summary (non-interactive there). */
function NodeGlyph({ status }: { status: ObjectiveTaskStatus }) {
  return (
    <span className={cn("flex h-3 w-3 shrink-0 items-center justify-center rounded-full border [&_svg]:h-[7px] [&_svg]:w-[7px]", statusClass(status))}>
      {status === "active" && <span className="h-1.5 w-1.5 rounded-full bg-current" />}
      {status === "completed" && <Ic.check />}
    </span>
  );
}

function statusClass(status: ObjectiveTaskStatus): string {
  switch (status) {
    case "active":
      return "border-accent text-accent";
    case "completed":
      return "border-success-text text-success-text";
    case "abandoned":
      return "border-t4 text-t4";
    default:
      return "border-t4 text-t4";
  }
}

/** Inline chevron — no shared chevron icon exists (icons.tsx). Rotates with `open`. */
function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      width="9"
      height="9"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn("shrink-0 text-t4 transition-transform duration-150", open ? "rotate-180" : "rotate-0")}
    >
      <polyline points="3 6 8 11 13 6" />
    </svg>
  );
}

// ────────────────────────────────────────────────────────────────────────────
// Registration — the ONLY Objective `registerMessageSlot` call. Wired into the
// header by AssistantContextHeader (assistant_header_zone resolution); side-effect
// import in MessageBlock.tsx triggers the registration at app load.
// ────────────────────────────────────────────────────────────────────────────
registerMessageSlot({
  id: "insights-objective-route",
  slot: "assistant_header_zone",
  order: 1,
  roles: ["assistant"],
  visibility: {
    getSnapshot: getObjectiveVisibilitySnapshot,
    subscribe: (_ctx, listener) => {
      let current = getObjectiveVisibilitySnapshot();
      let unsubPlan: (() => void) | null = null;
      const check = () => {
        const next = getObjectiveVisibilitySnapshot();
        if (next === current) return;
        current = next;
        listener();
      };
      // DR-13: the snapshot also reads the plan cache entry, so it must be
      // subscribed too. The subscription is REBOUND on every store change:
      // the owner follows the active chat/branch, and a chat switch would
      // otherwise leave this listening to the switched-away branch's entry —
      // the new branch's cold GET landing would never be heard (the store
      // itself notifies on the switch, but the entry's later load does not).
      const bindPlan = () => {
        unsubPlan?.();
        unsubPlan = null;
        const owner = activePlanOwner();
        if (owner === undefined) return;
        unsubPlan = subscribeAgentPlan(owner, check);
      };
      bindPlan();
      const unsubStore = useSnapshotStore.subscribe(() => {
        bindPlan();
        check();
      });
      return () => {
        unsubStore();
        unsubPlan?.();
      };
    },
  },
  visible: (ctx: MessageSlotContext) => {
    if (ctx.messageRole !== "assistant") return false;
    const chat = useSnapshotStore.getState().activeChat;
    if (!chat?.insightsConfig.objectiveEnabled) return false;
    // DR-13 (§8): the strip owns the tracker line while the plan drives.
    if (activePlanHasEvents()) return false;
    const state = chat.insightsObjectiveState;
    return pickActiveTask(currentItems(state)) !== null || isOpenLongTerm(goalsModeLongTerm(state));
  },
  render: (ctx) => <ObjectiveZone chatId={ctx.chatId} messageId={ctx.messageId} />,
});

export { ObjectiveZone };
