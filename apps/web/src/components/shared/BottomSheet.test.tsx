/**
 * BottomSheet characterization test.
 *
 * Pins the behavioral contract of the mobile bottom sheet across the migration
 * from the hand-rolled scrim + slideUp + manual swipe-to-dismiss to vaul's
 * Radix-Dialog-backed `Drawer`. The swap must NOT change the contract pinned by
 * the GREEN tests below:
 *   - open=false renders nothing; open=true mounts the sheet (via portal)
 *   - the sheet surfaces its `title` (when passed) and its `children`
 *   - tapping the sheet body does NOT close
 *   - a short downward swipe does NOT close; an upward swipe does NOT close
 *
 * What is deliberately NOT pinned (and changed under vaul): the DOM tag shape
 * (a fragment of two fixed divs → Drawer.Overlay + Drawer.Content), the inline
 * touch handlers (deleted — vaul owns the drag), and the absence of role=dialog
 * (vaul adds it — a behavior GAIN). Selectors below target the CHROME classes
 * carried over verbatim to the vaul wrapper (`.inset-0` scrim, `.glass-blur`
 * content), so the assertions survive the swap.
 *
 * GESTURE/DISMISSAL LIMITATION (post-vaul): the two POSITIVE dismissal tests —
 * scrim-tap-fires-onClose and swipe-past-threshold-fires-onClose — live in a
 * `describe.skip` block below. Radix Dialog's overlay-click dismissal and
 * vaul's drag physics ride on pointer/layout APIs that happy-dom cannot
 * dispatch realistically (same root cause as the Radix Popover limitation in
 * DropdownSelect.test.tsx and the RovingFocusGroup limitation in the Toggle
 * tests). The NEGATIVE dismissal tests stay green because they only assert the
 * sheet does NOT close — true under any implementation. Positive dismissal is
 * covered by manual browser verification.
 *
 * The pre-vaul implementation's swipe WAS unit-testable (it read
 * touches[0].clientY directly — no getBoundingClientRect), so the threshold
 * contract was pinned green BEFORE the swap. That pin served its purpose: it
 * locked the 80px-threshold behavior so any drift during the rewrite would
 * have been caught. Under vaul the gesture moves out of reach of happy-dom, so
 * those two assertions retire to the skipped block.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, it, expect, mock } from "bun:test";
import { useDomEnv } from "../../../test/dom-env.js";

useDomEnv();

let useState: typeof import("react").useState;
let render: typeof import("@testing-library/react").render;
let fireEvent: typeof import("@testing-library/react").fireEvent;
let act: typeof import("@testing-library/react").act;
const originalHitTest = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
function restoreHitTest() {
	if (originalHitTest) Object.defineProperty(document, "elementFromPoint", originalHitTest);
	else Reflect.deleteProperty(document, "elementFromPoint");
}
beforeEach(restoreHitTest);
afterEach(restoreHitTest);
afterAll(restoreHitTest);

let BottomSheet: typeof import("./BottomSheet.js").BottomSheet;
let ConfirmCloseModal: typeof import("./confirm-close-modal.js").ConfirmCloseModal;
let DestructiveConfirmModal: typeof import("./destructive-confirm-modal.js").DestructiveConfirmModal;
let getModalPortal: typeof import("./modal-helpers.js").getModalPortal;
let getTopmostOverlayPortal: typeof import("./modal-helpers.js").getTopmostOverlayPortal;
let getApplicationModalPortal: typeof import("./modal-helpers.js").getApplicationModalPortal;
let registerOverlayPortal: typeof import("./modal-helpers.js").registerOverlayPortal;

beforeAll(async () => {
	({ useState } = await import("react"));
	({ render, fireEvent, act } = await import("@testing-library/react"));
	({ BottomSheet } = await import("./BottomSheet.js"));
	({ ConfirmCloseModal } = await import("./confirm-close-modal.js"));
	({ DestructiveConfirmModal } = await import("./destructive-confirm-modal.js"));
	({ getModalPortal, getTopmostOverlayPortal, getApplicationModalPortal, registerOverlayPortal } = await import("./modal-helpers.js"));
});

/** Scrim overlay — `.inset-0` (full-screen fixed) is unique to the scrim; the
 *  sheet uses `inset-x-0 bottom-0`. Carried over verbatim to Drawer.Overlay. */
