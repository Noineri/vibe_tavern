import { createContext, useContext, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  DndContext,
  DragOverlay,
  pointerWithin,
  useDraggable,
  useDroppable,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import type { AgentPlanTask } from "@vibe-tavern/api-contracts";
import type { StoryDayPart } from "@vibe-tavern/domain";
import { useDndSensors } from "../../../hooks/use-dnd-sensors.js";
import { useT } from "../../../i18n/context.js";
import { cn } from "../../../lib/cn.js";
import { listHeaderCls } from "../../../lib/field-tokens.js";
import { Ic } from "../icons.js";
import { CustomTooltip } from "../Tooltip.js";
import { NodeGlyph } from "./AgentPlanPanel.js";

/**
 * Companion `@dnd-kit/core` cross-slot drag primitives for `StoryCalendarView`.
 * Supports dragging scheduled chips across open `(day, part)` cells, dragging
 * unfinished undated items straight into an open cell, and dropping a scheduled
 * chip back onto the undated zone (in addition to its 1-click `×` button).
 *
 * Desktop binds the shared `MouseSensor` (`distance: 2`) on the chip/row body so
 * clicks keep opening the event editor cleanly; phones bind `TouchSensor` strictly
 * onto a dedicated `touch-none` handle so vertical agenda scrolling never starts
 * an accidental drag.
 */

type CalendarDragPayload =
  | { kind: "dated"; task: AgentPlanTask }
  | { kind: "undated"; task: AgentPlanTask };

type CalendarDropPayload =
  | { kind: "slot"; day: number; part: StoryDayPart }
  | { kind: "undated" };

const CalendarActiveDragContext = createContext<CalendarDragPayload | null>(null);

export function StoryCalendarDndContext({
  disabled,
  tasks,
  onAssign,
  onUnassign,
  children,
}: {
  disabled: boolean;
  tasks: readonly AgentPlanTask[];
  onAssign: (taskId: string, cell: { day: number; part: StoryDayPart }) => void;
  onUnassign: (taskId: string) => void;
  children: ReactNode;
}) {
  const sensors = useDndSensors();
  const [activeDrag, setActiveDrag] = useState<CalendarDragPayload | null>(null);

  const activeTask = activeDrag !== null
    ? tasks.find((task) => task.id === activeDrag.task.id) ?? activeDrag.task
    : null;

  const handleDragStart = (event: DragStartEvent) => {
    if (disabled) return;
    const data = event.active.data.current as CalendarDragPayload | undefined;
    if (data !== undefined) setActiveDrag(data);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    setActiveDrag(null);
    if (disabled) return;
    const drag = event.active.data.current as CalendarDragPayload | undefined;
    const drop = event.over?.data.current as CalendarDropPayload | undefined;
    if (drag === undefined || drop === undefined) return;

    if (drop.kind === "slot") {
      if (drag.task.at?.day === drop.day && drag.task.at?.part === drop.part) return;
      onAssign(drag.task.id, { day: drop.day, part: drop.part });
      return;
    }

    if (drop.kind === "undated" && drag.kind === "dated") {
      onUnassign(drag.task.id);
    }
  };

  const overlay = (
    <DragOverlay dropAnimation={null} zIndex={700}>
      {activeTask !== null ? (
        <div
          data-testid="story-cal-drag-overlay"
          className="pointer-events-none flex max-w-[220px] items-center gap-1.5 rounded-[5px] border border-accent bg-s2 px-2 py-1 font-ui text-[calc(var(--ui-fs)-3px)] font-medium text-t1 shadow-[var(--shadow-md)]"
        >
          <span className="shrink-0 text-accent [&_svg]:h-3 [&_svg]:w-3"><Ic.grip /></span>
          <span className="min-w-0 break-words">{activeTask.title}</span>
        </div>
      ) : null}
    </DragOverlay>
  );

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={pointerWithin}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragCancel={() => setActiveDrag(null)}
    >
      <CalendarActiveDragContext.Provider value={activeDrag}>
        {children}
      </CalendarActiveDragContext.Provider>
      {typeof document === "undefined" ? overlay : createPortal(overlay, document.body)}
    </DndContext>
  );
}

