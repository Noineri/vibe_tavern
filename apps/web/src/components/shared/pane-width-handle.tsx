import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { cn } from "../../lib/cn.js";

interface PaneWidthHandleProps {
  readonly edge: "left" | "right";
  readonly width: number;
  readonly minWidth: number;
  readonly maxWidth: number;
  readonly label: string;
  readonly disabled?: boolean;
  readonly testId?: string;
  readonly outsetHitArea?: boolean;
  readonly onWidthChange: (width: number) => void;
  readonly onReset: () => void;
  readonly onDraggingChange: (dragging: boolean) => void;
}

/** Private divider shared by managed and persisted panes. */
export function PaneWidthHandle({ edge, width, minWidth, maxWidth, label, disabled, testId, outsetHitArea = false, onWidthChange, onReset, onDraggingChange }: PaneWidthHandleProps) {
  const gesture = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const clamp = (value: number) => Math.min(maxWidth, Math.max(minWidth, value));

  function finish(event: PointerEvent<HTMLDivElement>) {
    if (gesture.current?.pointerId !== event.pointerId) return;
    gesture.current = null;
    setDragging(false);
    onDraggingChange(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (disabled) return;
    const direction = edge === "right" ? 1 : -1;
    let next: number;
    switch (event.key) {
      case "ArrowRight": next = width + direction * 10; break;
      case "ArrowLeft": next = width - direction * 10; break;
      case "Home": next = minWidth; break;
      case "End": next = maxWidth; break;
      case "Enter": event.preventDefault(); onReset(); return;
      default: return;
    }
    event.preventDefault();
    onWidthChange(clamp(next));
  }

  return (
    <div
      data-testid={testId}
      role="separator"
      aria-label={label}
      aria-orientation="vertical"
      aria-valuemin={minWidth}
      aria-valuemax={maxWidth}
      aria-valuenow={width}
      aria-disabled={disabled || undefined}
      hidden={disabled}
      tabIndex={disabled ? -1 : 0}
      onPointerDown={(event) => {
        if (disabled || event.button !== 0 || gesture.current) return;
        event.preventDefault();
        gesture.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: width };
        event.currentTarget.setPointerCapture(event.pointerId);
        setDragging(true);
        onDraggingChange(true);
      }}
      onPointerMove={(event) => {
        const start = gesture.current;
        if (!start || start.pointerId !== event.pointerId) return;
        const delta = event.clientX - start.startX;
        onWidthChange(clamp(start.startWidth + (edge === "right" ? delta : -delta)));
      }}
      onPointerUp={finish}
      onPointerCancel={finish}
      onLostPointerCapture={finish}
      onKeyDown={onKeyDown}
      onDoubleClick={() => { if (!disabled) onReset(); }}
      className={cn(
        "absolute top-0 bottom-0 z-10 cursor-col-resize select-none touch-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent",
        outsetHitArea && edge === "right"
          ? cn("-right-3 w-[18px] bg-transparent before:absolute before:inset-y-0 before:left-0 before:w-1.5", dragging ? "before:bg-accent" : "hover:before:bg-accent/60")
          : cn("w-1.5", edge === "left" ? "left-0" : "right-0", dragging ? "bg-accent" : "bg-transparent hover:bg-accent/60"),
      )}
    >
      {dragging && <span className="absolute top-2 left-2 rounded bg-s3 px-1 font-ui text-[calc(var(--ui-fs)-3px)] text-t1">{Math.round(width)}px</span>}
    </div>
  );
}
