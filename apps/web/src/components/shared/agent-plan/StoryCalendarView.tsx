import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as Popover from "@radix-ui/react-popover";
import { toast } from "sonner";
import {
  addStoryDay,
  brandId,
  compareStoryTime,
  findSceneClockField,
  nextStoryDayPart,
  SCENE_CLOCK_MARKER,
  STORY_DAY_PART,
  type ChatId,
  type StoryClock,
  type StoryDayPart,
  withStoryClockFields,
} from "@vibe-tavern/domain";
import type { AgentPlanTask } from "@vibe-tavern/api-contracts";
import { editSceneAction, updateInsightsConfigAction } from "../../../stores/api-actions/chat-actions.js";
import { useAgentPlan } from "../../../hooks/use-agent-plan.js";
import { useStorySceneClock } from "../../../hooks/use-story-scene-clock.js";
import { useIsMobile } from "../../../hooks/use-mobile.js";
import { useSnapshotStore } from "../../../stores/snapshot-store.js";
import { useT } from "../../../i18n/context.js";
import type Resources from "../../../i18n/resources.js";
import { cn } from "../../../lib/cn.js";
import { listHeaderCls } from "../../../lib/field-tokens.js";
import { ActionSheet } from "../ActionSheet.js";
import { getModalPortal } from "../modal-helpers.js";
import { Ic } from "../icons.js";
import { ScrollArea } from "../scroll-area.js";
import { CustomTooltip, TooltipProvider } from "../Tooltip.js";
import { NodeGlyph } from "./AgentPlanPanel.js";
import { PART_LABEL_KEYS } from "./story-event-time.js";

/**
 * StoryCalendarView (DIRECTOR_DECK_CALENDAR_PLAN DK-9 & DK-18) — the
 * story curtain's CALENDAR tab body: clock header, adaptive day schedule
 * (fluid CSS grid on desktop with sticky part labels, measured DOM offset
 * scroll-to-today, and Radix popover assign; vertical day-agenda on phones
 * with today at top, collapsible past days, wide slot rows, and ActionSheet),
 * and clickable undated events below.
 */
