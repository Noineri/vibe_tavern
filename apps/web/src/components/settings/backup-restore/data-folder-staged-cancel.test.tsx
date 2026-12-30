/**
 * The staged switch's cancel pins (DS-13.6; its own file — the journey
 * files sat near the 800-line ratchet). The staged frame's «Cancel the
 * switch» button (`settings_data_switch_cancel`) sends
 * POST /api/data-directory/switch/cancel with the operation id, and on ANY
 * settled outcome — cancelled, refused (`switch_unknown`), or an
 * unreadable answer — the frame's owner closes and the section's re-read
 * seam (`onSwitchCancelled`, the real section's usage bump) has fired:
 *
 * - the connect journey's staged stage (the frame the ONE
 *   OpenPreviewStage renders behind its accepted confirm);
 * - the move journey's completed panel (the frame the poll's completed
 *   transition renders, the operation id carried from the poll's closure).
 *
 * Harness: the journeys' shared shape — no paths/DBs or module doubles;
 * fetch restored per test and after the file (R3); the cancel wait is a
 * PARKED promise (the disabled-button pin), everything else waits on
 * resolved states; the i18n is uninitialized, so `t()` answers the raw
 * KEY. Wire paths are built from a drive constant — synthetic string
 * data, nothing on disk.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { useDomEnv } from "../../../../test/dom-env.js";

useDomEnv({ failOnNetwork: true });

const { render, fireEvent, waitFor, act } = await import("@testing-library/react");
const { DataFolderConnectFlow } = await import("./data-folder-connect-flow.js");
const { DataFolderMoveFlow } = await import("./data-folder-move-flow.js");

const originalFetch = globalThis.fetch;

const DRIVE = "D:";
const ACTIVE_ROOT = `${DRIVE}/vibe-current`;
const FOLDER = `${DRIVE}/vibe-open`;
const TARGET = `${DRIVE}/vibe-new`;

/** A managed arm — the override flag's source for the flows' mount read. */
const CAPABILITY = {
	status: "managed",
	installKind: "standalone",
	portableCopyAvailable: true,
	activeLocation: { path: ACTIVE_ROOT, kind: "default" },
	pendingSwitch: null,
	previousLocation: null,
	override: null,
	settingsFallback: null,
};

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** The connect arm's inspected answer for the picked folder. */
function connectInspected(): Record<string, unknown> {
	return {
		status: "inspected",
		action: "connect",
		previewId: "connect-binding-1",
		target: { spelled: FOLDER, real: FOLDER, exists: true, topLevelEntryCount: 2 },
		kind: "vt-library",
		library: { chatCount: 3, characterCount: 4, lastActivityAt: null, version: null, schemaOlder: false, libraryToken: null },
		parentCandidate: false,
	};
}

/** The move arm's inspected answer for the pre-picked folder. */
function moveInspected(): Record<string, unknown> {
	return {
		status: "inspected",
		action: "move",
		previewId: "move-binding-1",
		source: ACTIVE_ROOT,
		target: { spelled: TARGET, real: TARGET, exists: true, topLevelEntryCount: 0 },
		kind: "empty",
		subfolder: null,
		library: null,
		sourceBytes: 1000,
		requiredBytes: 1200,
		freeBytes: 4000,
	};
}

/** The lifecycle's completed answer — the copy published, the switch
 *  staged on TARGET. */
function completedStatus(): Record<string, unknown> {
	return {
		status: "completed",
		action: "move",
		filesCopied: 10,
		bytesCopied: 200,
		activeLocation: ACTIVE_ROOT,
		pendingLocation: TARGET,
		publishedLocation: TARGET,
		pendingChoiceRefusal: null,
		leftBehindBackups: [],
		restartRequired: true,
	};
}

type Route = (init?: RequestInit) => Response | Promise<Response>;

/** The one fetch boundary: the routes both journeys can ask on the way to
 *  a staged switch, plus the switch cancel itself, each answering what the
 *  test set (or failing loudly when unset — dom-env's failOnNetwork guard
 *  would). */
