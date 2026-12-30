/**
 * DataLocationRecoveryScreen tests (DS-14 part 2 — the recovery states):
 * the five named arms' pinned facts — each arm's title, its what-sentence
 * with exactly the facts the arm carries, the steps in the contract's order
 * and the action row rendering the arm's own tuple with the head primary;
 * the return step holding back whole when the record keeps no previous
 * location (the sentence cannot fill) while the tuple's button stays; the
 * two-step dialogs (Cancel sends nothing, the confirm sends confirm: true,
 * the start-over dialog naming the default folder and the gone folder's
 * keeps bullet); a refused action rendering the mapped sentence and
 * re-arming the row; find_folder's quiet no_selection; return_previous's
 * send (confirm: false) and the accepted answer's reload law — EVERY
 * accepted hands control to a fresh boot and the row stays held (retry
 * included, restartRequired or not — the location screen's own law); the
 * unwritable arm's own sentences; the DS-13.5 sentences — unmappable_path
 * with the offender's path, newer_stamp_unreadable — and the wire-only
 * confirmation_required drawing no line at all; and the RU locale
 * rendering the agreed sentences under the real ru i18n (the unit's
 * self-check that the screens carry the owner's copy, not only keys).
 *
 * i18n: the shared co-load seam with the recovery keys registered for
 * interpolation — the rendered strings are the bundled EN templates (the
 * owner-agreed copy of 2026-12-25), everything else echoes raw keys. The
 * RU block initializes the real i18n and is restored in afterAll (R13).
 * The actions go through the props callback (the screen draws only),
 * mocked here — the observable boundary, as in FirstUseScreen.test.tsx.
 */

import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";

// hygiene:allow-abs-path-inputs — the fixtures QUOTE absolute paths as
// input data: the named states' location facts are the server's real
// spellings of Windows locations. Nothing here opens these paths.

const { useDomEnv } = await import("../../../test/dom-env.js");
useDomEnv();

const { installI18nContextSeam } = await import("../../../test/i18n-context-seam.js");
installI18nContextSeam({
	interpolateKeys: [
		"recovery_what_to_do",
		"recovery_location_missing_title",
		"recovery_location_missing_what",
		"recovery_location_missing_step_retry",
		"recovery_location_missing_step_find",
		"recovery_location_missing_step_return",
		"recovery_location_missing_step_start_over",
		"recovery_location_changed_title",
		"recovery_location_changed_what",
		"recovery_location_changed_step_find",
		"recovery_location_changed_step_return",
		"recovery_location_changed_step_open",
		"recovery_location_unwritable_title",
		"recovery_location_unwritable_what",
		"recovery_location_unwritable_step_retry",
		"recovery_location_unwritable_step_find",
		"recovery_settings_damaged_title",
		"recovery_settings_damaged_what",
		"recovery_settings_damaged_step_find",
		"recovery_settings_newer_title",
		"recovery_settings_newer_what",
		"recovery_settings_newer_step",
		// The action row's labels — retry is the app's existing key.
		"retry",
		"recovery_find_folder",
		"recovery_return_previous",
		"recovery_start_over",
		"recovery_open_this_folder",
		"recovery_start_over_confirm_title",
		"recovery_start_over_confirm_default",
		"recovery_start_over_confirm_keeps",
		"recovery_open_this_confirm_title",
		"recovery_open_this_confirm_body",
		"cancel",
		// The refused action's shared sentence (the ONE mapping's code this
		// file's refusal names).
		"settings_data_open_refused_unavailable",
		// DS-13.5: the two ex-station codes render their own sentences here.
		"settings_data_refused_unmappable_path",
		"settings_data_refused_newer_stamp",
	],
});

const { render, fireEvent, waitFor } = await import("@testing-library/react");
const { DataLocationRecoveryScreen } = await import("./DataLocationRecoveryScreen.js");
const { LocaleProvider } = await import("../../i18n/context.js");
const { i18next, initI18n } = await import("../../i18n/i18n.js");

import type { DataDirectoryRecoveryActionOutcome, LocationRecoveryStatus } from "../../api/data-directory-recovery-api.js";

const originalLanguage = i18next.language;

afterEach(() => {
	runAction.mockClear();
	runAction.mockImplementation(async () => ({ kind: "failed" }));
	restoreReload();
});

