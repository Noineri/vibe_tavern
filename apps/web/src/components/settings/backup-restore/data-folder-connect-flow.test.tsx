/**
 * The connect journey's component tests (DS-13 part 3), over the part-2
 * harness's shape: no paths/DBs or module doubles; fetch restored per test
 * and after the file (R3); waits are resolved states; the i18n is
 * uninitialized, so `t()` answers the raw KEY and the assertions below are
 * key-based (the RU block renders the real sentences). The journey is
 * entered through the block's request (the `{kind:"pick"}` shape) — the
 * native dialog is the entry, its route answers per test.
 *
 * Pinned here, per the plan's line 131 and the mockup's section 3:
 * - the pick drives the native dialog and the picked folder opens the ONE
 *   open preview stage (the CONNECT inspection, the preview's facts, the
 *   confirm of the CONNECT binding, the staged frame);
 * - a cancelled or errored chooser performs no work — no inspection, both
 *   locations untouched (the plan's cancellation line); an unavailable one
 *   stands the local pick frame up (DS-13.6), which inspects only the typed
 *   path;
 * - an empty folder's «Move here» hands the folder to the caller's move
 *   journey entry (the corrections' item 4) and closes the stage;
 * - the refusal frame shows the cause and the way back to this journey's
 *   picker (choose-another re-opens it; a refused re-pick stands down);
 * - the staged switch arms the section's finalizing hold and the hold
 *   releases when the stage leaves;
 * - the RU interface renders the agreed sentences, the staged frame's
 *   override sentence included.
 * Wire paths are built from a drive constant — synthetic string data,
 * nothing on disk.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { useDomEnv } from "../../../../test/dom-env.js";

useDomEnv({ failOnNetwork: true });

const { render, fireEvent, waitFor, act } = await import("@testing-library/react");
const { DataFolderConnectFlow } = await import("./data-folder-connect-flow.js");
const { LocaleProvider } = await import("../../../i18n/context.js");
const { i18next, initI18n } = await import("../../../i18n/i18n.js");

/** The connect journey's request shape — the component's own exported type,
 *  restated locally so the helpers stay typed without a runtime import. */
type ConnectRequest = { readonly kind: "pick" } | null;

const originalFetch = globalThis.fetch;
const originalLanguage = i18next.language;

const DRIVE = "D:";
const ACTIVE_ROOT = `${DRIVE}/vibe-current`;
const FOLDER = `${DRIVE}/vibe-open`;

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

/** The connect arm's inspected answer for the picked folder. */
function connectInspected(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		status: "inspected",
		action: "connect",
		previewId: "connect-binding-1",
		target: { spelled: FOLDER, real: FOLDER, exists: true, topLevelEntryCount: 2 },
		kind: "vt-library",
		library: { chatCount: 3, characterCount: 4, lastActivityAt: null, version: null, schemaOlder: false, libraryToken: null },
		parentCandidate: false,
		...overrides,
	};
}

type Route = (init?: RequestInit) => Response | Promise<Response>;

/** The one fetch boundary: the five routes the journey can ask (it never
 *  polls; the staged frame's switch cancel joined at DS-13.6 — unset, it
 *  fails loudly like any unexpected ask), each answering what the test set
 *  (or failing loudly when unset — dom-env's failOnNetwork guard would). */
let capabilityRoute: Route | null = null;
let nativeDialogRoute: Route | null = null;
let inspectRoute: Route | null = null;
let confirmRoute: Route | null = null;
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
	calls = [];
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

/** Render the journey from the block's connect action. */
function renderFlow(request: ConnectRequest) {
	const consumed: number[] = [];
	const holds: boolean[] = [];
	const movedTo: string[] = [];
	const view = render(
		<DataFolderConnectFlow
			request={request}
			onRequestConsumed={() => consumed.push(1)}
			onMoveHere={(folderPath) => movedTo.push(folderPath)}
			onFinalizingChange={(active) => holds.push(active)}
		/>,
	);
	return { view, consumed, holds, movedTo };
}

/** Render the journey under the REAL ru locale — the unit's self-check that
 *  the screens render the agreed sentences, not only their keys. `initI18n`
 *  is idempotent; the afterAll restores the language. */
async function renderRu(request: ConnectRequest) {
	initI18n("ru");
	await i18next.changeLanguage("ru");
	const view = render(
		<LocaleProvider initialLocale="ru">
			<DataFolderConnectFlow request={request} onRequestConsumed={() => {}} onMoveHere={() => {}} onFinalizingChange={() => {}} />
		</LocaleProvider>,
	);
	return { view };
}

