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
 *
 * forks: 1 — data-folder-move-flow.refusals.test.tsx (the DS-13.5 refusal
 * pins; this file sat at the 800-line ratchet when they arrived).
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { useDomEnv } from "../../../../test/dom-env.js";

useDomEnv({ failOnNetwork: true });

const { render, fireEvent, waitFor, act } = await import("@testing-library/react");
const { DataFolderMoveFlow, MOVE_FAILURE_CAUSE_KEYS } = await import("./data-folder-move-flow.js");
const { LocaleProvider } = await import("../../../i18n/context.js");
const { i18next, initI18n } = await import("../../../i18n/i18n.js");

const originalFetch = globalThis.fetch;
const originalLanguage = i18next.language;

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
		publishedLocation: null,
		restartRequired: true,
	};
}

type Route = (init?: RequestInit) => Response | Promise<Response>;

/** The one fetch boundary: the seven routes the journey can ask (the
 *  staged frame's switch cancel joined at DS-13.6), each answering what
 *  the test set (or failing loudly when unset — dom-env's failOnNetwork
 *  guard would). The inspect route reads the request's action, since the
 *  move flow and the open stage hit it in turn. */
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

afterAll(async () => {
	globalThis.fetch = originalFetch;
	// The RU block initialized the real i18n — the language is restored so
	// sibling files keep their own i18n expectations (R13).
	if (i18next.isInitialized) await i18next.changeLanguage(originalLanguage || "en");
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

/** Render the journey from the block's pick action — the native dialog is
 *  the entry (the `{kind:"pick"}` request), its route answers per test. */
function renderPick() {
	const consumed: number[] = [];
	const holds: boolean[] = [];
	const view = render(
		<DataFolderMoveFlow
			request={{ kind: "pick" }}
			onRequestConsumed={() => consumed.push(1)}
			onFinalizingChange={(active) => holds.push(active)}
		/>,
	);
	return { view, consumed, holds };
}

/** Render the journey under the REAL ru locale — the unit's self-check that
 *  the screens render the agreed sentences, not only their keys. `initI18n`
 *  is idempotent; the afterAll restores the language. */
async function renderRu(path: string) {
	initI18n("ru");
	await i18next.changeLanguage("ru");
	const view = render(
		<LocaleProvider initialLocale="ru">
			<DataFolderMoveFlow request={{ kind: "folder", path }} onRequestConsumed={() => {}} onFinalizingChange={() => {}} />
		</LocaleProvider>,
	);
	return { view };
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
		const status: { release: (() => void) | null } = { release: null };
		inspectRoute = () => jsonResponse(moveInspected());
		confirmRoute = () => jsonResponse({ status: "accepted", action: "move", operationId: "op-move-2", restartRequired: true });
		statusRoute = () => new Promise<Response>((resolve) => {
			status.release = () => resolve(jsonResponse({ status: "stopped", action: "move" }));
		});
		cancelRoute = (init) => {
			expect(requestBody(init).operationId).toBe("op-move-2");
			if (status.release === null) throw new Error("the status request never went out");
			status.release();
			return jsonResponse({ status: "cancel_requested" });
		};
		const { view } = renderFlow(TARGET);
		// Confirm first — the stop lives on the running panel.
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_confirm"));
		fireEvent.click(view.getByText("settings_data_move_confirm"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_stop"));
		await waitFor(() => expect(status.release).not.toBeNull());
		fireEvent.click(view.getByText("settings_data_move_stop"));
		// The stop only requests the cancellation; the panel flips when the
		// status poll answers `stopped` (RESTORE_PROGRESS_POLL_INTERVAL_MS =
		// 1s — the flow's own documented shape), so the wait must cover a
		// full poll cadence like the section's other poll-driven waits.
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_stopped_title"), { timeout: 3000 });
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
		// DS-13.5: the copy walk's and the staging conflict's own sentences
		// ride the {cause} table — the failed panel can meet both mints.
		expect(MOVE_FAILURE_CAUSE_KEYS.unmappable_path).toBe("settings_data_refused_unmappable_path");
		expect(MOVE_FAILURE_CAUSE_KEYS.newer_stamp_unreadable).toBe("settings_data_refused_newer_stamp");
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

	it("an unrelated-contents destination previews the dedicated subfolder: the sentence, the To suffix, and the subfolder confirm", async () => {
		const SUBFOLDER_PATH = `${TARGET}/VibeTavern`;
		const confirmBodies: Array<Record<string, unknown>> = [];
		inspectRoute = () =>
			jsonResponse(
				moveInspected({
					kind: "unrelated-contents",
					target: { spelled: TARGET, real: TARGET, exists: true, topLevelEntryCount: 5 },
					subfolder: { name: "VibeTavern", path: SUBFOLDER_PATH },
				}),
			);
		confirmRoute = (init) => {
			confirmBodies.push(requestBody(init));
			return jsonResponse({ status: "accepted", action: "move", operationId: "op-move-4", restartRequired: true });
		};
		statusRoute = () => jsonResponse(runningStatus("copying", 5, 10));
		const { view } = renderFlow(TARGET);
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_preview_title"));
		// The dedicated-child sentence rides as its own point row, and the To
		// row spells the new subfolder beside the chosen folder (the
		// corrections' item 3). The suffix key rides ONLY in the To row, so
		// the substring pin cannot be satisfied without it.
		expect(view.queryByText("settings_data_move_subfolder", { exact: true })).not.toBeNull();
		expect(view.baseElement.textContent).toContain("settings_data_move_subfolder_new");
		expect(view.baseElement.textContent).toContain(SUBFOLDER_PATH);
		// The confirm names the subfolder destination; the plain label is not
		// on this dialog.
		expect(view.queryByText("settings_data_move_confirm", { exact: true })).toBeNull();
		fireEvent.click(view.getByText("settings_data_move_confirm_subfolder"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_progress_lead"));
		expect(confirmBodies).toEqual([{ previewId: "move-binding-1" }]);
		// The stored restart target is the SUBFOLDER the run copies into, so
		// the reopen restore names the real destination.
		const stored = JSON.parse(sessionStorage.getItem("vt-data-directory-move-operation") ?? "{}") as Record<string, string>;
		expect(stored.target).toBe(SUBFOLDER_PATH);
	});

	it("the pick entry drives the native dialog and inspects the picked path", async () => {
		const inspectBodies: Array<Record<string, unknown>> = [];
		nativeDialogRoute = () => jsonResponse({ path: TARGET });
		inspectRoute = (init) => {
			inspectBodies.push(requestBody(init));
			return jsonResponse(moveInspected());
		};
		const { view, consumed } = renderPick();
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_preview_title"));
		expect(inspectBodies).toEqual([{ action: "move", path: TARGET }]);
		expect(consumed).toEqual([1]);
	});

	it("a cancelled chooser performs no work: no inspection, the journey stays closed", async () => {
		// The dialog answer's release lives in a box — a bare `let` narrows
		// from its null initializer and the route's assignment is invisible
		// to control flow (the DS-12.2 lesson).
		const dialog: { release: ((body: Record<string, unknown>) => void) | null } = { release: null };
		nativeDialogRoute = () =>
			new Promise<Response>((resolve) => {
				dialog.release = (body) => resolve(jsonResponse(body));
			});
		let inspectCount = 0;
		inspectRoute = () => {
			inspectCount += 1;
			return jsonResponse(moveInspected());
		};
		const { view } = renderPick();
		// The dialog ask is in flight; the journey renders nothing meanwhile.
		await waitFor(() => expect(dialog.release).not.toBeNull());
		expect(view.baseElement.textContent).toBe("");
		// The chooser cancelled — the journey closes the way the recovery
		// surface's no_selection does: no inspection, both locations
		// untouched.
		if (dialog.release === null) throw new Error("the dialog ask never went out");
		dialog.release({ cancelled: true });
		await act(async () => {});
		expect(inspectCount).toBe(0);
		expect(view.baseElement.textContent).toBe("");
	});

	it("an unavailable chooser stands the local pick frame up — no work until a typed path is confirmed (DS-13.6)", async () => {
		const dialog: { release: ((body: Record<string, unknown>) => void) | null } = { release: null };
		nativeDialogRoute = () =>
			new Promise<Response>((resolve) => {
				dialog.release = (body) => resolve(jsonResponse(body));
			});
		let inspectCount = 0;
		inspectRoute = () => {
			inspectCount += 1;
			return jsonResponse(moveInspected());
		};
		const { view } = renderPick();
		await waitFor(() => expect(dialog.release).not.toBeNull());
		if (dialog.release === null) throw new Error("the dialog ask never went out");
		dialog.release({ available: false });
		// The frame replaces the missing dialog (this journey's own title);
		// on its own it performs no work — nothing is inspected until the
		// user types and confirms (the frame's own tests drive that hand-off).
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_pick_title"));
		expect(inspectCount).toBe(0);
	});

	it("while the override variable sets the folder, the preview carries the override note", async () => {
		capabilityRoute = () => jsonResponse({ ...CAPABILITY, override: { source: "user-env" } });
		// The inspection's release lives in a box (the DS-12.2 lesson — a
		// bare `let` narrows from its null initializer).
		const parked: { release: (() => void) | null } = { release: null };
		inspectRoute = () =>
			new Promise<Response>((resolve) => {
				parked.release = () => resolve(jsonResponse(moveInspected()));
			});
		// The section mounts the flow idle; the capability read settles first
		// (the settings section reads it at mount). The user-driven request
		// arrives in a LATER render — the production order — because the
		// request effect's closure carries that render's override flag.
		const view = render(
			<DataFolderMoveFlow request={null} onRequestConsumed={() => {}} onFinalizingChange={() => {}} />,
		);
		await act(async () => {});
		view.rerender(<DataFolderMoveFlow request={{ kind: "folder", path: TARGET }} onRequestConsumed={() => {}} onFinalizingChange={() => {}} />);
		await waitFor(() => expect(parked.release).not.toBeNull());
		if (parked.release === null) throw new Error("the inspection never went out");
		parked.release();
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_preview_title"));
		expect(view.queryByText("settings_data_move_override_note", { exact: true })).not.toBeNull();
	});

	it("the completed panel renders the staged frame, its override sentence included while the variable is set", async () => {
		capabilityRoute = () => jsonResponse({ ...CAPABILITY, override: { source: "user-env" } });
		inspectRoute = () => jsonResponse(moveInspected());
		confirmRoute = () => jsonResponse({ status: "accepted", action: "move", operationId: "op-move-5", restartRequired: true });
		statusRoute = () =>
			jsonResponse({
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
			});
		const { view } = renderFlow(TARGET);
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_confirm"));
		fireEvent.click(view.getByText("settings_data_move_confirm"));
		// The ONE staged frame: the title, the body naming the folder the next
		// start opens, and — while the variable sets the folder — the waiting
		// switch's sentence (the corrections' item 8).
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_switch_staged_title"));
		expect(view.baseElement.textContent).toContain("settings_data_switch_staged_body");
		expect(view.queryByText("settings_data_switch_staged_override_body", { exact: true })).not.toBeNull();
	});

	// ── DS-13 part 3: the stage's way forward (the mockup's section 3) ──

	it("the stage's refusal frame carries «Back» and the code's action; try again re-inspects the folder", async () => {
		let inspectCount = 0;
		const connectActions: string[] = [];
		inspectRoute = (init) => {
			inspectCount += 1;
			const action = requestAction(init);
			if (action === "connect") connectActions.push(action);
			return jsonResponse(
				action === "move"
					? moveInspected({ kind: "vt-library", library: connectInspected("x").library })
					: { status: "refused", action: "connect", refusal: { code: "folder_in_use", path: TARGET } },
			);
		};
		const { view } = renderFlow(TARGET);
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_open_refused_title"));
		expect(view.baseElement.textContent).toContain("settings_data_open_refused_in_use");
		// The mockup's caption: «Back» on every refusal, plus the code's own
		// action — in_use names "try again". No bare Close remains.
		expect(view.queryByText("back", { exact: true })).not.toBeNull();
		expect(view.queryByText("settings_data_try_again", { exact: true })).not.toBeNull();
		expect(view.queryByText("close", { exact: true })).toBeNull();
		// «Try again» re-runs the CONNECT inspection — a fresh binding, the
		// frame stays on the same folder.
		const before = inspectCount;
		fireEvent.click(view.getByText("settings_data_try_again"));
		await waitFor(() => expect(inspectCount).toBe(before + 1));
		expect(connectActions).toEqual(["connect", "connect"]);
		expect(view.baseElement.textContent).toContain("settings_data_open_refused_in_use");
	});

	it("the unavailable refusal puts «Retry» first and spells the way back «Choose another», which re-opens the picker", async () => {
		let dialogAsks = 0;
		nativeDialogRoute = () => {
			dialogAsks += 1;
			return jsonResponse({ cancelled: true });
		};
		inspectRoute = (init) =>
			jsonResponse(
				requestAction(init) === "move"
					? moveInspected({ kind: "vt-library", library: connectInspected("x").library })
					: { status: "refused", action: "connect", refusal: { code: "folder_unavailable", path: TARGET } },
			);
		const { view } = renderFlow(TARGET);
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_open_refused_unavailable"));
		// The mockup's unavailable panel: «Retry» (re-inspect) left of the
		// ghost «Choose another» that takes the back slot.
		expect(view.queryByText("retry", { exact: true })).not.toBeNull();
		expect(view.queryByText("settings_data_choose_another", { exact: true })).not.toBeNull();
		// «Choose another» re-opens the caller's picker; the cancelled chooser
		// performs no work — the journey stands down, nothing re-inspected.
		fireEvent.click(view.getByText("settings_data_choose_another"));
		await waitFor(() => expect(dialogAsks).toBe(1));
		expect(view.baseElement.textContent).toBe("");
	});

	it("the empty frame's way back is «Choose another», and «Move here» hands the folder to the move preview", async () => {
		const inspectBodies: Array<{ action: string }> = [];
		let moveAsks = 0;
		inspectRoute = (init) => {
			const action = requestAction(init);
			inspectBodies.push({ action });
			if (action === "move") {
				// The first move ask detects the folder as a library (the stage
				// opens); the hand-off's second ask finds it empty — the move
				// preview opens for it.
				moveAsks += 1;
				return jsonResponse(
					moveAsks === 1
						? moveInspected({ kind: "vt-library", library: connectInspected("x").library })
						: moveInspected(),
				);
			}
			return jsonResponse({
				status: "inspected",
				action: "connect",
				previewId: "connect-empty-1",
				target: { spelled: TARGET, real: TARGET, exists: true, topLevelEntryCount: 0 },
				kind: "empty",
				library: null,
				parentCandidate: false,
			});
		};
		const { view } = renderFlow(TARGET);
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_open_empty_title"));
		expect(view.queryByText("settings_data_choose_another", { exact: true })).not.toBeNull();
		// «Move here» closes the stage and runs the move arm's inspection of
		// the same folder — the corrections' item 4 move preview opens.
		fireEvent.click(view.getByText("settings_data_open_empty_move_here"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_preview_title"));
		expect(inspectBodies).toEqual([{ action: "move" }, { action: "connect" }, { action: "move" }]);
	});

	it("the preview renders the upgrade note when the recognized library's schema is older", async () => {
		inspectRoute = (init) =>
			jsonResponse(
				requestAction(init) === "move"
					? moveInspected({ kind: "vt-library", library: connectInspected("x").library })
					: {
							...connectInspected("connect-older-1"),
							library: { chatCount: 3, characterCount: 4, lastActivityAt: null, version: null, schemaOlder: true, libraryToken: null },
						},
			);
		const { view } = renderFlow(TARGET);
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_open_preview_title"));
		expect(view.baseElement.textContent).toContain("settings_data_open_older_note");
	});
});

describe("DataFolderMoveFlow — the RU interface", () => {
	it("the move preview and the running panel render the agreed RU sentences, the subfolder journey included", async () => {
		const SUBFOLDER_PATH = `${TARGET}/VibeTavern`;
		inspectRoute = () =>
			jsonResponse(
				moveInspected({
					kind: "unrelated-contents",
					target: { spelled: TARGET, real: TARGET, exists: true, topLevelEntryCount: 5 },
					subfolder: { name: "VibeTavern", path: SUBFOLDER_PATH },
				}),
			);
		confirmRoute = () => jsonResponse({ status: "accepted", action: "move", operationId: "op-ru-1", restartRequired: true });
		statusRoute = () => jsonResponse(runningStatus("copying", 5, 10));
		const { view } = await renderRu(TARGET);
		await waitFor(() => expect(view.baseElement.textContent).toContain("Перенести данные в эту папку?"));
		// The fact labels and the point sentences, verbatim (ui-texts.json):
		// the dedicated-subfolder journey spells every fact of item 3.
		expect(view.baseElement.textContent).toContain("Откуда");
		expect(view.baseElement.textContent).toContain("Куда");
		expect(view.baseElement.textContent).toContain("Объём:");
		expect(view.baseElement.textContent).toContain("Понадобится:");
		expect(view.baseElement.textContent).toContain("свободно на диске");
		expect(view.baseElement.textContent).toContain("В этой папке есть другие файлы, поэтому Vibe Tavern создаст в ней отдельную подпапку и не тронет остальное.");
		expect(view.baseElement.textContent).toContain("— новая подпапка внутри D:/vibe-new");
		expect(view.baseElement.textContent).toContain("Копируются чаты, персонажи, картинки, ключи API и настройки — всё, что есть в текущей папке.");
		expect(view.baseElement.textContent).toContain("Текущая папка остаётся на месте: место на диске D: не освобождается.");
		expect(view.baseElement.textContent).toContain("Когда копирование закончится, Vibe Tavern перезапустится, и новой папкой данных станет D:/vibe-new/VibeTavern.");
		fireEvent.click(view.getByText("Скопировать в подпапку"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("Копирую данные — это идёт в самом приложении; страницу можно закрыть."));
		expect(view.baseElement.textContent).toContain("Когда всё будет готово, Vibe Tavern закроется сама — запустите её заново, и откроется новая папка.");
		expect(view.baseElement.textContent).toContain("Если остановить сейчас, ничего не изменится — обе папки останутся как были.");
		expect(view.baseElement.textContent).toContain("Снимок базы данных");
		expect(view.baseElement.textContent).toContain("Подготовка файлов");
		expect(view.baseElement.textContent).toContain("Копирование файлов");
		expect(view.baseElement.textContent).toContain("Проверка копии");
		expect(view.baseElement.textContent).toContain("Подготовка переключения");
		expect(view.baseElement.textContent).toContain("Остановить");
	});

	it("the failed panel names the cause and its hint in RU", async () => {
		inspectRoute = () => jsonResponse(moveInspected());
		confirmRoute = () => jsonResponse({ status: "accepted", action: "move", operationId: "op-ru-2", restartRequired: true });
		statusRoute = () =>
			jsonResponse({ status: "failed", action: "move", refusal: { code: "disk_full", requiredBytes: 1200, freeBytes: 300 }, partialCopyPath: null });
		const { view } = await renderRu(TARGET);
		await waitFor(() => expect(view.baseElement.textContent).toContain("Скопировать и переключиться"));
		fireEvent.click(view.getByText("Скопировать и переключиться"));
		// The {cause} slot interpolates under the real locale: the title reads
		// as the agreed sentence with its agreed cause.
		await waitFor(() => expect(view.baseElement.textContent).toContain("Перенести данные не удалось: на диске не хватает места"));
		expect(view.baseElement.textContent).toContain("Освободите место или выберите другой диск.");
		expect(view.baseElement.textContent).toContain("Текущая папка не изменена, недописанная копия удалена.");
		expect(view.baseElement.textContent).toContain("Попробовать снова");
		expect(view.baseElement.textContent).toContain("Закрыть");
	});

	it("the completed panel renders the staged frame in RU, the override sentence included", async () => {
		capabilityRoute = () => jsonResponse({ ...CAPABILITY, override: { source: "user-env" } });
		inspectRoute = () => jsonResponse(moveInspected());
		confirmRoute = () => jsonResponse({ status: "accepted", action: "move", operationId: "op-ru-3", restartRequired: true });
		statusRoute = () =>
			jsonResponse({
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
			});
		const { view } = await renderRu(TARGET);
		await waitFor(() => expect(view.baseElement.textContent).toContain("Скопировать и переключиться"));
		fireEvent.click(view.getByText("Скопировать и переключиться"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("Переключение подготовлено"));
		expect(view.baseElement.textContent).toContain("После перезапуска Vibe Tavern откроет папку D:/vibe-new. Vibe Tavern сейчас закроется — запустите VT заново, чтобы переключиться.");
		expect(view.baseElement.textContent).toContain("Но папку данных задаёт переменная окружения — после перезапуска откроется прежняя папка, пока переменная на месте.");
	});

	it("the stopped panel and the stop ask render in RU", async () => {
		let stopped = false;
		inspectRoute = () => jsonResponse(moveInspected());
		confirmRoute = () => jsonResponse({ status: "accepted", action: "move", operationId: "op-ru-4", restartRequired: true });
		statusRoute = () => jsonResponse(stopped ? { status: "stopped", action: "move" } : runningStatus("copying", 5, 10));
		cancelRoute = () => {
			stopped = true;
			return jsonResponse({ status: "cancel_requested" });
		};
		const { view } = await renderRu(TARGET);
		await waitFor(() => expect(view.baseElement.textContent).toContain("Скопировать и переключиться"));
		fireEvent.click(view.getByText("Скопировать и переключиться"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("Остановить"));
		fireEvent.click(view.getByText("Остановить"));
		// The stop only requests the cancellation; the panel flips when the
		// status poll answers `stopped` (RESTORE_PROGRESS_POLL_INTERVAL_MS =
		// 1s — the flow's own documented shape), so the wait must cover a
		// full poll cadence like the section's other poll-driven waits.
		await waitFor(() => expect(view.baseElement.textContent).toContain("Остановлено"), { timeout: 3000 });
		expect(view.baseElement.textContent).toContain("Обе папки не изменены.");
		expect(view.baseElement.textContent).toContain("Закрыть");
	});

	it("the stage's refusal frame carries its way forward in RU: «← Назад» and the code's action", async () => {
		inspectRoute = (init) =>
			jsonResponse(
				requestAction(init) === "move"
					? moveInspected({ kind: "vt-library", library: connectInspected("x").library })
					: { status: "refused", action: "connect", refusal: { code: "folder_in_use", path: TARGET } },
			);
		const { view } = await renderRu(TARGET);
		await waitFor(() => expect(view.baseElement.textContent).toContain("Открыть не получится"));
		// The refusal's sentence and the way-forward pair, verbatim:
		// «Назад» rides the app's own back key (its arrow included — the
		// corrections' reuse list), the action is ui-texts' try-again.
		expect(view.baseElement.textContent).toContain("Эта папка сейчас открыта в другом работающем Vibe Tavern. Закройте его и попробуйте снова.");
		expect(view.queryByText("← Назад", { exact: true })).not.toBeNull();
		expect(view.queryByText("Попробовать снова", { exact: true })).not.toBeNull();
	});
});