function scrimEl(doc: Document): HTMLElement {
	const el = doc.querySelector<HTMLElement>(".inset-0");
	if (!el) throw new Error("scrim (.inset-0) not rendered");
	return el;
}

/** Sheet content — `.glass-blur` is the shared chrome class carried over to
 *  Drawer.Content. */
function sheetEl(doc: Document): HTMLElement {
	const el = doc.querySelector<HTMLElement>(".glass-blur");
	if (!el) throw new Error("sheet (.glass-blur) not rendered");
	return el;
}

describe("BottomSheet", () => {
	function gestureSheet() {
		const onClose = mock(() => {});
		const onClick = mock(() => {});
		const view = render(<BottomSheet open onClose={onClose}><button type="button" onClick={onClick}>Action</button></BottomSheet>);
		const button = view.getByRole("button", { name: "Action" });
		const popup = sheetEl(document);
		Object.defineProperties(popup, { offsetHeight: { value: 200 }, offsetWidth: { value: 320 } });
		popup.getBoundingClientRect = () => new DOMRect(0, 400, 320, 200);
		// Layout/hit testing is the browser boundary missing from happy-dom.
		// The real Base UI drawer and its document-capture listeners stay live.
		document.elementFromPoint = () => button;
		function touch(type: string, y: number, time: number) {
			const point = { identifier: 0, clientX: 50, clientY: y, target: button };
			const event = new Event(type, { bubbles: true, cancelable: true });
			Object.defineProperties(event, {
				touches: { value: type === "touchend" ? [] : [point] },
				changedTouches: { value: [point] },
				timeStamp: { value: time },
			});
			fireEvent(button, event);
			return event;
		}
		return { onClose, onClick, button, popup, touch };
	}

	it("a 2px jitter move is not claimed and leaves the button's native click eligible", async () => {
		const s = gestureSheet();
		s.touch("touchstart", 450, 100);
		const move = s.touch("touchmove", 452, 120);
		s.touch("touchend", 452, 200);
		await act(async () => { await Promise.resolve(); });
		// A browser suppresses the compatibility click when touchmove was
		// cancelled. Assert that mechanism, not merely a manually fired click.
		expect(move.defaultPrevented).toBe(false);
		if (!move.defaultPrevented) fireEvent.click(s.button);
		expect(s.onClick.mock.calls.length).toBe(1);
		expect(s.onClose.mock.calls.length).toBe(0);
	});

	it("a real drag past the axis slop is still claimed and dismisses the sheet", async () => {
		const s = gestureSheet();
		s.touch("touchstart", 450, 100);
		const activation = s.touch("touchmove", 458, 120);
		s.touch("touchmove", 620, 200);
		s.touch("touchend", 620, 250);
		await act(async () => { await Promise.resolve(); });
		expect(activation.defaultPrevented).toBe(true);
		expect(s.onClose.mock.calls.length).toBe(1);
		expect(s.onClick.mock.calls.length).toBe(0);
	});

	it("open=false renders nothing", () => {
		render(<BottomSheet open={false} onClose={() => {}}><span>BODY</span></BottomSheet>);
		expect(document.body.textContent).not.toContain("BODY");
		expect(document.querySelector(".glass-blur")).toBeNull();
	});

	it("open=true renders the sheet with children", () => {
		render(<BottomSheet open={true} onClose={() => {}}><span>SHEETBODY</span></BottomSheet>);
		expect(document.body.textContent).toContain("SHEETBODY");
		expect(sheetEl(document)).toBeTruthy();
	});

	it("renders the title when passed", () => {
		render(<BottomSheet open={true} onClose={() => {}} title="My Sheet Title"><span>x</span></BottomSheet>);
		expect(document.body.textContent).toContain("My Sheet Title");
	});

	it("omits the title slot when title is not passed", () => {
		// A header-less sheet must not render an empty title block. The title
		// row is conditional on `title != null`; the only text in the sheet
		// should be the children, with no stray `.text-t1` title span.
		render(<BottomSheet open={true} onClose={() => {}}><span>ONLYCHILDREN</span></BottomSheet>);
		expect(document.body.textContent).toContain("ONLYCHILDREN");
		expect(sheetEl(document).querySelector(".text-t1")).toBeNull();
	});

	it("tapping the sheet body does NOT fire onClose", () => {
		// Interacting with the content must not dismiss. The scrim and the sheet
		// are sibling elements pre-vaul, so a click on the sheet cannot reach
		// the scrim's onClick. The vaul wrapper preserves this (Drawer.Content
		// stops the dismissal that Drawer.Overlay would trigger).
		const onClose = mock(() => {});
		render(<BottomSheet open={true} onClose={onClose}><span>x</span></BottomSheet>);
		fireEvent.click(sheetEl(document));
		expect(onClose).not.toHaveBeenCalled();
	});

	it("a short downward swipe does NOT fire onClose", async () => {
		const s = gestureSheet();
		s.touch("touchstart", 450, 100);
		const activation = s.touch("touchmove", 458, 200);
		expect(activation.defaultPrevented).toBe(true);
		expect(s.popup.hasAttribute("data-swiping")).toBe(true);
		s.touch("touchmove", 490, 450); // delta +40 < 80 and slow release
		expect(s.popup.hasAttribute("data-swiping")).toBe(true);
		s.touch("touchend", 490, 600);
		await act(async () => { await Promise.resolve(); });
		expect(s.popup.hasAttribute("data-swiping")).toBe(false);
		expect(s.onClose).not.toHaveBeenCalled();
	});

	it("an upward swipe does NOT fire onClose", async () => {
		const s = gestureSheet();
		s.touch("touchstart", 450, 100);
		const firstUp = s.touch("touchmove", 440, 200);
		expect(firstUp.defaultPrevented).toBe(true);
		expect(s.popup.hasAttribute("data-swiping")).toBe(true);
		s.touch("touchmove", 350, 300); // delta -100 (upward)
		expect(s.popup.hasAttribute("data-swiping")).toBe(true);
		s.touch("touchend", 350, 350);
		await act(async () => { await Promise.resolve(); });
		expect(s.popup.hasAttribute("data-swiping")).toBe(false);
		expect(s.popup.isConnected).toBe(true);
		expect(s.onClose).not.toHaveBeenCalled();
	});
});

