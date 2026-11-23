import { useEffect, useRef, useState, type ReactNode } from "react";
import { useReducedMotion } from "framer-motion";
import type { AgentPlan, AgentPlanTask } from "@vibe-tavern/api-contracts";
import { isStoryEventDue, pickCurrentPlanTask, type StoryClock } from "@vibe-tavern/domain";
import { cn } from "../../../lib/cn.js";
import { useT } from "../../../i18n/context.js";
import { Ic } from "../icons.js";
import { EmptyState } from "../empty-state.js";
import { AnimatedDisclosure } from "../AnimatedDisclosure.js";
import { ScrollArea } from "../scroll-area.js";
import { CustomTooltip, TooltipProvider } from "../Tooltip.js";
import { getTopmostOverlayPortal } from "../modal-helpers.js";
import type { useStoryCurtainResize } from "../../../hooks/use-story-curtain-resize.js";
import { STORY_CARD_SUIT_META } from "./StoryCard.js";
import { storyEventTimeChipCls, storyEventTimeLabel } from "./story-event-time.js";

export interface AgentPlanPanelProps {
  plan: AgentPlan;
  isLoading?: boolean;
  error?: string | null;
  retry?: () => void;
  onOpenEditor: () => void;
  locked: boolean;
  /** Inline script panel or the branch story curtain. */
  presentation?: "inline" | "curtain";
  /** DR-9: extra actions rendered at the end of the collapsed row AND in the
   *  expanded header AFTER the editor button (the story strip's "call the
   *  director" action, wired by DR-11). */
  actions?: ReactNode;
  /** DR-11 (mock §5/§9): actions rendered in the EXPANDED headers BEFORE
   *  the editor button — the story strip's check-now (`story_plan_check_now`). The mock's
   *  interleaved order (check · editor · call) is not expressible through
   *  the trailing `actions` slot, which always lands after the editor
   *  button; this slot fills the gap. While set in curtain mode the header
   *  wraps: the header actions (these + the editor button + `actions`) take
   *  their OWN row on the phone (§9, 44px targets — the wrapper stretches
   *  its children; `md:contents` dissolves the wrapper on desktop, so the
   *  desktop header is exactly §5's one row). Undefined = today's headers,
   *  byte-identical. */
  headerActionsBefore?: ReactNode;
  /** DR-11 (mock §4): while a non-empty string in CURTAIN mode, the
   *  collapsed row shows the flash (`agent_plan_story_flash_done`) on the success tint with the
   *  completed glyph — the passed-check flash the story strip drives for
   *  ~6 s after the tracker's check completes the current event; the count
   *  and chevron stay live (the refreshed plan drives them). */
  flashTitle?: string | null;
  /** DK-9 (mockup §6): the flash's tone — "success" (the DR-11 default, the
   *  completed glyph) or "accent" (the clock-promotion flash
   *  `story_cal_flash_promoted`: the accent tint + the clock glyph). One
   *  tone live per change — the strip decides, never both at once. */
  flashTone?: "success" | "accent";
  /** DR-9: default true — today's editor button in the collapsed row (the
   *  expanded header always carries the button, whatever this says). */
  showEditorInCollapsedRow?: boolean;
  /** DR-9 (R4): renders the revert-to-work button (agent_plan_revert) on
   *  completed events in curtain mode. The handler (AgentPlanSection's)
   *  saves the reverted task as the one active event through the plan
   *  hook's `save` — the editor's write. */
  onRevertTask?: (taskId: string) => void;
  /** Pinned tab strip for the story curtain. */
  curtainTabs?: ReactNode;
  /** DK-6: replaces the curtain's DEFAULT body (the premise line + the
   *  task list) when set — the deck/calendar tab bodies. Undefined = the
   *  default body (the events tab, byte-identical). */
  curtainBody?: ReactNode;
  /** DK-10 (mockup §6): the branch story clock, threaded EXPLICITLY by the
   *  caller that knows it (AgentPlanSection reads `useStorySceneClock` for a
   *  chatBranch owner; the strip and every other caller pass nothing).
   *  Null/undefined = no clock: dated rows carry no time chip, no row is
   *  ever "awaits its time", and the current-event pick is the clockless
   *  rule — exactly the retired local `pickCurrent` (the domain pins the
   *  equality). NEVER read `useStorySceneClock` inside this shared panel or
   *  the shared editor modal: a script plan can render while the active
   *  branch has a clock, and it must stay byte-identical. */
  storyClock?: StoryClock | null;
  curtainResize?: ReturnType<typeof useStoryCurtainResize>;
}

