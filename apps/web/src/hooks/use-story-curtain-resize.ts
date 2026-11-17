import { useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { usePersistedNumber } from "./use-persisted-boolean.js";

export const STORY_CURTAIN_DEFAULT_HEIGHT = 460;
export const STORY_CURTAIN_MIN_HEIGHT = 220;
const STORAGE_KEY = "vt.story-curtain.height";
const DRAG_THRESHOLD = 6;
const KEY_STEP = 32;

/** Controller only: the caller supplies the available chat/composer bounds and chrome. */
export function useStoryCurtainResize(maxHeight: number, minHeight = STORY_CURTAIN_MIN_HEIGHT) {
  const [intent, setIntent] = usePersistedNumber(STORAGE_KEY, STORY_CURTAIN_DEFAULT_HEIGHT, { min: minHeight });
  const max = Math.max(0, maxHeight);
  const min = Math.min(minHeight, max);
  const clamp = (value: number) => Math.min(max, Math.max(min, value));
  const height = clamp(intent);
  const [dragging, setDragging] = useState(false);
  const gesture = useRef<{ id: number; x: number; y: number; height: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);

  function onPointerDown(event: PointerEvent<HTMLElement>) {
    if (!event.isPrimary || event.button !== 0 || gesture.current) return;
    suppressClick.current = false;
    gesture.current = { id: event.pointerId, x: event.clientX, y: event.clientY, height, moved: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function onPointerMove(event: PointerEvent<HTMLElement>) {
    const start = gesture.current;
    if (!start || start.id !== event.pointerId) return;
    if (!start.moved && Math.hypot(event.clientX - start.x, event.clientY - start.y) < DRAG_THRESHOLD) return;
    start.moved = true;
    setDragging(true);
    setIntent(clamp(start.height + event.clientY - start.y));
  }
  function finish(event: PointerEvent<HTMLElement>, cancelled: boolean) {
    const start = gesture.current;
    if (!start || start.id !== event.pointerId) return;
    suppressClick.current = !cancelled && start.moved;
    gesture.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }
  function onClickCapture(event: MouseEvent<HTMLElement>) {
    if (!suppressClick.current) return;
    suppressClick.current = false;
    event.preventDefault();
    event.stopPropagation();
  }
  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    let next: number;
    switch (event.key) {
      case "ArrowUp": next = height - KEY_STEP; break;
      case "ArrowDown": next = height + KEY_STEP; break;
      case "Home": next = min; break;
      case "End": next = max; break;
      default: return;
    }
    event.preventDefault();
    setIntent(clamp(next));
  }
  return {
    height, minHeight: min, maxHeight: max, dragging,
    transitionClassName: dragging ? "transition-none motion-reduce:transition-none" : "motion-reduce:transition-none",
    handleProps: {
      onPointerDown, onPointerMove,
      onPointerUp: (event: PointerEvent<HTMLElement>) => finish(event, false),
      onPointerCancel: (event: PointerEvent<HTMLElement>) => finish(event, true),
      onLostPointerCapture: (event: PointerEvent<HTMLElement>) => finish(event, true),
      onClickCapture, onKeyDown,
    },
  };
}
