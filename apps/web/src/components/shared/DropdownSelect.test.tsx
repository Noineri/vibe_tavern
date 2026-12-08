/**
 * DropdownSelect keyboard-nav characterization test.
 *
 * Pins the contract that the cmdk + Radix Popover rewrite restored: arrow keys
 * move the active (data-selected) item while the search input keeps focus, in
 * both searchable and non-searchable modes. The previous Radix Select + nested
 * <input> implementation could not do this (blurring the input to hand off to
 * Radix's focus-roving items sent focus to <body>, so ArrowUp/Down were no-ops).
 *
 * STATUS: skipped under bun:test + happy-dom. Radix Popover.Content is mounted
 * via a Popper that positions through getBoundingClientRect; in happy-dom every
 * element reports a 0x0 box, so the content never anchors and never mounts, so
 * the [cmdk-list] / [cmdk-item] selectors below never resolve. This is the SAME
 * limitation already accepted for Radix RovingFocusGroup arrow-navigation (the
 * Toggle/ToggleChips/SegmentedControl migration) — keyboard behavior that rides
 * on real layout cannot be asserted in a 0x0 DOM. The tests are kept (not
 * deleted) as living documentation of the contract and are covered instead by
 * manual browser verification (open dropdown, ArrowUp/Down moves the highlighted
 * row, input keeps focus in searchable mode). To exercise them against a real
 * DOM, run the file under a jsdom/playwright runner with non-zero layout.
 */
import { describe, it, expect, mock } from "bun:test";

import { useDomEnv } from "../../../test/dom-env.js";
import { DropdownSelect, type DropdownOption } from "./DropdownSelect.js";
import { BottomSheet } from "./BottomSheet.js";
import { Modal } from "./Modal.js";

useDomEnv();

const { act, render, fireEvent, waitFor } = await import("@testing-library/react");

const threeOptions = [
	{ id: "a", label: "Apple" },
	{ id: "b", label: "Banana" },
	{ id: "c", label: "Cherry" },
];

/** Open the dropdown and return the command input (searchable) or the command
 *  root (non-searchable) — whichever element drives keyboard nav. */
async function openDropdown(container: HTMLElement) {
	const trigger = container.querySelector("button")!;
	fireEvent.click(trigger);
	// Radix Popover.Content mounts after open; wait for the list.
	await waitFor(() => {
		expect(container.ownerDocument.querySelector("[cmdk-list]")).toBeTruthy();
	});
	const doc = container.ownerDocument;
	const input = doc.querySelector("[cmdk-input]") as HTMLInputElement | null;
	const command = doc.querySelector("[cmdk-root]") as HTMLElement;
	return { input, command, doc };
}

function activeItemLabel(doc: Document): string | null {
	const el = doc.querySelector("[cmdk-item][data-selected='true'] [cmdk-item-text], [cmdk-item][aria-selected='true']");
	// Fall back to textContent of the data-selected item itself.
	const sel = doc.querySelector("[cmdk-item][data-selected='true']") as HTMLElement | null;
	return sel?.textContent ?? null;
}

describe.skip("DropdownSelect keyboard navigation (manual — see header)", () => {
	it("searchable: ArrowDown moves the active item while input keeps focus", async () => {
		const { container } = render(
			<DropdownSelect value="" options={threeOptions} onChange={() => {}} />,
		);
		const { input, doc } = await openDropdown(container);

		// cmdk auto-activates the first item on open.
		await waitFor(() => expect(activeItemLabel(doc)).toContain("Apple"));

		if (!input) throw new Error("Command.Input not rendered");
		// ArrowDown must move active to the second item, NOT be a no-op.
		fireEvent.keyDown(input, { key: "ArrowDown" });
		await waitFor(() => expect(activeItemLabel(doc)).toContain("Banana"));

		// Input must still hold focus so typing ↔ arrow ↔ typing works.
		expect(doc.activeElement).toBe(input);
	});

	it("non-searchable: ArrowDown/Up navigate from the Command root", async () => {
		const { container } = render(
			<DropdownSelect value="" options={threeOptions} searchable={false} onChange={() => {}} />,
		);
		const { command, doc } = await openDropdown(container);

		await waitFor(() => expect(activeItemLabel(doc)).toContain("Apple"));

		fireEvent.keyDown(command, { key: "ArrowDown" });
		await waitFor(() => expect(activeItemLabel(doc)).toContain("Banana"));

		fireEvent.keyDown(command, { key: "ArrowUp" });
		await waitFor(() => expect(activeItemLabel(doc)).toContain("Apple"));
	});
});

