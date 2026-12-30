/**
 * FirstUseScreen tests (DS-14 part 1): the screen's pinned facts — the three
 * option rows render in the status's own actions order with the first
 * selected and the selection moving on click; the copy hint's number branch
 * (the sentence carries the probe's requiredBytes through formatBytes) and
 * its null branch (no hint line, the title stays); the refused copy's room
 * ask rendering first_use_not_enough_space with the refusal's own
 * requiredBytes; Continue disabled while the choice is in flight and
 * re-armed by a refused answer; the DS-13.5 sentences — unmappable_path
 * with the offender's path, newer_stamp_unreadable — and the wire-only
 * confirmation_required drawing no line at all; the accepted-to-reload law
 * pinned (DS-14.2's observation): restartRequired reloads exactly once with
 * the button held, without it the button re-arms and nothing reloads.
 *
 * i18n: the shared co-load seam with the first-use keys registered for
 * interpolation — the rendered strings are the bundled EN templates (the
 * owner-agreed copy of 2026-12-25), everything else echoes raw keys. The
 * RU block (DS-14 part 2's self-check) initializes the real i18n and is
 * restored in afterAll (R13). The choice action goes through the props
 * callback (the screen draws only), mocked here — the observable boundary,
 * as in RecoveryScreen.test.tsx.
 */

import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";

// hygiene:allow-abs-path-inputs — the fixtures QUOTE absolute paths as
// input data: the status's detected-library and portable facts are the
// server's real spellings of Windows locations. Nothing here opens these
// paths.

const { useDomEnv } = await import("../../../test/dom-env.js");
useDomEnv();

const { installI18nContextSeam } = await import("../../../test/i18n-context-seam.js");
installI18nContextSeam({
	interpolateKeys: [
		"first_use_title",
		"first_use_question",
		"first_use_last_opened",
		"first_use_copy_title",
		"first_use_copy_hint",
		"first_use_connect_title",
		"first_use_connect_hint",
		"first_use_fresh_title",
		"first_use_fresh_hint",
		"first_use_not_enough_space",
		"first_use_continue",
		// The refused copy's re-inspection families ride the open-preview's ONE
		// refusal mapping — the unavailable code's agreed sentence renders on
		// this screen too.
		"settings_data_open_refused_unavailable",
		// DS-13.5: the two ex-station codes render their own sentences here.
		"settings_data_refused_unmappable_path",
		"settings_data_refused_newer_stamp",
	],
});

const { render, fireEvent, waitFor } = await import("@testing-library/react");
const { FirstUseScreen } = await import("./FirstUseScreen.js");
const { formatBytes } = await import("../../lib/format-bytes.js");
const { LocaleProvider } = await import("../../i18n/context.js");
const { i18next, initI18n } = await import("../../i18n/i18n.js");

import type { DataDirectoryRecoveryActionOutcome, FirstUseRecoveryStatus } from "../../api/data-directory-recovery-api.js";

const originalLanguage = i18next.language;

// ── The accepted-to-reload law's Location stub ───────────────────────────────
// The sibling recovery file's helper (happy-dom keeps `reload` on
// Location's prototype: an own configurable property shadows it for the
// test, and the original goes back after every test — R3's law).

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

afterEach(() => {
	chooseAction.mockClear();
	chooseAction.mockImplementation(async () => ({ kind: "failed" }));
	restoreReload();
});

afterAll(async () => {
	// The RU block initialized the real i18n — the language is restored so
	// sibling files keep their own i18n expectations (R13).
	if (i18next.isInitialized) await i18next.changeLanguage(originalLanguage || "en");
});

// ── Fixtures ─────────────────────────────────────────────────────────────────

/** The copy's room probe's answered size — the number branch's fact. */
const REQUIRED_BYTES = 1_800_000_000;

function makeLibrary(): NonNullable<FirstUseRecoveryStatus["library"]> {
	return {
		chatCount: 12,
		characterCount: 4,
		lastActivityAt: "2026-12-26T10:00:00.000Z",
		version: "1.2.3",
		schemaOlder: false,
		libraryToken: null,
	};
}

function makeStatus(overrides: Partial<FirstUseRecoveryStatus> = {}): FirstUseRecoveryStatus {
	return {
		state: "first_use",
		legacyDataDir: "C:\\Users\\Ada\\AppData\\Local\\VibeTavern",
		portableDataDir: "C:\\Users\\Ada\\AppData\\Local\\Programs\\VibeTavern",
		settingsFile: "C:\\Users\\Ada\\AppData\\Local\\VibeTavern\\data-location.json",
		library: makeLibrary(),
		requiredBytes: REQUIRED_BYTES,
		actions: ["copy_here", "connect_in_place", "start_fresh"],
		...overrides,
	};
}

const chooseAction = mock((_action: string): Promise<DataDirectoryRecoveryActionOutcome> =>
	Promise.resolve({ kind: "failed" }),
);