type TaskStatus = AgentPlanTask["status"];

// DK-10: the local `pickCurrent` twin is retired — the ONE current-event
// rule is the domain's `pickCurrentPlanTask` (imported above); with a null
// clock it returns exactly the old first-active-else-first-pending result
// (the equality is pinned in the domain's story-clock tests). Callers that
// have no clock pass null (the objective/story proposal cards); callers that
// know the branch clock thread it (AgentPlanSection).

/** The plan's remaining (pending + active) task count — the collapsed row's
 *  number. Exported since DK-6: the story section's tab row passes THE SAME
 *  derivation as the events tab's muted count (never a second one). */
export function countRemaining(tasks: AgentPlanTask[]): number {
  return tasks.filter((task) => task.status === "pending" || task.status === "active").length;
}

function statusClass(status: TaskStatus): string {
  switch (status) {
    case "active": return "border-accent text-accent";
    case "completed": return "border-success-text text-success-text";
    default: return "border-t4 text-t4";
  }
}

/** The task-status node glyph (pending/active/completed/abandoned circle).
 *  Exported since DR-10a: the story-plan proposal card's event rows render
 *  the same glyph as the plan panel — one derivation. */
export function NodeGlyph({ status }: { status: TaskStatus }) {
  return (
    <span
      data-testid={`agent-plan-glyph-${status}`}
      className={cn("flex h-3 w-3 shrink-0 items-center justify-center rounded-full border [&_svg]:h-[7px] [&_svg]:w-[7px]", statusClass(status))}
    >
      {status === "active" && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />}
      {status === "completed" && <Ic.check />}
      {status === "abandoned" && <Ic.close />}
    </span>
  );
}

/** The panel's text-button chrome — the editor button's (`agent_plan_editor`) classes.
 *  Exported since DR-11: the inline panel's editor button and legacy text
 *  call sites share this base. */
export const agentPlanTextButtonCls =
  "shrink-0 font-ui text-[calc(var(--ui-fs)-3px)] text-t3 transition-colors hover:text-t1 disabled:cursor-not-allowed disabled:opacity-40";

/** DK-15 (story-curtain-rework.html §events): compact icon-button chrome for
 *  the three current-event actions (check-now, editor, call-director).
 *  44px touch target on mobile, 32px compact square on md+ desktop. */
export const storyEventIconButtonCls =
  "flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border bg-s2 text-t2 transition-colors hover:border-border2 hover:bg-s3 hover:text-t1 disabled:cursor-not-allowed disabled:opacity-40 md:h-8 md:w-8";

function Chevron({ open }: { open: boolean }) {
  return (
    <svg width="9" height="9" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={cn("shrink-0 text-t4 transition-transform duration-150", open ? "rotate-180" : "rotate-0")}>
      <polyline points="3 6 8 11 13 6" />
    </svg>
  );
}

/** Pinned, expandable summary of the owner-scoped agent plan (a script's task
 *  plan inline, or a branch's story plan as the DR-9 curtain). */