describe("BottomSheet overlay portal (D2 — nested floating UI)", () => {
	// v1.2.1 mobile defect D2: a DropdownSelect opened inside the sheet portaled
	// its popup to document.body (z-400), painting UNDER the sheet (z-500/501)
	// with cmdk's autofocus summoning the keyboard for an invisible popup.
	// The sheet now mounts its own portal node (mirroring Modal's
	// #modal-portal), registered as the topmost overlay portal. Radix
	// Popover.Content itself never mounts under happy-dom (0×0 layout), so the
	// dropdown-open half of the contract is pinned at the resolver level here
	// and the popup half stays manual — same limitation as DropdownSelect.test.
	function portalNode(): HTMLElement {
		const el = document.querySelector<HTMLElement>('[data-overlay-portal="bottom-sheet"]');
		if (!el) throw new Error("sheet portal node not rendered");
		return el;
	}

	it("mounts its portal node when open, outside the animated popup", () => {
		render(<BottomSheet open={true} onClose={() => {}}><span>x</span></BottomSheet>);
		const node = portalNode();
		// OUTSIDE the animated Popup (transforms break fixed positioning)
		// but inside the same viewport: sibling of the sheet body.
		const popup = sheetEl(document);
		expect(popup.contains(node)).toBe(false);
		expect(node.parentElement).toBe(popup.parentElement);
	});

	it("exposes the node as the topmost overlay portal while open", () => {
		render(<BottomSheet open={true} onClose={() => {}}><span>x</span></BottomSheet>);
		expect(getTopmostOverlayPortal()).toBe(portalNode());
		expect(getModalPortal()).toBe(portalNode());
	});

	it("unregisters on close — resolver falls back, no stale node", () => {
		const { rerender } = render(<BottomSheet open={true} onClose={() => {}}><span>x</span></BottomSheet>);
		expect(getTopmostOverlayPortal()).not.toBeNull();
		rerender(<BottomSheet open={false} onClose={() => {}}><span>x</span></BottomSheet>);
		// Base UI keeps portal children mounted while closed, so the node
		// element may persist — what must NOT persist is its registration:
		// a dropdown opened elsewhere must not resolve the closed sheet.
		expect(getTopmostOverlayPortal()).toBeNull();
		expect(getModalPortal()).toBeNull();
	});

	it("sheet node wins over #modal-portal (sheet inside a modal)", () => {
		const anchor = document.createElement("div");
		anchor.id = "modal-portal";
		document.body.appendChild(anchor);
		try {
			// No sheet: the Modal node resolves (unchanged legacy behavior).
			expect(getModalPortal()).toBe(anchor);
			render(<BottomSheet open={true} onClose={() => {}}><span>x</span></BottomSheet>);
			// Sheet open: the sheet's own node resolves — a DropdownSelect
			// inside the sheet portals above the sheet, not under it.
			expect(getModalPortal()).toBe(portalNode());
		} finally {
			anchor.remove();
		}
	});

	it("overlay stack is LIFO with clean unregister", () => {
		// Nodes must be live (connected): the hardened resolver skips and prunes
		// detached entries (SHEET_PORTAL_SELF_TARGETING), which is pinned in the
		// resolver-hardening block below — this test pins ordering + unregister.
		const a = document.createElement("div");
		const b = document.createElement("div");
		document.body.appendChild(a);
		document.body.appendChild(b);
		const unA = registerOverlayPortal(a);
		const unB = registerOverlayPortal(b);
		try {
			expect(getTopmostOverlayPortal()).toBe(b);
			unA();
			expect(getTopmostOverlayPortal()).toBe(b);
			unB();
			expect(getTopmostOverlayPortal()).toBeNull();
		} finally {
			a.remove();
			b.remove();
		}
	});
});

