/**
 * useVibeTavernApp recovery-mode tests (SU-11/C1): when the bootstrap fails,
 * the hook asks the server whether this start is in recovery mode BEFORE the
 * generic error may show:
 *   - a recovery status answers → the hook exposes the recovery state (the
 *     full status payload for the screen);
 *   - a 403 (recovery mode seen from another device) → the remote state;
 *   - `none` (a 404/5xx, or a ready server answering the SPA document) → the
 *     generic error with today's message, unchanged;
 *   - while the status request is in flight the hook is in the checking
 *     phase — the generic error must not flash first.
 * DS-14 adds the pre-store probe beside it: a recovery answer also asks the
 * data-directory recovery status, and a parsed named state replaces the
 * recovery state — the `first_use` arm the first-use screen's state (part
 * 1), the five location/settings arms the named location screen's state
 * (part 2); a null — no slice mounted, an untrustable body — keeps the
 * recovery state.
 * The failure is driven at the network seam (globalThis.fetch, restored
 * after each test and after the file); every other layer runs real.
 */

import { afterAll, afterEach, describe, expect, jest, mock, test } from "bun:test";

// hygiene:allow-abs-path-inputs — the fixtures QUOTE absolute paths as
// input data: the named states' detected-library and location facts are the
// server's real spellings of Windows locations. Nothing here opens these
// paths.

const { useDomEnv } = await import("../../test/dom-env.js");
useDomEnv();

const { render, cleanup, waitFor, act } = await import("@testing-library/react");

const { useProviderStore, useChatStore } = await import("../stores/index.js");
const { useBootstrapStore } = await import("../stores/api-actions/bootstrap-actions.js");
const { useUserThemesStore } = await import("../stores/user-themes-store.js");
const { useInterfaceSettingsStore } = await import("../stores/interface-settings-store.js");

const { useVibeTavernApp } = await import("./use-vibe-tavern-app.js");

// ── Global state: fetch seam + the stores the hook touches on a failed load ──

const originalFetch = globalThis.fetch;
const originalProvider = useProviderStore.getState();
const originalBootstrap = useBootstrapStore.getState();
const originalChat = useChatStore.getState();
const originalThemes = useUserThemesStore.getState();
const originalInterfaceSettings = useInterfaceSettingsStore.getState();

