/**
 * RecoveryRestoreDialog tests (SU-11/C2): pins the restore dialog's approved
 * flow against the real seam (the fetch boundary is mocked, everything under
 * it — client.js's apiFetch, recovery-api.js, the dialog — runs real):
 *   - the loading line while the list is in flight;
 *   - the list in the server's order, each row with its date (the user's
 *     locale, MINUTE precision — the seconds are gone, SU-11/P item 4), size
 *     and content line — one row per content rule (the update's own copy by
 *     name, a pre-restore copy by kind, an automatic backup by what ITS OWN
 *     manifest says it carries — OF-7 — and anything else checked only when
 *     chosen);
 *   - the update's own copy chosen by default and nothing chosen without it;
 *   - the Restore button disabled until a row is chosen;
 *   - Cancel and Escape close it (Escape is the control that proves the
 *     dispatch works under happy-dom — the locked counterparts below lean on
 *     it), and Escape with the confirmation open closes ONLY the
 *     confirmation (SU-11/P item 5b);
 *   - the DestructiveConfirmModal confirmation carries the chosen row's date
 *     in its title and the approved five-sentence body; Cancel returns to the
 *     list without re-reading it;
 *   - confirming stages exactly once with the chosen name and shows the busy
 *     line with nothing clickable (the subtitle is hidden there and after it
 *     is staged — SU-11/P item 2); the dialog cannot be closed while the
 *     archive is checked or after it is staged;
 *   - 200 → the done notice with no buttons; a refusal → the failed notice
 *     with ONE plain sentence chosen from what the server answered and the
 *     server's technical message in a small muted line under it (the
 *     cause-unknown glue of SU-11/C2 is gone — SU-11/P part B), and the back
 *     button returning to a RE-READ list;
 *   - a reopen paints its FIRST frame from the loading line — the stale body
 *     never shows (SU-11/P item 5a);
 *   - an empty list and a failed list show their one line;
 *   - the dual-mode shell: the canon Modal panel on desktop, the BottomSheet
 *     with the same body on a phone (the flippable useIsMobile mock — the
 *     character-filter-picker pattern; a DOM test cannot drive real viewports).
 *
 * i18n: the shared co-load seam with the dialog keys registered for
 * interpolation — the rendered strings are the bundled EN templates (the
 * owner-approved copy), everything else echoes raw keys.
 */

// hygiene:allow-abs-path-inputs — the fixtures QUOTE absolute paths as input
// data (the status's restorePointPath is a data-dir-joined path on the wire,
// Windows-separators included); the dialog string-compares the last segment,
// it never opens them.

import { afterAll, afterEach, describe, expect, it, jest, mock } from "bun:test";


const { useDomEnv } = await import("../../../test/dom-env.js");
useDomEnv();

const { installI18nContextSeam } = await import("../../../test/i18n-context-seam.js");
installI18nContextSeam({
	interpolateKeys: [
		"recovery_restore_dialog_title",
		"recovery_restore_dialog_subtitle",
		"recovery_backup_update_point",
		"recovery_backup_pre_restore",
		"recovery_backup_full",
		"recovery_backup_db_and_files",
		"recovery_backup_db_only",
		"recovery_backup_unknown_content",
		"recovery_restore_list_loading",
		"recovery_restore_list_empty",
		"recovery_restore_list_failed",
		"recovery_restore_choose",
		"recovery_confirm_title",
		"recovery_confirm_body",
		"recovery_done_title",
		"recovery_done_body",
		"recovery_failed_title",
		"recovery_failed_body",
		"recovery_restore_fail_damaged",
		// SU-12/B item 2: the no-answer row the failed phase renders when no
		// answer came at all.
		"recovery_restore_fail_no_answer",
		// Reused pre-existing keys the dialog renders.
		"cancel",
		"back",
		"recovery_cause_unknown",
	],
});

// The phone/desktop split — the flippable useIsMobile mock (the
// character-filter-picker / message-ai-editor-controls pattern). Loads BEFORE
// the component import so the dialog's shells resolve the mocked hook.
const realMobileHook = await import("../../hooks/use-mobile.js");
let __isMobile = false;
mock.module("../../hooks/use-mobile.js", () => ({
	...realMobileHook,
	useIsMobile: () => __isMobile,
}));

// RTL loads AFTER the DOM registration (see the dom-env contract).
const { render, fireEvent, act, waitFor, within } = await import("@testing-library/react");
const { RecoveryRestoreDialog } = await import("./RecoveryRestoreDialog.js");
const { formatBytes } = await import("../../lib/format-bytes.js");

import type { RecoveryBackupsResponse, RecoveryStatusResponse } from "@vibe-tavern/api";
import type { RecoveryRestoreRefusalFacts } from "../../api/recovery-api.js";

type RecoveryInfo = RecoveryStatusResponse["recovery"];
type FailureInfo = RecoveryInfo["failure"];
type Archive = RecoveryBackupsResponse["backups"][number];

// ── Fixtures ─────────────────────────────────────────────────────────────────

const UPDATE_POINT_NAME = "pre-unification-restore-point.vtbackup";
/** The status's restorePointPath (the real server joins it onto the data dir — absolute on Windows; the LAST SEGMENT is the contract). */
const RESTORE_POINT_PATH = "C:\\vt\\data\\backups\\pre-unification-restore-point.vtbackup";
const FULL_SIZE = 314572800;
const DB_SIZE = 1572864;

function makeFailure(overrides: Partial<FailureInfo> = {}): FailureInfo {
	return {
		stage: "boot",
		storageUpdate: "approved",
		storeOpened: true,
		// SU-12/A1: the store's true state and the start's own restore outcome
		// — the defaults read as "opened, not yet ready, no restore ran".
		storeReady: false,
		restoreAtThisStart: null,
		restorePointPath: RESTORE_POINT_PATH,
		reason: "the update stopped halfway: EIO",
		errorName: "Error",
		cause: "unknown",
		...overrides,
	};
}

function makeRecovery(overrides: Partial<RecoveryInfo> = {}): RecoveryInfo {
	return {
		failure: makeFailure(),
		appVersion: "1.2.3",
		bootStartedAt: "2026-12-07T10:00:00.000Z",
		actionToken: "token-abc",
		lastRestore: null,
		// OF-9: the damaged-note refusal fact — this dialog never reads it; the
		// contract's shape carries it like every other status field.
		refusedOverDamagedMarker: false,
		// OF-6: the damaged marker's choice — this dialog never reads it; the
		// contract's shape carries it like every other status field.
		startAnyway: { available: false, evidence: null },
		...overrides,
	};
}

function makeArchive(
	name: string,
	kind: Archive["kind"],
	modifiedAt: string,
	size: number,
	archivedAt: string = modifiedAt,
	manifestKind: Archive["manifestKind"] = null,
): Archive {
	return { name, size, modifiedAt, archivedAt, kind, manifestKind };
}

