/**
 * The portable journey's component tests (DS-13 part 4), over the move
 * flow's harness shape: no paths/DBs or module doubles; fetch restored per
 * test and after the file (R3); waits are resolved states; the i18n is
 * uninitialized, so `t()` answers the raw KEY and DROPS params — path
 * facts are pinned through plain-text rows (the left-behind lines) and
 * through the open-path request body, never through an interpolated
 * title; except the RU test, which renders under the real ru locale and
 * asserts the owner's sentences verbatim (restored in afterAll, R13).
 *
 * Pinned here, per the supervisor's ruling of 2026-12-27 and the plan's
 * lines 128–129 (the mockup's sections 4 and 8):
 * - the preview states the copy's facts (the required line, the free
 *   room, the four carry points) and the left-behind block — title, body,
 *   one line per file with its reason sentence — only when the inventory
 *   leaves backups behind; the confirm sends the ONE binding once;
 * - the running panel renders the three steps with the counter and NO
 *   stop — a portable operation refuses its own cancellation (the
 *   wiring's law), so no stop exists to draw;
 * - the live done screen opens the copy's folder through `POST
 *   /api/fs/open-path` with the binding's `target.real`; a done screen
 *   restored from the stored id reads the folder from the completed
 *   status' `publishedLocation` — the button is drawn with it when the
 *   field rides, and drawn not at all while it does not (the field is
 *   DS-12.5's to send);
 * - the failed panel names the agreed cause (the cause table pinned
 *   directly — `program_unverified` reads its own sentence, the copy
 *   causes read the move sentences, and since DS-13.5 the data staging's
 *   unmappable offender and unreadable newer stamp read their own), its
 *   hint, the unchanged-install body, and «Try again» re-inspecting the
 *   same folder; the RU pins ride the real locale: the unmappable
 *   sentence's {path} and the newer-stamp sentence fill the {cause} slot
 *   verbatim (the move refusals file's same boundary);
 * - a refused inspection shows the portable refused title and the code's
 *   sentence; a cancelled chooser performs no work.
 * Wire paths are built from a drive constant — synthetic string data,
 * nothing on disk.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { useDomEnv } from "../../../../test/dom-env.js";

useDomEnv({ failOnNetwork: true });

const { render, fireEvent, waitFor } = await import("@testing-library/react");
const { DataFolderPortableFlow, PORTABLE_FAILURE_CAUSE_KEYS } = await import("./data-folder-portable-flow.js");
const { LocaleProvider } = await import("../../../i18n/context.js");
const { i18next, initI18n } = await import("../../../i18n/i18n.js");

const originalFetch = globalThis.fetch;
const originalLanguage = i18next.language;

const DRIVE = "D:";
const PUBLISHED_DRIVE = "E:";
const ACTIVE_ROOT = `${DRIVE}/vibe-current`;
const TARGET = `${DRIVE}/vt-copy`;
const PUBLISHED = `${PUBLISHED_DRIVE}/vt-copy`;

/** The managed arm — not asked by this flow (no portable screen carries
 *  the override line), present so an unexpected ask fails loudly. */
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

/** The portable arm's inspected answer; the left-behind rows ride per test. */
function portableInspected(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		status: "inspected",
		action: "portable",
		previewId: "portable-binding-1",
		target: { spelled: TARGET, real: TARGET, exists: true, topLevelEntryCount: 0 },
		kind: "empty",
		programBytes: 100_000_000,
		dataBytes: 1_800_000_000,
		requiredBytes: 1_900_000_000,
		freeBytes: 14_000_000_000,
		leftBehindBackups: [],
		...overrides,
	};
}

/** The lifecycle's completed answer, per test's left-behind rows and the
 *  published-location fact. The server always sends `publishedLocation`
 *  (DS-12.5) — null while nothing was published. */
function completedStatus(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		status: "completed",
		action: "portable",
		filesCopied: 900,
		bytesCopied: 1_900_000_000,
		activeLocation: ACTIVE_ROOT,
		pendingLocation: null,
		publishedLocation: null,
		pendingChoiceRefusal: null,
		leftBehindBackups: [],
		restartRequired: false,
		...overrides,
	};
}

/** The lifecycle's running answer for a phase and counters. */
function runningStatus(phase: string, filesDone = 0, filesTotal: number | null = null): Record<string, unknown> {
	return {
		status: "running",
		action: "portable",
		phase,
		filesDone,
		filesTotal,
		bytesDone: 100,
		bytesTotal: filesTotal === null ? null : 200,
		activeLocation: ACTIVE_ROOT,
		pendingLocation: null,
		publishedLocation: null,
		restartRequired: false,
	};
}