export function DroppableCalendarSlot({
  day,
  part,
  state,
  disabled,
  testId,
  className,
  children,
}: {
  day: number;
  part: StoryDayPart;
  state: "past" | "now" | "open";
  disabled: boolean;
  testId?: string;
  className?: string;
  children: ReactNode;
}) {
  const activeDrag = useContext(CalendarActiveDragContext);
  const dropData: CalendarDropPayload = { kind: "slot", day, part };
  const dropDisabled = disabled || state === "past";
  const { setNodeRef, isOver } = useDroppable({
    id: `cal-slot:${day}:${part}`,
    disabled: dropDisabled,
    data: dropData,
  });

  const isSameSourceSlot =
    activeDrag?.kind === "dated" &&
    activeDrag.task.at?.day === day &&
    activeDrag.task.at?.part === part;
  const highlight = isOver && !dropDisabled && activeDrag !== null && !isSameSourceSlot;

  return (
    <div
      ref={setNodeRef}
      data-testid={testId}
      data-cell-state={state}
      data-drop-over={highlight ? "true" : undefined}
      className={cn(
        className,
        highlight && "bg-accent-dim/75 ring-2 ring-inset ring-accent",
      )}
    >
      {children}
    </div>
  );
}

export function DraggableCalendarChip({
  task,
  disabled,
  isMobile,
  onOpenEvent,
  onUnassign,
}: {
  task: AgentPlanTask;
  disabled: boolean;
  isMobile: boolean;
  onOpenEvent: (taskId: string) => void;
  onUnassign: (taskId: string) => void;
}) {
  const { t } = useT();
  const dragData: CalendarDragPayload = { kind: "dated", task };
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, isDragging } = useDraggable({
    id: `cal-chip:${task.id}`,
    disabled,
    data: dragData,
  });

  const dragAria = t("story_cal_drag_aria", { title: task.title });
  const activatorProps = !disabled ? { ...attributes, ...listeners } : {};

  return (
    <div
      ref={setNodeRef}
      className={cn(
        "flex w-full items-start gap-0.5 rounded-[5px] border border-border2 bg-s2 p-0.5 transition-colors hover:bg-s3",
        task.status === "active" && "border-accent",
        task.status === "completed" && "border-success-text/30 opacity-75",
        task.status === "abandoned" && "opacity-75",
        isDragging && "opacity-40",
      )}
    >
      {isMobile && !disabled && (
        <CustomTooltip content={dragAria}>
          <button
            type="button"
            ref={setActivatorNodeRef}
            data-testid="story-cal-drag-handle"
            aria-label={dragAria}
            {...activatorProps}
            className="flex h-8 w-7 shrink-0 touch-none cursor-grab items-center justify-center rounded text-t3 hover:text-t1 [&_svg]:h-3.5 [&_svg]:w-3.5"
          >
            <Ic.grip />
          </button>
        </CustomTooltip>
      )}
      <button
        type="button"
        ref={isMobile ? undefined : setActivatorNodeRef}
        data-testid="story-cal-chip"
        data-task-id={task.id}
        onClick={() => onOpenEvent(task.id)}
        {...(isMobile ? {} : activatorProps)}
        className={cn(
          "flex min-w-0 flex-1 items-start gap-1 whitespace-normal break-words rounded-[4px] px-1 py-0.5 text-left font-ui text-[calc(var(--ui-fs)-3px)] leading-snug text-t2 transition-colors hover:text-t1",
          !disabled && !isMobile ? "cursor-grab active:cursor-grabbing" : "cursor-pointer",
          task.status === "active" && "text-accent-t",
          task.status === "completed" && "text-success-text line-through",
          task.status === "abandoned" && "text-t4 line-through",
        )}
      >
        {!isMobile && !disabled && (
          <span aria-hidden="true" className="mt-0.5 shrink-0 text-t4 [&_svg]:h-3 [&_svg]:w-3">
            <Ic.grip />
          </span>
        )}
        {task.cardSuit !== undefined && (
          <span data-testid="story-cal-card-icon" aria-hidden="true" className="mt-0.5 shrink-0 text-accent-t [&_svg]:h-3 [&_svg]:w-3">
            <Ic.cards />
          </span>
        )}
        <span className="min-w-0 flex-1">{task.title}</span>
      </button>
      <CustomTooltip content={t("story_cal_unassign")}>
        <button
          type="button"
          data-testid="story-cal-unassign"
          data-task-id={task.id}
          disabled={disabled}
          aria-label={t("story_cal_unassign_aria", { title: task.title })}
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={() => onUnassign(task.id)}
          className="flex h-6 w-6 max-md:h-8 max-md:w-8 shrink-0 cursor-pointer items-center justify-center rounded text-t3 transition-colors hover:bg-s2 hover:text-danger disabled:cursor-not-allowed disabled:opacity-40 [&_svg]:h-3 [&_svg]:w-3 max-md:[&_svg]:h-3.5 max-md:[&_svg]:w-3.5"
        >
          <Ic.close />
        </button>
      </CustomTooltip>
    </div>
  );
}