const UPDATE_POINT = makeArchive(UPDATE_POINT_NAME, "other", "2026-12-07T09:00:00.000Z", FULL_SIZE);
const PRE_RESTORE = makeArchive("pre-restore-20261206-120000.vtbackup", "pre-restore", "2026-12-06T12:00:00.000Z", FULL_SIZE);
// OF-7: an automatic backup's content line reads its own manifest kind —
// this fixture is a pre-OF-4 copy (the database alone).
const AUTO_BACKUP = makeArchive("auto-backup-20261205-090000.vtbackup", "auto-backup", "2026-12-05T09:00:00.000Z", DB_SIZE, "2026-12-05T09:00:00.000Z", "db-only");
// A since-OF-4 copy (the database with the themes and the skills), and one
// whose manifest could not be read (the checked-when-chosen fallback).
const AUTO_BACKUP_NEW = makeArchive("auto-backup-20261209-090000.vtbackup", "auto-backup", "2026-12-09T09:00:00.000Z", DB_SIZE, "2026-12-09T09:00:00.000Z", "db-and-files");
const AUTO_BACKUP_UNREADABLE = makeArchive("auto-backup-20261203-090000.vtbackup", "auto-backup", "2026-12-03T09:00:00.000Z", DB_SIZE);
const OTHER = makeArchive("manual-backup-20261204.vtbackup", "other", "2026-12-04T09:00:00.000Z", DB_SIZE);
const LATER_ARCHIVE = makeArchive("auto-backup-20261208-090000.vtbackup", "auto-backup", "2026-12-08T09:00:00.000Z", DB_SIZE, "2026-12-08T09:00:00.000Z", "db-only");

/** The dialog's minute-precision date options (SU-11/P item 4: the seconds
 * are gone — the seconds ONLY, every field stays numeric as before; the
 * year is kept because archives can lie months apart). */