afterAll(async () => {
	// The RU block initialized the real i18n — the language is restored so
	// sibling files keep their own i18n expectations (R13).
	if (i18next.isInitialized) await i18next.changeLanguage(originalLanguage || "en");
});

// ── Fixtures: the five arms, wire-shaped as the status schema serves them ────

const DATA_DIR = "D:\\VT";
const PREVIOUS_LOCATION = "C:\\Users\\Ada\\AppData\\Local\\VibeTavern";
const DEFAULT_LOCATION = "C:\\Users\\Ada\\AppData\\Local\\VibeTavern";
const SETTINGS_FILE = "E:\\VibeTavern\\.vibe-tavern-location.json";

function missingStatus(overrides: Partial<Extract<LocationRecoveryStatus, { state: "location_missing" }>> = {}): LocationRecoveryStatus {
	return {
		state: "location_missing",
		dataDir: DATA_DIR,
		settingsFile: SETTINGS_FILE,
		previousLocation: PREVIOUS_LOCATION,
		defaultLocation: DEFAULT_LOCATION,
		actions: ["retry", "find_folder", "return_previous", "start_over"],
		...overrides,
	};
}

function changedStatus(): LocationRecoveryStatus {
	return {
		state: "location_changed",
		dataDir: DATA_DIR,
		settingsFile: SETTINGS_FILE,
		previousLocation: PREVIOUS_LOCATION,
		actions: ["find_folder", "return_previous", "open_this_folder"],
	};
}

function unwritableStatus(): LocationRecoveryStatus {
	return {
		state: "location_unwritable",
		dataDir: DATA_DIR,
		settingsFile: SETTINGS_FILE,
		previousLocation: null,
		actions: ["retry", "find_folder"],
	};
}

function damagedStatus(): LocationRecoveryStatus {
	return { state: "settings_damaged", settingsFile: SETTINGS_FILE, actions: ["find_folder"] };
}

function newerStatus(): LocationRecoveryStatus {
	return { state: "settings_newer", settingsFile: SETTINGS_FILE, actions: ["find_folder"] };
}

const runAction = mock((_request: unknown): Promise<DataDirectoryRecoveryActionOutcome> => Promise.resolve({ kind: "failed" }));

// ── The accepted answer's reload law ────────────────────────────────────────
// happy-dom keeps `reload` on Location's prototype: an own configurable
// property shadows it for the test, and the original goes back after every
// test (the global state this file patches is restored — R3's law).

const originalReload = window.location.reload.bind(window.location);
let reloadCalls = 0;

function stubReload(): void {
	reloadCalls = 0;
	Object.defineProperty(window.location, "reload", {
		value: (): void => {
			reloadCalls += 1;
		},
		writable: true,
		configurable: true,
	});
}

function restoreReload(): void {
	Object.defineProperty(window.location, "reload", {
		value: originalReload,
		writable: true,
		configurable: true,
	});
}

function renderScreen(status: LocationRecoveryStatus) {
	return render(<DataLocationRecoveryScreen status={status} onAction={runAction} />);
}

function textOf(view: { baseElement: HTMLElement }): string {
	return view.baseElement.textContent ?? "";
}

/** The steps' sentences in order — the screen's own ordered list. */
function stepTexts(view: { container: HTMLElement }): string[] {
	return Array.from(view.container.querySelectorAll("ol li")).map((li) => li.textContent ?? "");
}

// ── The location_missing arm ────────────────────────────────────────────────