describe("BottomSheet portal session (SHEET_PORTAL_SELF_TARGETING)", () => {
	// v1.2.2 regression: D2 made `getModalPortal()` consult the live overlay
	// stack while `Drawer.Portal container={getModalPortal() ?? document.body}`
	// re-evaluated it on EVERY render. The first open render portaled to body;
	// once the sheet's own anchor registered (at commit), the NEXT re-render
	// resolved the container to the sheet's OWN anchor — a node inside the very
	// subtree being re-targeted — so React tore the sheet down mid-life: the
	// dialog DOM vanished while `open` stayed true (re-tap = no-op), Base UI's
	// inert restore never landed (`#root[data-base-ui-inert]` leak → whole app
	// dead to pointer input), onOpenChange never fired. These tests pin the
	// session contract: the container is captured once per open transition and
	// frozen for the whole open lifecycle.
	function portalNode(): HTMLElement {
		const el = document.querySelector<HTMLElement>('[data-overlay-portal="bottom-sheet"]');
		if (!el) throw new Error("sheet portal node not rendered");
		return el;
	}
	it("survives a mid-session re-render while open (the production repro)", () => {
		// Repro shape: any store-driven re-render while the sheet is open
		// (production trigger: the provider model-list fetch resolving).
		const { rerender } = render(
			<BottomSheet open={true} onClose={() => {}}>
				<span>MIDLIFE1</span>
			</BottomSheet>,
		);
		const sheetBefore = sheetEl(document);
		expect(getTopmostOverlayPortal()).toBe(portalNode());
		// Mid-life re-render while open — content changes, sheet stays open.
		rerender(
			<BottomSheet open={true} onClose={() => {}}>
				<span>MIDLIFE2</span>
			</BottomSheet>,
		);
		const sheetAfter = sheetEl(document);
		// DOM identity preserved — no teardown/re-mount of the portal subtree.
		expect(sheetAfter).toBe(sheetBefore);
		expect(sheetAfter.isConnected).toBe(true);
		// The sheet body must still live in the document (a self-targeted portal
		// detaches the subtree from body under the old code).
		expect(document.body.textContent).toContain("MIDLIFE2");
		// The app host must not be inert-poisoned (leak symptom from the field).
		const root = document.getElementById("root");
		expect(root?.hasAttribute("data-base-ui-inert") ?? false).toBe(false);
		expect(root?.getAttribute("aria-hidden")).not.toBe("true");
	});

	it("closes and reopens cleanly — no stuck session, anchor re-registers", () => {
		// The field symptom ended with “opens once, then never again”. Pin the
		// full open → close → reopen cycle: after a close the resolver must fall
		// back (anchor unregistered), and the next open must re-register it and
		// render live DOM again.
		const { rerender } = render(
			<BottomSheet open={true} onClose={() => {}}>
				<span>CYCLE</span>
			</BottomSheet>,
		);
		expect(getTopmostOverlayPortal()).toBe(portalNode());
		rerender(
			<BottomSheet open={false} onClose={() => {}}>
				<span>CYCLE</span>
			</BottomSheet>,
		);
		expect(getTopmostOverlayPortal()).toBeNull();
		rerender(
			<BottomSheet open={true} onClose={() => {}}>
				<span>CYCLE</span>
			</BottomSheet>,
		);
		const sheet = sheetEl(document);
		expect(sheet.isConnected).toBe(true);
		expect(document.body.textContent).toContain("CYCLE");
		expect(getTopmostOverlayPortal()).toBe(portalNode());
	});
});

