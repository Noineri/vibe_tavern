import { describe, expect, it } from "bun:test";

import { useDomEnv } from "../../test/dom-env.js";

useDomEnv();

const { isTextComposing } = await import("./is-text-composing.js");

/** ZH-22: the shared IME rule, in one place. The four text primitives that
 *  forward a caller's `onKeyDown` gate every keydown on this predicate; their
 *  tests prove the delivery through React's synthetic events, this file pins
 *  the predicate's own truth table on real `KeyboardEvent`s. */
describe("isTextComposing", () => {
  it("is true for both composition signals — the isComposing flag and the keyCode 229 placeholder", () => {
    expect(isTextComposing({ nativeEvent: new KeyboardEvent("keydown", { key: "Enter", isComposing: true }) })).toBe(true);
    expect(isTextComposing({ nativeEvent: new KeyboardEvent("keydown", { key: "Enter", keyCode: 229 }) })).toBe(true);
    expect(isTextComposing({ nativeEvent: new KeyboardEvent("keydown", { key: "Enter", isComposing: true, keyCode: 229 }) })).toBe(true);
  });

  it("is false for the same key once the composition has ended", () => {
    expect(isTextComposing({ nativeEvent: new KeyboardEvent("keydown", { key: "Enter", isComposing: false, keyCode: 13 }) })).toBe(false);
    expect(isTextComposing({ nativeEvent: new KeyboardEvent("keydown", { key: "a" }) })).toBe(false);
  });
});
