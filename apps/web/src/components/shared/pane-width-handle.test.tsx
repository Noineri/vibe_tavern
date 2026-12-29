import { beforeAll, describe, expect, it } from "bun:test";
import { useState } from "react";
import { useDomEnv } from "../../../test/dom-env.js";
import { PaneWidthHandle } from "./pane-width-handle.js";

useDomEnv();
let render: typeof import("@testing-library/react").render;
let fireEvent: typeof import("@testing-library/react").fireEvent;
beforeAll(async () => { ({ render, fireEvent } = await import("@testing-library/react")); });

function Fixture({ edge }: { edge: "left" | "right" }) {
  const [width, setWidth] = useState(400);
  return <PaneWidthHandle edge={edge} width={width} minWidth={220} maxWidth={600} label="Resize sidebar" onWidthChange={setWidth} onReset={() => setWidth(400)} onDraggingChange={() => {}} />;
}

function capture(handle: HTMLElement): void {
  let captured = false;
  handle.setPointerCapture = () => { captured = true; };
  handle.hasPointerCapture = () => captured;
  handle.releasePointerCapture = () => { captured = false; };
}

describe("pane width handle", () => {
  for (const edge of ["left", "right"] as const) {
    it(`tracks the ${edge} edge and cleans up a cancelled pointer`, () => {
      const view = render(<Fixture edge={edge} />);
      const handle = view.getByRole("separator", { name: "Resize sidebar" });
      capture(handle);
      fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 300 });
      fireEvent.pointerMove(handle, { pointerId: 1, clientX: 350 });
      expect(handle.getAttribute("aria-valuenow")).toBe(edge === "right" ? "450" : "350");
      expect(handle.textContent).toContain("px");
      fireEvent.pointerCancel(handle, { pointerId: 1 });
      expect(handle.hasPointerCapture(1)).toBe(false);
      expect(handle.textContent).toBe("");
      fireEvent.pointerMove(handle, { pointerId: 1, clientX: 500 });
      expect(handle.getAttribute("aria-valuenow")).toBe(edge === "right" ? "450" : "350");
    });
  }
  it("supports the range, directional keys and both resets", () => {
    const view = render(<Fixture edge="right" />);
    const handle = view.getByRole("separator", { name: "Resize sidebar" });
    expect(handle.getAttribute("aria-valuemin")).toBe("220");
    expect(handle.getAttribute("aria-valuemax")).toBe("600");
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(handle.getAttribute("aria-valuenow")).toBe("410");
    fireEvent.keyDown(handle, { key: "Home" });
    expect(handle.getAttribute("aria-valuenow")).toBe("220");
    fireEvent.keyDown(handle, { key: "End" });
    expect(handle.getAttribute("aria-valuenow")).toBe("600");
    fireEvent.keyDown(handle, { key: "Enter" });
    expect(handle.getAttribute("aria-valuenow")).toBe("400");
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    fireEvent.doubleClick(handle);
    expect(handle.getAttribute("aria-valuenow")).toBe("400");
  });
  it("cleans up lost capture", () => {
    const view = render(<Fixture edge="right" />);
    const handle = view.getByRole("separator");
    capture(handle);
    fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 300 });
    fireEvent.lostPointerCapture(handle, { pointerId: 1 });
    expect(handle.textContent).toBe("");
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 400 });
    expect(handle.getAttribute("aria-valuenow")).toBe("400");
  });
});