describe("modal-helpers resolver hardening (SHEET_PORTAL_SELF_TARGETING)", () => {
	it("excludes the sheet's own anchor without unregistering it or losing its parent", () => {
		const parent = document.createElement("div");
		const own = document.createElement("div");
		document.body.append(parent, own);
		const unregisterParent = registerOverlayPortal(parent);
		const unregisterOwn = registerOverlayPortal(own);
		try {
			expect(getModalPortal(own)).toBe(parent);
			expect(getTopmostOverlayPortal()).toBe(own);
		} finally {
			unregisterOwn();
			unregisterParent();
			parent.remove();
			own.remove();
		}
	});

	// A teardown path that skips the ref cleanup (exactly the class of bug
	// this hardening follows) can leave disconnected nodes in the overlay
	// stack; the resolver must never return — or keep — a detached anchor.
	it("skips and prunes disconnected top entries, falling to a connected one", () => {
		const detached = document.createElement("div"); // never appended
		const live = document.createElement("div");
		document.body.appendChild(live);
		const unDetached = registerOverlayPortal(detached);
		const unLive = registerOverlayPortal(live);
		try {
			expect(getTopmostOverlayPortal()).toBe(live); // skips the detached top
		} finally {
			unDetached();
			unLive();
			live.remove();
		}
	});

	it("returns null (and empties the stack) when every entry is disconnected", () => {
		const detached = document.createElement("div");
		registerOverlayPortal(detached); // leak: unregister never runs
		expect(getTopmostOverlayPortal()).toBeNull();
	});

	it("getApplicationModalPortal ignores the overlay stack", () => {
		// The rail (and any app-level overlay) must resolve a STABLE host that
		// never chases the topmost sheet anchor — re-targeting mid-life is the
		// self-targeting bug again, one level up.
		const overlayNode = document.createElement("div");
		document.body.appendChild(overlayNode);
		const un = registerOverlayPortal(overlayNode);
		const host = document.createElement("div");
		host.id = "modal-portal";
		document.body.appendChild(host);
		try {
			expect(getModalPortal()).toBe(overlayNode); // stack-consulting resolver
			expect(getApplicationModalPortal()).toBe(host); // app-level: ignores stack
		} finally {
			un();
			host.remove();
			overlayNode.remove();
		}
	});
});