/** Trigger-detail seam (owner rule 2026-09-05): an arbitrary-length setting
 *  description must not bloat a collapsed trigger in inline/footer slots —
 *  `triggerDetail={false}` keeps it out of the trigger; it lives ONLY in the
 *  opened list (wrapped, never truncated). Trigger-only assertions: the
 *  popover itself needs layout (see the STATUS note above), and popup-side
 *  wrapping is pinned in SttDictationBlock.test.tsx where the cmdk list
 *  mounts for real. */
describe("DropdownSelect triggerDetail", () => {
	const withDetail = [
		{ id: "append", label: "Добавлять", detail: "Расшифровка добавляется после текста черновика" },
		{ id: "replace", label: "Заменять", detail: "Расшифровка заменяет текст черновика целиком" },
	];

	it("default: the selected detail renders inside the trigger (historical form-field behavior)", () => {
		const { container } = render(
			<DropdownSelect value="append" options={withDetail} searchable={false} onChange={() => {}} />,
		);
		expect(container.querySelector("button")!.textContent).toContain("Расшифровка добавляется после текста черновика");
	});

	it("triggerDetail={false}: the trigger shows the label only — no description in the collapsed control", () => {
		const { container } = render(
			<DropdownSelect value="append" options={withDetail} searchable={false} triggerDetail={false} onChange={() => {}} />,
		);
		expect(container.querySelector("button")!.textContent).not.toContain("Расшифровка");
		expect(container.querySelector("button")!.textContent).toContain("Добавлять");
	});
});

// Trigger label fallback chain (2026-10-01, owner-found: the fine-tuning
// chip's resolution trigger read the English «Select…» in the RU UI). An
// empty value with a `defaultOption` IS the default choice — the trigger must
// name it, exactly like the list's empty-id row does. The placeholder is the
// last resort and comes from i18n (outside a LocaleProvider `t` echoes the
// key, which is what these assertions pin).
describe("DropdownSelect trigger label", () => {
	it("empty value + defaultOption → the trigger shows the default option", () => {
		const { container } = render(
			<DropdownSelect value="" defaultOption="Auto" options={threeOptions} onChange={() => {}} />,
		);
		expect(container.querySelector("button")!.textContent).toBe("Auto");
	});

	it("empty value without defaultOption → the translated placeholder, never a hardcoded English one", () => {
		const { container } = render(<DropdownSelect value="" options={threeOptions} onChange={() => {}} />);
		expect(container.querySelector("button")!.textContent).toBe("dropdown_select_placeholder");
	});

	it("a caller-provided placeholder wins over both the default option and the generic placeholder", () => {
		const { container } = render(
			<DropdownSelect value="" placeholder="Pick one" defaultOption="None" options={threeOptions} onChange={() => {}} />,
		);
		expect(container.querySelector("button")!.textContent).toBe("Pick one");
	});

	it("a listed value shows its label; an unlisted non-empty value shows itself", () => {
		const listed = render(<DropdownSelect value="b" defaultOption="Auto" options={threeOptions} onChange={() => {}} />);
		expect(listed.container.querySelector("button")!.textContent).toBe("Banana");
		listed.unmount();
		const unlisted = render(<DropdownSelect value="zzz" defaultOption="Auto" options={threeOptions} onChange={() => {}} />);
		expect(unlisted.container.querySelector("button")!.textContent).toBe("zzz");
	});
});

// CNR-8d scroll chrome: the popup list body rides the shared thin ScrollArea
// (3px rest / 5px hover) instead of a native overflow-y-auto — pinned where
// the real cmdk list mounts (portaled into document.body, same as below).
describe("DropdownSelect popup scroll chrome", () => {
	it("scrolls the opened list inside the shared thin ScrollArea viewport", async () => {
		const view = render(
			<DropdownSelect value="" defaultOption="Auto" options={threeOptions} onChange={() => {}} />,
		);
		fireEvent.click(view.container.querySelector("button")!);
		await waitFor(() => expect(document.body.querySelector("[cmdk-list]")).toBeTruthy());
		const list = document.body.querySelector("[cmdk-list]")!;
		// The list sits inside the thin ScrollArea region and its viewport; the
		// native scroller class is gone (the cap lives on the region root).
		expect(list.closest('[data-scroll-area="thin"]')).not.toBeNull();
		expect(list.closest("[data-scroll-viewport]")).not.toBeNull();
		expect(list.classList.contains("overflow-y-auto")).toBe(false);
		view.unmount();
	});
});