export function StoryCalendarView({
  chatId,
  branchId,
  locked,
  onOpenEvent,
}: {
  chatId: string;
  branchId: string;
  /** The streaming lock (DR-12): disables clock writes and task assignments while a sidechat turn streams. */
  locked: boolean;
  /** Opens the plan editor modal focused at the clicked event without closing the curtain. */
  onOpenEvent: (taskId: string) => void;
}) {
  const { t } = useT();
  const isMobile = useIsMobile();
  const { clockOn, clock, target, sceneState, schema } = useStorySceneClock();
  const trackerEnabled = useSnapshotStore((s) => s.activeChat?.insightsConfig.trackerEnabled ?? false);
  const injectLastN = useSnapshotStore((s) => {
    const n = s.activeChat?.insightsConfig.tracker?.injectLastN;
    return typeof n === "number" ? n : 1;
  });
  const { plan, save } = useAgentPlan({ kind: "chatBranch", chatId, branchId });
  const [enabling, setEnabling] = useState(false);
  const [writing, setWriting] = useState(false);
  const writingRef = useRef(false);
  const [sheetCell, setSheetCell] = useState<{ day: number; part: StoryDayPart } | null>(null);
  const [showPastDays, setShowPastDays] = useState(false);

  const partLabel = (part: StoryDayPart | null): string =>
    part === null ? "—" : t(PART_LABEL_KEYS[part]);

  // ── Writes ──────────────────────────────────────────────────────────────────

  const beginWrite = (): boolean => {
    if (locked || writingRef.current) return false;
    writingRef.current = true;
    setWriting(true);
    return true;
  };

  const endWrite = () => {
    writingRef.current = false;
    setWriting(false);
  };

  const writeClock = (next: { day: number; part: StoryDayPart | null }) => {
    if (target === null || sceneState === null) return;
    const dayKey = findSceneClockField(schema, SCENE_CLOCK_MARKER.day)?.key;
    if (dayKey === undefined) return;
    if (!beginWrite()) return;
    const partKey = findSceneClockField(schema, SCENE_CLOCK_MARKER.part)?.key;
    const nextSceneState: Record<string, unknown> = { ...sceneState, [dayKey]: next.day };
    if (partKey !== undefined && next.part !== null) nextSceneState[partKey] = next.part;
    void editSceneAction(brandId<ChatId>(chatId), {
      branchId,
      messageId: target.messageId,
      variantId: target.variantId,
    }, nextSceneState)
      .catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : t("story_cal_write_error"));
      })
      .finally(endWrite);
  };

  const enableTime = () => {
    if (enabling) return;
    setEnabling(true);
    void updateInsightsConfigAction(brandId<ChatId>(chatId), {
      insightsConfig: {
        tracker: { schema: withStoryClockFields(schema) },
        ...(trackerEnabled ? {} : { trackerEnabled: true }),
      },
    })
      .catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : t("insights_save_failed"));
      })
      .finally(() => setEnabling(false));
  };

  const assignTask = (taskId: string, cell: { day: number; part: StoryDayPart }) => {
    if (!beginWrite()) return;
    void save({
      ...plan,
      tasks: plan.tasks.map((task) => (
        task.id === taskId ? { ...task, at: { day: cell.day, part: cell.part } } : task
      )),
    })
      .catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : t("story_cal_write_error"));
      })
      .finally(endWrite);
  };

  const unassignTask = (taskId: string) => {
    if (!beginWrite()) return;
    void save({
      ...plan,
      tasks: plan.tasks.map((task) => {
        if (task.id !== taskId) return task;
        const { at: _removed, ...rest } = task;
        return rest;
      }),
    })
      .catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : t("story_cal_write_error"));
      })
      .finally(endWrite);
  };

  // ── Derived (grid & agenda data) ────────────────────────────────────────────

  const today = clock?.day ?? 0;
  const lastDatedDay = useMemo(
    () => plan.tasks.reduce((max, task) => Math.max(max, task.at?.day ?? 0), 0),
    [plan.tasks],
  );
  const lastDay = Math.max(today, lastDatedDay) + 1;
  const days = useMemo(() => Array.from({ length: lastDay }, (_, index) => index + 1), [lastDay]);
  const eventsByCell = useMemo(() => {
    const map = new Map<string, AgentPlanTask[]>();
    for (const task of plan.tasks) {
      if (task.at === undefined) continue;
      const row = task.at.part ?? STORY_DAY_PART.morning;
      const key = `${task.at.day}:${row}`;
      const list = map.get(key);
      if (list) list.push(task);
      else map.set(key, [task]);
    }
    return map;
  }, [plan.tasks]);
  const undatedPending = useMemo(
    () => plan.tasks.filter((task) => task.at === undefined && task.status === "pending"),
    [plan.tasks],
  );

  const pastDays = useMemo(
    () => (today > 1 ? days.filter((day) => day < today) : []),
    [days, today],
  );
  const fromTodayDays = useMemo(
    () => (today > 1 ? days.filter((day) => day >= today) : days),
    [days, today],
  );
  const pastEventsCount = useMemo(() => {
    if (today <= 1) return 0;
    return plan.tasks.filter((task) => task.at !== undefined && task.at.day < today).length;
  }, [plan.tasks, today]);

  // ── Measured DOM offset scroll-to-today on desktop mount ────────────────────
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const cornerRef = useRef<HTMLDivElement | null>(null);
  const scrolledRef = useRef(false);
  useEffect(() => {
    if (isMobile) {
      scrolledRef.current = false;
      return;
    }
    if (!clockOn || scrolledRef.current) return;
    const viewport = viewportRef.current;
    const grid = gridRef.current;
    if (viewport === null || grid === null) return;
    const todayDay = clock?.day ?? 1;
    const todayHeader = grid.querySelector<HTMLElement>(`[data-testid="story-cal-day-header-${todayDay}"]`);
    if (todayHeader === null) return;
    scrolledRef.current = true;
    const labelLaneWidth = cornerRef.current?.offsetWidth ?? 0;
    const todayOffset = todayHeader.offsetLeft;
    if (todayOffset > labelLaneWidth) {
      viewport.scrollLeft = Math.max(0, todayOffset - labelLaneWidth - 8);
    }
  }, [isMobile, clockOn, clock, days.length]);

  // ── Off state (§8) ──────────────────────────────────────────────────────────
  if (!clockOn) {
    return (
      <div data-testid="story-cal-off" className="flex flex-col items-center px-5 pb-3.5 pt-2.5 text-center">
        <span className="flex shrink-0 justify-center text-accent [&_svg]:h-6 [&_svg]:w-6"><Ic.calendarEvent /></span>
        <div className="mt-2 shrink-0 text-[calc(var(--ui-fs)+1px)] text-t1">{t("story_cal_off_title")}</div>
        <p className="mb-3 mt-1 shrink-0 text-[calc(var(--ui-fs)-1px)] leading-normal text-t3">{t("story_cal_off_hint")}</p>
        <button
          type="button"
          data-testid="story-cal-enable"
          disabled={enabling}
          onClick={enableTime}
          className="flex h-8 shrink-0 cursor-pointer items-center justify-center rounded-md bg-accent px-[18px] font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-on-accent transition-[filter] duration-100 hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t("story_cal_enable")}
        </button>
        {!trackerEnabled && (
          <p data-testid="story-cal-enable-tracker-hint" className="mt-2 shrink-0 text-[calc(var(--ui-fs)-4px)] leading-relaxed text-t4">
            {t("story_cal_enable_tracker_hint")}
          </p>
        )}
      </div>
    );
  }

  const writeDisabled = locked || writing;

  const cellState = (day: number, part: StoryDayPart): "past" | "now" | "open" => {
    if (clock === null) return "open";
    const order = compareStoryTime({ day, part }, clock);
    if (order < 0) return "past";
    if (order === 0) return "now";
    return "open";
  };

  const agendaDays = showPastDays ? [...pastDays, ...fromTodayDays] : fromTodayDays;
  const pastRange = pastDays.length <= 1 ? "1" : `1–${pastDays[pastDays.length - 1]}`;

  return (
    <TooltipProvider>
    <div className="flex min-w-0 flex-col">
      {/* Clock header */}
      <div data-testid="story-cal-header" className="flex flex-wrap items-center gap-x-2 gap-y-1 pb-2">
        {clock?.label !== null && clock?.label !== undefined && clock.label !== "" && (
          <span className="font-body text-[calc(var(--ui-fs)+1px)] text-t1">{clock.label}</span>
        )}
        <span className="flex items-center gap-1.5 whitespace-nowrap font-ui text-[calc(var(--ui-fs)-2px)] text-t2">
          <span className="shrink-0 text-accent"><Ic.clock /></span>
          {clock !== null
            ? t("story_cal_day_line", { day: clock.day, part: partLabel(clock.part) })
            : t("story_cal_day_line_unset")}
        </span>
        {clock === null && (
          <span data-testid="story-cal-no-record-hint" className="text-[calc(var(--ui-fs)-3px)] text-t3">
            {t("story_cal_no_record_hint")}
          </span>
        )}
        <div className="ml-auto flex flex-wrap gap-2 max-md:w-full max-md:flex-1">
          <button
            type="button"
            data-testid="story-cal-next-part"
            disabled={target === null || writeDisabled}
            onClick={() => {
              if (clock !== null) writeClock(nextStoryDayPart(clock));
            }}
            className={cellButtonCls}
          >
            {t("story_cal_next_part")}
          </button>
          <button
            type="button"
            data-testid="story-cal-add-day"
            disabled={target === null || writeDisabled}
            onClick={() => {
              if (clock !== null) writeClock(addStoryDay(clock));
            }}
            className={cellButtonCls}
          >
            {t("story_cal_add_day")}
          </button>
        </div>
      </div>

      {/* Scene injection off notice */}
      {injectLastN === 0 && (
        <div data-testid="story-cal-inject-off" className="flex items-center gap-1.5 pb-2 font-ui text-[calc(var(--ui-fs)-3px)] text-t3">
          <span className="shrink-0"><Ic.eyeOff /></span>
          <span>{t("story_cal_inject_off")}</span>
        </div>
      )}

      {isMobile ? (
        <div data-testid="story-cal-agenda" className="flex flex-col gap-2.5">
          {pastDays.length > 0 && (
            <button
              type="button"
              data-testid="story-cal-past-toggle"
              aria-expanded={showPastDays}
              onClick={() => setShowPastDays((prev) => !prev)}
              className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border border-border2 bg-s2 px-3 py-2 text-left font-ui text-[calc(var(--ui-fs)-3px)] text-t2 transition-colors hover:border-accent-t hover:text-t1"
            >
              <span>
                {showPastDays
                  ? t("story_cal_past_days_hide", { range: pastRange })
                  : t("story_cal_past_days_show", {
                      range: pastRange,
                      summary: t("story_cal_past_events", { count: pastEventsCount }),
                    })}
              </span>
              <span className="shrink-0 text-t3">
                {Ic.caret(showPastDays ? "u" : "d")}
              </span>
            </button>
          )}
          {agendaDays.map((day) => {
            const isToday = clock !== null && day === clock.day;
            const isPastDay = clock !== null && day < clock.day;
            const dayStatus = isToday
              ? clock?.part !== null && clock?.part !== undefined
                ? t("story_cal_now_status", { part: partLabel(clock.part) })
                : ""
              : isPastDay
                ? t("story_cal_past_status")
                : t("story_cal_upcoming_status");
            return (
              <section
                key={day}
                data-testid={`story-cal-agenda-day-${day}`}
                className="overflow-hidden rounded-[10px] border border-border2 bg-bg"
              >
                <header
                  data-testid={`story-cal-day-header-${day}`}
                  className={cn(
                    "flex items-center gap-2 border-b border-border bg-s2 px-3 py-2 font-ui text-[calc(var(--ui-fs)-3px)] font-semibold",
                    isToday ? "bg-accent-dim/40 text-accent" : "text-t1",
                  )}
                >
                  <span>
                    {isToday
                      ? t("story_cal_day_today", { day })
                      : t("story_cal_day_column", { day })}
                  </span>
                  {dayStatus !== "" && (
                    <span className="ml-auto font-normal text-[calc(var(--ui-fs)-4px)] text-t2">
                      {dayStatus}
                    </span>
                  )}
                </header>
                {PART_ROWS.map(({ part, Glyph, slotLabelKey }) => {
                  const state = cellState(day, part);
                  const chips = eventsByCell.get(`${day}:${part}`) ?? [];
                  return (
                    <div
                      key={part}
                      data-testid={`story-cal-cell-${day}-${part}`}
                      data-cell-state={state}
                      className={cn(
                        "grid grid-cols-[minmax(94px,auto)_minmax(0,1fr)] items-stretch border-b border-border last:border-b-0",
                        state === "now" && "bg-accent-dim shadow-[inset_3px_0_0_var(--accent)]",
                      )}
                    >
                      <div
                        className={cn(
                          "flex items-center gap-1.5 whitespace-nowrap border-r border-border bg-surface px-2.5 py-2.5 font-ui text-[calc(var(--ui-fs)-3px)] [&_svg]:h-[15px] [&_svg]:w-[15px] [&_svg]:shrink-0",
                          state === "now" ? "font-medium text-accent" : "text-t2",
                        )}
                      >
                        <Glyph />
                        <span>{t(slotLabelKey)}</span>
                      </div>
                      <div
                        className={cn(
                          "flex min-w-0 flex-col justify-center gap-1.5 px-2.5 py-2",
                          state === "past" && "bg-s2/40 text-t3",
                        )}
                      >
                        {chips.map((task) => (
                          <CalendarChip
                            key={task.id}
                            task={task}
                            disabled={writeDisabled}
                            onOpenEvent={onOpenEvent}
                            onUnassign={unassignTask}
                          />
                        ))}
                        {chips.length === 0 && state !== "past" && undatedPending.length > 0 && (
                          <button
                            type="button"
                            data-testid={`story-cal-plus-${day}-${part}`}
                            data-day={day}
                            data-part={part}
                            aria-label={t("story_cal_assign_title", { day, part: partLabel(part) })}
                            disabled={writeDisabled}
                            onClick={() => setSheetCell({ day, part })}
                            className="flex min-h-9 w-full cursor-pointer items-center justify-center gap-1.5 rounded-md border border-dashed border-border2 px-2.5 py-1.5 font-ui text-[calc(var(--ui-fs)-3px)] text-t2 transition-colors hover:border-accent-t hover:bg-accent-dim hover:text-accent disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <Ic.plus />
                            <span>{t("story_cal_assign_button")}</span>
                          </button>
                        )}
                        {chips.length === 0 && state === "past" && (
                          <span className="px-0.5 py-1 font-ui text-[calc(var(--ui-fs)-3px)] text-t3">—</span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </section>
            );
          })}
        </div>
      ) : (
        <ScrollArea
          orientation="horizontal"
          scrollbarSize="thin"
          data-testid="story-cal-scroll"
          className="w-full overflow-hidden rounded-lg border border-border2"
          contentClassName="min-w-full"
          viewportProps={{ ref: viewportRef }}
        >
          <div
            ref={gridRef}
            data-testid="story-cal-grid"
            className="relative grid bg-bg"
            style={{ gridTemplateColumns: `minmax(88px, auto) repeat(${days.length}, minmax(128px, 1fr))` }}
          >
            <div ref={cornerRef} className="sticky left-0 z-[2] border-b border-r border-border2 bg-s2" />
            {days.map((day) => {
              const isToday = clock !== null && day === clock.day;
              return (
                <div
                  key={`h${day}`}
                  data-testid={`story-cal-day-header-${day}`}
                  className={cn(
                    "flex items-center justify-center border-b border-r border-border2 bg-s2 px-2 py-1.5 text-center font-ui text-[calc(var(--ui-fs)-4px)] font-medium last:border-r-0",
                    isToday ? "bg-accent-dim/50 text-accent" : "text-t3",
                  )}
                >
                  {isToday ? t("story_cal_day_today", { day }) : t("story_cal_day_column", { day })}
                </div>
              );
            })}
            {PART_ROWS.map(({ part, Glyph, slotLabelKey }) => (
              <DesktopCellRow
                key={part}
                part={part}
                glyph={<span className="shrink-0 [&_svg]:h-3.5 [&_svg]:w-3.5"><Glyph /></span>}
                label={t(slotLabelKey)}
                days={days}
                cellState={cellState}
                eventsByCell={eventsByCell}
                undated={undatedPending}
                disabled={writeDisabled}
                onOpenEvent={onOpenEvent}
                onPick={assignTask}
                onUnassign={unassignTask}
                partLabel={partLabel}
              />
            ))}
          </div>
        </ScrollArea>
      )}

      {/* Mobile assign sheet */}
      <ActionSheet
        open={sheetCell !== null && isMobile && !writeDisabled}
        onClose={() => setSheetCell(null)}
        title={sheetCell !== null
          ? t("story_cal_assign_title", { day: sheetCell.day, part: partLabel(sheetCell.part) })
          : ""}
        items={sheetCell === null ? [] : undatedPending.map((task) => ({
          icon: <NodeGlyph status={task.status} />,
          label: task.title,
          disabled: writeDisabled,
          action: () => {
            if (sheetCell !== null) assignTask(task.id, sheetCell);
          },
        }))}
      />

      {/* Undated events below, clickable into the plan editor without closing the curtain */}
      <div className="mt-3">
        <div data-testid="story-cal-undated-title" className={cn(listHeaderCls, "mb-1")}>
          {t("story_cal_undated_title")}
        </div>
        <ol data-testid="story-cal-undated-list" className="flex flex-col gap-0.5">
          {plan.tasks.filter((task) => task.at === undefined).map((task) => (
            <li key={task.id}>
              <button
                type="button"
                data-testid="story-cal-undated-item"
                data-undated-task-id={task.id}
                onClick={() => onOpenEvent(task.id)}
                className="flex w-full cursor-pointer items-center gap-1.5 rounded px-1 py-1 text-left transition-colors hover:bg-s2/70"
              >
                <NodeGlyph status={task.status} />
                <span
                  className={cn(
                    "min-w-0 flex-1 break-words font-ui text-[calc(var(--ui-fs)-3px)]",
                    task.status === "completed" && "text-success-text line-through",
                    task.status === "abandoned" && "text-t4 line-through",
                    task.status === "active" && "text-t2",
                    task.status === "pending" && "text-t3",
                  )}
                >
                  {task.title}
                </span>
              </button>
            </li>
          ))}
        </ol>
      </div>
    </div>
    </TooltipProvider>
  );
}

// ─── Internals ─────────────────────────────────────────────────────────────────

const PART_ROWS: Array<{
  part: StoryDayPart;
  Glyph: () => ReactNode;
  slotLabelKey: keyof Resources["en"];
}> = [
  { part: STORY_DAY_PART.morning, Glyph: Ic.sunrise, slotLabelKey: "story_cal_part_morning_label" },
  { part: STORY_DAY_PART.day, Glyph: Ic.sun, slotLabelKey: "story_cal_part_day_label" },
  { part: STORY_DAY_PART.evening, Glyph: Ic.sunset, slotLabelKey: "story_cal_part_evening_label" },
  { part: STORY_DAY_PART.night, Glyph: Ic.moon, slotLabelKey: "story_cal_part_night_label" },
];

function CalendarChip({
  task,
  disabled,
  onOpenEvent,
  onUnassign,
}: {
  task: AgentPlanTask;
  disabled: boolean;
  onOpenEvent: (taskId: string) => void;
  onUnassign: (taskId: string) => void;
}) {
  const { t } = useT();
  return (
    <div
      className={cn(
        "flex w-full items-start gap-0.5 rounded-[5px] border border-border2 bg-s2 p-0.5 transition-colors hover:bg-s3",
        task.status === "active" && "border-accent",
        task.status === "completed" && "border-success-text/30 opacity-75",
        task.status === "abandoned" && "opacity-75",
      )}
    >
      <button
        type="button"
        data-testid="story-cal-chip"
        data-task-id={task.id}
        onClick={() => onOpenEvent(task.id)}
        className={cn(
          "min-w-0 flex-1 cursor-pointer whitespace-normal break-words rounded-[4px] px-1 py-0.5 text-left font-ui text-[calc(var(--ui-fs)-3px)] leading-snug text-t2 transition-colors hover:text-t1",
          task.status === "active" && "text-accent-t",
          task.status === "completed" && "text-success-text line-through",
          task.status === "abandoned" && "text-t4 line-through",
        )}
      >
        {task.title}
      </button>
      <CustomTooltip content={t("story_cal_unassign")}>
        <button
          type="button"
          data-testid="story-cal-unassign"
          data-task-id={task.id}
          disabled={disabled}
          aria-label={t("story_cal_unassign_aria", { title: task.title })}
          onClick={() => onUnassign(task.id)}
          className="flex h-6 w-6 max-md:h-8 max-md:w-8 shrink-0 cursor-pointer items-center justify-center rounded text-t3 transition-colors hover:bg-s2 hover:text-danger disabled:cursor-not-allowed disabled:opacity-40 [&_svg]:h-3 [&_svg]:w-3 max-md:[&_svg]:h-3.5 max-md:[&_svg]:w-3.5"
        >
          <Ic.close />
        </button>
      </CustomTooltip>
    </div>
  );
}

function DesktopCellRow({
  part,
  glyph,
  label,
  days,
  cellState,
  eventsByCell,
  undated,
  disabled,
  onOpenEvent,
  onPick,
  onUnassign,
  partLabel,
}: {
  part: StoryDayPart;
  glyph: ReactNode;
  label: string;
  days: number[];
  cellState: (day: number, part: StoryDayPart) => "past" | "now" | "open";
  eventsByCell: Map<string, AgentPlanTask[]>;
  undated: AgentPlanTask[];
  disabled: boolean;
  onOpenEvent: (taskId: string) => void;
  onPick: (taskId: string, cell: { day: number; part: StoryDayPart }) => void;
  onUnassign: (taskId: string) => void;
  partLabel: (part: StoryDayPart | null) => string;
}) {
  return (
    <>
      <div className="sticky left-0 z-[1] flex items-center gap-1.5 whitespace-nowrap border-b border-r border-border2 bg-surface px-2.5 py-2 font-ui text-[calc(var(--ui-fs)-4px)] text-t3">
        {glyph}
        <span>{label}</span>
      </div>
      {days.map((day) => {
        const state = cellState(day, part);
        const chips = eventsByCell.get(`${day}:${part}`) ?? [];
        return (
          <div
            key={`${day}:${part}`}
            data-testid={`story-cal-cell-${day}-${part}`}
            data-cell-state={state}
            className={cn(
              "relative flex min-h-[48px] flex-col gap-1 border-b border-r border-border2 p-1.5 last:border-r-0",
              state === "past" && "bg-s2/40 text-t3 opacity-80",
              state === "now" && "bg-accent-dim ring-2 ring-inset ring-accent",
            )}
          >
            {chips.map((task) => (
              <CalendarChip
                key={task.id}
                task={task}
                disabled={disabled}
                onOpenEvent={onOpenEvent}
                onUnassign={onUnassign}
              />
            ))}
            {state !== "past" && chips.length === 0 && undated.length > 0 && (
              <CellPlus
                day={day}
                part={part}
                label={partLabel(part)}
                undated={undated}
                disabled={disabled}
                onPick={onPick}
              />
            )}
          </div>
        );
      })}
    </>
  );
}

function CellPlus({
  day,
  part,
  label,
  undated,
  disabled,
  onPick,
}: {
  day: number;
  part: StoryDayPart;
  label: string;
  undated: AgentPlanTask[];
  disabled: boolean;
  onPick: (taskId: string, cell: { day: number; part: StoryDayPart }) => void;
}) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const caption = t("story_cal_assign_title", { day, part: label });
  return (
    <Popover.Root open={open && !disabled} onOpenChange={(next) => { if (!disabled) setOpen(next); }}>
      <Popover.Trigger asChild>
        <button
          type="button"
          data-testid={`story-cal-plus-${day}-${part}`}
          data-day={day}
          data-part={part}
          aria-label={caption}
          disabled={disabled}
          className="flex min-h-[36px] flex-1 cursor-pointer items-center justify-center rounded-[5px] text-t4 opacity-0 transition-opacity hover:bg-s2 hover:text-accent-t hover:opacity-100 focus-visible:opacity-100 disabled:pointer-events-none disabled:opacity-30"
        >
          <Ic.plus />
        </button>
      </Popover.Trigger>
      <Popover.Portal container={getModalPortal() ?? document.body}>
        <Popover.Content
          side="bottom"
          align="start"
          sideOffset={4}
          data-testid="story-cal-assign-list"
          className="glass-blur z-[220] w-[230px] rounded-lg border border-border2 bg-glass-bg p-1 shadow-[0_12px_28px_rgba(0,0,0,0.45)] outline-none"
        >
          <div className="px-2 py-1.5 font-ui text-[calc(var(--ui-fs)-4px)] text-t4">{caption}</div>
          {undated.map((task) => (
            <button
              key={task.id}
              type="button"
              data-testid="story-cal-assign-option"
              data-task-id={task.id}
              disabled={disabled}
              onClick={() => {
                setOpen(false);
                onPick(task.id, { day, part });
              }}
              className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left font-ui text-[calc(var(--ui-fs)-3px)] text-t2 transition-colors hover:bg-s2 hover:text-t1 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <NodeGlyph status={task.status} />
              <span className="min-w-0">{task.title}</span>
            </button>
          ))}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** fork #1 of StoryDeckView.tsx (deckButtonCls) — the curtain body's compact
 *  button at the §8 phone height (34 px, flex-1 half-row); the deck's twin
 *  carries the forks count. */
const cellButtonCls = cn(
  "flex h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-md border border-border bg-s3 px-2.5",
  "font-ui text-[calc(var(--ui-fs)-3px)] text-t2 transition-all hover:bg-s2 hover:text-t1",
  "disabled:cursor-not-allowed disabled:opacity-40",
  "max-md:h-[34px] max-md:min-w-0 max-md:flex-1 max-md:justify-center",
);