describe("BottomSheet card-only chrome (DK-17a)", () => {
	function cardPopupEl(doc: Document): HTMLElement {
		const el = doc.querySelector<HTMLElement>('[data-sheet-appearance="card"]');
		if (!el) throw new Error("card popup ([data-sheet-appearance='card']) not rendered");
		return el;
	}

	function sheetPortalNode(doc: Document): HTMLElement {
		const el = doc.querySelector<HTMLElement>('[data-overlay-portal="bottom-sheet"]');
		if (!el) throw new Error("bottom-sheet portal node not rendered");
		return el;
	}

	it("removes outer sheet frame, grabber, and visible header while keeping portal, scrim, role=dialog, and viewport budget", () => {
		const view = render(
			<BottomSheet open onClose={() => {}} appearance="card" title="Accessible Card Title">
				<div data-testid="card-only-surface">CARD SURFACE</div>
			</BottomSheet>,
		);
		expect(scrimEl(document)).toBeTruthy();
		// Default sheet-only frame chrome must not paint around the card.
		expect(document.querySelector(".glass-blur")).toBeNull();
		const popup = cardPopupEl(document);
		expect(popup.className).toContain("bs-popup");
		expect(popup.className).toContain("max-h-[calc(100dvh-16px)]");
		expect(popup.className).not.toContain("bg-glass-bg");
		expect(popup.className).not.toContain("rounded-t-2xl");
		expect(popup.className).not.toContain("border-t");
		// Grabber bar and visible title header are omitted; accessible title remains sr-only.
		expect(popup.querySelector(".bg-border")).toBeNull();
		expect(popup.querySelector(".text-t1")).toBeNull();
		expect(popup.getAttribute("role")).toBe("dialog");
		const heading = view.getByText("Accessible Card Title");
		expect(heading.className).toContain("sr-only");
		// Portal anchor still mounts outside popup and registers on top.
		const portal = sheetPortalNode(document);
		expect(popup.contains(portal)).toBe(false);
		expect(getTopmostOverlayPortal()).toBe(portal);
		expect(view.getByTestId("card-only-surface")).toBeTruthy();
	});

	it("tapping card body does NOT close, while backdrop tap and downward swipe dismiss when clean", async () => {
		const onClose = mock(() => {});
		const view = render(
			<BottomSheet open onClose={onClose} appearance="card">
				<button type="button" data-testid="card-action">Play</button>
			</BottomSheet>,
		);
		const btn = view.getByTestId("card-action");
		fireEvent.click(btn);
		expect(onClose).not.toHaveBeenCalled();

		// Full downward swipe still dismisses the card-only sheet.
		const popup = cardPopupEl(document);
		Object.defineProperties(popup, { offsetHeight: { value: 360 }, offsetWidth: { value: 360 } });
		popup.getBoundingClientRect = () => new DOMRect(0, 300, 360, 360);
		document.elementFromPoint = () => btn;
		const touch = (type: string, y: number, time: number) => {
			const point = { identifier: 0, clientX: 50, clientY: y, target: btn };
			const event = new Event(type, { bubbles: true, cancelable: true });
			Object.defineProperties(event, {
				touches: { value: type === "touchend" ? [] : [point] },
				changedTouches: { value: [point] },
				timeStamp: { value: time },
			});
			fireEvent(btn, event);
			return event;
		};
		touch("touchstart", 450, 100);
		const activation = touch("touchmove", 458, 120);
		touch("touchmove", 650, 200);
		touch("touchend", 650, 250);
		await act(async () => { await Promise.resolve(); });
		expect(activation.defaultPrevented).toBe(true);
		expect(onClose).toHaveBeenCalledTimes(1);

		// Backdrop tap also dismisses when clean.
		const scrim = scrimEl(document);
		fireEvent.pointerDown(scrim);
		fireEvent.click(scrim);
		expect(onClose).toHaveBeenCalledTimes(2);
	});
});

