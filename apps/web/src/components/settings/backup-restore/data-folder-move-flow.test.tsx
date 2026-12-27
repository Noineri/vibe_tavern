/**
 * The move journey's component tests (DS-13 part 2), over the part-1
 * harness's shape: no paths/DBs or module doubles; fetch restored per test
 * and after the file (R3); waits are resolved states; the i18n is
 * uninitialized, so `t()` answers the raw KEY and the assertions below are
 * key-based. The journey is entered with a PRE-PICKED folder (the
 * `{kind:"folder"}` request — part 3's entry) so no test needs the native
 * dialog except the one that pins it.
 *
 * Pinned here, per the supervisor's ruling of 2026-12-27 and the plan's
 * lines 130–132:
 * - (a) a move inspect answering `vt-library` renders the open preview for
 *   that folder and confirms the CONNECT binding;
 * - (b) for such a target the move confirm is NOT offered and no MOVE
 *   binding is ever sent;
 * - (c) a connect-arm refusal inside the stage shows its sentence;
 * - the move preview describes the actual operation (from/to, size,
 *   required, the subfolder's sentence) and confirms its binding ONCE (the
 *   duplicate-confirmation law: the dialog leaves the preview state on the
 *   settled answer, so a second send is impossible);
 * - the running panel renders the five steps with the counter and the stop
 *   asks the cancellation, the poll answering `stopped`;
 * - the failed panel names the agreed cause, its hint, and the untouched
 *   fact, with «Try again» re-inspecting the same folder;
 * - the panel restores from the stored operation id after a reopen and
 *   arms the finalizing hold in the switching phase.
 * Wire paths are built from a drive constant — synthetic string data,
 * nothing on disk.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { useDomEnv } from "../../../../test/dom-env.js";

useDomEnv({ failOnNetwork: true });

const { render, fireEvent, waitFor } = await import("@testing-library/react");
const { DataFolderMoveFlow, MOVE_FAILURE_CAUSE_KEYS } = await import("./data-folder-move-flow.js");

const originalFetch = globalThis.fetch;

const DRIVE = "D:";
const ACTIVE_ROOT = `${DRIVE}/vibe-current`;
const TARGET = `${DRIVE}/vibe-new`;

/** A managed arm — the override flag's source for the flow's mount read. */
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

/** The move arm's inspected answers the per-test overrides name. */
function moveInspected(overrides: Record<string, unknown> = {}): Record<string, unknown> {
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
		...overrides,
	};
}

/** The connect arm's inspected answer for the same folder. */
function connectInspected(previewId: string): Record<string, unknown> {
	return {
		status: "inspected",
		action: "connect",
		previewId,
		target: { spelled: TARGET, real: TARGET, exists: true, topLevelEntryCount: 2 },
		kind: "vt-library",
		library: { chatCount: 3, characterCount: 4, lastActivityAt: null, version: null, schemaOlder: false, libraryToken: null },
		parentCandidate: false,
	};
}

/** The lifecycle's running answer for a phase and counters. */
function runningStatus(phase: string, filesDone = 0, filesTotal: number | null = null): Record<string, unknown> {
	return {
		status: "running",
		action: "move",
		phase,
		filesDone,
		filesTotal,
		bytesDone: 100,
		bytesTotal: filesTotal === null ? null : 200,
		activeLocation: ACTIVE_ROOT,
		pendingLocation: null,
		restartRequired: true,
	};
}

type Route = (init?: RequestInit) => Response;

/** The one fetch boundary: the six routes the journey can ask, each
 *  answering what the test set (or failing loudly when unset — dom-env's
 *  failOnNetwork guard would). The inspect route reads the request's
 *  action, since the move flow and the open stage hit it in turn. */
let capabilityRoute: Route | null = null;
let nativeDialogRoute: Route | null = null;
let inspectRoute: Route | null = null;
let confirmRoute: Route | null = null;
let statusRoute: Route | null = null;
let cancelRoute: Route | null = null;
let calls: Array<{ input: string; init?: RequestInit }> = [];