export function DraggableUndatedItem({
  task,
  disabled,
  isMobile,
  onOpenEvent,
}: {
  task: AgentPlanTask;
  disabled: boolean;
  isMobile: boolean;
  onOpenEvent: (taskId: string) => void;
}) {
  const { t } = useT();
  const canDrag = !disabled && (task.status === "pending" || task.status === "active");
  const dragData: CalendarDragPayload = { kind: "undated", task };
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, isDragging } = useDraggable({
    id: `cal-undated:${task.id}`,
    disabled: !canDrag,
    data: dragData,
  });

  const dragAria = t("story_cal_drag_aria", { title: task.title });
  const activatorProps = canDrag ? { ...attributes, ...listeners } : {};

  return (
    <li ref={setNodeRef} className={cn("flex items-center gap-1", isDragging && "opacity-40")}>
      {isMobile && canDrag && (
        <CustomTooltip content={dragAria}>
          <button
            type="button"
            ref={setActivatorNodeRef}
            data-testid="story-cal-drag-handle"
            aria-label={dragAria}
            {...activatorProps}
            className="flex h-8 w-7 shrink-0 touch-none cursor-grab items-center justify-center rounded text-t3 hover:text-t1 [&_svg]:h-3.5 [&_svg]:w-3.5"
          >
            <Ic.grip />
          </button>
        </CustomTooltip>
      )}
      <button
        type="button"
        ref={isMobile ? undefined : setActivatorNodeRef}
        data-testid="story-cal-undated-item"
        data-undated-task-id={task.id}
        onClick={() => onOpenEvent(task.id)}
        {...(isMobile ? {} : activatorProps)}
        className={cn(
          "flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-1 text-left transition-colors hover:bg-s2/70",
          canDrag && !isMobile ? "cursor-grab active:cursor-grabbing" : "cursor-pointer",
        )}
      >
        {!isMobile && canDrag && (
          <span aria-hidden="true" className="shrink-0 text-t4 [&_svg]:h-3 [&_svg]:w-3">
            <Ic.grip />
          </span>
        )}
        <NodeGlyph status={task.status} />
        {task.cardSuit !== undefined && (
          <span data-testid="story-cal-card-icon" aria-hidden="true" className="shrink-0 text-accent-t [&_svg]:h-3 [&_svg]:w-3">
            <Ic.cards />
          </span>
        )}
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
  );
}

export function DroppableUndatedSection({
  disabled,
  children,
}: {
  disabled: boolean;
  children: ReactNode;
}) {
  const { t } = useT();
  const activeDrag = useContext(CalendarActiveDragContext);
  const acceptsDrop = !disabled && activeDrag?.kind === "dated";
  const dropData: CalendarDropPayload = { kind: "undated" };
  const { setNodeRef, isOver } = useDroppable({
    id: "cal-undated",
    disabled: !acceptsDrop,
    data: dropData,
  });

  const highlight = acceptsDrop && isOver;

  return (
    <div
      ref={setNodeRef}
      data-testid="story-cal-undated-zone"
      data-drop-over={highlight ? "true" : undefined}
      className={cn(
        "mt-3 rounded-lg border border-transparent transition-colors",
        acceptsDrop && "border-dashed border-border2 bg-s2/30 p-2",
        highlight && "border-accent bg-accent-dim/50",
      )}
    >
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <div data-testid="story-cal-undated-title" className={cn(listHeaderCls, "!mb-0")}>
          {t("story_cal_undated_title")}
        </div>
        {acceptsDrop && (
          <span className="font-ui text-[calc(var(--ui-fs)-4px)] text-accent-t">
            {t("story_cal_drop_undated_hint")}
          </span>
        )}
      </div>
      {children}
    </div>
  );
}