type Route = (init?: RequestInit) => Response | Promise<Response>;

/** The one fetch boundary: the routes the journey can ask, each answering
 *  what the test set (or failing loudly when unset — dom-env's
 *  failOnNetwork guard would). */
let capabilityRoute: Route | null = null;
let nativeDialogRoute: Route | null = null;
let inspectRoute: Route | null = null;
let confirmRoute: Route | null = null;
let statusRoute: Route | null = null;
let openPathRoute: Route | null = null;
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
	openPathRoute = null;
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
			if (url === "/api/fs/open-path") {
				if (!openPathRoute) throw new Error(`unexpected open-path ask: ${url}`);
				return openPathRoute(init);
			}
			throw new Error(`unexpected fetch: ${url}`);
		}),
		{ preconnect: originalFetch.preconnect },
	);
	capabilityRoute = () => jsonResponse(CAPABILITY);
});

afterEach(() => {
	globalThis.fetch = originalFetch;
});

afterAll(async () => {
	globalThis.fetch = originalFetch;
	// The RU test initialized the real i18n — the language is restored so
	// sibling files keep their own i18n expectations (R13).
	if (i18next.isInitialized) await i18next.changeLanguage(originalLanguage || "en");
});

/** Render the journey from the block's pick action — the native dialog is
 *  the entry (the `{kind:"pick"}` request). The dialog route MUST be set
 *  before this call: the mount effect fires during render. */
function renderPick() {
	const consumed: number[] = [];
	const view = render(
		<DataFolderPortableFlow request={{ kind: "pick" }} onRequestConsumed={() => consumed.push(1)} />,
	);
	return { view, consumed };
}

/** Render the journey under the REAL ru locale — the unit's self-check that
 *  the screens render the agreed sentences, not only their keys. `initI18n`
 *  is idempotent; the afterAll restores the language. */
async function renderRu() {
	initI18n("ru");
	await i18next.changeLanguage("ru");
	const view = render(
		<LocaleProvider initialLocale="ru">
			<DataFolderPortableFlow request={{ kind: "pick" }} onRequestConsumed={() => {}} />
		</LocaleProvider>,
	);
	return { view };
}