describe("BottomSheet dirty-draft interception & overlay Escape ordering (DK-17a)", () => {
	function CardSheetWithConfirms({ initialDirty = true }: { initialDirty?: boolean }) {
		const [open, setOpen] = useState(true);
		const [draft, setDraft] = useState(initialDirty ? "Edited draft" : "Initial");
		const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);
		const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
		const [dismissRequests, setDismissRequests] = useState(0);
		const dirty = draft !== "Initial";

		const requestClose = () => {
			setDismissRequests((n) => n + 1);
			if (dirty) {
				setConfirmCloseOpen(true);
				return;
			}
			setOpen(false);
		};

		return (
			<div>
				<span data-testid="sheet-state">{open ? "open" : "closed"}</span>
				<span data-testid="dismiss-requests">{String(dismissRequests)}</span>
				<BottomSheet open={open} onClose={requestClose} appearance="card" dirty={dirty} title="Card">
					<div>
						<input
							aria-label="Draft title"
							value={draft}
							onChange={(e) => setDraft(e.target.value)}
						/>
						<button type="button" onClick={() => setDraft("Initial")}>
							Reset clean
						</button>
						<button type="button" onClick={() => setConfirmDeleteOpen(true)}>
							Delete card
						</button>
					</div>
				</BottomSheet>
				{confirmCloseOpen && (
					<ConfirmCloseModal
						onConfirm={() => {
							setConfirmCloseOpen(false);
							setOpen(false);
						}}
						onCancel={() => setConfirmCloseOpen(false)}
					/>
				)}
				{confirmDeleteOpen && (
					<DestructiveConfirmModal
						title="Delete item?"
						body="Cannot undo"
						confirmLabel="Delete"
						onConfirm={() => {
							setConfirmDeleteOpen(false);
							setOpen(false);
						}}
						onCancel={() => setConfirmDeleteOpen(false)}
					/>
				)}
			</div>
		);
	}

	it("backdrop tap on dirty sheet opens ConfirmCloseModal, preserves draft on keep-editing, and closes on discard", () => {
		const view = render(<CardSheetWithConfirms />);
		const scrim = scrimEl(document);
		fireEvent.pointerDown(scrim);
		fireEvent.click(scrim);

		// ConfirmCloseModal mounted above the still-open BottomSheet.
		expect(view.getByText("unsaved_changes_title")).toBeTruthy();
		expect(view.getByTestId("sheet-state").textContent).toBe("open");
		const input = view.getByLabelText("Draft title") as HTMLInputElement;
		expect(input.value).toBe("Edited draft");
		const modalPortal = document.querySelector<HTMLElement>('[data-overlay-portal="modal"]');
		expect(modalPortal).toBeTruthy();
		expect(getTopmostOverlayPortal()).toBe(modalPortal);

		// Keeping edits dismisses only ConfirmCloseModal and preserves the draft.
		fireEvent.click(view.getByRole("button", { name: "keep_editing" }));
		expect(view.queryByText("unsaved_changes_title")).toBeNull();
		expect(view.getByTestId("sheet-state").textContent).toBe("open");
		expect((view.getByLabelText("Draft title") as HTMLInputElement).value).toBe("Edited draft");
		const sheetPortal = document.querySelector<HTMLElement>('[data-overlay-portal="bottom-sheet"]');
		expect(getTopmostOverlayPortal()).toBe(sheetPortal);

		// Second backdrop tap + discard closes both.
		fireEvent.pointerDown(scrim);
		fireEvent.click(scrim);
		fireEvent.click(view.getByRole("button", { name: "close_without_saving" }));
		expect(view.queryByText("unsaved_changes_title")).toBeNull();
		expect(view.getByTestId("sheet-state").textContent).toBe("closed");
	});

	it("downward swipe on dirty card-only sheet triggers ConfirmCloseModal without dismissing or losing draft", async () => {
		const view = render(<CardSheetWithConfirms />);
		const popup = document.querySelector<HTMLElement>('[data-sheet-appearance="card"]')!;
		const input = view.getByLabelText("Draft title") as HTMLInputElement;
		Object.defineProperties(popup, { offsetHeight: { value: 360 }, offsetWidth: { value: 360 } });
		popup.getBoundingClientRect = () => new DOMRect(0, 300, 360, 360);
		document.elementFromPoint = () => input;

		const touch = (type: string, y: number, time: number) => {
			const point = { identifier: 0, clientX: 50, clientY: y, target: input };
			const event = new Event(type, { bubbles: true, cancelable: true });
			Object.defineProperties(event, {
				touches: { value: type === "touchend" ? [] : [point] },
				changedTouches: { value: [point] },
				timeStamp: { value: time },
			});
			fireEvent(input, event);
			return event;
		};

		touch("touchstart", 450, 100);
		touch("touchmove", 458, 120);
		touch("touchmove", 650, 200);
		touch("touchend", 650, 250);
		await act(async () => { await Promise.resolve(); });

		// Base UI swipe was cancelled synchronously: no ending-style, confirm open, draft intact.
		expect(popup.hasAttribute("data-ending-style")).toBe(false);
		expect(popup.isConnected).toBe(true);
		expect(view.getByText("unsaved_changes_title")).toBeTruthy();
		expect((view.getByLabelText("Draft title") as HTMLInputElement).value).toBe("Edited draft");

		fireEvent.click(view.getByRole("button", { name: "keep_editing" }));
		expect(view.queryByText("unsaved_changes_title")).toBeNull();
		expect(view.getByTestId("sheet-state").textContent).toBe("open");
		expect((view.getByLabelText("Draft title") as HTMLInputElement).value).toBe("Edited draft");
	});

	it("Escape closes Radix ConfirmCloseModal first via getTopmostOverlayPortal(), then reaches BottomSheet on second Escape", () => {
		const view = render(<CardSheetWithConfirms />);
		const scrim = scrimEl(document);
		fireEvent.pointerDown(scrim);
		fireEvent.click(scrim);

		expect(view.getByText("unsaved_changes_title")).toBeTruthy();
		expect(view.getByTestId("dismiss-requests").textContent).toBe("1");

		// First Escape must close ONLY ConfirmCloseModal without re-triggering BottomSheet.onClose.
		fireEvent.keyDown(document.body, { key: "Escape" });
		expect(view.queryByText("unsaved_changes_title")).toBeNull();
		expect(view.getByTestId("sheet-state").textContent).toBe("open");
		expect(view.getByTestId("dismiss-requests").textContent).toBe("1");
		const sheetPortal = document.querySelector<HTMLElement>('[data-overlay-portal="bottom-sheet"]');
		expect(getTopmostOverlayPortal()).toBe(sheetPortal);

		// Once draft is clean, the next Escape reaches BottomSheet and closes it.
		fireEvent.click(view.getByRole("button", { name: "Reset clean" }));
		fireEvent.keyDown(document.body, { key: "Escape" });
		expect(view.getByTestId("sheet-state").textContent).toBe("closed");
		expect(view.getByTestId("dismiss-requests").textContent).toBe("2");
	});

	it("Escape closes Radix DestructiveConfirmModal before underlying BottomSheet", () => {
		const view = render(<CardSheetWithConfirms initialDirty={false} />);
		fireEvent.click(view.getByRole("button", { name: "Delete card" }));

		expect(view.getByText("Delete item?")).toBeTruthy();
		const modalPortal = document.querySelector<HTMLElement>('[data-overlay-portal="modal"]');
		expect(getTopmostOverlayPortal()).toBe(modalPortal);

		// First Escape closes only DestructiveConfirmModal; BottomSheet stays open.
		fireEvent.keyDown(document.body, { key: "Escape" });
		expect(view.queryByText("Delete item?")).toBeNull();
		expect(view.getByTestId("sheet-state").textContent).toBe("open");
		expect(view.getByTestId("dismiss-requests").textContent).toBe("0");

		// Second Escape closes the clean BottomSheet.
		fireEvent.keyDown(document.body, { key: "Escape" });
		expect(view.getByTestId("sheet-state").textContent).toBe("closed");
		expect(view.getByTestId("dismiss-requests").textContent).toBe("1");
	});
});

describe.skip("BottomSheet positive-dismissal gestures (manual — see header)", () => {
	it("tapping the scrim fires onClose", () => {
		const onClose = mock(() => {});
		render(<BottomSheet open={true} onClose={onClose}><span>x</span></BottomSheet>);
		fireEvent.click(scrimEl(document));
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("swiping down past the ~80px threshold fires onClose", () => {
		const onClose = mock(() => {});
		render(<BottomSheet open={true} onClose={onClose}><span>x</span></BottomSheet>);
		const sheet = sheetEl(document);
		fireEvent.touchStart(sheet, { touches: [{ clientY: 500 }] });
		fireEvent.touchMove(sheet, { touches: [{ clientY: 610 }] }); // delta +110 > 80
		fireEvent.touchEnd(sheet);
		expect(onClose).toHaveBeenCalledTimes(1);
	});
});