type FetchImplementation = (
	input: Parameters<typeof fetch>[0],
	init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>;

function urlOf(input: Parameters<typeof fetch>[0]): string {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.href;
	return input.url;
}

function jsonResponse(body: unknown, status: number): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

interface FetchHandler {
	readonly match: (url: string) => boolean;
	readonly respond: () => Promise<Response> | Response;
}

function installFetch(handlers: readonly FetchHandler[]): void {
	globalThis.fetch = Object.assign(
		mock<FetchImplementation>(async (input) => {
			const url = urlOf(input);
			const handler = handlers.find((candidate) => candidate.match(url));
			if (handler === undefined) throw new Error(`unexpected fetch in test: ${url}`);
			return handler.respond();
		}),
		{ preconnect: originalFetch.preconnect },
	);
}

/** The ordinary companion answers: the theme listing fails harmlessly, the
 *  bootstrap and the personas list fail with THE SAME body so the rejection
 *  message is deterministic whichever of the two settles first. */
const BOOTSTRAP_FAILURE_MESSAGE = "the start failed";
const COMPANION_HANDLERS: readonly FetchHandler[] = [
	{ match: (url) => url.includes("/api/user-themes"), respond: () => jsonResponse({ error: "Route not found" }, 404) },
	{
		match: (url) => url.includes("/api/bootstrap") || url.includes("/api/personas"),
		respond: () => jsonResponse({ error: { message: BOOTSTRAP_FAILURE_MESSAGE } }, 500),
	},
];
const STATUS_500: FetchHandler = {
	match: (url) => url.includes("/api/recovery/status"),
	respond: () => jsonResponse({ error: "not ready" }, 500),
};

afterEach(() => {
	cleanup();
	globalThis.fetch = originalFetch;
});

afterAll(() => {
	useProviderStore.setState(originalProvider, true);
	useBootstrapStore.setState(originalBootstrap, true);
	useChatStore.setState(originalChat, true);
	useUserThemesStore.setState(originalThemes, true);
	useInterfaceSettingsStore.setState(originalInterfaceSettings, true);
	globalThis.fetch = originalFetch;
});

// ── The probe ────────────────────────────────────────────────────────────────

function Probe() {
	const state = useVibeTavernApp();
	const kind = state.recoveryState?.kind ?? "missing";
	return (
		<div>
			<output data-testid="phase">{kind}</output>
			<output data-testid="loading">{String(state.isLoading)}</output>
			<output data-testid="error">{state.loadError}</output>
		</div>
	);
}

// ── Tests ────────────────────────────────────────────────────────────────────

/** Wire-shaped status body exactly as recovery-app.ts serves it (SU-12/A1 shape). */
const VALID_STATUS = {
	ok: false,
	recovery: {
		failure: {
			stage: "restore-point",
			storageUpdate: "refused",
			storeOpened: false,
			storeReady: false,
			restoreAtThisStart: null,
			restorePointPath: null,
			reason: "the restore point could not be written: ENOSPC",
			errorName: "StartupRefusedError",
			cause: "disk_full",
		},
		appVersion: "1.2.3",
		bootStartedAt: "2026-12-07T10:00:00.000Z",
		actionToken: "token-abc",
		lastRestore: null,
		// OF-9: the damaged-note refusal fact — the status's shape carries it
		// like every other field the real guard demands (a missing one reads
		// "none").
		refusedOverDamagedMarker: false,
		// OF-6: the damaged marker's choice — the status's shape carries it like
		// every other field the real guard demands (a missing one reads "none").
		startAnyway: { available: false, evidence: null },
	},
};

/** The pre-store surface's first-use arm, wire-shaped exactly as
 *  data-directory-recovery-schema.ts serves it (the DS-14 named state the
 *  hook exposes when the probe answers it). */
const VALID_FIRST_USE_STATUS = {
	state: "first_use",
	legacyDataDir: "C:\\Users\\Ada\\AppData\\Local\\VibeTavern",
	portableDataDir: "C:\\Users\\Ada\\AppData\\Local\\Programs\\VibeTavern",
	settingsFile: "C:\\Users\\Ada\\AppData\\Local\\VibeTavern\\data-location.json",
	library: {
		chatCount: 12,
		characterCount: 4,
		lastActivityAt: "2026-12-26T10:00:00.000Z",
		version: "1.2.3",
		schemaOlder: false,
		libraryToken: null,
	},
	requiredBytes: 1_800_000_000,
	actions: ["copy_here", "connect_in_place", "start_fresh"],
};

/** The location_missing arm — a named state that is NOT the first-use
 *  choice; the location arm carries it (part 2's named screen). */
const LOCATION_MISSING_STATUS = {
	state: "location_missing",
	dataDir: "D:\\VT",
	settingsFile: "D:\\VT\\data-location.json",
	previousLocation: null,
	defaultLocation: "C:\\Users\\Ada\\AppData\\Local\\VibeTavern",
	actions: ["retry", "find_folder", "return_previous", "start_over"],
};

describe("useVibeTavernApp recovery mode", () => {
	test("a failed bootstrap whose named data-directory state is the first-use choice exposes the first-use state", async () => {
		installFetch([
			...COMPANION_HANDLERS,
			{ match: (url) => url.includes("/api/recovery/status"), respond: () => jsonResponse(VALID_STATUS, 200) },
			{
				match: (url) => url.includes("/api/data-directory/recovery/status"),
				respond: () => jsonResponse(VALID_FIRST_USE_STATUS, 200),
			},
		]);

		const view = render(<Probe />);
		await waitFor(() => expect(view.getByTestId("phase").textContent).toBe("first-use"));

		expect(view.getByTestId("loading").textContent).toBe("false");
		expect(view.getByTestId("error").textContent).toBe("");
	});

	test("a named location state exposes the location arm — its named screen replaces the recovery screen (part 2)", async () => {
		installFetch([
			...COMPANION_HANDLERS,
			{ match: (url) => url.includes("/api/recovery/status"), respond: () => jsonResponse(VALID_STATUS, 200) },
			{
				match: (url) => url.includes("/api/data-directory/recovery/status"),
				respond: () => jsonResponse(LOCATION_MISSING_STATUS, 200),
			},
		]);

		const view = render(<Probe />);
		await waitFor(() => expect(view.getByTestId("phase").textContent).toBe("location"));
		expect(view.getByTestId("loading").textContent).toBe("false");
		expect(view.getByTestId("error").textContent).toBe("");
	});

	test("a foreign device reading the old recovery status keeps the recovery state — the named routes' 403 (the direct-local gate) is a foreign body, never the folder screens", async () => {
		// The old recovery status IS readable from another device (the recovery
		// token's design); the data-directory recovery routes refuse any
		// non-local peer with 403 before any work. The seam answers null to a
		// non-ok body, so the old recovery screen — the neutral status with
		// its own actions — stays up; the folder actions never reach it.
		installFetch([
			...COMPANION_HANDLERS,
			{ match: (url) => url.includes("/api/recovery/status"), respond: () => jsonResponse(VALID_STATUS, 200) },
			{
				match: (url) => url.includes("/api/data-directory/recovery/status"),
				respond: () => jsonResponse({ error: { kind: "Forbidden", message: "local peers only" } }, 403),
			},
		]);

		const view = render(<Probe />);
		await waitFor(() => expect(view.getByTestId("phase").textContent).toBe("recovery"));
		expect(view.getByTestId("loading").textContent).toBe("false");
		expect(view.getByTestId("error").textContent).toBe("");
	});

	test("a failed bootstrap with a recovery status exposes the recovery state, not the generic error", async () => {
		installFetch([
			...COMPANION_HANDLERS,
			{ match: (url) => url.includes("/api/recovery/status"), respond: () => jsonResponse(VALID_STATUS, 200) },
		]);

		const view = render(<Probe />);
		await waitFor(() => expect(view.getByTestId("phase").textContent).toBe("recovery"));

		expect(view.getByTestId("loading").textContent).toBe("false");
		expect(view.getByTestId("error").textContent).toBe("");
	});

	test("a failed bootstrap with a 403 (recovery seen from another device) exposes the remote state", async () => {
		installFetch([
			...COMPANION_HANDLERS,
			{
				match: (url) => url.includes("/api/recovery/status"),
				respond: () => jsonResponse({ error: { kind: "Forbidden", message: "local peers only" } }, 403),
			},
		]);

		const view = render(<Probe />);
		await waitFor(() => expect(view.getByTestId("phase").textContent).toBe("remote"));

		expect(view.getByTestId("error").textContent).toBe("");
	});

	test("a failed bootstrap with no recovery answer (none) shows today's generic error message", async () => {
		installFetch([...COMPANION_HANDLERS, STATUS_500]);

		const view = render(<Probe />);
		await waitFor(() => expect(view.getByTestId("error").textContent).toBe(BOOTSTRAP_FAILURE_MESSAGE));

		expect(view.getByTestId("phase").textContent).toBe("idle");
	});

	test("while the recovery probe is in flight the hook stays in the checking phase — no generic flash", async () => {
		let releaseStatus!: (response: Response) => void;
		const parkedStatus = new Promise<Response>((resolve) => {
			releaseStatus = resolve;
		});
		installFetch([
			...COMPANION_HANDLERS,
			{ match: (url) => url.includes("/api/recovery/status"), respond: () => parkedStatus },
		]);

		const view = render(<Probe />);
		// The bootstrap has failed and the status request is still parked: the
		// checking phase holds, neither the recovery screen nor the generic
		// error is shown yet.
		await waitFor(() => expect(view.getByTestId("phase").textContent).toBe("checking"));
		expect(view.getByTestId("loading").textContent).toBe("false");
		expect(view.getByTestId("error").textContent).toBe("");

		await act(async () => {
			releaseStatus(jsonResponse({ error: "not ready" }, 404));
			await parkedStatus;
		});
		await waitFor(() => expect(view.getByTestId("error").textContent).toBe(BOOTSTRAP_FAILURE_MESSAGE));
		expect(view.getByTestId("phase").textContent).toBe("idle");
	});
});
