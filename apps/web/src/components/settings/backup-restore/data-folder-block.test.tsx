/**
 * The data-folder block's component tests (DS-13 part 1), one per state the
 * capability read names — the section-test harness's shape (L1: no paths/DBs
 * or module doubles; fetch restored per test and after the file — R3; waits
 * are resolved states; no OS/order assumptions). The i18n is uninitialized
 * here, so `t()` answers the raw KEY — the queries below assert keys (and
 * the size rendered beside them, built THROUGH the display's own
 * formatBytes, never a hand-written spelling).
 *
 * Pinned here: the managed arm (the path whole, the kind sentence, the
 * «Открыть папку» button, the journeys' entry points, the portable button
 * ONLY on a capable distribution); DS-8's read-only-program line; the
 * override sentences by provenance with «Убрать переменную» ONLY for the
 * user's Windows environment (the supervisor's machine-env pin: the machine
 * sentence and NO button); the four unavailable lines with no actions; the
 * failed read drawing ONLY the failed line (network error and malformed
 * body alike); the size composition from the ONE storage report (built
 * through formatBytes for the same sum); the removal's two-step confirm
 * calling the client with the empty strict body and re-reading the
 * capability on acceptance. Wire paths are built from a drive constant —
 * synthetic string data, nothing on disk.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { useDomEnv } from "../../../../test/dom-env.js";

useDomEnv({ failOnNetwork: true });

const { render, fireEvent, waitFor } = await import("@testing-library/react");
const { DataFolderBlock } = await import("./data-folder-block.js");
const { formatBytes } = await import("../../../lib/format-bytes.js");

const originalFetch = globalThis.fetch;

const DRIVE = "D:";
const ACTIVE_ROOT = `${DRIVE}/vibe-current`;

/** The storage report's shape with the section test's own numbers — the
 *  meta line's size is their sum through formatBytes (5 602 bytes here). */
const USAGE = {
	database: { fileSizeBytes: 4096, groups: { chats: 311, traces: 1000, other: 222 } },
	dataDir: {
		folders: [
			{ name: "characters", sizeBytes: 701 },
			{ name: "backups", sizeBytes: 305 },
		],
		excludedCaches: [{ name: "kokoro-model-cache", sizeBytes: 500, reason: "re-downloadable" }],
		unreadableFolders: [] as string[],
	},
};
const USAGE_TOTAL = 4096 + 701 + 305 + 500;

/** A managed arm with the fixtures the per-test overrides name. */
function managedCapability(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		status: "managed",
		installKind: "standalone",
		portableCopyAvailable: true,
		activeLocation: { path: ACTIVE_ROOT, kind: "default" },
		pendingSwitch: null,
		previousLocation: null,
		override: null,
		settingsFallback: null,
		...overrides,
	};
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

type Route = () => Response;

/** The one fetch boundary for every test: the four routes the block can
 *  ask, each answering what the test set (or failing loudly when unset —
 *  dom-env's failOnNetwork guard would). */
let capabilityRoute: Route | null = null;
let usageRoute: Route | null = null;
let openDirRoute: Route | null = null;
let removeRoute: Route | null = null;
let calls: Array<{ input: string; init?: RequestInit }> = [];

beforeEach(() => {
	capabilityRoute = null;
	usageRoute = null;
	openDirRoute = null;
	removeRoute = null;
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
				return capabilityRoute();
			}
			if (url === "/api/storage/usage") {
				if (!usageRoute) throw new Error(`unexpected usage ask: ${url}`);
				return usageRoute();
			}
			if (url === "/api/fs/open-data-dir") {
				if (!openDirRoute) throw new Error(`unexpected open-dir ask: ${url}`);
				return openDirRoute();
			}
			if (url === "/api/data-directory/override/remove") {
				if (!removeRoute) throw new Error(`unexpected remove ask: ${url}`);
				return removeRoute();
			}
			throw new Error(`unexpected fetch: ${url}`);
		}),
		{ preconnect: originalFetch.preconnect },
	);
});

afterEach(() => {
	globalThis.fetch = originalFetch;
});

afterAll(() => {
	globalThis.fetch = originalFetch;
});

/** The default routes: the managed arm and the storage report answer; the
 *  mutating routes stay unset (a test that reaches them sets its own). */
function withDefaults(capability: unknown = managedCapability()): void {
	capabilityRoute = () => jsonResponse(capability);
	usageRoute = () => jsonResponse(USAGE);
}