describe("DataFolderConnectFlow", () => {
	it("the pick drives the native dialog and the picked folder opens the ONE open preview stage; the confirm stages the switch and arms the hold", async () => {
		const inspectBodies: Array<Record<string, unknown>> = [];
		nativeDialogRoute = () => jsonResponse({ path: FOLDER });
		inspectRoute = (init) => {
			inspectBodies.push(requestBody(init));
			return jsonResponse(connectInspected());
		};
		const confirmBodies: Array<Record<string, unknown>> = [];
		confirmRoute = (init) => {
			confirmBodies.push(requestBody(init));
			return jsonResponse({ status: "accepted", action: "connect", operationId: "op-connect-1", restartRequired: true });
		};
		const { view, consumed, holds } = renderFlow({ kind: "pick" });
		// The stage's preview — the connect journey's own dialog, never the
		// move preview; the journey consumed its request.
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_open_preview_title"));
		expect(view.baseElement.textContent).not.toContain("settings_data_move_preview_title");
		expect(consumed).toEqual([1]);
		expect(inspectBodies).toEqual([{ action: "connect", path: FOLDER }]);
		expect(view.baseElement.textContent).toContain("settings_data_open_folder");
		expect(view.baseElement.textContent).toContain("settings_data_open_counts");
		expect(view.baseElement.textContent).toContain("settings_data_open_no_copy");
		expect(view.baseElement.textContent).toContain("settings_data_open_own_state");
		expect(view.baseElement.textContent).toContain("settings_data_open_restarts");
		// Confirming sends the CONNECT binding once — the staged frame is the
		// ONE StagedSwitchFrame, and the journey arms its hold behind it.
		fireEvent.click(view.getByText("settings_data_open_confirm"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_switch_staged_title"));
		expect(confirmBodies).toEqual([{ previewId: "connect-binding-1" }]);
		expect(view.baseElement.textContent).toContain("settings_data_switch_staged_body");
		await waitFor(() => expect(holds).toContain(true));
	});

	it("a cancelled chooser performs no work: no inspection, the journey stays closed", async () => {
		const dialog: { release: ((body: Record<string, unknown>) => void) | null } = { release: null };
		nativeDialogRoute = () =>
			new Promise<Response>((resolve) => {
				dialog.release = (body) => resolve(jsonResponse(body));
			});
		let inspectCount = 0;
		inspectRoute = () => {
			inspectCount += 1;
			return jsonResponse(connectInspected());
		};
		const { view } = renderFlow({ kind: "pick" });
		// The dialog ask is in flight; the journey renders nothing meanwhile.
		await waitFor(() => expect(dialog.release).not.toBeNull());
		expect(view.baseElement.textContent).toBe("");
		// The chooser cancelled — the plan's cancellation line: no work, both
		// locations untouched.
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
			return jsonResponse(connectInspected());
		};
		const { view } = renderFlow({ kind: "pick" });
		await waitFor(() => expect(dialog.release).not.toBeNull());
		if (dialog.release === null) throw new Error("the dialog ask never went out");
		dialog.release({ available: false });
		// The frame replaces the missing dialog (this journey's own title);
		// on its own it performs no work — nothing is inspected until the
		// user types and confirms (the frame's own tests drive that hand-off).
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_open_pick_title"));
		expect(inspectCount).toBe(0);
	});

	it("a chooser route that fails performs no work and stays closed", async () => {
		nativeDialogRoute = () => {
			throw new Error("the chooser could not open");
		};
		let inspectCount = 0;
		inspectRoute = () => {
			inspectCount += 1;
			return jsonResponse(connectInspected());
		};
		const { view } = renderFlow({ kind: "pick" });
		await act(async () => {});
		expect(inspectCount).toBe(0);
		expect(view.baseElement.textContent).toBe("");
	});

	it("an empty folder's «Move here» hands the folder to the move journey and closes the stage", async () => {
		const dialog: { release: ((body: Record<string, unknown>) => void) | null } = { release: null };
		nativeDialogRoute = () =>
			new Promise<Response>((resolve) => {
				dialog.release = (body) => resolve(jsonResponse(body));
			});
		inspectRoute = () =>
			jsonResponse(
				connectInspected({
					previewId: "connect-empty-1",
					kind: "empty",
					library: null,
					target: { spelled: FOLDER, real: FOLDER, exists: true, topLevelEntryCount: 0 },
				}),
			);
		const { view, movedTo } = renderFlow({ kind: "pick" });
		await waitFor(() => expect(dialog.release).not.toBeNull());
		if (dialog.release === null) throw new Error("the dialog ask never went out");
		dialog.release({ path: FOLDER });
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_open_empty_title"));
		expect(view.baseElement.textContent).toContain("settings_data_open_empty_body");
		fireEvent.click(view.getByText("settings_data_open_empty_move_here"));
		// The corrections' item 4: the folder goes to the move journey (the
		// section's pre-picked move request) — and the stage closed.
		expect(movedTo).toEqual([FOLDER]);
		await waitFor(() => expect(view.baseElement.textContent).toBe(""));
	});

	it("the refusal frame names the cause, and «Choose another» re-opens this journey's picker", async () => {
		let dialogAsks = 0;
		nativeDialogRoute = () => {
			dialogAsks += 1;
			return jsonResponse(dialogAsks === 1 ? { path: FOLDER } : { cancelled: true });
		};
		let inspectCount = 0;
		inspectRoute = () => {
			inspectCount += 1;
			return jsonResponse({ status: "refused", action: "connect", refusal: { code: "current_folder", path: FOLDER } });
		};
		const { view } = renderFlow({ kind: "pick" });
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_open_refused_title"));
		expect(view.baseElement.textContent).toContain("settings_data_open_refused_current");
		// The way back is this journey's picker: a second dialog ask; the
		// cancelled re-pick stands down with no second inspection.
		fireEvent.click(view.getByText("back", { exact: true }));
		await waitFor(() => expect(dialogAsks).toBe(2));
		await waitFor(() => expect(view.baseElement.textContent).toBe(""));
		expect(inspectCount).toBe(1);
	});

	it("the hold releases when the stage leaves after the staged switch", async () => {
		nativeDialogRoute = () => jsonResponse({ path: FOLDER });
		inspectRoute = () => jsonResponse(connectInspected());
		confirmRoute = () => jsonResponse({ status: "accepted", action: "connect", operationId: "op-connect-2", restartRequired: true });
		const { view, holds } = renderFlow({ kind: "pick" });
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_open_confirm"));
		fireEvent.click(view.getByText("settings_data_open_confirm"));
		await waitFor(() => expect(holds).toContain(true));
		// Closing the staged frame (Escape over the stage's modal) disarms
		// the hold — the last reported state is the released one.
		fireEvent.keyDown(view.baseElement.ownerDocument.body, { key: "Escape" });
		await waitFor(() => expect(holds[holds.length - 1]).toBe(false));
		expect(view.baseElement.textContent).toBe("");
	});
});

describe("DataFolderConnectFlow — the RU interface", () => {
	it("the preview and the staged frame render the agreed RU sentences, the override explanation included", async () => {
		capabilityRoute = () => jsonResponse({ ...CAPABILITY, override: { source: "user-env" } });
		nativeDialogRoute = () => jsonResponse({ path: FOLDER });
		inspectRoute = () =>
			jsonResponse(
				connectInspected({
					library: {
						chatCount: 214,
						characterCount: 38,
						lastActivityAt: "2026-12-20T12:00:00.000Z",
						version: null,
						schemaOlder: false,
						libraryToken: null,
					},
				}),
			);
		confirmRoute = () => jsonResponse({ status: "accepted", action: "connect", operationId: "op-connect-ru-1", restartRequired: true });
		const { view } = await renderRu({ kind: "pick" });
		await waitFor(() => expect(view.baseElement.textContent).toContain("Открыть эту папку с данными?"));
		// The facts and the points, verbatim (ui-texts.json; the counts
		// interpolate under the real locale).
		expect(view.baseElement.textContent).toContain("Папка");
		expect(view.baseElement.textContent).toContain("Что внутри");
		expect(view.baseElement.textContent).toContain("Чаты: 214 · Персонажи: 38");
		expect(view.baseElement.textContent).toContain("Изменялась:");
		expect(view.baseElement.textContent).toContain("Ничего не копируется и не объединяется — текущая папка остаётся на месте.");
		expect(view.baseElement.textContent).toContain("Открываются данные и настройки этой папки. Ключи API и входы из текущей папки не переносятся.");
		expect(view.baseElement.textContent).toContain("Vibe Tavern перезапустится.");
		// The confirm, then the staged frame with the waiting-switch sentence
		// (the corrections' item 8): the journey's override explanation.
		fireEvent.click(view.getByText("Открыть и переключиться"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("Переключение подготовлено"));
		expect(view.baseElement.textContent).toContain(
			"После перезапуска Vibe Tavern откроет папку D:/vibe-open. Vibe Tavern сейчас закроется — запустите VT заново, чтобы переключиться.",
		);
		expect(view.baseElement.textContent).toContain("Но папку данных задаёт переменная окружения — после перезапуска откроется прежняя папка, пока переменная на месте.");
	});
});
