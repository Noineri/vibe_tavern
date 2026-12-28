/**
 * DataFolderMoveFlow — the DS-13.5 refusal sentences: every refusal the
 * journey's panels and stage can show carries its own sentence, and none
 * rides another code's. Companion to data-folder-move-flow.test.tsx —
 *
 * fork #1 of data-folder-move-flow.test.tsx (its fetch harness and
 * fixtures, a leaner route set — only the routes these pins drive; no
 * native dialog): the source file sat at the 800-line ratchet when the
 * pins arrived, so they live beside it. The same laws hold: no paths/DBs
 * or module doubles; fetch restored per test and after the file (R3);
 * waits are resolved states; the EN assertions are key-based (t() answers
 * the raw KEY), the RU ones run the real locale and restore it (R13).
 *
 * Pinned here (the plan's DS-13.5 row):
 * - a completed move whose `pendingChoiceRefusal` is not null renders
 *   settings_data_move_switch_not_recorded ALONE — the staging conflict's
 *   real mint and the wire-only switch_unknown alike, no cause sentence
 *   beside it (the unwritable fallback the old line carried is gone);
 * - the stop's wire-only operation_not_cancellable refusal renders nothing
 *   and the journey survives to the completed panel;
 * - the failed title's {cause} slot carries the copy walk's unmappable
 *   sentence with its {path} filled and the staging conflict's
 *   newer-stamp sentence (the real locale interpolates);
 * - the open stage's contents line carries the stamp's version segment
 *   ("Vibe Tavern {version} · ") when the library names one and omits it
 *   when it names none.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { useDomEnv } from "../../../../test/dom-env.js";

useDomEnv({ failOnNetwork: true });

const { render, fireEvent, waitFor } = await import("@testing-library/react");
const { DataFolderMoveFlow } = await import("./data-folder-move-flow.js");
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

/** The move arm's inspected answer: an empty non-library folder, so the
 *  move preview opens and the confirm is reachable. */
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

/** The lifecycle's completed answer — the pending-choice shape names which
 *  edge renders: a null refusal rides the staged frame, a refusal rides the
 *  ONE unrecorded-switch sentence. */
function completedStatus(pendingChoiceRefusal: unknown): Record<string, unknown> {
	return {
		status: "completed",
		action: "move",
		filesCopied: 10,
		bytesCopied: 200,
		activeLocation: ACTIVE_ROOT,
		pendingLocation: null,
		publishedLocation: null,
		pendingChoiceRefusal,
		leftBehindBackups: [],
		restartRequired: true,
	};
}

type Route = (init?: RequestInit) => Response | Promise<Response>;

let capabilityRoute: Route | null = null;
let inspectRoute: Route | null = null;
let confirmRoute: Route | null = null;
let statusRoute: Route | null = null;
let cancelRoute: Route | null = null;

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