describe("DataLocationRecoveryScreen", () => {
	test("the missing arm renders its title, its what-sentence with the data dir, the four steps in the contract's order, and the tuple's buttons with the head primary", () => {
		const view = renderScreen(missingStatus());
		expect(textOf(view)).toContain("The data folder is not available");
		expect(textOf(view)).toContain(
			"D:\\VT is not available now — the drive may be disconnected or the folder renamed. Nothing was changed: no new empty folder was created.",
		);
		expect(textOf(view)).toContain("What to do:");
		expect(stepTexts(view)).toEqual([
			"Reconnect the drive and press “Retry”.",
			"Or point to where the data is now with “Find the folder…”.",
			"Or return to the previous folder: C:\\Users\\Ada\\AppData\\Local\\VibeTavern.",
			"If the drive is gone for good — press “Start over…”: a new library appears in the default folder, and this data stays where it is.",
		]);
		const buttons = view.getAllByRole("button") as HTMLButtonElement[];
		expect(buttons.map((button) => button.textContent)).toEqual([
			"Retry",
			"Find the folder…",
			"Return to the previous folder",
			"Start over…",
		]);
		// The mockup's rec-btns: the head primary, the rest the outline chrome.
		expect(buttons[0].className).toContain("api-save-btn");
		expect(buttons[1].className).not.toContain("api-save-btn");
		expect(buttons[1].className).toContain("border-border");
		view.unmount();
	});

	test("a record that keeps no previous location renders no return step — the sentence cannot fill — and keeps the tuple's button", () => {
		const view = renderScreen(missingStatus({ previousLocation: null }));
		expect(stepTexts(view)).toEqual([
			"Reconnect the drive and press “Retry”.",
			"Or point to where the data is now with “Find the folder…”.",
			"If the drive is gone for good — press “Start over…”: a new library appears in the default folder, and this data stays where it is.",
		]);
		// The tuple is the render contract: the return button stays; a press
		// over nothing to return to answers the mapped refusal line.
		expect(view.getByText("Return to the previous folder")).toBeDefined();
		view.unmount();
	});

	// ── The changed and settings arms ─────────────────────────────────────

	test("the changed arm renders its own sentences and steps, and the open_this_folder dialog's confirm sends confirm: true", async () => {
		const view = renderScreen(changedStatus());
		expect(textOf(view)).toContain("This folder holds different data");
		expect(textOf(view)).toContain(
			"D:\\VT is not the library that was here before. Another drive may be connected under the same letter, or this is a copy.",
		);
		expect(stepTexts(view)).toEqual([
			"Find the right folder with “Find the folder…”.",
			"Return to the previous folder: C:\\Users\\Ada\\AppData\\Local\\VibeTavern.",
			"Or open this folder, if its data is what you need, with “Open this folder”.",
		]);
		const buttons = view.getAllByRole("button") as HTMLButtonElement[];
		expect(buttons.map((button) => button.textContent)).toEqual([
			"Find the folder…",
			"Return to the previous folder",
			"Open this folder",
		]);
		expect(buttons[0].className).toContain("api-save-btn");
		// The two-step: the press opens the dialog, nothing is sent yet.
		fireEvent.click(buttons[2]);
		await waitFor(() => expect(textOf(view)).toContain("Open this folder?"));
		expect(runAction).not.toHaveBeenCalled();
		expect(textOf(view)).toContain(
			"The data that was here before stays in its folder — you can return to it with “Find the folder…”.",
		);
		// The dialog's confirm — the later copy in the DOM (the opener button
		// carries the same label).
		const confirmButtons = view.getAllByText("Open this folder");
		expect(confirmButtons.length).toBe(2);
		fireEvent.click(confirmButtons[1]);
		await waitFor(() => expect(runAction).toHaveBeenCalledWith({ action: "open_this_folder", confirm: true }));
		view.unmount();
	});

	test("the settings arms name the settings file and offer find_folder alone, primary", () => {
		const damaged = renderScreen(damagedStatus());
		expect(textOf(damaged)).toContain("The folder settings could not be read");
		expect(textOf(damaged)).toContain(
			"The settings file is damaged: E:\\VibeTavern\\.vibe-tavern-location.json. Nothing was changed.",
		);
		expect(stepTexts(damaged)).toEqual(["Choose the data folder with “Find the folder…” — the settings are written anew."]);
		const damagedButtons = damaged.getAllByRole("button") as HTMLButtonElement[];
		expect(damagedButtons.map((button) => button.textContent)).toEqual(["Find the folder…"]);
		expect(damagedButtons[0].className).toContain("api-save-btn");
		damaged.unmount();

		const newer = renderScreen(newerStatus());
		expect(textOf(newer)).toContain("The folder settings come from a newer version");
		expect(textOf(newer)).toContain("The settings file was made by a newer Vibe Tavern. This version cannot read it.");
		expect(stepTexts(newer)).toEqual(["Install the newer Vibe Tavern, or choose the folder again with “Find the folder…”."]);
		newer.unmount();
	});

	test("the unwritable arm renders its own sentences, its two steps, and the retry-first tuple", () => {
		const view = renderScreen(unwritableStatus());
		expect(textOf(view)).toContain("The data folder cannot be written to");
		expect(textOf(view)).toContain(
			"D:\\VT is write-protected or access is denied. The app did not open an empty library.",
		);
		expect(stepTexts(view)).toEqual([
			"Allow writing to the folder and press “Retry”.",
			"Or choose another folder with “Find the folder…”.",
		]);
		const buttons = view.getAllByRole("button") as HTMLButtonElement[];
		expect(buttons.map((button) => button.textContent)).toEqual(["Retry", "Find the folder…"]);
		expect(buttons[0].className).toContain("api-save-btn");
		expect(buttons[1].className).not.toContain("api-save-btn");
		view.unmount();
	});

	// ── The start-over dialog ─────────────────────────────────────────────

	test("start_over opens its dialog with the default folder and the gone folder's keeps bullet; Cancel sends nothing; the confirm sends confirm: true", async () => {
		const view = renderScreen(missingStatus());
		fireEvent.click(view.getByText("Start over…"));
		await waitFor(() => expect(textOf(view)).toContain("Start with a new library?"));
		expect(textOf(view)).toContain("A new empty library is created in the default folder: C:\\Users\\Ada\\AppData\\Local\\VibeTavern.");
		// The keeps bullet's {path} is the arm's own data dir — the folder the
		// data stays in (the mockup's §6 dialog).
		expect(textOf(view)).toContain("The previous data is not deleted — it stays at D:\\VT.");
		expect(runAction).not.toHaveBeenCalled();
		fireEvent.click(view.getByText("Cancel"));
		expect(runAction).not.toHaveBeenCalled();
		// The confirm step: the dialog's copy is the later one in the DOM (the
		// opener button carries the same label).
		fireEvent.click(view.getByText("Start over…"));
		await waitFor(() => expect(textOf(view)).toContain("Start with a new library?"));
		const confirmButtons = view.getAllByText("Start over…");
		expect(confirmButtons.length).toBe(2);
		fireEvent.click(confirmButtons[1]);
		await waitFor(() => expect(runAction).toHaveBeenCalledWith({ action: "start_over", confirm: true }));
		view.unmount();
	});

	// ── The actions' answers ──────────────────────────────────────────────

	test("retry sends confirm: false; a refused answer renders the mapped sentence and re-arms the row", async () => {
		runAction.mockImplementation(async () => ({
			kind: "refused",
			refusal: { code: "folder_unavailable", path: DATA_DIR },
		}));
		const view = renderScreen(unwritableStatus());
		const retry = view.getByText("Retry").closest("button") as HTMLButtonElement;
		expect(retry.disabled).toBe(false);
		fireEvent.click(retry);
		// The answer is refused: the shared mapping's sentence under the
		// steps, the row re-armed.
		await waitFor(() =>
			expect(
				view.getByText("The folder is not available — the drive may be disconnected. Reconnect it or choose another folder."),
			).toBeDefined(),
		);
		expect((view.getByText("Retry").closest("button") as HTMLButtonElement).disabled).toBe(false);
		// The line clears before the next flight.
		fireEvent.click(view.getByText("Retry"));
		await waitFor(() =>
			expect(view.queryByText("The folder is not available — the drive may be disconnected. Reconnect it or choose another folder.")).toBeNull(),
		);
		expect(runAction).toHaveBeenLastCalledWith({ action: "retry", confirm: false });
		view.unmount();
	});

	// ── The DS-13.5 refusal sentences ─────────────────────────────────────

	test("the unmappable-path refusal renders its own sentence with the offender's path", async () => {
		runAction.mockImplementation(async () => ({
			kind: "refused",
			refusal: { code: "unmappable_path", path: "characters\\a<b>.png" },
		}));
		const view = renderScreen(unwritableStatus());
		fireEvent.click(view.getByText("Retry"));
		await waitFor(() =>
			expect(
				view.getByText("The file characters\\a<b>.png cannot be copied with its name to that folder. Rename it or choose another folder."),
			).toBeDefined(),
		);
		view.unmount();
	});

	test("the unreadable newer stamp renders its own sentence", async () => {
		runAction.mockImplementation(async () => ({
			kind: "refused",
			refusal: { code: "newer_stamp_unreadable" },
		}));
		const view = renderScreen(unwritableStatus());
		fireEvent.click(view.getByText("Retry"));
		await waitFor(() =>
			expect(
				view.getByText("This data was made by a newer Vibe Tavern, and this version cannot read its mark. Update Vibe Tavern."),
			).toBeDefined(),
		);
		view.unmount();
	});

	test("a wire-only code draws no refusal line — confirmation_required renders nothing", async () => {
		runAction.mockImplementation(async () => ({
			kind: "refused",
			refusal: { code: "confirmation_required" },
		}));
		const view = renderScreen(unwritableStatus());
		fireEvent.click(view.getByText("Retry"));
		// The answer settled refused with no sentence of its own: the row
		// re-arms and NO line stands — a code never rides another code's
		// sentence (the danger line is the screen's only .text-danger).
		await waitFor(() => expect((view.getByText("Retry").closest("button") as HTMLButtonElement).disabled).toBe(false));
		expect(view.container.querySelector(".text-danger")).toBeNull();
		view.unmount();
	});

	test("find_folder's quiet no_selection leaves the screen unchanged", async () => {
		runAction.mockImplementation(async () => ({ kind: "no_selection" }));
		const view = renderScreen(unwritableStatus());
		fireEvent.click(view.getByText("Find the folder…"));
		await waitFor(() => expect(runAction).toHaveBeenCalledWith({ action: "find_folder", confirm: false }));
		// The cancelled chooser is a quiet answer: no line, the row re-armed.
		expect(
			view.queryByText("The folder is not available — the drive may be disconnected. Reconnect it or choose another folder."),
		).toBeNull();
		expect((view.getByText("Find the folder…").closest("button") as HTMLButtonElement).disabled).toBe(false);
		view.unmount();
	});

	test("return_previous sends confirm: false and its accepted answer hands control to a fresh boot — the reload, the row held", async () => {
		stubReload();
		runAction.mockImplementation(async () => ({
			kind: "accepted",
			action: "return_previous",
			operationId: null,
			restartRequired: true,
		}));
		const view = renderScreen(missingStatus());
		fireEvent.click(view.getByText("Return to the previous folder"));
		await waitFor(() => expect(runAction).toHaveBeenCalledWith({ action: "return_previous", confirm: false }));
		await waitFor(() => expect(reloadCalls).toBe(1));
		// The fresh boot owns the screen now: the row stays held so no second
		// action can race the hand-over.
		expect((view.getByText("Return to the previous folder").closest("button") as HTMLButtonElement).disabled).toBe(true);
		view.unmount();
	});

	test("retry's accepted answer reloads too — restartRequired or not, the re-run is this process's fresh boot", async () => {
		stubReload();
		runAction.mockImplementation(async () => ({
			kind: "accepted",
			action: "retry",
			operationId: null,
			restartRequired: false,
		}));
		const view = renderScreen(unwritableStatus());
		fireEvent.click(view.getByText("Retry"));
		await waitFor(() => expect(reloadCalls).toBe(1));
		expect(runAction).toHaveBeenCalledWith({ action: "retry", confirm: false });
		expect((view.getByText("Retry").closest("button") as HTMLButtonElement).disabled).toBe(true);
		view.unmount();
	});

	// ── The RU locale ─────────────────────────────────────────────────────

	test("the ru locale renders the agreed sentences", async () => {
		initI18n("ru");
		await i18next.changeLanguage("ru");
		const view = render(
			<LocaleProvider initialLocale="ru">
				<DataLocationRecoveryScreen status={missingStatus()} onAction={runAction} />
			</LocaleProvider>,
		);
		expect(textOf(view)).toContain("Папка с данными недоступна");
		expect(textOf(view)).toContain(
			"D:\\VT сейчас недоступна — возможно, отключён диск или папка переименована. Ничего не изменено: новая пустая папка не создавалась.",
		);
		expect(textOf(view)).toContain("Подключите диск и нажмите «Повторить».");
		expect(textOf(view)).toContain("Или вернитесь к прежней папке: C:\\Users\\Ada\\AppData\\Local\\VibeTavern.");
		const buttons = view.getAllByRole("button") as HTMLButtonElement[];
		expect(buttons.map((button) => button.textContent)).toEqual([
			"Повторить",
			"Найти папку…",
			"Вернуться к прежней папке",
			"Начать заново…",
		]);
		view.unmount();
	});
});
