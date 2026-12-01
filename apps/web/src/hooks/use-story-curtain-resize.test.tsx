import { beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { useDomEnv } from "../../test/dom-env.js";
import { useStoryCurtainResize } from "./use-story-curtain-resize.js";

useDomEnv();
let render: typeof import("@testing-library/react").render;
let fireEvent: typeof import("@testing-library/react").fireEvent;
beforeAll(async () => { ({ render, fireEvent } = await import("@testing-library/react")); });
beforeEach(() => { localStorage.removeItem("vt.story-curtain.height"); });

function Harness({ max = 800 }: { max?: number }) {
  const resize = useStoryCurtainResize(max);
  return <><output data-testid="height">{resize.height}</output><output data-testid="transition">{resize.transitionClassName}</output><button {...resize.handleProps} onClick={(event) => { event.currentTarget.dataset.clicked = "yes"; }}>handle</button></>;
}

describe("useStoryCurtainResize", () => {
  it("clamps persisted intent to live bounds without losing it", () => {
    localStorage.setItem("vt.story-curtain.height", "700");
    const view = render(<Harness max={500} />);
    expect(view.getByTestId("height").textContent).toBe("500");
    expect(localStorage.getItem("vt.story-curtain.height")).toBe("700");
    view.rerender(<Harness max={800} />);
    expect(view.getByTestId("height").textContent).toBe("700");
  });
  it("captures primary drags, suppresses only the trailing drag click and cleans up cancellation", () => {
    const view = render(<Harness />);
    const button = view.getByRole("button");
    let captured = false;
    button.setPointerCapture = () => { captured = true; };
    button.hasPointerCapture = () => captured;
    button.releasePointerCapture = () => { captured = false; };
    const pointer = (type: string, y: number) => {
      const event = new Event(type, { bubbles: true });
      Object.assign(event, { pointerId: 1, isPrimary: true, button: 0, clientX: 0, clientY: y });
      fireEvent(button, event);
    };
    pointer("pointerdown", 100);
    expect(captured).toBe(true);
    pointer("pointermove", 105);
    expect(view.getByTestId("height").textContent).toBe("460");
    pointer("pointermove", 130);
    expect(view.getByTestId("height").textContent).toBe("490");
    expect(view.getByTestId("transition").textContent).toContain("transition-none");
    pointer("pointerup", 130);
    expect(captured).toBe(false);
    fireEvent.click(button);
    expect(button.dataset.clicked).toBeUndefined();
    fireEvent.click(button);
    expect(button.dataset.clicked).toBe("yes");
    pointer("pointerdown", 100);
    pointer("pointermove", 120);
    pointer("pointercancel", 120);
    expect(captured).toBe(false);
    expect(view.getByTestId("transition").textContent).toBe("motion-reduce:transition-none");
    pointer("pointerdown", 100);
    pointer("lostpointercapture", 100);
    expect(captured).toBe(false);
  });
  it("handles keyboard steps and endpoints", () => {
    const view = render(<Harness />);
    const button = view.getByRole("button");
    fireEvent.keyDown(button, { key: "ArrowDown" });
    expect(view.getByTestId("height").textContent).toBe("492");
    fireEvent.keyDown(button, { key: "ArrowUp" });
    expect(view.getByTestId("height").textContent).toBe("460");
    fireEvent.keyDown(button, { key: "Home" });
    expect(view.getByTestId("height").textContent).toBe("220");
    fireEvent.keyDown(button, { key: "End" });
    expect(view.getByTestId("height").textContent).toBe("800");
    expect(localStorage.getItem("vt.story-curtain.height")).toBe("800");
  });
});