beforeEach(() => {
	capabilityRoute = null;
	inspectRoute = null;
	confirmRoute = null;
	statusRoute = null;
	cancelRoute = null;
	sessionStorage.clear();
	type FetchImplementation = (
		input: Parameters<typeof fetch>[0],
		init?: Parameters<typeof fetch>[1],
	) => ReturnType<typeof fetch>;

	globalThis.fetch = Object.assign(
		mock<FetchImplementation>(async (input, init) => {
			const url = String(input);
			if (url === "/api/data-directory/capability") {
				if (!capabilityRoute) throw new Error(`unexpected capability ask: ${url}`);
				return capabilityRoute(init);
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

/** Render the journey with a pre-picked folder (the source file's entry). */
function renderFlow(path: string) {
	const view = render(
		<DataFolderMoveFlow request={{ kind: "folder", path }} onRequestConsumed={() => {}} onFinalizingChange={() => {}} />,
	);
	return { view };
}

/** Render the journey under the REAL ru locale — the pins that need the
 *  {cause}/{path} interpolation. `initI18n` is idempotent; the afterAll
 *  restores the language. */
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

describe("DataFolderMoveFlow — the DS-13.5 refusal sentences", () => {
	it("a completed move whose switch was not recorded renders that line alone, no cause sentence beside it", async () => {
		// The staging conflict's real mint and the wire-only switch_unknown
		// alike: the ONE unrecorded-switch sentence draws and nothing of the
		// refusal's code does — the old line rode the inspection map with the
		// unwritable fallback, so both pins fail against it.
		for (const code of ["newer_stamp_unreadable", "switch_unknown"]) {
			inspectRoute = () => jsonResponse(moveInspected());
			confirmRoute = () => jsonResponse({ status: "accepted", action: "move", operationId: "op-move-6", restartRequired: true });
			statusRoute = () => jsonResponse(completedStatus({ code }));
			sessionStorage.clear();
			const { view } = renderFlow(TARGET);
			await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_confirm"));
			fireEvent.click(view.getByText("settings_data_move_confirm"));
			await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_switch_not_recorded"));
			expect(view.queryByText("settings_data_refused_newer_stamp", { exact: true })).toBeNull();
			expect(view.queryByText("settings_data_open_refused_unwritable", { exact: true })).toBeNull();
			expect(view.queryByText("settings_data_switch_staged_title", { exact: true })).toBeNull();
			view.unmount();
		}
	});

	it("the stop's wire-only refusal renders nothing and the journey survives to the completed panel", async () => {
		let settle: "running" | "completed" = "running";
		inspectRoute = () => jsonResponse(moveInspected());
		confirmRoute = () => jsonResponse({ status: "accepted", action: "move", operationId: "op-move-9", restartRequired: true });
		statusRoute = () => jsonResponse(settle === "running" ? runningStatus("copying", 5, 10) : completedStatus({ code: "newer_stamp_unreadable" }));
		cancelRoute = () => jsonResponse({ status: "refused", refusal: { code: "operation_not_cancellable" } });
		const { view } = renderFlow(TARGET);
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_confirm"));
		fireEvent.click(view.getByText("settings_data_move_confirm"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_stop"));
		fireEvent.click(view.getByText("settings_data_move_stop"));
		// Past publication the cancel refuses: no sentence of the wire-only
		// code draws (none exists), the lead stays, and the operation settles
		// itself — the completed panel takes over (the poll cadence is 1s).
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_progress_lead"));
		expect(view.baseElement.textContent).not.toContain("settings_data_move_failed_title");
		settle = "completed";
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_move_switch_not_recorded"), { timeout: 3000 });
	});

	it("the failed title's {cause} carries the walk's unmappable sentence with its {path} filled", async () => {
		inspectRoute = () => jsonResponse(moveInspected());
		confirmRoute = () => jsonResponse({ status: "accepted", action: "move", operationId: "op-move-7", restartRequired: true });
		statusRoute = () =>
			jsonResponse({ status: "failed", action: "move", refusal: { code: "unmappable_path", path: "albums/notes:.txt" }, partialCopyPath: null });
		const { view } = await renderRu(TARGET);
		await waitFor(() => expect(view.baseElement.textContent).toContain("Скопировать и переключиться"));
		fireEvent.click(view.getByText("Скопировать и переключиться"));
		// The agreed sentence rides the {cause} slot verbatim with the
		// offender's data-dir-relative path (the real locale interpolates).
		await waitFor(() =>
			expect(view.baseElement.textContent).toContain("Перенести данные не удалось: Файл albums/notes:.txt нельзя скопировать"),
		);
	});

	it("the failed title's {cause} carries the staging conflict's newer-stamp sentence", async () => {
		inspectRoute = () => jsonResponse(moveInspected());
		confirmRoute = () => jsonResponse({ status: "accepted", action: "move", operationId: "op-move-8", restartRequired: true });
		statusRoute = () =>
			jsonResponse({ status: "failed", action: "move", refusal: { code: "newer_stamp_unreadable" }, partialCopyPath: null });
		const { view } = await renderRu(TARGET);
		await waitFor(() => expect(view.baseElement.textContent).toContain("Скопировать и переключиться"));
		fireEvent.click(view.getByText("Скопировать и переключиться"));
		await waitFor(() =>
			expect(view.baseElement.textContent).toContain("Перенести данные не удалось: Эти данные созданы более новой версией"),
		);
	});

	it("the stage's contents line carries the stamp's version segment when the library names one, and omits it when none", async () => {
		const named = { chatCount: 3, characterCount: 4, lastActivityAt: null, version: "1.5.1", schemaOlder: false, libraryToken: null };
		inspectRoute = (init) =>
			jsonResponse(requestAction(init) === "move" ? moveInspected({ kind: "vt-library", library: named }) : { ...connectInspected("connect-binding-11"), library: named });
		const { view } = renderFlow(TARGET);
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_open_preview_title"));
		// The mockup's contents line: "Vibe Tavern {version} · " prefixes the
		// counts when the stamp names a version.
		expect(view.baseElement.textContent).toContain("Vibe Tavern 1.5.1 · ");
		view.unmount();
		sessionStorage.clear();
		// A stamp naming none omits the segment — the counts draw alone
		// (connectInspected's own library carries version: null).
		inspectRoute = (init) =>
			jsonResponse(
				requestAction(init) === "move"
					? moveInspected({ kind: "vt-library", library: connectInspected("x").library })
					: connectInspected("connect-binding-12"),
			);
		const second = renderFlow(TARGET);
		await waitFor(() => expect(second.view.baseElement.textContent).toContain("settings_data_open_preview_title"));
		expect(second.view.baseElement.textContent).not.toContain("Vibe Tavern");
	});

	it("the completed move's unrecorded-switch line renders its RU sentence verbatim", async () => {
		inspectRoute = () => jsonResponse(moveInspected());
		confirmRoute = () => jsonResponse({ status: "accepted", action: "move", operationId: "op-move-10", restartRequired: true });
		statusRoute = () => jsonResponse(completedStatus({ code: "switch_unknown" }));
		const { view } = await renderRu(TARGET);
		await waitFor(() => expect(view.baseElement.textContent).toContain("Скопировать и переключиться"));
		fireEvent.click(view.getByText("Скопировать и переключиться"));
		// The raw-key pins above bind the key and its solitude; this pin
		// binds the owner's RU words themselves on the completed panel.
		await waitFor(() =>
			expect(view.baseElement.textContent).toContain(
				"Данные скопированы в новую папку, но Vibe Tavern не смогла запомнить переключение на неё",
			),
		);
	});
});