describe("managed arm", () => {
	it("renders the path whole, the open button, the kind sentence and the journey entry points", async () => {
		withDefaults();
		const view = render(<DataFolderBlock reloadKey={0} />);
		await waitFor(() => expect(view.getByText(ACTIVE_ROOT)).toBeTruthy());
		expect(view.getByText("settings_data_location_open")).toBeTruthy();
		expect(view.getByText("settings_data_location_move")).toBeTruthy();
		expect(view.getByText("settings_data_location_connect")).toBeTruthy();
		expect(view.getByText("settings_data_location_portable")).toBeTruthy();
		const open = view.getByText("settings_data_location_open");
		fireEvent.click(open);
		await waitFor(() => expect(calls.some((call) => call.input === "/api/fs/open-data-dir")).toBe(true));
	});

	it("renders the portable entry point only on a capable distribution", async () => {
		withDefaults(managedCapability({ portableCopyAvailable: false }));
		const view = render(<DataFolderBlock reloadKey={0} />);
		await waitFor(() => expect(view.getByText(ACTIVE_ROOT)).toBeTruthy());
		expect(view.queryByText("settings_data_location_portable")).toBeNull();
	});

	it("carries the location's kind sentence — default, portable and selected alike", async () => {
		withDefaults(managedCapability({ activeLocation: { path: ACTIVE_ROOT, kind: "portable" } }));
		const view = render(<DataFolderBlock reloadKey={0} />);
		await waitFor(() => expect(view.getByText(/settings_data_location_kind_portable/)).toBeTruthy());
		expect(view.queryByText(/settings_data_location_kind_default/)).toBeNull();
	});

	it("draws the meta size from the ONE storage report, through the display's own formatter", async () => {
		withDefaults();
		const view = render(<DataFolderBlock reloadKey={0} />);
		const expected = `${formatBytes(USAGE_TOTAL)} · settings_data_location_kind_default`;
		await waitFor(() => expect(view.getByText(expected)).toBeTruthy());
		expect(calls.some((call) => call.input === "/api/storage/usage")).toBe(true);
	});

	it("leaves the kind sentence alone while the report has not arrived", async () => {
		withDefaults();
		usageRoute = () => jsonResponse({ error: "walk failed" }, 500);
		const view = render(<DataFolderBlock reloadKey={0} />);
		await waitFor(() => expect(view.getByText(/settings_data_location_kind_default/)).toBeTruthy());
		expect(view.queryByText(/ · /)).toBeNull();
	});

	it("re-reads the report at a reloadKey bump", async () => {
		withDefaults();
		const view = render(<DataFolderBlock reloadKey={0} />);
		await waitFor(() => expect(view.getByText(/settings_data_location_kind_default/)).toBeTruthy());
		// The walk is sequenced BEHIND the managed arm's settle (the block's
		// OF-10 cost rule), so the call lands a flush after the kind sentence
		// renders — wait for the call itself before pinning its count (R10:
		// the invariant is read at the moment it holds).
		await waitFor(() => expect(calls.some((call) => call.input === "/api/storage/usage")).toBe(true));
		const usageAsksBefore = calls.filter((call) => call.input === "/api/storage/usage").length;
		expect(usageAsksBefore).toBe(1);
		view.rerender(<DataFolderBlock reloadKey={1} />);
		await waitFor(() => {
			expect(calls.filter((call) => call.input === "/api/storage/usage").length).toBe(2);
		});
	});

	it("draws DS-8's read-only-program line when the boot fell back", async () => {
		withDefaults(managedCapability({ settingsFallback: { file: `${DRIVE}/vibe-current/settings.json`, reason: "program_dir_unwritable", programDir: `${DRIVE}/vibe-current` } }));
		const view = render(<DataFolderBlock reloadKey={0} />);
		await waitFor(() => expect(view.getByText("settings_data_location_readonly_program")).toBeTruthy());
	});
});

