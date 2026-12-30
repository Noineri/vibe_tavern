/**
 * The local pick frame's tests (DS-13.6), over the part-2 harness's shape:
 * no paths/DBs or module doubles; fetch restored per test and after the
 * file (R3); waits are resolved states; the i18n is uninitialized, so
 * `t()` answers the raw KEY and the assertions below are key-based. The RU
 * pin initializes the real i18n and restores it in afterAll (R13).
 *
 * Pinned here, per the plan's line 127 and the step DS-13.6:
 * - a native dialog that answers unavailable shows each journey's pick
 *   frame — its OWN title (the three `…_pick_title` keys), never a
 *   sibling's;
 * - the typed path is inspected by the journey's own inspection action;
 * - the confirm is disabled while the field is empty (an empty trim never
 *   inspects);
 * - cancel leaves with nothing done — no inspection, both locations
 *   untouched (the cancelled chooser's own law, still holding).
 * Wire paths are built from a drive constant — synthetic string data,
 * nothing on disk.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { useDomEnv } from "../../../../test/dom-env.js";

useDomEnv({ failOnNetwork: true });

const { render, fireEvent, waitFor } = await import("@testing-library/react");
const { LocaleProvider } = await import("../../../i18n/context.js");
const { i18next, initI18n } = await import("../../../i18n/i18n.js");

const originalFetch = globalThis.fetch;
const originalLanguage = i18next.language;

const DRIVE = "D:";
const ACTIVE_ROOT = `${DRIVE}/vibe-current`;
const TYPED = `${DRIVE}/typed-folder`;

/** A managed arm — the mount reads' override source. */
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

type Route = (init?: RequestInit) => Response | Promise<Response>;

/** The one fetch boundary: the routes the journeys can ask while the pick
 *  frame stands. The inspect route answers a refusal — the frame's contract
 *  ends at handing the typed path over; what the journey does with the
 *  inspection is each journey's own pinned behavior. */
let capabilityRoute: Route | null = null;
let nativeDialogRoute: Route | null = null;
let inspectRoute: Route | null = null;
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
	// The RU pin initialized the real i18n — the language is restored so
	// sibling files keep their own i18n expectations (R13).
	if (i18next.isInitialized) await i18next.changeLanguage(originalLanguage || "en");
});

/** The dialog-unavailable answer — the frame's trigger. */
const UNAVAILABLE = { available: false };

/** Type a path into the frame's field and press its confirm. */
async function confirmTypedPath(view: {
	getByRole: (role: string) => HTMLElement;
	getByText: (text: string) => HTMLElement;
}): Promise<void> {
	const input = view.getByRole("textbox") as HTMLInputElement;
	fireEvent.change(input, { target: { value: TYPED } });
	fireEvent.click(view.getByText("confirm"));
}

