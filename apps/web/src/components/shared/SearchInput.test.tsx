import { beforeAll, describe, expect, it } from "bun:test";

import { useDomEnv } from "../../../test/dom-env.js";

useDomEnv();

const { fireEvent, render } = await import("@testing-library/react");

// Same ordering contract as text-input.test.tsx: DOM globals registered
// before the component module loads.
let SearchInput: typeof import("./SearchInput.js").SearchInput;
beforeAll(async () => {
	({ SearchInput } = await import("./SearchInput.js"));
});

/** ZH-22: the search field forwards a caller's `onKeyDown` — inline search
 *  surfaces drive Enter/Escape actions from it. A composing Enter is the
 *  IME's confirmation, not the user's submit: it must never reach the
 *  caller, while the same key after the composition ends still does. The
 *  guard lives once in the primitive, for every search surface. */
describe("SearchInput — IME composition guard (ZH-22)", () => {
	it("a composing Enter never reaches the caller's onKeyDown; the same key after the composition does", () => {
		const seen: string[] = [];
		const { getByRole } = render(
			<SearchInput placeholder="find" onKeyDown={(event) => { seen.push(event.key); }} />,
		);
		const el = getByRole("textbox") as HTMLInputElement;
		fireEvent.keyDown(el, { key: "Enter", isComposing: true });
		fireEvent.keyDown(el, { key: "Enter", keyCode: 229 });
		expect(seen).toEqual([]);
		fireEvent.keyDown(el, { key: "Enter" });
		expect(seen).toEqual(["Enter"]);
	});
});