describe("override lines", () => {
	it("user-env: the sentence, the remove button and the can-switch-now hint", async () => {
		withDefaults(managedCapability({ override: { source: "user-env" } }));
		const view = render(<DataFolderBlock reloadKey={0} />);
		await waitFor(() => expect(view.getByText("settings_data_location_override_user_env")).toBeTruthy());
		expect(view.getByText("settings_data_location_override_remove")).toBeTruthy();
		expect(view.getByText("settings_data_location_override_can_switch_now")).toBeTruthy();
	});

	it("machine-env: the machine sentence and NO remove button — the app never touches computer-wide variables", async () => {
		withDefaults(managedCapability({ override: { source: "machine-env" } }));
		const view = render(<DataFolderBlock reloadKey={0} />);
		await waitFor(() => expect(view.getByText("settings_data_location_override_machine_env")).toBeTruthy());
		expect(view.queryByText("settings_data_location_override_remove")).toBeNull();
		expect(view.getByText("settings_data_location_override_can_switch_now")).toBeTruthy();
	});

	it("launcher: the manual-instruction sentence and no remove button", async () => {
		withDefaults(managedCapability({ override: { source: "launcher" } }));
		const view = render(<DataFolderBlock reloadKey={0} />);
		await waitFor(() => expect(view.getByText("settings_data_location_override_launcher")).toBeTruthy());
		expect(view.queryByText("settings_data_location_override_remove")).toBeNull();
		expect(view.getByText("settings_data_location_override_can_switch_now")).toBeTruthy();
	});

	it("the two-step confirm calls the client with the empty strict body and re-reads the capability on acceptance", async () => {
		withDefaults(managedCapability({ override: { source: "user-env" } }));
		let removeBodies: unknown[] = [];
		removeRoute = () => {
			removeBodies.push(null);
			return jsonResponse({ status: "accepted", recordedLocation: ACTIVE_ROOT });
		};
		const view = render(<DataFolderBlock reloadKey={0} />);
		await waitFor(() => expect(view.getByText("settings_data_location_override_user_env")).toBeTruthy());
		const capabilityAsksAtStart = calls.filter((call) => call.input === "/api/data-directory/capability").length;
		fireEvent.click(view.getByText("settings_data_location_override_remove"));
		await waitFor(() => expect(view.getByText("settings_data_location_override_confirm_title")).toBeTruthy());
		expect(view.getByText("settings_data_location_override_confirm_next")).toBeTruthy();
		expect(view.getByText("cancel")).toBeTruthy();
		// The dialog's confirm carries the file's own removal sentence — the
		// same text as the block's button, so pick the dialog's copy (the
		// later one in the DOM).
		const confirmButtons = view.getAllByText("settings_data_location_override_remove");
		expect(confirmButtons.length).toBe(2);
		fireEvent.click(confirmButtons[1]);
		await waitFor(() => expect(removeBodies.length).toBe(1));
		const removeCall = calls.find((call) => call.input === "/api/data-directory/override/remove");
		expect(removeCall?.init?.method).toBe("POST");
		expect(removeCall?.init?.body).toBe("{}");
		// The dialog closed, and the capability was re-read (the block's
		// ground truth) after the acceptance.
		await waitFor(() => {
			expect(calls.filter((call) => call.input === "/api/data-directory/capability").length).toBe(capabilityAsksAtStart + 1);
		});
		expect(view.queryByText("settings_data_location_override_confirm_title")).toBeNull();
	});

	it("cancel closes the confirm without asking the removal route", async () => {
		withDefaults(managedCapability({ override: { source: "user-env" } }));
		const view = render(<DataFolderBlock reloadKey={0} />);
		await waitFor(() => expect(view.getByText("settings_data_location_override_user_env")).toBeTruthy());
		fireEvent.click(view.getByText("settings_data_location_override_remove"));
		await waitFor(() => expect(view.getByText("settings_data_location_override_confirm_title")).toBeTruthy());
		fireEvent.click(view.getByText("cancel"));
		await waitFor(() => expect(view.queryByText("settings_data_location_override_confirm_title")).toBeNull());
		expect(calls.some((call) => call.input === "/api/data-directory/override/remove")).toBe(false);
	});
});

describe("unavailable arms", () => {
	for (const [reason, key] of [
		["android", "settings_data_location_unavailable_android"],
		["docker", "settings_data_location_unavailable_docker"],
		["dev", "settings_data_location_unavailable_dev"],
		["remote", "settings_data_location_unavailable_remote"],
	] as const) {
		it(`renders only the ${reason} line — no path, no open, no actions`, async () => {
			withDefaults({ status: "unavailable", reason });
			const view = render(<DataFolderBlock reloadKey={0} />);
			await waitFor(() => expect(view.getByText(key)).toBeTruthy());
			expect(view.queryByText(ACTIVE_ROOT)).toBeNull();
			expect(view.queryByText("settings_data_location_open")).toBeNull();
			expect(view.queryByText("settings_data_location_move")).toBeNull();
		});
	}
});

describe("failed read", () => {
	it("a network error draws only the failed line — no path, no actions", async () => {
		capabilityRoute = () => {
			throw new Error("connection lost");
		};
		usageRoute = () => jsonResponse(USAGE);
		const view = render(<DataFolderBlock reloadKey={0} />);
		await waitFor(() => expect(view.getByText("settings_data_location_failed")).toBeTruthy());
		expect(view.queryByText(ACTIVE_ROOT)).toBeNull();
		expect(view.queryByText("settings_data_location_open")).toBeNull();
		expect(view.queryByText("settings_data_location_move")).toBeNull();
	});

	it("a body that fails the capability schema draws the same failed line", async () => {
		capabilityRoute = () => jsonResponse({ status: "borrowed" });
		usageRoute = () => jsonResponse(USAGE);
		const view = render(<DataFolderBlock reloadKey={0} />);
		await waitFor(() => expect(view.getByText("settings_data_location_failed")).toBeTruthy());
		expect(view.queryByText("settings_data_location_open")).toBeNull();
	});

	it("an unavailable or failed block costs no walk of the data folder — the size read is the managed arm's", async () => {
		// OF-10's cost rule carried over: only the managed arm shows a size,
		// so only it reads the report (the section's open stays walk-free
		// wherever the block is not managed).
		capabilityRoute = () => jsonResponse({ status: "unavailable", reason: "dev" });
		usageRoute = () => jsonResponse(USAGE);
		const view = render(<DataFolderBlock reloadKey={0} />);
		await waitFor(() => expect(view.getByText("settings_data_location_unavailable_dev")).toBeTruthy());
		expect(calls.some((call) => call.input === "/api/storage/usage")).toBe(false);
	});
});