function renderScreen(status: FirstUseRecoveryStatus = makeStatus()) {
	return render(<FirstUseScreen status={status} onChoose={chooseAction} />);
}

// ── The three options ────────────────────────────────────────────────────────

describe("FirstUseScreen", () => {
	test("renders the three option rows in the status's own actions order, the first selected", () => {
		const view = renderScreen();
		const rows = view.getAllByRole("radio");
		expect(rows.length).toBe(3);
		expect(view.getByText("Bring the data here")).toBeDefined();
		expect(view.getByText("Open the data where it is")).toBeDefined();
		expect(view.getByText("Start fresh")).toBeDefined();
		// The first row (the status's tuple head — the copy) starts selected,
		// the mockup's `opt sel`.
		expect((rows[0] as HTMLButtonElement).getAttribute("aria-checked")).toBe("true");
		expect((rows[1] as HTMLButtonElement).getAttribute("aria-checked")).toBe("false");
		expect((rows[2] as HTMLButtonElement).getAttribute("aria-checked")).toBe("false");
		// The screen's own shape pins: the rows form one single-select group
		// named by the question sentence.
		const group = view.getByRole("radiogroup");
		expect(group.getAttribute("aria-label")).toBe("What should this copy of the program do?");
		view.unmount();
	});

	test("the selection follows the clicked row", () => {
		const view = renderScreen();
		const rows = view.getAllByRole("radio");
		fireEvent.click(rows[2]);
		expect((rows[2] as HTMLButtonElement).getAttribute("aria-checked")).toBe("true");
		expect((rows[0] as HTMLButtonElement).getAttribute("aria-checked")).toBe("false");
		// The choice the Continue press sends is the selected row's action.
		fireEvent.click(view.getByText("Continue"));
		expect(chooseAction).toHaveBeenCalledWith("start_fresh");
		view.unmount();
	});

	// ── The copy hint's branches ───────────────────────────────────────────

	test("the copy hint carries the probe's requiredBytes through formatBytes; the fact-free hints always render", () => {
		const view = renderScreen();
		expect(view.getByText(`The data is copied beside the program, so you can take it with you. ${formatBytes(REQUIRED_BYTES)} of free space is needed.`)).toBeDefined();
		expect(view.getByText("Nothing is copied. This data will not travel with the program.")).toBeDefined();
		expect(view.getByText("An empty data folder is created here. The existing data stays where it is.")).toBeDefined();
		view.unmount();
	});

	test("a not-yet-probed size renders no copy hint line and the title stays", () => {
		const view = renderScreen(makeStatus({ requiredBytes: null }));
		expect(view.getByText("Bring the data here")).toBeDefined();
		expect(view.queryByText(new RegExp("of free space is needed"))).toBeNull();
		// The fact-free hints keep rendering — they carry no {size} fact.
		expect(view.getByText("Nothing is copied. This data will not travel with the program.")).toBeDefined();
		view.unmount();
	});

	// ── The status's own facts on the screen ───────────────────────────────

	test("the detected library's path and its last-opened date render", () => {
		const view = renderScreen();
		expect(view.getByText("C:\\Users\\Ada\\AppData\\Local\\VibeTavern")).toBeDefined();
		expect(view.getByText(new RegExp("^Last opened:"))).toBeDefined();
		view.unmount();
	});

	// ── The refused choice ─────────────────────────────────────────────────

	test("the refused copy's room ask renders first_use_not_enough_space with the refusal's own requiredBytes", async () => {
		const REFUSED_BYTES = 2_400_000_000;
		chooseAction.mockImplementation(async () => ({
			kind: "refused",
			refusal: { code: "insufficient_space", requiredBytes: REFUSED_BYTES },
		}));
		const view = renderScreen();
		fireEvent.click(view.getByText("Continue"));
		await waitFor(() => expect(view.getByText(`Not enough space here: ${formatBytes(REFUSED_BYTES)} is needed.`)).toBeDefined());
		view.unmount();
	});

	// ── The DS-13.5 refusal sentences ─────────────────────────────────────

	test("the unmappable-path refusal renders its own sentence with the offender's path", async () => {
		chooseAction.mockImplementation(async () => ({
			kind: "refused",
			refusal: { code: "unmappable_path", path: "characters\\a<b>.png" },
		}));
		const view = renderScreen();
		fireEvent.click(view.getByText("Continue"));
		await waitFor(() =>
			expect(
				view.getByText("The file characters\\a<b>.png cannot be copied with its name to that folder. Rename it or choose another folder."),
			).toBeDefined(),
		);
		view.unmount();
	});

	test("the unreadable newer stamp renders its own sentence", async () => {
		chooseAction.mockImplementation(async () => ({
			kind: "refused",
			refusal: { code: "newer_stamp_unreadable" },
		}));
		const view = renderScreen();
		fireEvent.click(view.getByText("Continue"));
		await waitFor(() =>
			expect(
				view.getByText("This data was made by a newer Vibe Tavern, and this version cannot read its mark. Update Vibe Tavern."),
			).toBeDefined(),
		);
		view.unmount();
	});

	test("a wire-only code draws no refusal line — confirmation_required renders nothing", async () => {
		chooseAction.mockImplementation(async () => ({
			kind: "refused",
			refusal: { code: "confirmation_required" },
		}));
		const view = renderScreen();
		fireEvent.click(view.getByText("Continue"));
		// The answer settled refused with no sentence of its own: the button
		// re-arms and NO line stands — a code never rides another code's
		// sentence (the danger line is the screen's only .text-danger).
		await waitFor(() => expect((view.getByText("Continue").closest("button") as HTMLButtonElement).disabled).toBe(false));
		expect(view.container.querySelector(".text-danger")).toBeNull();
		view.unmount();
	});

	// ── The accepted-to-reload law (FirstUseScreen.tsx's accepted branch,
	//    pinned as DS-14.2 observed it missing) ────────────────────────────

	test("an accepted choice with restartRequired reloads exactly once and holds the button", async () => {
		stubReload();
		chooseAction.mockImplementation(async () => ({
			kind: "accepted",
			action: "copy_here",
			operationId: "op-first-use-1",
			restartRequired: true,
		}));
		const view = renderScreen();
		fireEvent.click(view.getByText("Continue"));
		await waitFor(() => expect(reloadCalls).toBe(1));
		// The fresh boot owns the screen now: the button stays held so no
		// second choice can race the hand-over.
		expect((view.getByText("Continue").closest("button") as HTMLButtonElement).disabled).toBe(true);
		view.unmount();
	});

	test("an accepted choice without restartRequired reloads nothing and re-arms the button", async () => {
		stubReload();
		chooseAction.mockImplementation(async () => ({
			kind: "accepted",
			action: "start_fresh",
			operationId: null,
			restartRequired: false,
		}));
		const view = renderScreen();
		fireEvent.click(view.getByText("Continue"));
		await waitFor(() => expect((view.getByText("Continue").closest("button") as HTMLButtonElement).disabled).toBe(false));
		expect(reloadCalls).toBe(0);
		view.unmount();
	});

	// ── The Continue button's flight ───────────────────────────────────────

	test("Continue is disabled while the choice is in flight and re-arms after a refused answer", async () => {
		let resolveAction: (outcome: DataDirectoryRecoveryActionOutcome) => void = () => {};
		chooseAction.mockImplementation(
			() =>
				new Promise<DataDirectoryRecoveryActionOutcome>((resolve) => {
					resolveAction = resolve;
				}),
		);
		const view = renderScreen();
		const button = view.getByText("Continue").closest("button") as HTMLButtonElement;
		expect(button.disabled).toBe(false);
		fireEvent.click(button);
		// In flight: the button holds the disabled state (no second press).
		expect(button.disabled).toBe(true);
		resolveAction({ kind: "refused", refusal: { code: "folder_unavailable", path: "C:\\Users\\Ada\\AppData\\Local\\VibeTavern" } });
		await waitFor(() => expect(button.disabled).toBe(false));
		// The refused answer's own line stood while the button was down; the
		// next press clears it before the flight.
		expect(view.getByText("The folder is not available — the drive may be disconnected. Reconnect it or choose another folder.")).toBeDefined();
		view.unmount();
	});

	// ── The RU locale (DS-14 part 2's self-check) ─────────────────────────

	test("the ru locale renders the agreed sentences", async () => {
		initI18n("ru");
		await i18next.changeLanguage("ru");
		const view = render(
			<LocaleProvider initialLocale="ru">
				<FirstUseScreen status={makeStatus()} onChoose={chooseAction} />
			</LocaleProvider>,
		);
		expect(view.getByText("На этом компьютере уже есть данные Vibe Tavern")).toBeDefined();
		// The {date} is the interface language's own spelling — the prefix
		// sentence only; the {size} rides the same formatBytes spelling.
		expect(view.getByText(/^Последний раз открыты:/)).toBeDefined();
		expect(
			view.getByText(`Данные скопируются рядом с программой, и её можно будет взять с собой. Нужно ${formatBytes(REQUIRED_BYTES)} свободного места.`),
		).toBeDefined();
		expect(view.getByText("Ничего не копируется. Эти данные не переедут вместе с программой.")).toBeDefined();
		expect(view.getByText("Здесь будет пустая папка данных. Существующие данные останутся на месте.")).toBeDefined();
		const rows = view.getAllByRole("radio") as HTMLButtonElement[];
		// The row's text is its title + its hint concatenated — the order and
		// the titles are the pinned facts.
		expect(rows.length).toBe(3);
		expect(rows[0].textContent).toContain("Перенести данные сюда");
		expect(rows[1].textContent).toContain("Открыть данные там, где они есть");
		expect(rows[2].textContent).toContain("Начать с чистого листа");
		expect(view.getByText("Продолжить")).toBeDefined();
		view.unmount();
	});
});