function requestAction(init?: RequestInit): string {
	try {
		const body: unknown = JSON.parse(String(init?.body ?? "{}"));
		return typeof body === "object" && body !== null && typeof (body as Record<string, unknown>).action === "string"
			? (body as Record<string, string>).action
			: "";
	} catch {
		return "";
	}
}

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
	cancelRoute = null;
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
			if (url === "/api/data-directory/operations/cancel") {
				if (!cancelRoute) throw new Error(`unexpected cancel ask: ${url}`);
				return cancelRoute(init);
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

/** Render the journey with a pre-picked folder (part 3's entry shape). */
function renderFlow(path: string) {
	const consumed: number[] = [];
	const holds: boolean[] = [];
	const view = render(
		<DataFolderMoveFlow
			request={{ kind: "folder", path }}
			onRequestConsumed={() => consumed.push(1)}
			onFinalizingChange={(active) => holds.push(active)}
		/>,
	);
	return { view, consumed, holds };
}

describe("DataFolderMoveFlow", () => {
	it("a recognized library target renders the open preview and confirms the CONNECT binding; the move binding is dropped", async () => {
		const inspectBodies: string[] = [];
		inspectRoute = (init) => {
			inspectBodies.push(requestAction(init));
			return jsonResponse(requestAction(init) === "move" ? moveInspected({ kind: "vt-library", library: connectInspected("x").library }) : connectInspected("connect-binding-1"));
		};
		const confirmBodies: Array<Record<string, unknown>> = [];
		confirmRoute = (init) => {
			confirmBodies.push(requestBody(init));
			return jsonResponse({ status: "accepted", action: "connect", operationId: "op-connect-1", restartRequired: true });
		};
		const { view } = renderFlow(TARGET);
		// The open preview's title, never the move preview's (no move confirm
		// offered for a recognized library — the move binding is dropped).
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_open_preview_title"));
		expect(view.baseElement.textContent).not.toContain("settings_data_move_preview_title");
		expect(view.baseElement.textContent).not.toContain("settings_data_move_confirm");
		expect(view.baseElement.textContent).toContain("settings_data_open_no_copy");
		// Confirming sends the CONNECT binding — never the move one.
		fireEvent.click(view.getByText("settings_data_open_confirm"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_switch_staged_title"));
		expect(confirmBodies).toEqual([{ previewId: "connect-binding-1" }]);
		expect(confirmBodies.some((body) => body.previewId === "move-binding-1")).toBe(false);
		// The stage inspected the folder as connect, exactly once beside the
		// move detection.
		expect(inspectBodies).toEqual(["move", "connect"]);
	});

	it("a connect-arm refusal inside the stage shows its sentence", async () => {
		inspectRoute = (init) =>
			jsonResponse(
				requestAction(init) === "move"
					? moveInspected({ kind: "vt-library", library: connectInspected("x").library })
					: { status: "refused", action: "connect", refusal: { code: "folder_in_use", path: TARGET } },
			);
		const { view } = renderFlow(TARGET);
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_open_refused_title"));
		expect(view.baseElement.textContent).toContain("settings_data_open_refused_in_use");
	});

	it("the move preview describes the operation and confirms its binding once", async () => {
		let confirmCount = 0;
		inspectRoute = () => jsonResponse(moveInspected());
		confirmRoute = () => {
			confirmCount += 1;
			return jsonResponse({ status: "accepted", action: "move", operationId: "op-move-1", restartRequired: true });
		};
		statusRoute = () => jsonResponse(runningStatus("copying", 5, 10));
		const { view } = renderFlow(TARGET);
		// The preview's facts: from, to, the sizes, the sentences.
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_preview_title"));
		expect(view.baseElement.textContent).toContain(ACTIVE_ROOT);
		expect(view.baseElement.textContent).toContain(TARGET);
		expect(view.baseElement.textContent).toContain("settings_data_move_carries");
		expect(view.baseElement.textContent).toContain("settings_data_move_keeps_original");
		expect(view.baseElement.textContent).toContain("settings_data_move_restarts");
		// The confirm: the ONE binding, then the dialog leaves the preview
		// state — the running panel replaces it and no second confirm can go.
		fireEvent.click(view.getByText("settings_data_move_confirm"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_progress_lead"));
		expect(confirmCount).toBe(1);
		expect(view.baseElement.textContent).not.toContain("settings_data_move_confirm");
		// The running panel: the five steps and the counter on the copying row
		// — the counter rides the first poll answer, so it waits for it.
		expect(view.baseElement.textContent).toContain("settings_data_move_step_snapshot");
		expect(view.baseElement.textContent).toContain("settings_data_move_step_copying");
		expect(view.baseElement.textContent).toContain("settings_data_move_step_switching");
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_restore_progress_files"));
	});

	it("the stop asks the cancellation and the poll answers stopped", async () => {
		let stopped = false;
		inspectRoute = () => jsonResponse(moveInspected());
		confirmRoute = () => jsonResponse({ status: "accepted", action: "move", operationId: "op-move-2", restartRequired: true });
		statusRoute = () => jsonResponse(stopped ? { status: "stopped", action: "move" } : runningStatus("copying", 5, 10));
		cancelRoute = (init) => {
			expect(requestBody(init).operationId).toBe("op-move-2");
			stopped = true;
			return jsonResponse({ status: "cancel_requested" });
		};
		const { view } = renderFlow(TARGET);
		// Confirm first — the stop lives on the running panel.
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_confirm"));
		fireEvent.click(view.getByText("settings_data_move_confirm"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_stop"));
		fireEvent.click(view.getByText("settings_data_move_stop"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_stopped_title"));
		expect(view.baseElement.textContent).toContain("settings_data_move_stopped_body");
	});

	it("the failed panel names the agreed cause, its hint, and the untouched fact; try again re-inspects", async () => {
		let inspectCount = 0;
		inspectRoute = () => {
			inspectCount += 1;
			return jsonResponse(moveInspected());
		};
		confirmRoute = () => jsonResponse({ status: "accepted", action: "move", operationId: "op-move-3", restartRequired: true });
		statusRoute = () =>
			jsonResponse({ status: "failed", action: "move", refusal: { code: "disk_full", requiredBytes: 1200, freeBytes: 300 }, partialCopyPath: null });
		const { view } = renderFlow(TARGET);
		// Confirm first — the failed panel is a terminal state of the run.
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_confirm"));
		fireEvent.click(view.getByText("settings_data_move_confirm"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_failed_title"));
		// The {cause} slot's mapping: the title interpolates only under a
		// real i18n (this harness's raw-key t() drops params), so the cause
		// table is pinned directly — disk_full names its agreed sentence.
		expect(MOVE_FAILURE_CAUSE_KEYS.disk_full).toBe("settings_data_move_cause_disk_full");
		expect(view.baseElement.textContent).toContain("settings_data_move_hint_disk_full");
		expect(view.baseElement.textContent).toContain("settings_data_move_failed_untouched");
		// «Попробовать снова» re-inspects the same folder — a fresh binding.
		const before = inspectCount;
		fireEvent.click(view.getByText("settings_data_try_again"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_preview_title"));
		expect(inspectCount).toBe(before + 1);
	});

	it("the panel restores from the stored operation and arms the finalizing hold in the switching phase", async () => {
		sessionStorage.setItem("vt-data-directory-move-operation", JSON.stringify({ operationId: "op-move-9", target: TARGET }));
		statusRoute = () => jsonResponse(runningStatus("switching"));
		const holds: boolean[] = [];
		const view = render(
			<DataFolderMoveFlow request={null} onRequestConsumed={() => {}} onFinalizingChange={(active) => holds.push(active)} />,
		);
		// The restored panel — no request needed, the stored id re-arms it;
		// the switching phase arms the finalizing hold once the poll lands.
		await waitFor(() => expect(holds).toContain(true));
		expect(view.baseElement.textContent).toContain("settings_data_move_progress_lead");
	});
});