describe("DataFolderPortableFlow", () => {
	it("the preview states the copy's facts and confirms its binding once; the running panel has the three steps and no stop", async () => {
		let confirmCount = 0;
		nativeDialogRoute = () => jsonResponse({ path: TARGET });
		inspectRoute = () => jsonResponse(portableInspected());
		confirmRoute = () => {
			confirmCount += 1;
			return jsonResponse({ status: "accepted", action: "portable", operationId: "op-portable-1", restartRequired: false });
		};
		statusRoute = () => jsonResponse(runningStatus("data", 5, 10));
		const { view } = renderPick();
		// The preview's facts: the title, the required line, the free room,
		// the four carry points (raw-key t() — the keys, never a path).
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_portable_preview_title"));
		expect(view.baseElement.textContent).toContain("settings_data_portable_required");
		expect(view.baseElement.textContent).toContain("settings_data_portable_free");
		expect(view.baseElement.textContent).toContain("settings_data_portable_carries");
		expect(view.baseElement.textContent).toContain("settings_data_portable_excludes");
		expect(view.baseElement.textContent).toContain("settings_data_portable_private");
		expect(view.baseElement.textContent).toContain("settings_data_portable_independent");
		// The confirm: the ONE binding, then the dialog leaves the preview
		// state — the running panel replaces it and no second confirm can go.
		fireEvent.click(view.getByText("settings_data_portable_confirm"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_portable_progress_lead"));
		expect(confirmCount).toBe(1);
		expect(view.baseElement.textContent).not.toContain("settings_data_portable_confirm");
		// The running panel: the three steps in order, the counter on the
		// running row — and NO stop: a portable operation refuses its own
		// cancellation, so no stop exists to draw.
		expect(view.baseElement.textContent).toContain("settings_data_portable_step_program");
		expect(view.baseElement.textContent).toContain("settings_data_portable_step_data");
		expect(view.baseElement.textContent).toContain("settings_data_portable_step_verify");
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_restore_progress_files"));
		expect(view.baseElement.textContent).not.toContain("settings_data_move_stop");
		expect(view.baseElement.textContent).not.toContain("settings_data_move_progress_stop");
	});

	it("the left-behind block rides the preview only when the inventory leaves backups behind", async () => {
		nativeDialogRoute = () => jsonResponse({ path: TARGET });
		inspectRoute = () =>
			jsonResponse(
				portableInspected({
					leftBehindBackups: [
						{ path: "backups/old.zip", reason: "backup_archive_access_material" },
						{ path: "backups/notes.txt", reason: "unrecognized_backup_file" },
						{ path: "backups/big.zip", reason: "unverifiable_backup_archive" },
					],
				}),
			);
		confirmRoute = () => jsonResponse({ status: "accepted", action: "portable", operationId: "op-portable-2", restartRequired: false });
		statusRoute = () => jsonResponse(runningStatus("program"));
		const { view } = renderPick();
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_portable_left_behind_title"));
		expect(view.baseElement.textContent).toContain("settings_data_portable_left_behind_body");
		// One line per file: the path (plain text) and its reason's sentence.
		expect(view.baseElement.textContent).toContain("backups/old.zip");
		expect(view.baseElement.textContent).toContain("settings_data_portable_left_behind_reason_access_material");
		expect(view.baseElement.textContent).toContain("backups/notes.txt");
		expect(view.baseElement.textContent).toContain("settings_data_portable_left_behind_reason_unrecognized");
		expect(view.baseElement.textContent).toContain("backups/big.zip");
		expect(view.baseElement.textContent).toContain("settings_data_portable_left_behind_reason_unverifiable");
		// Confirming proceeds as always — nothing is refused, nothing deleted.
		fireEvent.click(view.getByText("settings_data_portable_confirm"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_portable_progress_lead"));
	});

	it("an empty left-behind list draws no block", async () => {
		nativeDialogRoute = () => jsonResponse({ path: TARGET });
		inspectRoute = () => jsonResponse(portableInspected());
		const { view } = renderPick();
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_portable_preview_title"));
		expect(view.baseElement.textContent).not.toContain("settings_data_portable_left_behind_title");
		expect(view.baseElement.textContent).not.toContain("settings_data_portable_left_behind_body");
	});

	it("the live done screen opens the copy's folder through open-path with the binding's target; close dismisses", async () => {
		nativeDialogRoute = () => jsonResponse({ path: TARGET });
		inspectRoute = () => jsonResponse(portableInspected());
		confirmRoute = () => jsonResponse({ status: "accepted", action: "portable", operationId: "op-portable-3", restartRequired: false });
		statusRoute = () => jsonResponse(completedStatus());
		openPathRoute = () => jsonResponse({ opened: true });
		const { view } = renderPick();
		// Confirm first — the done screen is a terminal state of the run.
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_portable_confirm"));
		fireEvent.click(view.getByText("settings_data_portable_confirm"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_portable_done_title"));
		// The left-behind line is absent — the copy carried every backup.
		expect(view.baseElement.textContent).not.toContain("settings_data_portable_done_left_behind");
		// «Открыть папку копии» opens THE published folder — one ask, the
		// binding's `target.real` (the supervisor's ruling; the harness's
		// raw-key t() drops the body's {path}, so the request body pins it).
		fireEvent.click(view.getByText("settings_data_portable_open_copy"));
		await waitFor(() =>
			expect(calls.some((call) => call.input === "/api/fs/open-path" && requestBody(call.init).path === TARGET)).toBe(true),
		);
		expect(calls.filter((call) => call.input === "/api/fs/open-path")).toHaveLength(1);
		// Close returns to the block — the flow slot empties.
		fireEvent.click(view.getByText("close"));
		await waitFor(() => expect(view.baseElement.textContent).not.toContain("settings_data_portable_done_title"));
	});

	it("the done left-behind line rides when the published result left backups behind", async () => {
		nativeDialogRoute = () => jsonResponse({ path: TARGET });
		inspectRoute = () => jsonResponse(portableInspected());
		confirmRoute = () => jsonResponse({ status: "accepted", action: "portable", operationId: "op-portable-4", restartRequired: false });
		statusRoute = () =>
			jsonResponse(completedStatus({ leftBehindBackups: [{ path: "backups/notes.txt", reason: "unrecognized_backup_file" }] }));
		const { view } = renderPick();
		// Confirm first — the done screen is a terminal state of the run.
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_portable_confirm"));
		fireEvent.click(view.getByText("settings_data_portable_confirm"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_portable_done_title"));
		expect(view.baseElement.textContent).toContain("settings_data_portable_done_left_behind");
	});

	it("a restored done screen reads the folder from publishedLocation — with it the button rides", async () => {
		sessionStorage.setItem("vt-data-directory-portable-operation", JSON.stringify({ operationId: "op-portable-9", target: TARGET }));
		statusRoute = () => jsonResponse(completedStatus({ publishedLocation: PUBLISHED }));
		openPathRoute = () => jsonResponse({ opened: true });
		const view = render(<DataFolderPortableFlow request={null} onRequestConsumed={() => {}} />);
		// The restored panel answers completed; the folder comes from the
		// wire fact (the supervisor's ruling — never a guess from storage):
		// the open-path ask carries the wire's folder, not the stored target.
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_portable_done_title"));
		fireEvent.click(view.getByText("settings_data_portable_open_copy"));
		await waitFor(() =>
			expect(calls.some((call) => call.input === "/api/fs/open-path" && requestBody(call.init).path === PUBLISHED)).toBe(true),
		);
	});

	it("a restored done screen whose publishedLocation is null draws no open-copy button", async () => {
		sessionStorage.setItem("vt-data-directory-portable-operation", JSON.stringify({ operationId: "op-portable-10", target: TARGET }));
		statusRoute = () => jsonResponse(completedStatus());
		const view = render(<DataFolderPortableFlow request={null} onRequestConsumed={() => {}} />);
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_portable_done_title"));
		// The server always sends the field (DS-12.5); a null says nothing was
		// published — the path is unknown and there is nothing to open; the
		// Close remains.
		expect(view.getByText("close")).toBeTruthy();
		expect(view.baseElement.textContent).not.toContain("settings_data_portable_open_copy");
		expect(calls.some((call) => call.input === "/api/fs/open-path")).toBe(false);
	});

	it("the failed panel names the agreed cause, its hint, and the unchanged-install body; try again re-inspects", async () => {
		let inspectCount = 0;
		nativeDialogRoute = () => jsonResponse({ path: TARGET });
		inspectRoute = () => {
			inspectCount += 1;
			return jsonResponse(portableInspected());
		};
		confirmRoute = () => jsonResponse({ status: "accepted", action: "portable", operationId: "op-portable-5", restartRequired: false });
		statusRoute = () =>
			jsonResponse({ status: "failed", action: "portable", refusal: { code: "disk_full", requiredBytes: 1_900_000_000, freeBytes: 300 }, partialCopyPath: null });
		const { view } = renderPick();
		// Confirm first — the failed panel is a terminal state of the run.
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_portable_confirm"));
		fireEvent.click(view.getByText("settings_data_portable_confirm"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_portable_failed_title"));
		// The {cause} slot's mapping: the title interpolates only under a
		// real i18n (this harness's raw-key t() drops params), so the cause
		// table is pinned directly — the copy causes read the move sentences
		// and `program_unverified` reads its own (the contract's own doc);
		// since DS-13.5 the data staging's own mints read their own too
		// (portable-package-data.ts mints both at operation time).
		expect(PORTABLE_FAILURE_CAUSE_KEYS.disk_full).toBe("settings_data_move_cause_disk_full");
		expect(PORTABLE_FAILURE_CAUSE_KEYS.program_unverified).toBe("settings_data_portable_refused_program_unverified");
		expect(PORTABLE_FAILURE_CAUSE_KEYS.unmappable_path).toBe("settings_data_refused_unmappable_path");
		expect(PORTABLE_FAILURE_CAUSE_KEYS.newer_stamp_unreadable).toBe("settings_data_refused_newer_stamp");
		expect(view.baseElement.textContent).toContain("settings_data_move_hint_disk_full");
		expect(view.baseElement.textContent).toContain("settings_data_portable_failed_body");
		// «Попробовать снова» re-inspects the same folder — a fresh binding.
		const before = inspectCount;
		fireEvent.click(view.getByText("settings_data_try_again"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_portable_preview_title"));
		expect(inspectCount).toBe(before + 1);
	});

	it("a refused inspection shows the portable refused title and the code's sentence; choose-another re-picks", async () => {
		let inspectCount = 0;
		nativeDialogRoute = () => jsonResponse({ path: TARGET });
		inspectRoute = () => {
			inspectCount += 1;
			return jsonResponse({ status: "refused", action: "portable", refusal: { code: "program_unverified", reason: "payload_manifest_missing" } });
		};
		const { view } = renderPick();
		// The portable refused title — never the open preview's — over the
		// code's own sentence.
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_portable_refused_title"));
		expect(view.baseElement.textContent).not.toContain("settings_data_open_refused_title");
		expect(view.baseElement.textContent).toContain("settings_data_portable_refused_program_unverified");
		// «Выбрать другую» opens the picker again — the second inspection
		// answers refused the same way, and the frame stands again.
		fireEvent.click(view.getByText("settings_data_choose_another"));
		await waitFor(() => expect(inspectCount).toBe(2));
		await waitFor(() => expect(view.baseElement.textContent).toContain("settings_data_portable_refused_title"));
	});

	it("a cancelled chooser performs no work — no inspect, no preview", async () => {
		let inspectAsked = false;
		nativeDialogRoute = () => jsonResponse({ cancelled: true });
		inspectRoute = () => {
			inspectAsked = true;
			return jsonResponse(portableInspected());
		};
		const { view } = renderPick();
		await new Promise<void>((resolve) => setTimeout(resolve, 50));
		expect(inspectAsked).toBe(false);
		expect(view.baseElement.textContent).not.toContain("settings_data_portable_preview_title");
	});

	it("renders the agreed ru sentences on the preview and the done screen", async () => {
		nativeDialogRoute = () => jsonResponse({ path: TARGET });
		inspectRoute = () =>
			jsonResponse(
				portableInspected({
					leftBehindBackups: [{ path: "backups/old.zip", reason: "unverifiable_backup_archive" }],
				}),
			);
		confirmRoute = () => jsonResponse({ status: "accepted", action: "portable", operationId: "op-portable-6", restartRequired: false });
		statusRoute = () =>
			jsonResponse(completedStatus({ publishedLocation: PUBLISHED, leftBehindBackups: [{ path: "backups/old.zip", reason: "unverifiable_backup_archive" }] }));
		openPathRoute = () => jsonResponse({ opened: true });
		const { view } = await renderRu();
		// The RU preview: the title over the target (real i18n interpolates),
		// the carry sentence, the left-behind block's own sentences and its
		// reason line.
		await waitFor(() => expect(view.baseElement.textContent).toContain("Создать переносную копию на D:/vt-copy?"));
		expect(view.baseElement.textContent).toContain("В копию войдут чаты, персонажи, картинки, ключи API, резервные копии, журналы и кэши.");
		expect(view.baseElement.textContent).toContain("Что останется в исходной библиотеке");
		expect(view.baseElement.textContent).toContain("Не удалось проверить.");
		// The confirm runs the assembly; the RU done screen: the title, the
		// folder line (the LIVE screen names the binding's target — the
		// supervisor's ruling), the left-behind line, and the open label.
		fireEvent.click(view.getByText("Создать копию"));
		await waitFor(() => expect(view.baseElement.textContent).toContain("Переносная копия готова"));
		expect(view.baseElement.textContent).toContain(`${TARGET}. Закройте Vibe Tavern, извлеките носитель`);
		expect(view.baseElement.textContent).toContain("Некоторые резервные копии остались в исходной библиотеке");
		expect(view.getByText("Открыть папку копии")).toBeTruthy();
	});

	it("the failed title's {cause} carries the walk's unmappable sentence with its {path} filled", async () => {
		nativeDialogRoute = () => jsonResponse({ path: TARGET });
		inspectRoute = () => jsonResponse(portableInspected());
		confirmRoute = () => jsonResponse({ status: "accepted", action: "portable", operationId: "op-portable-7", restartRequired: false });
		statusRoute = () =>
			jsonResponse({ status: "failed", action: "portable", refusal: { code: "unmappable_path", path: "albums/notes:.txt" }, partialCopyPath: null });
		const { view } = await renderRu();
		await waitFor(() => expect(view.baseElement.textContent).toContain("Создать копию"));
		fireEvent.click(view.getByText("Создать копию"));
		// The agreed sentence rides the {cause} slot verbatim with the
		// offender's data-dir-relative path (the real locale interpolates) —
		// before DS-13.5 the table's missing entry drew an empty cause.
		await waitFor(() =>
			expect(view.baseElement.textContent).toContain("Создать копию не удалось: Файл albums/notes:.txt нельзя скопировать"),
		);
	});

	it("the failed title's {cause} carries the data staging's newer-stamp sentence", async () => {
		nativeDialogRoute = () => jsonResponse({ path: TARGET });
		inspectRoute = () => jsonResponse(portableInspected());
		confirmRoute = () => jsonResponse({ status: "accepted", action: "portable", operationId: "op-portable-8", restartRequired: false });
		statusRoute = () =>
			jsonResponse({ status: "failed", action: "portable", refusal: { code: "newer_stamp_unreadable" }, partialCopyPath: null });
		const { view } = await renderRu();
		await waitFor(() => expect(view.baseElement.textContent).toContain("Создать копию"));
		fireEvent.click(view.getByText("Создать копию"));
		await waitFor(() =>
			expect(view.baseElement.textContent).toContain("Создать копию не удалось: Эти данные созданы более новой версией"),
		);
	});
});