const DATE_OPTIONS = { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" } as const;

/** The row's date the way the dialog must show it — the same locale call and options the dialog makes (no timezone-dependent literal). Reads `archivedAt` (FIX-V1): the dialog renders the archive's TAKEN moment, not the file's mtime. */
function dateOf(archive: Archive): string {
	return new Date(archive.archivedAt).toLocaleString("en", DATE_OPTIONS);
}

// The bundled EN templates the seam renders (the owner-approved copy).
const COPY = {
	title: "Restore from a backup",
	subtitle: "Choose a backup. Your data returns to the moment it was made.",
	identityUpdatePoint: "The copy made before this update",
	identityPreRestore: "A copy made before a restore",
	contentFull: "Everything: the database and the pictures",
	contentDbAndFiles: "The database, the themes and the skills. Pictures stay as they are.",
	contentDbOnly: "Database only: characters, chats, settings. Pictures stay as they are.",
	contentUnknown: "What it holds is checked when it is chosen",
	loading: "Loading the list of backups…",
	empty: "There is no backup in the backups folder.",
	listFailed: "The list of backups could not be read. Close this window and try again.",
	restoreChoose: "Restore",
	doneTitle: "Done",
	doneBody: "The app will close — start it again and it will bring your data back from the backup.",
	failedTitle: "It did not work",
	causeUnknown: "a technical error occurred",
	// SU-11/P part B (owner-approved copy): the failed state's ONE plain
	// sentence, chosen from what the server answered. The generic fallback and
	// the damaged sentence are the two this file exercises.
	failedBody: "A technical error occurred. Choose another backup or write to the developer, attaching the error description.",
	failDamaged: "This backup is damaged, or it is not a Vibe Tavern backup. Choose another backup or write to the developer, attaching the error description.",
	// SU-12/B item 2 (owner-approved copy of 2026-12-08): the no-answer row —
	// no answer came, so whether the backup was prepared is unknown.
	failNoAnswer:
		"The application did not answer, so it is unknown whether the backup was prepared. Start the application again: if it was prepared, your data will return from it; if not, the application will say so when it starts.",
	confirmTitle: (date: string): string => `Restore the data from the backup of ${date}?`,
	cancel: "Cancel",
	back: "← Back",
} as const;

const CONFIRM_BODY =
	"Your data returns to the state it was in when this backup was made. Everything you did after that will not appear in the app. The current data is not deleted — it moves into the backups folder inside the data folder. This does not guarantee that the current version will start: if the error repeats, this screen returns — then use the previous version of the app. After the restore the app closes — start it again.";

// ── Fetch harness (the recovery-api.test.ts mockFetch pattern) ───────────────

const originalFetch = globalThis.fetch;

// happy-dom has no layout — a swipe test patches `document.elementFromPoint`
// and the sheet's box (the BottomSheet.test.tsx gesture harness). The patch
// is restored after every test so no other test inherits the fake hit-test.
const originalHitTest = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
function restoreHitTest(): void {
	if (originalHitTest) Object.defineProperty(document, "elementFromPoint", originalHitTest);
	else Reflect.deleteProperty(document, "elementFromPoint");
}

type FetchImplementation = (
	input: Parameters<typeof fetch>[0],
	init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>;

function mockFetch(implementation: FetchImplementation): typeof fetch {
	return Object.assign(mock<FetchImplementation>(implementation), {
		preconnect: originalFetch.preconnect,
	});
}

afterEach(() => {
	globalThis.fetch = originalFetch;
	jest.restoreAllMocks();
	__isMobile = false;
	restoreHitTest();
});

afterAll(() => {
	globalThis.fetch = originalFetch;
});

function jsonResponse(body: unknown, status: number): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

function listResponse(backups: Archive[], status = 200): Response {
	return jsonResponse({ backups }, status);
}

// ── Render helpers ───────────────────────────────────────────────────────────

type View = ReturnType<typeof render>;

function renderDialog(
	recovery: RecoveryInfo,
	onClose: () => void = () => {},
	onStageRefused?: (refusal: RecoveryRestoreRefusalFacts | null) => void,
) {
	return render(<RecoveryRestoreDialog open onClose={onClose} recovery={recovery} onStageRefused={onStageRefused} />);
}

/** The dialog portals to document.body — every text assertion reads the body, never view.container. */
function bodyText(): string {
	return document.body.textContent ?? "";
}

function radioRows(view: View): HTMLElement[] {
	return view.getAllByRole("radio") as HTMLElement[];
}

/** All dialogs Radix has mounted (the main shell and, when open, the confirm modal). */
function dialogs(): HTMLElement[] {
	return [...document.querySelectorAll<HTMLElement>("[role='dialog']")];
}

/** The DestructiveConfirmModal's dialog — found by its title (the only dialog carrying the confirm copy). */
function confirmDialog(date: string): HTMLElement {
	const el = dialogs().find((node) => node.textContent?.includes(COPY.confirmTitle(date)));
	if (el === undefined) throw new Error("the confirmation dialog is not open");
	return el;
}

/** Renders the dialog and waits until the list phase settles: rows when the list has them, the empty line when not. */
async function openAtList(
	recovery: RecoveryInfo,
	backups: Archive[],
	onClose: () => void = () => {},
): Promise<View> {
	globalThis.fetch = mockFetch(async (input) => {
		const url = String(input);
		if (url.endsWith("/api/recovery/backups")) return listResponse(backups);
		throw new TypeError(`unexpected fetch in this test: ${url}`);
	});
	const view = renderDialog(recovery, onClose);
	if (backups.length === 0) {
		await waitFor(() => expect(bodyText()).toContain(COPY.empty));
	} else {
		await waitFor(() => expect(view.getAllByRole("radio").length).toBe(backups.length));
	}
	return view;
}

// ── The list ─────────────────────────────────────────────────────────────────

describe("RecoveryRestoreDialog the restore list", () => {
	it("shows the loading line while the list is in flight, then the rows", async () => {
		let releaseList!: () => void;
		const parked = new Promise<Response>((resolve) => {
			releaseList = () => resolve(listResponse([UPDATE_POINT]));
		});
		globalThis.fetch = mockFetch(async () => parked);

		const view = renderDialog(makeRecovery());

		expect(bodyText()).toContain(COPY.loading);

		await act(async () => {
			releaseList();
			await parked;
		});
		await waitFor(() => expect(radioRows(view)).toHaveLength(1));
	});

	it("renders the server's order with each row's date, size and content line — one row per content rule", async () => {
		// The default fixture names UPDATE_POINT as the update's own copy — the
		// name rule (this row's identity and "full" content) needs it; the
		// default choice it brings is asserted here too.
		const view = await openAtList(makeRecovery(), [UPDATE_POINT, PRE_RESTORE, AUTO_BACKUP_NEW, AUTO_BACKUP, AUTO_BACKUP_UNREADABLE, OTHER]);

		expect(view.getByRole("radiogroup")).toBeTruthy();
		const rows = radioRows(view);
		expect(rows).toHaveLength(6);

		// Server order, newest first.
		expect(rows[0]?.textContent).toContain(COPY.identityUpdatePoint);
		expect(rows[0]?.textContent).toContain(COPY.contentFull);
		expect(rows[1]?.textContent).toContain(COPY.identityPreRestore);
		expect(rows[1]?.textContent).toContain(COPY.contentFull);
		// OF-7: an automatic backup's row says what THAT copy carries — its own
		// manifest kind, read on the wire.
		expect(rows[2]?.textContent).toContain(COPY.contentDbAndFiles);
		expect(rows[3]?.textContent).toContain(COPY.contentDbOnly);
		expect(rows[4]?.textContent).toContain(COPY.contentUnknown);
		expect(rows[5]?.textContent).toContain(COPY.contentUnknown);

		// Every row carries its date (the user's locale) and its size.
		for (const [index, archive] of [UPDATE_POINT, PRE_RESTORE, AUTO_BACKUP_NEW, AUTO_BACKUP, AUTO_BACKUP_UNREADABLE, OTHER].entries()) {
			expect(rows[index]?.textContent).toContain(dateOf(archive));
			expect(rows[index]?.textContent).toContain(formatBytes(archive.size));
		}
		// The update's own copy comes chosen by default, nothing else is.
		expect(rows[0]?.getAttribute("aria-checked")).toBe("true");
		expect(rows[1]?.getAttribute("aria-checked")).toBe("false");
	});

	it("a row's date is minute-precision: the seconds are gone (SU-11/P item 4)", async () => {
		// The fixture carries NON-ZERO seconds, so the with-seconds rendering is
		// a real alternative string — both assertions are live.
		const withSeconds = makeArchive("manual-with-seconds.vtbackup", "other", "2026-12-04T09:00:30.000Z", DB_SIZE);
		const view = await openAtList(makeRecovery({ failure: makeFailure({ restorePointPath: null }) }), [withSeconds]);

		const row = radioRows(view)[0];
		const minutePrecision = new Date(withSeconds.archivedAt).toLocaleString("en", DATE_OPTIONS);
		const withSecondsRendering = new Date(withSeconds.archivedAt).toLocaleString("en");
		expect(minutePrecision).not.toBe(withSecondsRendering);
		expect(row?.textContent).toContain(minutePrecision);
		expect(row?.textContent).not.toContain(withSecondsRendering);
	});

	// FIX-V1 (finding 4, live defect): a copied install's list showed the COPY
	// time (an automatic backup taken at 02:16 showed 02:36). The dialog
	// renders the row's `archivedAt` — the name's own stamp the server
	// derives — never the file's mtime.
	it("a copied archive's row shows the taken moment (archivedAt), not the file's mtime", async () => {
		const copied = makeArchive("auto-2026-01-01T00-00-00-000Z.vtbackup", "auto-backup", "2026-02-01T12:00:00.000Z", DB_SIZE, "2026-01-01T00:00:00.000Z");
		const view = await openAtList(makeRecovery({ failure: makeFailure({ restorePointPath: null }) }), [copied]);

		const row = radioRows(view)[0];
		const takenDate = new Date("2026-01-01T00:00:00.000Z").toLocaleString("en", DATE_OPTIONS);
		const copyDate = new Date("2026-02-01T12:00:00.000Z").toLocaleString("en", DATE_OPTIONS);
		expect(takenDate).not.toBe(copyDate);
		expect(row?.textContent).toContain(takenDate);
		expect(row?.textContent).not.toContain(copyDate);
	});

	it("chooses the update's own copy by default", async () => {
		const view = await openAtList(makeRecovery(), [AUTO_BACKUP, UPDATE_POINT, PRE_RESTORE]);

		const rows = radioRows(view);
		expect(rows[0]?.getAttribute("aria-checked")).toBe("false");
		expect(rows[1]?.getAttribute("aria-checked")).toBe("true");
		expect(rows[2]?.getAttribute("aria-checked")).toBe("false");

		const restore = view.getByRole("button", { name: COPY.restoreChoose }) as HTMLButtonElement;
		expect(restore.disabled).toBe(false);
	});

	it("chooses nothing when the status names no restore point, and the restore button waits", async () => {
		const view = await openAtList(makeRecovery({ failure: makeFailure({ restorePointPath: null }) }), [
			UPDATE_POINT,
			AUTO_BACKUP,
		]);

		for (const row of radioRows(view)) expect(row.getAttribute("aria-checked")).toBe("false");
		const restore = view.getByRole("button", { name: COPY.restoreChoose }) as HTMLButtonElement;
		expect(restore.disabled).toBe(true);
	});

	it("chooses nothing when the named archive is absent from the list", async () => {
		const view = await openAtList(
			makeRecovery({ failure: makeFailure({ restorePointPath: "C:\\vt\\data\\backups\\gone.vtbackup" }) }),
			[AUTO_BACKUP],
		);

		for (const row of radioRows(view)) expect(row.getAttribute("aria-checked")).toBe("false");
		expect((view.getByRole("button", { name: COPY.restoreChoose }) as HTMLButtonElement).disabled).toBe(true);
	});

	it("a row can be chosen, which arms the restore button", async () => {
		const view = await openAtList(makeRecovery({ failure: makeFailure({ restorePointPath: null }) }), [
			AUTO_BACKUP,
			OTHER,
		]);

		const restore = view.getByRole("button", { name: COPY.restoreChoose }) as HTMLButtonElement;
		expect(restore.disabled).toBe(true);

		fireEvent.click(radioRows(view)[1]!);
		expect(radioRows(view)[1]?.getAttribute("aria-checked")).toBe("true");
		expect(radioRows(view)[0]?.getAttribute("aria-checked")).toBe("false");
		expect(restore.disabled).toBe(false);
	});
});

// ── The rows' keyboard model (SU-12/B item 3) ────────────────────────────────
// The rows promise the WAI-ARIA radio pattern (role="radio" inside
// role="radiogroup"): arrow keys move focus AND selection, and the group is
// ONE tab stop. The engine is Radix's RadioGroup (the repository's radio
// engine — SegmentedControl is built on it); its roving-focus resolves
// direction from the collection order, not layout queries, so the arrows are
// dispatchable in happy-dom (roving-focus 1.2.1 — the skip note on
// SegmentedControl's old keyboard test describes an older version). The row
// look is pinned verbatim: the Item carries the row's classes unchanged.

const ROW_CLS =
	"flex min-h-11 w-full cursor-pointer items-center gap-3 px-4 py-2 text-left font-ui text-[calc(var(--ui-fs)-1px)] text-t2 transition-colors hover:bg-s2 active:bg-s3";

describe("RecoveryRestoreDialog the rows' keyboard model (SU-12/B item 3)", () => {
	it("a click still chooses the row, and the row's composed class string is unchanged", async () => {
		const view = await openAtList(makeRecovery(), [UPDATE_POINT, AUTO_BACKUP, PRE_RESTORE]);

		const rows = radioRows(view);
		for (const row of rows) expect(row.className).toBe(ROW_CLS);

		fireEvent.click(rows[1]!);
		expect(rows[1]?.getAttribute("aria-checked")).toBe("true");
		expect(rows[0]?.getAttribute("aria-checked")).toBe("false");
		expect(rows[2]?.getAttribute("aria-checked")).toBe("false");
	});

	it("the default-chosen row (the update's own copy) is the group's tab stop when the dialog opens", async () => {
		const view = await openAtList(makeRecovery(), [UPDATE_POINT, AUTO_BACKUP, PRE_RESTORE]);

		const rows = radioRows(view);
		// Tabbing into the group lands on the chosen row (the group forwards
		// its entry focus to the checked item).
		fireEvent.focus(view.getByRole("radiogroup"));
		await waitFor(() => expect(document.activeElement).toBe(rows[0]));
		// One tab stop among the rows: the chosen one.
		expect(rows[0]?.getAttribute("tabindex")).toBe("0");
		expect(rows[1]?.getAttribute("tabindex")).toBe("-1");
		expect(rows[2]?.getAttribute("tabindex")).toBe("-1");
	});

	// The common real list: a boot-stage failure's status names no restore
	// point, so nothing is chosen — with nothing checked, the engine's entry
	// focus lands on the FIRST row, and the arrows work from there.
	it("a list without the update's own copy chooses nothing, and the group's entry focus lands on the first row", async () => {
		const view = await openAtList(makeRecovery({ failure: makeFailure({ restorePointPath: null }) }), [
			AUTO_BACKUP,
			PRE_RESTORE,
		]);

		for (const row of radioRows(view)) expect(row.getAttribute("aria-checked")).toBe("false");
		expect((view.getByRole("button", { name: COPY.restoreChoose }) as HTMLButtonElement).disabled).toBe(true);

		const rows = radioRows(view);
		// Tabbing into the group lands on the first row (nothing is checked —
		// the group forwards its entry focus to the first item).
		fireEvent.focus(view.getByRole("radiogroup"));
		await waitFor(() => expect(document.activeElement).toBe(rows[0]));
		expect(rows[0]?.getAttribute("tabindex")).toBe("0");
		expect(rows[1]?.getAttribute("tabindex")).toBe("-1");

		// The keyboard model works from that first row too: the arrow chooses
		// the second row and moves the focus there.
		fireEvent.keyDown(rows[0]!, { key: "ArrowDown" });
		await waitFor(() => expect(document.activeElement).toBe(rows[1]));
		expect(rows[1]?.getAttribute("aria-checked")).toBe("true");
		expect(rows[0]?.getAttribute("aria-checked")).toBe("false");
		expect((view.getByRole("button", { name: COPY.restoreChoose }) as HTMLButtonElement).disabled).toBe(false);
	});

	it("ArrowDown from the first row chooses the second and moves the focus there", async () => {
		const view = await openAtList(makeRecovery(), [UPDATE_POINT, AUTO_BACKUP, PRE_RESTORE]);

		const rows = radioRows(view);
		fireEvent.keyDown(rows[0]!, { key: "ArrowDown" });
		await waitFor(() => expect(document.activeElement).toBe(rows[1]));
		// The arrow moved BOTH focus and selection (the radio pattern).
		expect(rows[1]?.getAttribute("aria-checked")).toBe("true");
		expect(rows[0]?.getAttribute("aria-checked")).toBe("false");
	});

	// Radix RadioGroup's roving focus loops by default (loop = true — the
	// engine's own default, not something this dialog chose): from the first
	// row, ArrowUp wraps to the LAST row.
	it("ArrowUp from the first row wraps to the last row (the engine's loop default)", async () => {
		const view = await openAtList(makeRecovery(), [UPDATE_POINT, AUTO_BACKUP, PRE_RESTORE]);

		const rows = radioRows(view);
		fireEvent.keyDown(rows[0]!, { key: "ArrowUp" });
		await waitFor(() => expect(document.activeElement).toBe(rows[2]));
		expect(rows[2]?.getAttribute("aria-checked")).toBe("true");
	});

	it("one tab stop among the rows, and it follows the choice (a Tab keydown changes nothing)", async () => {
		const view = await openAtList(makeRecovery(), [UPDATE_POINT, AUTO_BACKUP, PRE_RESTORE]);

		const rows = radioRows(view);
		fireEvent.click(rows[1]!);
		// A browser's click also FOCUSES the clicked row (that is how the
		// engine's tab stop follows a click); happy-dom's programmatic click
		// does not, so the focus side of the click is given explicitly.
		rows[1]?.focus();
		await waitFor(() => expect(rows[1]?.getAttribute("tabindex")).toBe("0"));
		expect(rows.filter((row) => row.getAttribute("tabindex") === "0")).toHaveLength(1);
		expect(rows[0]?.getAttribute("tabindex")).toBe("-1");
		expect(rows[2]?.getAttribute("tabindex")).toBe("-1");
		// A Tab keydown on the tab-stop row moves OUT of the group (native tab
		// navigation — the browser's job): no arrow intent fires, the choice is
		// untouched, and the group still owns exactly one row tab stop.
		fireEvent.keyDown(rows[1]!, { key: "Tab" });
		await act(async () => {});
		expect(rows[1]?.getAttribute("aria-checked")).toBe("true");
		expect(rows.filter((row) => row.getAttribute("tabindex") === "0")).toHaveLength(1);
	});
});

// ── Closing gestures ─────────────────────────────────────────────────────────

describe("RecoveryRestoreDialog closing gestures", () => {
	it("Cancel closes it", async () => {
		const onClose = mock(() => {});
		const view = await openAtList(makeRecovery(), [UPDATE_POINT], onClose);

		fireEvent.click(view.getByRole("button", { name: COPY.cancel }));
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("Escape closes it while the list is shown (the dispatch the locked states gate on)", async () => {
		const onClose = mock(() => {});
		await openAtList(makeRecovery(), [UPDATE_POINT], onClose);

		await act(async () => {
			fireEvent.keyDown(document.body, { key: "Escape" });
		});
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	// SU-11/P item 5b: the confirmation is the topmost overlay — its Escape
	// must close only the confirmation, never the dialog under it. If this
	// fails, the dialog closes too: that is a real defect, not a weak pin.
	it("Escape with the confirmation open closes the confirmation only — the dialog stays at the list", async () => {
		const onClose = mock(() => {});
		const view = await openAtList(makeRecovery(), [UPDATE_POINT], onClose);

		fireEvent.click(view.getByRole("button", { name: COPY.restoreChoose }));
		expect(confirmDialog(dateOf(UPDATE_POINT))).toBeTruthy();

		await act(async () => {
			fireEvent.keyDown(document.body, { key: "Escape" });
		});

		// The confirmation is gone…
		expect(document.body.textContent).not.toContain(COPY.confirmTitle(dateOf(UPDATE_POINT)));
		// …and the dialog under it is untouched: the list is still shown and no
		// close was requested.
		expect(radioRows(view)).toHaveLength(1);
		expect(onClose).not.toHaveBeenCalled();
	});
});

// ── The confirmation ─────────────────────────────────────────────────────────

describe("RecoveryRestoreDialog the confirmation", () => {
	it("carries the chosen row's date in its title and the approved body, on the destructive canon", async () => {
		const view = await openAtList(makeRecovery(), [UPDATE_POINT, AUTO_BACKUP]);

		fireEvent.click(radioRows(view)[1]!);
		fireEvent.click(view.getByRole("button", { name: COPY.restoreChoose }));

		const confirmation = confirmDialog(dateOf(AUTO_BACKUP));
		expect(confirmation.textContent).toContain(COPY.confirmTitle(dateOf(AUTO_BACKUP)));
		expect(confirmation.textContent).toContain(CONFIRM_BODY);
		const confirmButton = within(confirmation).getByRole("button", { name: COPY.restoreChoose }) as HTMLButtonElement;
		expect(confirmButton.className).toContain("bg-danger");
	});

	it("Cancel returns to the list without re-reading it", async () => {
		let listReads = 0;
		globalThis.fetch = mockFetch(async (input) => {
			if (String(input).endsWith("/api/recovery/backups")) {
				listReads += 1;
				return listResponse([UPDATE_POINT, AUTO_BACKUP]);
			}
			throw new TypeError("no restore expected");
		});
		const view = renderDialog(makeRecovery());
		await waitFor(() => expect(radioRows(view)).toHaveLength(2));

		fireEvent.click(view.getByRole("button", { name: COPY.restoreChoose }));
		fireEvent.click(within(confirmDialog(dateOf(UPDATE_POINT))).getByRole("button", { name: COPY.cancel }));

		expect(radioRows(view)).toHaveLength(2);
		expect(listReads).toBe(1);
	});
});

// ── Staging ──────────────────────────────────────────────────────────────────

describe("RecoveryRestoreDialog staging", () => {
	function stageParked(): { parked: Promise<Response>; release: (response: Response) => void; bodies: string[] } {
		let release!: (response: Response) => void;
		const parked = new Promise<Response>((resolve) => {
			release = resolve;
		});
		const bodies: string[] = [];
		globalThis.fetch = mockFetch(async (input, init) => {
			const url = String(input);
			if (url.endsWith("/api/recovery/backups")) return listResponse([AUTO_BACKUP]);
			if (url.endsWith("/api/recovery/restore")) {
				bodies.push(String(init?.body));
				return parked;
			}
			throw new TypeError(`unexpected fetch: ${url}`);
		});
		return { parked, release, bodies };
	}

	async function stageInFlight(): Promise<{
		view: View;
		parked: Promise<Response>;
		release: (response: Response) => void;
		bodies: string[];
		spiedClose: ReturnType<typeof mock>;
	}> {
		const harness = stageParked();
		const spiedClose = mock(() => {});
		const view = renderDialog(makeRecovery(), spiedClose);
		await waitFor(() => expect(radioRows(view)).toHaveLength(1));

		// Choose the only row, then ask for the restore.
		fireEvent.click(radioRows(view)[0]!);
		fireEvent.click(view.getByRole("button", { name: COPY.restoreChoose }));
		await act(async () => {
			fireEvent.click(within(confirmDialog(dateOf(AUTO_BACKUP))).getByRole("button", { name: COPY.restoreChoose }));
		});

		expect(harness.bodies).toEqual([JSON.stringify({ name: AUTO_BACKUP.name })]);
		return { ...harness, view, spiedClose };
	}

	it("shows the waiting display with nothing clickable, and stages exactly once with the chosen name", async () => {
		const { view } = await stageInFlight();

		// OF-13 rework: the staging phase draws the steps display (its spinner
		// line from the first frame — the record fills the rest in); no static
		// busy sentence stands here anymore.
		expect(document.querySelector(".animate-spin")).not.toBeNull();
		expect(document.querySelectorAll("button")).toHaveLength(0);
		// SU-11/P item 2: there is nothing to choose while the archive is
		// checked — the visible subtitle is not rendered. (The desktop Modal's
		// sr-only accessible description carries the same sentence by design —
		// that one stays.)
		expect(view.queryByText(COPY.subtitle, { selector: "p:not(.sr-only)" })).toBeNull();
	});

	// OF-13: while the staging POST is in flight, the dialog polls the
	// recovery app's progress route (the loading placeholder's one-second
	// interval) and draws the live steps display — the spinner line with the
	// running time, the step list in the server's order, the lead and the two
	// teaching sentences (the same display the Data section's flows draw; no
	// static busy sentence stands here anymore). Before the first poll
	// answers (a route that answers nothing, a 403), the spinner line stands
	// alone.
	it("the staging draws the progress route's live display (OF-13)", async () => {
		let release!: (response: Response) => void;
		const parked = new Promise<Response>((resolve) => {
			release = resolve;
		});
		const progressRecord = {
			active: true,
			staged: false,
			operation: "recovery",
			mode: "replace",
			phase: "validating",
			elapsedMs: 65_000,
			steps: [
				{ step: "extract", state: "running", repeated: false, share: null },
				{ step: "checks", state: "waiting", repeated: false, share: null },
				{ step: "database", state: "waiting", repeated: false, share: null },
				{ step: "marker", state: "waiting", repeated: false, share: null },
			],
		};
		globalThis.fetch = mockFetch(async (input) => {
			const url = String(input);
			if (url.endsWith("/api/recovery/backups")) return listResponse([AUTO_BACKUP]);
			if (url.endsWith("/api/recovery/restore")) return parked;
			if (url.endsWith("/api/recovery/restore/progress")) return jsonResponse(progressRecord, 200);
			throw new TypeError(`unexpected fetch: ${url}`);
		});
		const spiedClose = mock(() => {});
		const view = renderDialog(makeRecovery(), spiedClose);
		await waitFor(() => expect(radioRows(view)).toHaveLength(1));
		fireEvent.click(radioRows(view)[0]!);
		fireEvent.click(view.getByRole("button", { name: COPY.restoreChoose }));
		await act(async () => {
			fireEvent.click(within(confirmDialog(dateOf(AUTO_BACKUP))).getByRole("button", { name: COPY.restoreChoose }));
		});

		// The poll's answer fills the display in: the running time, the
		// recovery staging's step list, the lead and the two teaching
		// sentences (raw keys — the seam echoes them). No old busy sentence.
		await waitFor(() => expect(bodyText()).toContain("settings_data_restore_step_extracting"), { timeout: 3000 });
		expect(document.querySelector("[role='timer']")).not.toBeNull();
		expect(bodyText()).toContain("settings_data_restore_progress_lead");
		expect(bodyText()).toContain("settings_data_restore_progress_next");
		expect(bodyText()).toContain("settings_data_restore_progress_stop");
		expect(bodyText()).not.toContain("recovery_staging");
		// Still unclosable.
		await act(async () => {
			fireEvent.keyDown(document.body, { key: "Escape" });
		});
		expect(spiedClose).not.toHaveBeenCalled();

		// Released, the done notice takes the phase's place.
		await act(async () => {
			release(jsonResponse({ restartRequired: true, name: AUTO_BACKUP.name, kind: "db-only", createdAt: null }, 200));
			await parked;
		});
		expect(bodyText()).toContain(COPY.doneTitle);
	});

	it("the spinner line stands alone before the progress route answers (OF-13)", async () => {
		// stageInFlight's mock answers no progress route (a throw — a route
		// this build cannot reach): the poll's answer is null and the
		// display's spinner line stands alone — nothing may promise what no
		// record has said.
		const { parked, release } = await stageInFlight();

		expect(document.querySelector(".animate-spin")).not.toBeNull();
		expect(bodyText()).not.toContain("settings_data_restore_progress_lead");
		// Released, the done notice takes the phase's place — the answerless
		// polls never put anything where the display stood.
		await act(async () => {
			release(jsonResponse({ restartRequired: true, name: AUTO_BACKUP.name, kind: "db-only", createdAt: null }, 200));
			await parked;
		});
		expect(bodyText()).toContain(COPY.doneTitle);
	});

	it("cannot be closed while the archive is being checked", async () => {
		const { spiedClose } = await stageInFlight();

		await act(async () => {
			fireEvent.keyDown(document.body, { key: "Escape" });
		});
		expect(spiedClose).not.toHaveBeenCalled();
		expect(document.querySelector(".animate-spin")).not.toBeNull();
	});

	it("a 200 brings the done notice with no buttons, and still cannot be closed", async () => {
		const { view, parked, release, spiedClose } = await stageInFlight();

		await act(async () => {
			release(jsonResponse({ restartRequired: true, name: AUTO_BACKUP.name, kind: "db-only", createdAt: null }, 200));
			await parked;
		});

		expect(bodyText()).toContain(COPY.doneTitle);
		expect(bodyText()).toContain(COPY.doneBody);
		expect(document.querySelectorAll("button")).toHaveLength(0);
		// SU-11/P item 2: after the staging there is nothing to choose either —
		// the visible subtitle is not rendered (the sr-only description stays).
		expect(view.queryByText(COPY.subtitle, { selector: "p:not(.sr-only)" })).toBeNull();

		await act(async () => {
			fireEvent.keyDown(document.body, { key: "Escape" });
		});
		expect(spiedClose).not.toHaveBeenCalled();
	});

	// SU-11/P part B: a refusal without a code (this 409 carries none) takes
	// the generic sentence; the server's technical message moves into the
	// small muted line UNDER the body — the body itself is one plain sentence,
	// the old glued interpolation is gone.
	it("a refusal shows the generic sentence with the server's message in the technical line under it, and its back button returns to a RE-READ list", async () => {
		const { view, parked, release } = await stageInFlight();
		let listReads = 0;
		let currentBackups: Archive[] = [AUTO_BACKUP];
		globalThis.fetch = mockFetch(async (input) => {
			if (String(input).endsWith("/api/recovery/backups")) {
				listReads += 1;
				return listResponse(currentBackups);
			}
			throw new TypeError("no second restore expected");
		});

		await act(async () => {
			release(
				jsonResponse({ error: { kind: "Conflict", message: "the archive is damaged: checksum mismatch" } }, 409),
			);
			await parked.catch(() => undefined);
		});

		expect(bodyText()).toContain(COPY.failedTitle);
		// The body is the ONE generic sentence, nothing glued on.
		const bodyP = [...document.querySelectorAll("p")].find((p) => p.textContent === COPY.failedBody);
		expect(bodyP).toBeTruthy();
		// The technical line sits under it, muted (the subtitle's size and
		// colour), wrapping anywhere it must so a long unbreakable run (a
		// Windows path) never runs past the clipped edge.
		const technical = bodyP?.nextElementSibling;
		expect(technical?.textContent).toBe("the archive is damaged: checksum mismatch");
		expect(technical?.className).toContain("text-[calc(var(--ui-fs)-2px)]");
		expect(technical?.className).toContain("text-t3");
		expect(technical?.className).toContain("break-words");
		// The old interpolation of the fragment INTO the body is gone.
		expect(bodyText()).not.toContain("checksum mismatch Choose another backup");

		currentBackups = [LATER_ARCHIVE, AUTO_BACKUP];
		await act(async () => {
			fireEvent.click(view.getByRole("button", { name: COPY.back }));
		});

		await waitFor(() => expect(radioRows(view)).toHaveLength(2));
		// The counter belongs to the re-read mock alone (the FIRST read ran
		// through stageInFlight's own harness mock) — 1 here means the back
		// button really fetched again.
		expect(listReads).toBe(1);
		expect(radioRows(view)[0]?.textContent).toContain(dateOf(LATER_ARCHIVE));
	});

	it("a corrupt_archive refusal shows the damaged sentence as the body with the technical line (message and detail) under it, and the back footer", async () => {
		const { view, parked, release } = await stageInFlight();

		await act(async () => {
			release(
				jsonResponse(
					{
						error: {
							kind: "Unprocessable",
							message: "crc mismatch in db/vibe-tavern.db",
							details: { reason: "corrupt_archive", detail: "zip: local header offset mismatch" },
						},
					},
					422,
				),
			);
			await parked.catch(() => undefined);
		});

		expect(bodyText()).toContain(COPY.failedTitle);
		// The damaged sentence is the body — the whole body.
		const bodyP = [...document.querySelectorAll("p")].find((p) => p.textContent === COPY.failDamaged);
		expect(bodyP).toBeTruthy();
		// The technical line under it, muted, wrap-anywhere: the message and,
		// after an em dash, the server's detail (the real WHY) in ONE line.
		const technical = bodyP?.nextElementSibling;
		expect(technical?.textContent).toBe("crc mismatch in db/vibe-tavern.db — zip: local header offset mismatch");
		expect(technical?.className).toContain("text-t3");
		expect(technical?.className).toContain("break-words");
		// The footer stays as it is: the single back button.
		expect(view.getByRole("button", { name: COPY.back })).toBeTruthy();
		expect(document.querySelectorAll("button")).toHaveLength(1);
	});

	it("a refusal without a message shows the generic sentence and no technical line", async () => {
		const { parked, release } = await stageInFlight();

		await act(async () => {
			release(jsonResponse({ error: { kind: "Internal" } }, 500));
			await parked.catch(() => undefined);
		});

		expect(bodyText()).toContain(COPY.failedTitle);
		expect(bodyText()).toContain(COPY.failedBody);
		// The old form glued the cause-unknown fragment in front of the
		// sentence — that interpolation is gone.
		expect(bodyText()).not.toContain(`${COPY.causeUnknown} Choose another backup`);
		// The server sent no message — no technical line follows the body.
		const bodyP = [...document.querySelectorAll("p")].find((p) => p.textContent === COPY.failedBody);
		expect(bodyP).toBeTruthy();
		expect(bodyP?.nextElementSibling).toBeNull();
	});

	// SU-12/B item 3: no answer at all (a thrown fetch — the server may have
	// answered after all). The failed phase shows the mapping's no-answer
	// sentence and hands NOTHING up to the copied report: an "unknown
	// (unknown)" refusal line would claim a refusal that may not have
	// happened, and an earlier refusal's line is left as it is.
	it("a no-answer staging shows the no-answer sentence and calls onStageRefused never", async () => {
		const onStageRefused = mock((_refusal: RecoveryRestoreRefusalFacts | null) => {});
		globalThis.fetch = mockFetch(async (input) => {
			if (String(input).endsWith("/api/recovery/backups")) return listResponse([AUTO_BACKUP]);
			throw new TypeError("network down — no answer ever came");
		});
		const view = renderDialog(makeRecovery(), () => {}, onStageRefused);
		await waitFor(() => expect(radioRows(view)).toHaveLength(1));

		fireEvent.click(radioRows(view)[0]!);
		fireEvent.click(view.getByRole("button", { name: COPY.restoreChoose }));
		await act(async () => {
			fireEvent.click(within(confirmDialog(dateOf(AUTO_BACKUP))).getByRole("button", { name: COPY.restoreChoose }));
		});

		// The sentence of Item 2 is shown.
		const bodyP = [...document.querySelectorAll("p")].find((p) => p.textContent === COPY.failNoAnswer);
		expect(bodyP).toBeTruthy();
		// Nothing is claimed for the copied report — not even an all-unknown
		// refusal.
		expect(onStageRefused).not.toHaveBeenCalled();
	});
});

// ── The staging lock on the phone shell (SU-12/B item 6) ─────────────────────
// The desktop locked tests above run only the Modal shell. On the phone the
// dialog is the shared BottomSheet, whose `dirty` prop cancels every dismissal
// request — backdrop, swipe, Escape — without closing. These tests drive the
// REAL sheet (never a stub) through ALL three gestures: an Escape keydown, a
// backdrop press on the real scrim, and a real touch swipe (the
// BottomSheet.test.tsx gesture harness — the sheet's box and hit-test mocked
// where happy-dom has none; the drawer's own document-level listeners stay
// live). No seam is needed: every gesture reaches the real sheet here.

describe("RecoveryRestoreDialog the staging lock on the phone shell (SU-12/B item 6)", () => {
	/** The staging harness on the phone shell: the list answers, the staging
	 *  stays parked in flight, the dialog is open at the busy phase. */
	async function phoneStageInFlight(): Promise<{
		view: View;
		parked: Promise<Response>;
		release: (response: Response) => void;
		spiedClose: ReturnType<typeof mock>;
	}> {
		let release!: (response: Response) => void;
		const parked = new Promise<Response>((resolve) => {
			release = resolve;
		});
		const bodies: string[] = [];
		globalThis.fetch = mockFetch(async (input, init) => {
			const url = String(input);
			if (url.endsWith("/api/recovery/backups")) return listResponse([AUTO_BACKUP]);
			if (url.endsWith("/api/recovery/restore")) {
				bodies.push(String(init?.body));
				return parked;
			}
			throw new TypeError(`unexpected fetch: ${url}`);
		});
		const spiedClose = mock(() => {});
		__isMobile = true;
		const view = renderDialog(makeRecovery(), spiedClose);
		await waitFor(() => expect(radioRows(view)).toHaveLength(1));
		expect(document.querySelector(".bs-popup")).toBeTruthy();

		fireEvent.click(radioRows(view)[0]!);
		fireEvent.click(view.getByRole("button", { name: COPY.restoreChoose }));
		await act(async () => {
			fireEvent.click(within(confirmDialog(dateOf(AUTO_BACKUP))).getByRole("button", { name: COPY.restoreChoose }));
		});
		expect(bodies).toEqual([JSON.stringify({ name: AUTO_BACKUP.name })]);
		return { view, parked, release, spiedClose };
	}

	/** The real sheet with happy-dom's missing layout mocked, and a touch
	 *  sequence dispatcher aimed at an element inside the sheet content. */
	function sheetHarness(): { touch: (type: string, y: number, time: number) => Event } {
		const popup = document.querySelector<HTMLElement>(".bs-popup");
		if (!popup) throw new Error("the phone sheet is not mounted");
		const target = popup.querySelector("p[role='status']") ?? popup;
		Object.defineProperties(popup, { offsetHeight: { value: 200 }, offsetWidth: { value: 320 } });
		popup.getBoundingClientRect = () => new DOMRect(0, 400, 320, 200);
		document.elementFromPoint = () => target;
		const touch = (type: string, y: number, time: number): Event => {
			const point = { identifier: 0, clientX: 50, clientY: y, target };
			const event = new Event(type, { bubbles: true, cancelable: true });
			Object.defineProperties(event, {
				touches: { value: type === "touchend" ? [] : [point] },
				changedTouches: { value: [point] },
				timeStamp: { value: time },
			});
			fireEvent(target, event);
			return event;
		};
		return { touch };
	}

	function assertSheetStillLocked(lockedText: string): void {
		expect(document.querySelector(".bs-popup")).toBeTruthy();
		expect(bodyText()).toContain(lockedText);
	}

	/** The sheet is up and the staging display's spinner line stands in it
	 *  (the staging phase's locked look — the record fills the rest in). */
	function assertSheetStillLockedOnStaging(): void {
		expect(document.querySelector(".bs-popup")).toBeTruthy();
		expect(document.querySelector(".animate-spin")).not.toBeNull();
	}

	it("stays open through a backdrop press, a real swipe and Escape while the archive is being checked; onClose never fires", async () => {
		const { view, spiedClose } = await phoneStageInFlight();
		expect(document.querySelector(".animate-spin")).not.toBeNull();

		// 1. Escape.
		await act(async () => {
			fireEvent.keyDown(document.body, { key: "Escape" });
		});
		assertSheetStillLockedOnStaging();
		expect(spiedClose).not.toHaveBeenCalled();

		// 2. A backdrop press (pointerdown + click on the real scrim).
		const scrim = document.querySelector<HTMLElement>(".inset-0");
		expect(scrim).toBeTruthy();
		await act(async () => {
			fireEvent.pointerDown(scrim!);
			fireEvent.click(scrim!);
		});
		assertSheetStillLockedOnStaging();
		expect(spiedClose).not.toHaveBeenCalled();

		// 3. A real downward swipe past the activation slop.
		const { touch } = sheetHarness();
		await act(async () => {
			touch("touchstart", 450, 100);
			touch("touchmove", 458, 120);
			touch("touchmove", 650, 200);
			touch("touchend", 650, 250);
			await Promise.resolve();
		});
		assertSheetStillLockedOnStaging();
		expect(spiedClose).not.toHaveBeenCalled();
		// The confirmation above the sheet is gone; the sheet stays the topmost
		// surface with the waiting display and nothing clickable.
		expect(document.querySelectorAll("button")).toHaveLength(0);
		view.unmount();
	});

	it("stays open through a backdrop press, a real swipe and Escape after it is staged; onClose never fires", async () => {
		const { view, parked, release, spiedClose } = await phoneStageInFlight();

		await act(async () => {
			release(jsonResponse({ restartRequired: true, name: AUTO_BACKUP.name, kind: "db-only", createdAt: null }, 200));
			await parked;
		});
		expect(bodyText()).toContain(COPY.doneTitle);

		await act(async () => {
			fireEvent.keyDown(document.body, { key: "Escape" });
		});
		assertSheetStillLocked(COPY.doneTitle);
		expect(spiedClose).not.toHaveBeenCalled();

		const scrim = document.querySelector<HTMLElement>(".inset-0");
		expect(scrim).toBeTruthy();
		await act(async () => {
			fireEvent.pointerDown(scrim!);
			fireEvent.click(scrim!);
		});
		assertSheetStillLocked(COPY.doneTitle);
		expect(spiedClose).not.toHaveBeenCalled();

		const { touch } = sheetHarness();
		await act(async () => {
			touch("touchstart", 450, 100);
			touch("touchmove", 458, 120);
			touch("touchmove", 650, 200);
			touch("touchend", 650, 250);
			await Promise.resolve();
		});
		assertSheetStillLocked(COPY.doneTitle);
		expect(spiedClose).not.toHaveBeenCalled();
		view.unmount();
	});
});

// ── Reopen (SU-11/P item 5a) ─────────────────────────────────────────────────

describe("RecoveryRestoreDialog reopen", () => {
	it("a reopen's first content frame is the loading line — the stale body never shows", async () => {
		// The observation: a MutationObserver over document.body records every
		// distinct content frame of the reopen, and the reopen's fetch never
		// resolves (a parked promise) — so no answer can swap any frame. A
		// comment on the limits, honestly: happy-dom does not paint, and the
		// Radix portal mounts its content one commit after the reopen's render,
		// so the one-frame stale paint the live review caught is not observable
		// here; the FIRST CONTENT FRAME is the closest DOM-level statement of
		// "the first render of the reopen". The phase reset itself (the fix)
		// runs on every close: while the dialog is closed its phase is loading.
		const frames: string[] = [];
		const recordFrame = (): void => {
			const text = document.body.textContent ?? "";
			if (text !== "" && (frames.length === 0 || frames[frames.length - 1] !== text)) frames.push(text);
		};

		const view = render(<RecoveryRestoreDialog open={false} onClose={() => {}} recovery={makeRecovery()} />);
		globalThis.fetch = mockFetch(async () => listResponse([UPDATE_POINT]));
		await act(async () => {
			view.rerender(<RecoveryRestoreDialog open onClose={() => {}} recovery={makeRecovery()} />);
		});
		await waitFor(() => expect(radioRows(view)).toHaveLength(1));

		// Close (its own act scope: the close's effects must flush before the
		// reopen renders), then reopen against the parked fetch.
		await act(async () => {
			view.rerender(<RecoveryRestoreDialog open={false} onClose={() => {}} recovery={makeRecovery()} />);
		});
		const observer = new MutationObserver(recordFrame);
		observer.observe(document.body, { childList: true, subtree: true });
		const parked = new Promise<Response>(() => {});
		globalThis.fetch = mockFetch(async () => parked);
		await act(async () => {
			view.rerender(<RecoveryRestoreDialog open onClose={() => {}} recovery={makeRecovery()} />);
		});
		observer.disconnect();

		// The reopen produced content, and its FIRST frame is the loading line —
		// never the stale rows from the previous open.
		expect(frames.length).toBeGreaterThan(0);
		expect(frames[0]).toContain(COPY.loading);
		expect(frames[0]).not.toContain(dateOf(UPDATE_POINT));
		// The settled state stays the loading line — no answer ever came.
		expect(bodyText()).toContain(COPY.loading);
		expect(view.queryAllByRole("radio")).toHaveLength(0);
	});

	// SU-12/B item 3: the answer's arrival while CLOSED must not matter at all
	// — the close invalidates every load in flight, so the closed dialog never
	// repaints into a stale body the reopen would show as its first frame.
	//
	// The RED proof is the commit, not a frame: happy-dom cannot paint the
	// stale frame (the Radix portal mounts its content one commit after the
	// reopen's render — the SU-11/P item 5a note above), but React's Profiler
	// counts the dialog's OWN commits, and the stale write IS a commit — the
	// very commit that paints the stale frame in a real browser. The frame
	// assertion rides along as the environment's closest DOM-level statement
	// of the visible boundary.
	it("a list answer landing on a CLOSED dialog is discarded — no commit, and the reopen's first frame is the loading line", async () => {
		const { Profiler } = await import("react");
		let releaseList!: () => void;
		const parked = new Promise<Response>((resolve) => {
			releaseList = () => resolve(listResponse([UPDATE_POINT, AUTO_BACKUP]));
		});
		globalThis.fetch = mockFetch(async () => parked);
		let commits = 0;
		const onRender = (): void => {
			commits += 1;
		};
		const view = render(
			<Profiler id="recovery-restore-dialog" onRender={onRender}>
				<RecoveryRestoreDialog open onClose={() => {}} recovery={makeRecovery()} />
			</Profiler>,
		);
		await waitFor(() => expect(bodyText()).toContain(COPY.loading));

		// Close before the answer lands; the dialog renders nothing while shut.
		await act(async () => {
			view.rerender(
				<Profiler id="recovery-restore-dialog" onRender={onRender}>
					<RecoveryRestoreDialog open={false} onClose={() => {}} recovery={makeRecovery()} />
				</Profiler>,
			);
		});
		const commitsAtClose = commits;

		// The answer lands on the CLOSED dialog. It must be discarded: the
		// invalidated load returns before writing the rows or the phase —
		// no commit.
		await act(async () => {
			releaseList();
			await parked;
		});
		expect(commits).toBe(commitsAtClose);

		// The reopen never paints a stale body either: against a fetch that
		// never answers, its first CONTENT frame is the loading line. The
		// frames are read from EACH record's addedNodes (not from
		// body.textContent at delivery time): both of the reopen's renders
		// flush inside one act, so a delivery-time body read only ever sees
		// the last frame.
		const frames: string[] = [];
		const observer = new MutationObserver((records) => {
			for (const record of records) {
				for (const node of record.addedNodes) {
					const text = (node as HTMLElement).textContent ?? "";
					if (text !== "" && (frames.length === 0 || frames[frames.length - 1] !== text)) frames.push(text);
				}
			}
		});
		observer.observe(document.body, { childList: true, subtree: true });
		const neverAnswers = new Promise<Response>(() => {});
		await act(async () => {
			globalThis.fetch = mockFetch(async () => neverAnswers);
			view.rerender(
				<Profiler id="recovery-restore-dialog" onRender={onRender}>
					<RecoveryRestoreDialog open onClose={() => {}} recovery={makeRecovery()} />
				</Profiler>,
			);
		});
		observer.disconnect();

		expect(frames.length).toBeGreaterThan(0);
		expect(frames[0]).toContain(COPY.loading);
		expect(frames[0]).not.toContain(dateOf(UPDATE_POINT));
		expect(view.queryAllByRole("radio")).toHaveLength(0);
	});
});

// ── Degenerate lists ─────────────────────────────────────────────────────────

describe("RecoveryRestoreDialog degenerate lists", () => {
	it("an empty list shows its one line, and Cancel closes it", async () => {
		const onClose = mock(() => {});
		const view = await openAtList(makeRecovery(), [], onClose);

		expect(bodyText()).toContain(COPY.empty);
		fireEvent.click(view.getByRole("button", { name: COPY.cancel }));
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("a failed list shows its one line, and Cancel closes it", async () => {
		const onClose = mock(() => {});
		globalThis.fetch = mockFetch(async () => jsonResponse({ error: { kind: "Internal", message: "boom" } }, 500));
		const view = renderDialog(makeRecovery(), onClose);
		await waitFor(() => expect(bodyText()).toContain(COPY.listFailed));

		fireEvent.click(view.getByRole("button", { name: COPY.cancel }));
		expect(onClose).toHaveBeenCalledTimes(1);
	});
});

// ── The dual-mode shell ──────────────────────────────────────────────────────

describe("RecoveryRestoreDialog the phone/desktop split", () => {
	it("closed means nothing rendered", () => {
		const view = render(<RecoveryRestoreDialog open={false} onClose={() => {}} recovery={makeRecovery()} />);
		expect(view.container.textContent).toBe("");
		expect(document.querySelector("[role='dialog']")).toBeNull();
	});

	it("desktop: the canon Modal panel (modalPanelCls) with the same body", async () => {
		const view = await openAtList(makeRecovery(), [UPDATE_POINT]);

		const panel = document.querySelector("[role='dialog'] .glass-blur-under");
		expect(panel).toBeTruthy();
		expect(panel?.className.split(" ")).toContain("rounded-xl");
		// The list scrolls inside the dialog (the shared ScrollArea lane).
		expect(document.querySelector("[role='dialog'] [data-scroll-area]")).toBeTruthy();
		expect(view.getByRole("radiogroup")).toBeTruthy();
	});

	it("phone: the BottomSheet chrome with the same body", async () => {
		__isMobile = true;
		const view = await openAtList(makeRecovery(), [UPDATE_POINT]);

		expect(document.querySelector(".bs-popup")).toBeTruthy();
		expect(view.getByRole("radiogroup")).toBeTruthy();
		expect(view.getByText(COPY.subtitle)).toBeTruthy();
	});
});