export function AgentPlanPanel({
  plan,
  isLoading = false,
  error = null,
  retry,
  onOpenEditor,
  locked,
  presentation = "inline",
  actions,
  headerActionsBefore,
  flashTitle,
  flashTone = "success",
  showEditorInCollapsedRow = true,
  onRevertTask,
  curtainTabs,
  curtainBody,
  storyClock,
  curtainResize,
}: AgentPlanPanelProps) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const curtain = presentation === "curtain";
  const rootRef = useRef<HTMLDivElement | null>(null);
  const reducedMotion = useReducedMotion();

  useEffect(() => {
    if (!curtain || !open) return;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !event.defaultPrevented && getTopmostOverlayPortal() === null) setOpen(false);
    };
    document.addEventListener("keydown", handleKeyDown, true);
    return () => document.removeEventListener("keydown", handleKeyDown, true);
  }, [curtain, open]);

  const empty = plan.tasks.length === 0 && plan.goal === "" && plan.constraints.length === 0;
  if (!curtain && empty) return null;
  const stateLabel = isLoading ? t("story_curtain_loading") : error !== null ? t("story_curtain_load_error_title") : empty ? t("insights_story_plan_title") : null;

  const current = pickCurrentPlanTask(plan.tasks, storyClock ?? null);
  const remaining = countRemaining(plan.tasks);
  const summaryStatus: TaskStatus = current?.status ?? "completed";
  // DR-11 (§4): the passed-check flash — curtain-only by contract (the
  // story strip is its only driver). DK-9 (§6): the same mechanism's second
  // tone — the clock-promotion flash on the accent tint with the clock
  // glyph (mutually exclusive per change: the strip picks the tone).
  const flashing = curtain && typeof flashTitle === "string" && flashTitle !== "";
  const accentFlash = flashing && flashTone === "accent";
  const inlineEditorButton = (
    <button
      type="button"
      data-testid="agent-plan-open-editor"
      disabled={locked}
      onClick={onOpenEditor}
      className={agentPlanTextButtonCls}
    >
      {t("agent_plan_editor")}
    </button>
  );

  const curtainEditorButton = (
    <CustomTooltip content={t("story_plan_edit_tooltip")}>
      <button
        type="button"
        data-testid="agent-plan-open-editor"
        aria-label={t("story_plan_edit_tooltip")}
        disabled={locked}
        onClick={onOpenEditor}
        className={storyEventIconButtonCls}
      >
        <Ic.edit />
      </button>
    </CustomTooltip>
  );

  // Curtain-only (R4): the revert-to-work button on completed events — a
  // 44px touch target on mobile (canon), compact on desktop.
  const revertButton = (task: AgentPlanTask): ReactNode => (
    <button
      type="button"
      data-testid={`agent-plan-revert-${task.id}`}
      disabled={locked}
      onClick={() => onRevertTask?.(task.id)}
      className="ml-1 flex min-h-11 shrink-0 cursor-pointer items-center whitespace-nowrap font-ui text-[calc(var(--ui-fs)-3px)] text-t3 transition-colors hover:text-t1 disabled:cursor-not-allowed disabled:opacity-40 md:min-h-0"
    >
      {t("agent_plan_revert")}
    </button>
  );

  const cardBadge = (task: AgentPlanTask): ReactNode => {
    if (task.cardSuit === undefined) return null;
    const suitMeta = STORY_CARD_SUIT_META[task.cardSuit];
    return (
      <CustomTooltip content={t("story_plan_from_card_tooltip", { suit: t(suitMeta.labelKey) })}>
        <span
          data-testid="agent-plan-card-badge"
          data-card-suit={task.cardSuit}
          className={cn(
            "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 py-px font-ui text-[calc(var(--ui-fs)-4px)] font-medium [&_svg]:h-3 [&_svg]:w-3",
            suitMeta.dimBgCls,
            suitMeta.textCls,
          )}
        >
          <Ic.cards />
          <span>{t(suitMeta.labelKey)}</span>
        </span>
      </CustomTooltip>
    );
  };

  // DK-10 (mockup §6): the dated rows' muted time chip and the not-yet-due
  // pending rows' "awaits" mark — both only while a readable clock is
  // THREADED (null/undefined prop = today's rendering, byte-identical). The
  // wait rule is the domain's `isStoryEventDue` (never a hand-rolled
  // comparison); the chip label is the ONE `storyEventTimeLabel` derivation.
  const clock = storyClock ?? null;
  const timeChip = (task: AgentPlanTask): ReactNode => {
    if (clock === null || task.at === undefined) return null;
    return (
      <span data-testid="agent-plan-event-time" className={storyEventTimeChipCls}>
        {storyEventTimeLabel(task.at, t)}
      </span>
    );
  };
  const waitMark = (task: AgentPlanTask): ReactNode => {
    if (task.status !== "pending" || isStoryEventDue(task, clock)) return null;
    return (
      <span data-testid="agent-plan-event-wait" className="mt-px shrink-0 whitespace-nowrap rounded bg-warning-dim px-1.5 py-px font-ui text-[calc(var(--ui-fs)-4px)] text-warning-text">
        {t("story_event_awaits_time")}
      </span>
    );
  };

  const inlineTaskList = (
    <ol className="flex flex-col">
      {plan.tasks.map((task) => (
        <li key={task.id} data-testid={`agent-plan-task-${task.status}`} className="flex items-start gap-1.5 py-0.5">
          <span className="mt-[1px] flex shrink-0 items-center justify-center"><NodeGlyph status={task.status} /></span>
          <span className="min-w-0 flex-1">
            {/* The MODEL's task titles and the active task's detail —
                page-translatable (owner follow-up 2026-10-24). */}
            <span translate="yes" className={cn("block truncate font-ui text-[calc(var(--ui-fs)-3px)]", task.status === "completed" && "text-success-text line-through", task.status === "abandoned" && "text-t4 line-through", task.status === "active" && "text-t2", task.status === "pending" && "text-t3")}>{task.title}</span>
            {task.status === "active" && task.body && <span translate="yes" className="mt-0.5 block whitespace-pre-wrap font-ui text-[calc(var(--ui-fs)-3px)] text-t4">{task.body}</span>}
          </span>
          {timeChip(task)}
          {waitMark(task)}
        </li>
      ))}
    </ol>
  );

  if (!curtain) {
    if (!open) {
      return (
        <div data-testid="agent-plan-panel" data-state="collapsed" className="flex w-full min-w-0 shrink-0 items-center gap-1.5 border-b border-border bg-surface px-2 py-1 text-[calc(var(--ui-fs)-3px)] font-medium text-t3">
          <button
            type="button"
            data-testid="agent-plan-toggle"
            onClick={() => setOpen(true)}
            aria-label={t("agent_plan_expand")}
            className="group flex min-w-0 flex-1 items-center gap-1.5 text-left transition-colors hover:text-t2"
          >
            <NodeGlyph status={summaryStatus} />
            {/* The current task is the MODEL's plan title — page-translatable
                (owner follow-up 2026-10-24); the count beside it is chrome. */}
            <span translate="yes" className="min-w-0 flex-1 truncate">{current ? current.title : t("agent_plan_done")}</span>
            <span className="shrink-0 tabular-nums text-t4">· {remaining} {t("agent_plan_remaining")}</span>
            <Chevron open={false} />
          </button>
          {showEditorInCollapsedRow && inlineEditorButton}
          {actions}
        </div>
      );
    }

    return (
      <div data-testid="agent-plan-panel" data-state="expanded" className="flex min-w-0 shrink-0 flex-col gap-1 border-b border-border bg-surface px-2 py-1.5">
        <div className="flex items-center gap-1.5">
          <span className="shrink-0 text-accent"><Ic.target /></span>
          <span className="text-[calc(var(--ui-fs)-4px)] font-semibold uppercase tracking-[0.06em] text-t4">{t("agent_plan_title")}</span>
          <span className="shrink-0 tabular-nums text-t4">{remaining} {t("agent_plan_remaining")}</span>
          {headerActionsBefore}
          {inlineEditorButton}
          {actions}
          <button type="button" onClick={() => setOpen(false)} aria-label={t("agent_plan_collapse")} className="ml-auto flex h-7 w-7 shrink-0 items-center justify-center rounded text-t4 transition-colors hover:bg-s2 hover:text-t2 md:h-5 md:w-5">
            <Chevron open />
          </button>
        </div>
        {inlineTaskList}
      </div>
    );
  }

  const curtainActionRow = (
    <div data-testid="agent-plan-event-actions" className="ml-auto flex shrink-0 items-center gap-1 md:ml-0">
      {headerActionsBefore}
      {curtainEditorButton}
      {actions}
    </div>
  );

  const curtainTimeline = (
    <>
      {current === null && (
        <div className="mb-2 flex items-center justify-end">
          {curtainActionRow}
        </div>
      )}
      <ol className="m-0 flex list-none flex-col p-0">
        {plan.tasks.map((task) => {
          const isCurrent = current !== null && task.id === current.id;
          const isDone = task.status === "completed";
          const isAbandoned = task.status === "abandoned";
          const chip = timeChip(task);
          const wait = waitMark(task);
          const fromCard = cardBadge(task);
          return (
            <li
              key={task.id}
              data-testid={`agent-plan-task-${task.status}`}
              data-current={isCurrent ? "true" : "false"}
              className="relative ml-2 border-l border-border2 pb-4 pl-[17px] last:border-l-transparent last:pb-0 md:pl-[23px]"
            >
              <span className={cn("absolute -left-[6.5px] top-3 rounded-full bg-surface", isCurrent && "ring-4 ring-accent-dim")}>
                <NodeGlyph status={task.status} />
              </span>
              {isCurrent ? (
                <>
                  <div className="flex flex-wrap items-start gap-1 md:flex-nowrap md:gap-3">
                    <span
                      translate="yes"
                      className="min-w-0 basis-full pt-1 font-ui text-[calc(var(--ui-fs)-1px)] font-medium leading-snug text-t1 break-words md:basis-auto md:flex-1"
                    >
                      {task.title}
                    </span>
                    {curtainActionRow}
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    <span
                      data-testid="agent-plan-current-badge"
                      className="shrink-0 whitespace-nowrap rounded bg-accent-dim px-1.5 py-px font-ui text-[calc(var(--ui-fs)-4px)] font-medium text-accent-t"
                    >
                      {t("story_plan_current_badge")}
                    </span>
                    {fromCard}
                    {chip}
                  </div>
                  {task.body !== "" && (
                    <div
                      data-testid="agent-plan-current-body"
                      translate="yes"
                      className="mt-2 whitespace-pre-wrap break-words rounded-lg border border-border bg-bg px-3.5 py-3 font-ui text-[calc(var(--ui-fs)-2px)] leading-relaxed text-t2"
                    >
                      {task.body}
                    </div>
                  )}
                </>
              ) : (
                <>
                  <div className="flex flex-wrap items-start justify-between gap-2 pt-1.5">
                    <span
                      translate="yes"
                      className={cn(
                        "min-w-0 flex-1 font-ui text-[calc(var(--ui-fs)-1px)] font-medium leading-snug break-words",
                        isDone && "text-success-text line-through",
                        isAbandoned && "text-t4 line-through",
                        !isDone && !isAbandoned && "text-t2",
                      )}
                    >
                      {task.title}
                    </span>
                    {isDone && onRevertTask !== undefined && revertButton(task)}
                  </div>
                  {(fromCard !== null || chip !== null || wait !== null) && (
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      {fromCard}
                      {chip}
                      {wait}
                    </div>
                  )}
                </>
              )}
            </li>
          );
        })}
      </ol>
      <div className="mt-4 pl-[25px] md:pl-[31px]">
        <button
          type="button"
          data-testid="story-plan-add-event"
          disabled={locked}
          onClick={onOpenEditor}
          className="flex min-h-11 cursor-pointer items-center gap-1.5 rounded-md border border-border/60 bg-transparent px-3 py-1 font-ui text-[calc(var(--ui-fs)-3px)] text-t3 transition-colors hover:border-border2 hover:bg-s2 hover:text-t1 disabled:cursor-not-allowed disabled:opacity-40 md:min-h-8"
        >
          <Ic.plus />
          <span>{t("story_plan_add_event")}</span>
        </button>
      </div>
    </>
  );

  const summary = stateLabel !== null ? stateLabel : accentFlash
    ? t("story_cal_flash_promoted", { event: flashTitle })
    : flashing ? t("agent_plan_story_flash_done", { title: flashTitle })
      : current ? current.title : t("agent_plan_story_done");

  // The constant h-11 anchor reserves the collapsed floating pill's clearance;
  // its absolutely positioned curtain and handle never shift the feed on open.
  // Center the mockup's 780px maximum with 8px phone / 24px desktop gutters.
  const dragging = curtainResize?.dragging ?? false;
  return (
    <TooltipProvider>
      <div data-testid="agent-plan-panel" data-state={open ? "expanded" : "collapsed"} ref={rootRef} className="relative mx-auto h-11 w-[calc(100%-16px)] max-w-[780px] md:w-[calc(100%-48px)]">
        <div
          className="absolute inset-x-0 top-0 z-30 flex flex-col items-center"
          style={open ? { clipPath: "inset(0px -48px -48px -48px)" } : undefined}
        >
          {/* Presence animates 0 to the clamped height in both directions; a CSS
              transition on a conditionally mounted full-height div cannot open.
              Dragging and reduced motion bypass the tween, never the bounds.
              `pb-7` reserves the 28px bottom lip inside the curtain so the
              integrated open handle sits flush at the bottom edge with 0px
              protrusion over chat prose and zero overlap with scrolled items. */}
          <AnimatedDisclosure
            open={open}
            expandedHeight={curtainResize?.height ?? 460}
            transition={{ duration: reducedMotion || dragging ? 0 : 0.24, ease: [0.25, 0.1, 0.25, 1] }}
            data-testid="agent-plan-curtain"
            style={{ maxHeight: "var(--story-curtain-available-height, 60vh)" }}
            className={cn(
              "glass-blur-under flex w-full min-w-0 flex-col overflow-hidden rounded-b-2xl border border-t-0 border-border2 bg-glass-bg pb-7 shadow-[var(--shadow-md)]",
              dragging && "border-b-accent/60",
            )}
          >
            {curtainTabs}
            <ScrollArea scrollbarSize="thin" data-testid="agent-plan-curtain-scroll" className="min-h-0 flex-1" contentClassName="flex flex-col gap-1 px-4 py-4 md:px-5 md:py-5">
              {isLoading ? (
                <p className="py-6 text-center font-ui text-[calc(var(--ui-fs)-2px)] text-t3">{t("story_curtain_loading")}</p>
              ) : error !== null ? (
                <EmptyState icon={<Ic.target />} title={t("story_curtain_load_error_title")} sub={t("story_curtain_load_error_hint")} cta={t("story_curtain_retry")} onCta={retry} ctaProminent />
              ) : curtainBody === undefined && empty ? (
                <div className="empty-state">
                  <div className="empty-icon"><Ic.edit /></div>
                  <div className="empty-title">{t("story_plan_empty_title")}</div>
                  <div className="empty-sub">{t("story_plan_empty_hint")}</div>
                  <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                    <button
                      type="button"
                      disabled={locked}
                      onClick={() => { if (!locked) onOpenEditor(); }}
                      className="flex min-h-11 shrink-0 cursor-pointer items-center justify-center rounded-md border border-accent/35 bg-accent-dim px-4 py-2 font-ui text-[calc(var(--ui-fs)-2px)] font-medium text-accent-t transition-colors hover:border-accent/60 hover:bg-accent hover:text-on-accent disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {t("story_plan_empty_create")}
                    </button>
                    {actions}
                  </div>
                </div>
              ) : curtainBody === undefined ? (
                <>
                  {/* Premise is a collapsible disclosure for the user & director;
                      the model in roleplay never sees it. */}
                  {plan.goal !== "" && (
                    <details className="mb-4 border-b border-border pb-3 font-ui text-[calc(var(--ui-fs)-3px)] text-t2">
                      <summary className="cursor-pointer select-none text-t2 transition-colors hover:text-t1">
                        {t("story_plan_premise_toggle")}
                      </summary>
                      <p
                        data-testid="agent-plan-premise"
                        translate="yes"
                        className="mt-2 whitespace-pre-wrap break-words font-ui text-[calc(var(--ui-fs)-2px)] leading-relaxed text-t2"
                      >
                        {plan.goal}
                      </p>
                    </details>
                  )}
                  {curtainTimeline}
                </>
              ) : (
                /* DK-6: the deck/calendar tab body replaces the default body. */
                curtainBody
              )}
            </ScrollArea>
          </AnimatedDisclosure>
          <CustomTooltip content={summary}>
            {/* Single persistent handle across collapsed (Closed B floating pill)
                and expanded (Variant 1 integrated bottom lip) so focus, keyboard
                resize, and pointer drag never detach across state flips.
                No transition utility on the button itself (reduced-motion flash
                tone swaps stay instant); subtle hover/drag transitions live on
                the inner lip elements. Clip glass/flash pseudo-layers via
                overflow-hidden to rounded-full (closed) / rounded-b-2xl (open). */}
            <button
              type="button"
              data-testid="agent-plan-toggle"
              {...curtainResize?.handleProps}
              onClick={() => setOpen(!open)}
              aria-label={open && curtainResize ? `${t("story_curtain_handle_collapse_aria")}. ${t("story_curtain_resize_aria")}: ${curtainResize.height}px` : t(open ? "story_curtain_handle_collapse_aria" : "story_curtain_handle_expand_aria")}
              aria-expanded={open}
              className={cn(
                "group/lip relative flex touch-none items-center justify-center overflow-hidden font-ui text-[calc(var(--ui-fs)-3px)] text-t3",
                open
                  ? "-mt-7 z-10 h-7 w-full cursor-ns-resize rounded-b-2xl border-0 bg-transparent"
                  : "glass-blur-under mt-2 h-[30px] max-md:mt-1.5 max-md:h-8 w-auto max-w-[440px] cursor-pointer gap-2 rounded-full border border-border bg-glass-bg px-3.5 opacity-80 shadow-[var(--shadow-sm)] hover:border-accent/45 hover:bg-s2 hover:text-t1 hover:opacity-100 focus-visible:border-accent/45 focus-visible:text-t1 focus-visible:opacity-100",
                flashing && !accentFlash && (open
                  ? "text-success-text before:pointer-events-none before:absolute before:inset-0 before:rounded-b-2xl before:bg-success-dim"
                  : "opacity-100 text-success-text before:pointer-events-none before:absolute before:inset-0 before:rounded-full before:bg-success-dim"),
                accentFlash && (open
                  ? "text-accent-t before:pointer-events-none before:absolute before:inset-0 before:rounded-b-2xl before:bg-accent-dim"
                  : "opacity-100 text-accent-t before:pointer-events-none before:absolute before:inset-0 before:rounded-full before:bg-accent-dim"),
              )}
            >
              {!open ? (
                <>
                  {stateLabel === null && <NodeGlyph status={flashing ? "completed" : summaryStatus} />}
                  {stateLabel === null && !flashing && !accentFlash && current?.cardSuit !== undefined && (
                    <span data-testid="story-curtain-card-icon" aria-hidden="true" className="shrink-0 text-accent-t [&_svg]:h-3.5 [&_svg]:w-3.5">
                      <Ic.cards />
                    </span>
                  )}
                  <span translate="yes" className="min-w-0 truncate">{summary}</span>
                  {stateLabel === null && <span className="shrink-0 tabular-nums text-t4">· {remaining} {t("agent_plan_remaining")}</span>}
                  <Chevron open={false} />
                </>
              ) : (
                <>
                  <span
                    className={cn(
                      "relative inline-flex h-4 items-center justify-center rounded-full px-2.5 transition-all duration-150",
                      !dragging && "group-hover/lip:bg-t1/[0.06] group-hover/lip:px-4 group-focus-visible/lip:bg-t1/[0.06] group-focus-visible/lip:px-4",
                    )}
                  >
                    <span
                      data-testid="agent-plan-lip-bar"
                      className={cn(
                        "h-[3px] rounded-full transition-all duration-150",
                        dragging
                          ? "w-14 bg-accent opacity-100"
                          : "w-9 bg-border2/80 opacity-75 group-hover/lip:w-4 group-hover/lip:opacity-0 group-focus-visible/lip:w-4 group-focus-visible/lip:opacity-0",
                      )}
                    />
                    <span
                      className={cn(
                        "absolute flex items-center justify-center transition-all duration-150",
                        dragging
                          ? "opacity-0"
                          : "translate-y-0.5 text-t2 opacity-0 group-hover/lip:translate-y-0 group-hover/lip:text-t1 group-hover/lip:opacity-100 group-focus-visible/lip:translate-y-0 group-focus-visible/lip:text-t1 group-focus-visible/lip:opacity-100",
                      )}
                    >
                      <Chevron open={true} />
                    </span>
                  </span>
                  <span
                    aria-hidden="true"
                    data-testid="agent-plan-lip-seam"
                    className={cn(
                      "pointer-events-none absolute inset-x-6 bottom-0 h-[2px] rounded-full bg-accent transition-all duration-150",
                      dragging
                        ? "scale-x-100 opacity-95"
                        : "scale-x-[0.35] opacity-0 group-hover/lip:scale-x-[0.55] group-hover/lip:opacity-40 group-focus-visible/lip:scale-x-[0.55] group-focus-visible/lip:opacity-45",
                    )}
                  />
                </>
              )}
            </button>
          </CustomTooltip>
        </div>
      </div>
    </TooltipProvider>
  );
}