let capabilityRoute: Route | null = null;
let nativeDialogRoute: Route | null = null;
let inspectRoute: Route | null = null;
let confirmRoute: Route | null = null;
let statusRoute: Route | null = null;
let switchCancelRoute: Route | null = null;
let calls: Array<{ input: string; init?: RequestInit }> = [];

function requestBody(init?: RequestInit): Record<string, unknown> {
	try {
		const body: unknown = JSON.parse(String(init?.body ?? "{}"));
		return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

beforeEach(() => {
	capabilityRoute = null;
	nativeDialogRoute = null;
	inspectRoute = null;
	confirmRoute = null;
	statusRoute = null;
	switchCancelRoute = null;
	calls = [];
	sessionStorage.clear();
	type FetchImplementation = (
		input: Parameters<typeof fetch>[0],
		init?: Parameters<typeof fetch>[1],
	) => ReturnType<typeof fetch>;

	globalThis.fetch = Object.assign(
		mock<FetchImplementation>(async (input, init) => {
			const url = String(input);
			calls.push({ input: url, init });
			if (url === "/api/data-directory/capability") {
				if (!capabilityRoute) throw new Error(`unexpected capability ask: ${url}`);
				return capabilityRoute(init);
			}
			if (url.endsWith("/api/fs/native-dialog")) {
				if (!nativeDialogRoute) throw new Error(`unexpected native-dialog ask: ${url}`);
				return nativeDialogRoute(init);
			}
			if (url === "/api/data-directory/inspect") {
				if (!inspectRoute) throw new Error(`unexpected inspect ask: ${url}`);
				return inspectRoute(init);
			}
			if (url === "/api/data-directory/confirm") {
				if (!confirmRoute) throw new Error(`unexpected confirm ask: ${url}`);
				return confirmRoute(init);
			}
			if (url === "/api/data-directory/operations/status") {
				if (!statusRoute) throw new Error(`unexpected status ask: ${url}`);
				return statusRoute(init);
			}
			if (url === "/api/data-directory/switch/cancel") {
				if (!switchCancelRoute) throw new Error(`unexpected switch-cancel ask: ${url}`);
				return switchCancelRoute(init);
			}
			throw new Error(`unexpected fetch: ${url}`);
		}),
		{ preconnect: originalFetch.preconnect },
	);
	// The defaults every test's mount reads: the managed arm (override off).
	capabilityRoute = () => jsonResponse(CAPABILITY);
});

afterEach(() => {
	globalThis.fetch = originalFetch;
});

afterAll(() => {
	globalThis.fetch = originalFetch;
});

/** The cancel button's control — the attribute view (R8: plain DOM checks,
 *  no jest-dom matchers). */
function cancelButton(view: { baseElement: HTMLElement }): HTMLButtonElement | null {
	return view.baseElement.querySelector<HTMLButtonElement>("button");
}

/** The section's re-read bump, as the real section wires it
 *  (`setUsageReload`) — one array counting the calls. */
function bumpCounter(): { onSwitchCancelled: () => void; bumps: number[] } {
	const bumps: number[] = [];
	return { onSwitchCancelled: () => bumps.push(1), bumps };
}

describe("the staged switch's cancel — the connect journey's staged frame", () => {
	it("the button sends the switch cancel with the operation id, disables while it waits, and the settled answer closes the stage", async () => {
		// The cancel parks until the test releases it — the disabled state is
		// read while the request is genuinely in flight.
		const parked: { release: ((body: Record<string, unknown>) => void) | null } = { release: null };
		switchCancelRoute = () =>
			new Promise<Response>((resolve) => {
				parked.release = (body) => resolve(jsonResponse(body));
			});
		nativeDialogRoute = () => jsonResponse({ path: FOLDER });
		inspectRoute = () => jsonResponse(connectInspected());
		confirmRoute = () => jsonResponse({ status: "accepted", action: "connect", operationId: "op-connect-cancel-1", restartRequired: true });
		const { bumps, onSwitchCancelled } = bumpCounter();
		const view = render(
			<DataFolderConnectFlow
				request={{ kind: "pick" }}
				onRequestConsumed={() => {}}
				onMoveHere={() => {}}
				onFinalizingChange={() => {}}
				onSwitchCancelled={onSwitchCancelled}
			/>,
		);
		// The confirm stages the switch — the staged frame with its cancel.
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_open_confirm"));
		fireEvent.click(view.getByText("settings_data_open_confirm"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_switch_staged_title"));
		expect(view.baseElement.textContent).toContain("settings_data_switch_cancel");
		// The press: the request parks, the button disables while it waits.
		const before = calls.filter((call) => call.input === "/api/data-directory/switch/cancel").length;
		fireEvent.click(view.getByText("settings_data_switch_cancel"));
		await waitFor(() => expect(calls.filter((call) => call.input === "/api/data-directory/switch/cancel").length).toBe(before + 1));
		expect(parked.release).not.toBeNull();
		const control = cancelButton(view);
		if (control === null) throw new Error("the staged frame's cancel button is not in the DOM");
		expect(control.disabled).toBe(true);
		// The settled answer: the stage closes — the block's ordinary state —
		// and the section's re-read fired, with the operation id on the wire.
		if (parked.release === null) throw new Error("the cancel ask never went out");
		parked.release({ status: "cancelled" });
		await act(async () => {});
		await waitFor(() => expect(view.baseElement.textContent).toBe(""));
		expect(bumps).toEqual([1]);
		expect(requestBody(calls.find((call) => call.input === "/api/data-directory/switch/cancel")?.init)).toEqual({
			operationId: "op-connect-cancel-1",
		});
	});

	it("a refused cancel (`switch_unknown`) is a settled outcome too — the stage still closes and the re-read still fires", async () => {
		switchCancelRoute = () => jsonResponse({ status: "refused", refusal: { code: "switch_unknown" } });
		nativeDialogRoute = () => jsonResponse({ path: FOLDER });
		inspectRoute = () => jsonResponse(connectInspected());
		confirmRoute = () => jsonResponse({ status: "accepted", action: "connect", operationId: "op-connect-cancel-2", restartRequired: true });
		const { bumps, onSwitchCancelled } = bumpCounter();
		const view = render(
			<DataFolderConnectFlow
				request={{ kind: "pick" }}
				onRequestConsumed={() => {}}
				onMoveHere={() => {}}
				onFinalizingChange={() => {}}
				onSwitchCancelled={onSwitchCancelled}
			/>,
		);
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_open_confirm"));
		fireEvent.click(view.getByText("settings_data_open_confirm"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_switch_staged_title"));
		fireEvent.click(view.getByText("settings_data_switch_cancel"));
		await waitFor(() => expect(view.baseElement.textContent).toBe(""));
		expect(bumps).toEqual([1]);
	});
});

describe("the staged switch's cancel — the move journey's completed panel", () => {
	it("the panel's frame sends the switch cancel with the carried operation id, and the settled answer closes the panel", async () => {
		switchCancelRoute = () => jsonResponse({ status: "cancelled" });
		inspectRoute = () => jsonResponse(moveInspected());
		confirmRoute = () => jsonResponse({ status: "accepted", action: "move", operationId: "op-move-cancel-1", restartRequired: true });
		statusRoute = () => jsonResponse(completedStatus());
		const { bumps, onSwitchCancelled } = bumpCounter();
		const view = render(
			<DataFolderMoveFlow
				request={{ kind: "folder", path: TARGET }}
				onRequestConsumed={() => {}}
				onFinalizingChange={() => {}}
				onSwitchCancelled={onSwitchCancelled}
			/>,
		);
		// The preview confirms into the poll; the first answer is already the
		// completed arm — the completed panel renders the ONE staged frame.
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_confirm"));
		fireEvent.click(view.getByText("settings_data_move_confirm"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_switch_staged_title"));
		expect(view.baseElement.textContent).toContain("settings_data_switch_cancel");
		fireEvent.click(view.getByText("settings_data_switch_cancel"));
		// The settled answer closes the panel and clears the stored operation,
		// so a reopened section does not resurrect it; the re-read fired.
		await waitFor(() => expect(view.baseElement.textContent).toBe(""));
		expect(sessionStorage.length).toBe(0);
		expect(bumps).toEqual([1]);
		expect(requestBody(calls.find((call) => call.input === "/api/data-directory/switch/cancel")?.init)).toEqual({
			operationId: "op-move-cancel-1",
		});
	});
});