describe("DataFolderPickFrame", () => {
	it("the move journey: an unavailable dialog shows its pick frame and the typed path is inspected with the move action", async () => {
		const { DataFolderMoveFlow } = await import("./data-folder-move-flow.js");
		nativeDialogRoute = () => jsonResponse(UNAVAILABLE);
		const inspectBodies: Array<Record<string, unknown>> = [];
		inspectRoute = (init) => {
			inspectBodies.push(requestBody(init));
			return jsonResponse({ status: "refused", refusal: { code: "folder_in_use" } });
		};
		const view = render(
			<DataFolderMoveFlow request={{ kind: "pick" }} onRequestConsumed={() => {}} onFinalizingChange={() => {}} />,
		);
		// The frame is up with THIS journey's title, the field and the pair.
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_pick_title"));
		expect(view.baseElement.textContent).not.toContain("settings_data_open_pick_title");
		expect(view.baseElement.textContent).not.toContain("settings_data_portable_pick_title");
		await confirmTypedPath(view);
		await waitFor(() => expect(inspectBodies).toEqual([{ action: "move", path: TYPED }]));
	});

	it("the connect journey: an unavailable dialog shows its pick frame and the typed path opens the stage's connect inspection", async () => {
		const { DataFolderConnectFlow } = await import("./data-folder-connect-flow.js");
		nativeDialogRoute = () => jsonResponse(UNAVAILABLE);
		const inspectBodies: Array<Record<string, unknown>> = [];
		inspectRoute = (init) => {
			inspectBodies.push(requestBody(init));
			return jsonResponse({ status: "refused", refusal: { code: "folder_in_use" } });
		};
		const view = render(
			<DataFolderConnectFlow
				request={{ kind: "pick" }}
				onRequestConsumed={() => {}}
				onMoveHere={() => {}}
				onFinalizingChange={() => {}}
			/>,
		);
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_open_pick_title"));
		expect(view.baseElement.textContent).not.toContain("settings_data_move_pick_title");
		await confirmTypedPath(view);
		// The stage mounts on the typed folder and inspects it (CONNECT).
		await waitFor(() => expect(inspectBodies).toEqual([{ action: "connect", path: TYPED }]));
	});

	it("the portable journey: an unavailable dialog shows its pick frame and the typed path is inspected with the portable action", async () => {
		const { DataFolderPortableFlow } = await import("./data-folder-portable-flow.js");
		nativeDialogRoute = () => jsonResponse(UNAVAILABLE);
		const inspectBodies: Array<Record<string, unknown>> = [];
		inspectRoute = (init) => {
			inspectBodies.push(requestBody(init));
			return jsonResponse({ status: "refused", refusal: { code: "folder_in_use" } });
		};
		const view = render(
			<DataFolderPortableFlow request={{ kind: "pick" }} onRequestConsumed={() => {}} />,
		);
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_portable_pick_title"));
		expect(view.baseElement.textContent).not.toContain("settings_data_move_pick_title");
		await confirmTypedPath(view);
		await waitFor(() => expect(inspectBodies).toEqual([{ action: "portable", path: TYPED }]));
	});

	it("the confirm is disabled while the field is empty — an empty path never inspects", async () => {
		const { DataFolderMoveFlow } = await import("./data-folder-move-flow.js");
		nativeDialogRoute = () => jsonResponse(UNAVAILABLE);
		const view = render(
			<DataFolderMoveFlow request={{ kind: "pick" }} onRequestConsumed={() => {}} onFinalizingChange={() => {}} />,
		);
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_pick_title"));
		const confirm = view.getByText("confirm");
		expect((confirm as HTMLButtonElement).disabled).toBe(true);
		// Whitespace alone is still empty (the trim).
		fireEvent.change(view.getByRole("textbox"), { target: { value: "   " } });
		expect((view.getByText("confirm") as HTMLButtonElement).disabled).toBe(true);
		expect(calls.filter((call) => call.input === "/api/data-directory/inspect")).toEqual([]);
	});

	it("cancel leaves with nothing done — no inspection, the journey closed (the cancelled chooser's own law)", async () => {
		const { DataFolderMoveFlow } = await import("./data-folder-move-flow.js");
		nativeDialogRoute = () => jsonResponse(UNAVAILABLE);
		const view = render(
			<DataFolderMoveFlow request={{ kind: "pick" }} onRequestConsumed={() => {}} onFinalizingChange={() => {}} />,
		);
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_pick_title"));
		fireEvent.change(view.getByRole("textbox"), { target: { value: TYPED } });
		fireEvent.click(view.getByText("cancel"));
		// The frame is gone and nothing was asked.
		await waitFor(() => expect(view.baseElement.textContent).not.toContain("settings_data_move_pick_title"));
		expect(calls.filter((call) => call.input === "/api/data-directory/inspect")).toEqual([]);
	});

	it("the RU interface renders the agreed pick title, not the key", async () => {
		const { DataFolderMoveFlow } = await import("./data-folder-move-flow.js");
		initI18n("ru");
		await i18next.changeLanguage("ru");
		nativeDialogRoute = () => jsonResponse(UNAVAILABLE);
		const view = render(
			<LocaleProvider initialLocale="ru">
				<DataFolderMoveFlow request={{ kind: "pick" }} onRequestConsumed={() => {}} onFinalizingChange={() => {}} />
			</LocaleProvider>,
		);
		await waitFor(() => expect(view.baseElement.textContent).toContain("Куда перенести данные?"));
		expect(view.baseElement.textContent).toContain("Отмена");
		expect(view.baseElement.textContent).toContain("Подтвердить");
	});
});
