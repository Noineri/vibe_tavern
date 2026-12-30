import { beforeAll, describe, expect, it } from "bun:test";

import { useDomEnv } from "../../../test/dom-env.js";

useDomEnv();

const { fireEvent, render } = await import("@testing-library/react");

// Same ordering contract as text-input.test.tsx: DOM globals registered
// before the component module loads.
let InlineRenameInput: typeof import("./InlineRenameInput.js").InlineRenameInput;
beforeAll(async () => {
	({ InlineRenameInput } = await import("./InlineRenameInput.js"));
});

/** ZH-22: the inline rename field forwards a caller's `onKeyDown` — the
 *  commit/abort state machine stays with the caller (see the component
 *  header), so a composing Enter is the IME's confirmation, not the user's
 *  commit: it must never reach the caller, while the same key after the
 *  composition ends still does. The guard lives once in the primitive, for
 *  every rename site. */
describe("InlineRenameInput — IME composition guard (ZH-22)", () => {
	it("a composing Enter never reaches the caller's onKeyDown; the same key after the composition does", () => {
		const seen: string[] = [];
		const { getByRole } = render(
			<InlineRenameInput value="draft name" onKeyDown={(event) => { seen.push(event.key); }} />,
		);
		const el = getByRole("textbox") as HTMLInputElement;
		fireEvent.keyDown(el, { key: "Enter", isComposing: true });
		fireEvent.keyDown(el, { key: "Enter", keyCode: 229 });
		expect(seen).toEqual([]);
		fireEvent.keyDown(el, { key: "Enter" });
		expect(seen).toEqual(["Enter"]);
	});
});
