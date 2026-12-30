import type { fireEvent } from "@testing-library/react";

/** Happy DOM lacks pointer capture. Dispatch the drag at its actual captured target. */
export function dragPaneWidth(events: typeof fireEvent, handle: HTMLElement, startX: number, endX: number): void {
  let captured = false;
  handle.setPointerCapture = () => { captured = true; };
  handle.hasPointerCapture = () => captured;
  handle.releasePointerCapture = () => { captured = false; };
  events.pointerDown(handle, { pointerId: 1, button: 0, clientX: startX });
  events.pointerMove(handle, { pointerId: 1, clientX: endX });
  events.pointerUp(handle, { pointerId: 1 });
}