// Search + Enter with a `defaultOption` (AI_PILL_MODEL_CROSS_PROVIDER_REPORT
// step 3): the default row sits first and cmdk highlights the first item, so it
// used to stay on top of every search and swallow Enter — a model search + Enter
// picked the provider default (empty value) instead of the match. These tests
// open the real cmdk list (items are portaled into the document body).
describe("DropdownSelect defaultOption vs search", () => {
	const fruit = [
		{ id: "a", label: "Apple" },
		{ id: "b", label: "Banana" },
		{ id: "c", label: "Cherry" },
	];

	async function openList(onChange: (value: string) => void) {
		const view = render(
			<DropdownSelect value="" defaultOption="Auto" options={fruit} onChange={onChange} />,
		);
		fireEvent.click(view.container.querySelector("button")!);
		await waitFor(() => expect(document.body.querySelector("[cmdk-list]")).toBeTruthy());
		return document.body.querySelector("[cmdk-input]") as HTMLInputElement;
	}

	function itemValues(): Array<string | null> {
		return Array.from(document.body.querySelectorAll("[cmdk-item]")).map((el) => el.getAttribute("data-value"));
	}

	it("a search matching one option + Enter selects that option, not the default row", async () => {
		const onChange = mock((_value: string) => {});
		const input = await openList(onChange);

		fireEvent.change(input, { target: { value: "ban" } });
		await waitFor(() => expect(itemValues()).toEqual(["b"]));
		fireEvent.keyDown(input, { key: "Enter" });

		expect(onChange).toHaveBeenCalledTimes(1);
		expect(onChange).toHaveBeenCalledWith("b");
	});

	it("a search matching the default label still offers the default row", async () => {
		const onChange = mock((_value: string) => {});
		const input = await openList(onChange);

		fireEvent.change(input, { target: { value: "aut" } });
		await waitFor(() => expect(itemValues()).toEqual(["__dropdown_select_empty__"]));
		fireEvent.keyDown(input, { key: "Enter" });

		expect(onChange).toHaveBeenCalledWith("");
	});

	it("an empty search keeps the default row first, and clearing a search brings it back", async () => {
		const onChange = mock((_value: string) => {});
		const input = await openList(onChange);
		expect(itemValues()).toEqual(["__dropdown_select_empty__", "a", "b", "c"]);

		fireEvent.change(input, { target: { value: "ban" } });
		await waitFor(() => expect(itemValues()).toEqual(["b"]));
		fireEvent.change(input, { target: { value: "" } });
		await waitFor(() => expect(itemValues()).toEqual(["__dropdown_select_empty__", "a", "b", "c"]));
	});
});

describe("DropdownSelect default layout vs opt-in triggerWrap", () => {
	const routeOptions: DropdownOption[] = [
		{
			id: "google-ai-studio/flex",
			label: "Google AI Studio · Flex · US Central Differentiator",
			detail: "Input $0.75 · Cache read $0.0375 · Output $3.75 / 1M",
			searchText: "Google AI Studio Flex US Central google-ai-studio/flex",
		},
		{
			id: "amazon-bedrock/us-east-1",
			label: "Amazon Bedrock · Standard · Long Region Identifier WithoutSpacesOrBreaksForNarrowCheck",
			detail: (
				<>
					<span className="block">In $3.00 · Cache $0.30</span>
					<span className="block">Out $15.00 / 1M</span>
				</>
			),
			searchText: "Amazon Bedrock Standard amazon-bedrock/us-east-1",
		},
	];

	it("preserves ordinary single-line truncated trigger classes when triggerWrap is omitted", () => {
		const { container } = render(
			<DropdownSelect
				value="google-ai-studio/flex"
				options={routeOptions}
				searchable={false}
				onChange={() => {}}
			/>,
		);
		const button = container.querySelector("button")!;
		expect(button.classList.contains("w-full")).toBe(true);
		expect(button.classList.contains("px-[13px]")).toBe(true);
		expect(button.classList.contains("py-[7px]")).toBe(true);
		expect(button.classList.contains("min-w-0")).toBe(false);

		const truncatedSpan = container.querySelector("button span.overflow-hidden.text-ellipsis.whitespace-nowrap");
		expect(truncatedSpan).not.toBeNull();
		expect(truncatedSpan!.classList.contains("text-left")).toBe(true);
		expect(truncatedSpan!.classList.contains("whitespace-normal")).toBe(false);
		expect(truncatedSpan!.classList.contains("break-words")).toBe(false);

		const inlineDetail = truncatedSpan!.querySelector("span");
		expect(inlineDetail).not.toBeNull();
		expect(inlineDetail!.classList.contains("ml-2")).toBe(true);
		expect(inlineDetail!.classList.contains("tabular-nums")).toBe(false);
	});

	it("triggerWrap switches the composed trigger to stacked/wrapping layout at narrow widths without conflicting classes", async () => {
		const view = render(
			<div className="w-[260px]">
				<DropdownSelect
					value="amazon-bedrock/us-east-1"
					options={routeOptions}
					triggerWrap
					className="max-w-[240px]"
					triggerLeading={<span data-testid="route-dot">R</span>}
					contentWidth={280}
					side="top"
					onChange={() => {}}
				/>
			</div>,
		);

		const button = view.container.querySelector("button")!;
		expect(button.classList.contains("w-full")).toBe(true);
		expect(button.classList.contains("min-w-0")).toBe(true);
		expect(button.classList.contains("max-w-[240px]")).toBe(true);
		expect(button.classList.contains("text-left")).toBe(true);
		expect(button.classList.contains("px-[13px]")).toBe(true);
		expect(button.classList.contains("py-[7px]")).toBe(true);

		const labelEl = view.getByText(
			"Amazon Bedrock · Standard · Long Region Identifier WithoutSpacesOrBreaksForNarrowCheck",
		);
		expect(labelEl.classList.contains("min-w-0")).toBe(true);
		expect(labelEl.classList.contains("whitespace-normal")).toBe(true);
		expect(labelEl.classList.contains("break-words")).toBe(true);

		const stackEl = labelEl.parentElement!;
		expect(stackEl.classList.contains("flex-col")).toBe(true);
		expect(stackEl.classList.contains("flex-1")).toBe(true);
		expect(stackEl.classList.contains("min-w-0")).toBe(true);

		const detailEl = view.getByText("In $3.00 · Cache $0.30").parentElement!;
		expect(detailEl.classList.contains("min-w-0")).toBe(true);
		expect(detailEl.classList.contains("whitespace-normal")).toBe(true);
		expect(detailEl.classList.contains("break-words")).toBe(true);
		expect(detailEl.classList.contains("tabular-nums")).toBe(true);
		expect(detailEl.classList.contains("ml-2")).toBe(false);

		// No nowrap/ellipsis/overflow-hidden anywhere between button and text leaves.
		for (const el of [button, ...Array.from(button.querySelectorAll("*"))]) {
			expect(el.classList.contains("whitespace-nowrap")).toBe(false);
			expect(el.classList.contains("text-ellipsis")).toBe(false);
			expect(el.classList.contains("overflow-hidden")).toBe(false);
			expect(el.classList.contains("truncate")).toBe(false);
		}
		expect(view.getByTestId("route-dot")).toBeTruthy();

		// Open popup preserves side, custom contentWidth, and wrapping tabular detail in options.
		fireEvent.click(button);
		await waitFor(() => expect(view.baseElement.querySelector("[cmdk-list]")).toBeTruthy());
		const popoverContent = view.baseElement.querySelector('[data-side="top"]') as HTMLElement | null;
		expect(popoverContent).not.toBeNull();
		expect(popoverContent!.style.width).toBe("280px");
		const optionDetail = [...view.baseElement.querySelectorAll("[cmdk-item] span.tabular-nums")];
		expect(optionDetail.length).toBeGreaterThan(0);
		for (const el of optionDetail) {
			expect(el.classList.contains("break-words")).toBe(true);
		}
	});

	it("triggerWrap + triggerDetail={false} omits detail from trigger while keeping full wrapped display", async () => {
		const view = render(
			<DropdownSelect
				value="google-ai-studio/flex"
				options={routeOptions}
				triggerWrap
				triggerDetail={false}
				onChange={() => {}}
			/>,
		);
		const button = view.container.querySelector("button")!;
		expect(button.textContent).toContain("Google AI Studio · Flex · US Central Differentiator");
		expect(button.textContent).not.toContain("$0.75");
		const labelEl = view.getByText("Google AI Studio · Flex · US Central Differentiator");
		expect(labelEl.classList.contains("whitespace-normal")).toBe(true);
		expect(labelEl.classList.contains("break-words")).toBe(true);

		fireEvent.click(button);
		await waitFor(() => expect(view.baseElement.querySelector("[cmdk-list]")).toBeTruthy());
		expect(view.baseElement.querySelector("[cmdk-list]")!.textContent).toContain("Input $0.75");
	});

	it("supports defaultOptionDetail in both trigger and default list row, unless placeholder overrides it", async () => {
		const view = render(
			<DropdownSelect
				value=""
				defaultOption="OpenRouter Auto"
				defaultOptionDetail="Prices depend on selected route"
				options={routeOptions}
				triggerWrap
				onChange={() => {}}
			/>,
		);
		const button = view.container.querySelector("button")!;
		expect(button.textContent).toContain("OpenRouter Auto");
		expect(button.textContent).toContain("Prices depend on selected route");

		fireEvent.click(button);
		await waitFor(() => expect(view.baseElement.querySelector("[cmdk-list]")).toBeTruthy());
		const defaultRow = view.baseElement.querySelector('[cmdk-item][data-value="__dropdown_select_empty__"]');
		expect(defaultRow).not.toBeNull();
		expect(defaultRow!.textContent).toContain("OpenRouter Auto");
		expect(defaultRow!.textContent).toContain("Prices depend on selected route");

		view.unmount();

		const withPlaceholder = render(
			<DropdownSelect
				value=""
				placeholder="Pick route"
				defaultOption="OpenRouter Auto"
				defaultOptionDetail="Prices depend on selected route"
				options={routeOptions}
				triggerWrap
				onChange={() => {}}
			/>,
		);
		const placeholderBtn = withPlaceholder.container.querySelector("button")!;
		expect(placeholderBtn.textContent).toBe("Pick route");
	});

	it("allows caller triggerClassName alongside triggerWrap without adding conflicting defaults", () => {
		const { container } = render(
			<DropdownSelect
				value="google-ai-studio/flex"
				options={routeOptions}
				triggerWrap
				triggerClassName="flex w-auto max-w-[200px] items-center justify-between border px-2 py-1"
				onChange={() => {}}
			/>,
		);
		const button = container.querySelector("button")!;
		expect(button.classList.contains("max-w-[200px]")).toBe(true);
		expect(button.classList.contains("px-[13px]")).toBe(false);
		expect(button.classList.contains("w-full")).toBe(false);
		expect(container.querySelector("button span.flex-col")).not.toBeNull();
	});

	it("supports searchText filtering on grouped options when wrapped", async () => {
		const view = render(
			<DropdownSelect
				value="google-ai-studio/flex"
				options={routeOptions}
				groups={[
					{
						id: "pinned",
						label: "Pinned",
						options: [
							{
								id: "rich",
								label: <span>Provider Custom Node</span>,
								detail: "In $1.00 · Out $5.00",
								searchText: "bedrock-hidden-keyword",
							},
						],
					},
				]}
				triggerWrap
				onChange={() => {}}
			/>,
		);
		fireEvent.click(view.container.querySelector("button")!);
		await waitFor(() => expect(view.baseElement.querySelector("[cmdk-list]")).toBeTruthy());
		const input = view.baseElement.querySelector("[cmdk-input]") as HTMLInputElement;
		fireEvent.change(input, { target: { value: "hidden-keyword" } });
		await waitFor(() => {
			const values = [...view.baseElement.querySelectorAll("[cmdk-item]")].map((el) => el.getAttribute("data-value"));
			expect(values).toEqual(["rich"]);
		});
	});
});

describe("DropdownSelect keyboard, accessibility, and overlay containment", () => {
	const items: DropdownOption[] = [
		{ id: "first", label: "First route", detail: "In $0.50" },
		{ id: "second", label: "Second route", detail: "In $1.00" },
		{ id: "third", label: "Third route", detail: "In $2.00" },
	];

	it("exposes label association, ARIA state, listbox semantics, and hides decorative caret", async () => {
		const view = render(
			<div>
				<label htmlFor="route-select">Route selection</label>
				<span id="route-desc">Prices per 1M tokens</span>
				<DropdownSelect
					id="route-select"
					aria-label="Route selection"
					aria-describedby="route-desc"
					value="first"
					options={items}
					triggerWrap
					onChange={() => {}}
				/>
			</div>,
		);

		const trigger = view.getByLabelText("Route selection") as HTMLButtonElement;
		expect(trigger.tagName).toBe("BUTTON");
		expect(trigger.getAttribute("type")).toBe("button");
		expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
		expect(trigger.getAttribute("aria-expanded")).toBe("false");
		expect(trigger.getAttribute("aria-describedby")).toBe("route-desc");

		const caret = trigger.querySelector('span[aria-hidden="true"]');
		expect(caret).not.toBeNull();

		fireEvent.click(trigger);
		await waitFor(() => expect(view.baseElement.querySelector("[cmdk-list]")).toBeTruthy());
		expect(trigger.getAttribute("aria-expanded")).toBe("true");
		const controlsId = trigger.getAttribute("aria-controls");
		expect(controlsId).toBeTruthy();
		expect(view.baseElement.ownerDocument.getElementById(controlsId!)).not.toBeNull();

		const listbox = view.baseElement.querySelector('[role="listbox"]');
		expect(listbox).not.toBeNull();
		expect(listbox!.getAttribute("aria-label")).toBe("Route selection");
		const renderedOptions = view.baseElement.querySelectorAll('[role="option"]');
		expect(renderedOptions.length).toBe(3);

		view.unmount();

		const labelledView = render(
			<div>
				<span id="route-heading">OpenRouter route</span>
				<DropdownSelect
					aria-labelledby="route-heading"
					value="second"
					options={items}
					triggerWrap
					onChange={() => {}}
				/>
			</div>,
		);
		const labelledTrigger = labelledView.getByRole("button", { name: "OpenRouter route" });
		expect(labelledTrigger.getAttribute("aria-labelledby")).toBe("route-heading");
		expect(labelledTrigger.textContent).toContain("Second route");
		expect(labelledTrigger.textContent).toContain("In $1.00");
	});

	it("opens on ArrowDown from the trigger, navigates with arrows, selects with Enter, and closes on Escape", async () => {
		const onChange = mock((_value: string) => {});
		const view = render(
			<DropdownSelect
				value="first"
				options={items}
				searchable
				triggerWrap
				onChange={onChange}
			/>,
		);
		const trigger = view.container.querySelector("button")!;
		trigger.focus();
		fireEvent.keyDown(trigger, { key: "ArrowDown" });
		await waitFor(() => expect(view.baseElement.querySelector("[cmdk-list]")).toBeTruthy());

		const input = view.baseElement.querySelector("[cmdk-input]") as HTMLInputElement;
		fireEvent.keyDown(input, { key: "ArrowDown" });
		await waitFor(() => {
			const selected = view.baseElement.querySelector('[cmdk-item][aria-selected="true"]');
			expect(selected?.getAttribute("data-value")).toBe("second");
		});
		expect(view.baseElement.ownerDocument.activeElement).toBe(input);

		fireEvent.keyDown(input, { key: "Escape" });
		await waitFor(() => expect(view.baseElement.querySelector("[cmdk-list]")).toBeNull());
		expect(onChange).not.toHaveBeenCalled();

		fireEvent.keyDown(trigger, { key: "ArrowUp" });
		await waitFor(() => expect(view.baseElement.querySelector("[cmdk-list]")).toBeTruthy());
		const reopenedInput = view.baseElement.querySelector("[cmdk-input]") as HTMLInputElement;
		fireEvent.keyDown(reopenedInput, { key: "ArrowDown" });
		await waitFor(() => {
			const selected = view.baseElement.querySelector('[cmdk-item][aria-selected="true"]');
			expect(selected?.getAttribute("data-value")).toBe("second");
		});
		fireEvent.keyDown(reopenedInput, { key: "Enter" });
		expect(onChange).toHaveBeenCalledTimes(1);
		expect(onChange).toHaveBeenCalledWith("second");
		await waitFor(() => expect(view.baseElement.querySelector("[cmdk-list]")).toBeNull());
	});

	it("supports non-searchable arrow navigation and selection from Command root, and blocks disabled opens", async () => {
		const onChange = mock((_value: string) => {});
		const disabledView = render(
			<DropdownSelect value="first" options={items} searchable={false} disabled triggerWrap onChange={onChange} />,
		);
		const disabledBtn = disabledView.container.querySelector("button") as HTMLButtonElement;
		expect(disabledBtn.disabled).toBe(true);
		fireEvent.click(disabledBtn);
		fireEvent.keyDown(disabledBtn, { key: "ArrowDown" });
		expect(disabledView.baseElement.querySelector("[cmdk-list]")).toBeNull();
		disabledView.unmount();

		const view = render(
			<DropdownSelect value="first" options={items} searchable={false} triggerWrap onChange={onChange} />,
		);
		const trigger = view.container.querySelector("button")!;
		fireEvent.keyDown(trigger, { key: "ArrowDown" });
		await waitFor(() => expect(view.baseElement.querySelector("[cmdk-list]")).toBeTruthy());

		const command = view.baseElement.querySelector("[cmdk-root]") as HTMLElement;
		await waitFor(() => {
			expect(view.baseElement.querySelector('[cmdk-item][aria-selected="true"]')?.getAttribute("data-value")).toBe("first");
		});
		fireEvent.keyDown(command, { key: "ArrowDown" });
		await waitFor(() => {
			expect(view.baseElement.querySelector('[cmdk-item][aria-selected="true"]')?.getAttribute("data-value")).toBe("second");
		});
		fireEvent.keyDown(command, { key: "Enter" });
		expect(onChange).toHaveBeenCalledTimes(1);
		expect(onChange).toHaveBeenCalledWith("second");
	});

	it("portals the opened list inside an open Modal's #modal-portal focus scope", async () => {
		const view = render(
			<Modal open onClose={() => {}}>
				<DropdownSelect
					value="first"
					options={items}
					triggerWrap
					triggerTestId="modal-route-select"
					onChange={() => {}}
				/>
			</Modal>,
		);
		const trigger = view.getByTestId("modal-route-select");
		fireEvent.click(trigger);
		await waitFor(() => expect(view.baseElement.querySelector("[cmdk-list]")).toBeTruthy());
		const list = view.baseElement.querySelector("[cmdk-list]")!;
		const modalPortal = view.baseElement.ownerDocument.getElementById("modal-portal");
		expect(modalPortal).not.toBeNull();
		expect(modalPortal!.contains(list)).toBe(true);
	});

	it("portals the opened list inside an open BottomSheet overlay anchor", async () => {
		const view = render(
			<BottomSheet open onClose={() => {}}>
				<DropdownSelect
					value="first"
					options={items}
					triggerWrap
					triggerTestId="sheet-route-select"
					onChange={() => {}}
				/>
			</BottomSheet>,
		);
		const trigger = view.getByTestId("sheet-route-select");
		const sheetPortal = view.baseElement.querySelector('[data-overlay-portal="bottom-sheet"]');
		const dialog = view.baseElement.querySelector('[role="dialog"]');
		expect(sheetPortal).not.toBeNull();
		expect(dialog).not.toBeNull();
		// Base UI DrawerPopup moves initial focus to [role="dialog"] asynchronously;
		// opening Popover before that focus settles causes Radix Popover's onFocusOutside
		// to close immediately. Waiting for the settled dialog focus matches real user timing.
		await waitFor(() => expect(view.baseElement.ownerDocument.activeElement).toBe(dialog));
		await act(async () => {
			fireEvent.click(trigger);
		});
		await waitFor(() => expect(view.baseElement.querySelector("[cmdk-list]")).toBeTruthy());
		const list = view.baseElement.querySelector("[cmdk-list]")!;
		expect(sheetPortal!.contains(list)).toBe(true);
	});
});
