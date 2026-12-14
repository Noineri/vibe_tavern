/**
 * RecoveryStartAnywayDialog tests (OF-6 — the owner's decision of 2026-12-13,
 * with the explicit confirmation): the confirmation IS the owner's addition,
 * and its copy is the owner-approved one (agent-work fills/
 * of6-approved-copy.txt, 2026-12-13), used VERBATIM in both languages — the
 * pins assert exactly those sentences. The facts proved:
 *   - open renders the approved confirmation: the approved title (English:
 *     "Start without restoring?"), the ONE approved body
 *     paragraph (the note is damaged; it is unknown whether the replacement
 *     has begun; check Settings → Data after the start; a backup restore is
 *     reachable from there), with the danger confirm pair;
 *   - ONLY the confirm button acts: Cancel closes without any request;
 *   - the confirm sends POST /api/recovery/start-anyway with the token, and
 *     a 202 reloads the page (the retry button's own contract — the rerun
 *     swaps the loading page in before it runs);
 *   - EVERY refusal — a named route refusal, a stale-token 403, a lost
 *     answer — renders the ONE approved refusal line (English: "Could not
 *     start. Start the application again.") and keeps the confirm available;
 *   - a refused answer landing after the dialog closed writes nothing the
 *     reopen would paint — the attempt-sequence guard.
 *
 * Harness: the RecoveryScreen.test.tsx idiom — dom-env, the shared i18n
 * seam with the dialog's keys registered (the bundled EN copy asserted),
 * and the network boundary mocked at fetch (restored per test and after the
 * file), never a component double.
 */

import { afterAll, afterEach, describe, expect, mock, spyOn, test } from "bun:test";

const { useDomEnv } = await import("../../../test/dom-env.js");
useDomEnv();

const { installI18nContextSeam } = await import("../../../test/i18n-context-seam.js");
installI18nContextSeam({
	interpolateKeys: [
		"recovery_start_anyway_button",
		"recovery_start_anyway_confirm_title",
		"recovery_start_anyway_confirm_body",
		"recovery_start_anyway_failed",
		// The confirm shell's own cancel label.
		"cancel",
	],
});

const { render, fireEvent, act } = await import("@testing-library/react");
const { RecoveryStartAnywayDialog } = await import("./RecoveryStartAnywayDialog.js");

import type { RecoveryStatusResponse } from "@vibe-tavern/api";

type RecoveryInfo = RecoveryStatusResponse["recovery"];

const originalFetch = globalThis.fetch;

// The reload spies installed per render (R3's shape): each is restored in
// afterEach, so a leaked spy from an earlier test can never record into a
// later one — the accepted press reloads, the refusals must not.
const reloadSpies: Array<ReturnType<typeof spyOn>> = [];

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
	while (reloadSpies.length > 0) reloadSpies.pop()?.mockRestore();
});

afterAll(() => {
	globalThis.fetch = originalFetch;
});

// ── Fixtures ─────────────────────────────────────────────────────────────────

function makeRecovery(overrides: Partial<RecoveryInfo> = {}): RecoveryInfo {
	return {
		failure: {
			stage: "restore-point",
			storageUpdate: "refused",
			storeOpened: false,
			storeReady: false,
			restoreAtThisStart: { status: "failed", reason: "corrupt_marker" },
			restorePointPath: null,
			reason: "the pending restore swap is unresolved (failed: corrupt_marker)",
			errorName: "StartupRefusedError",
			cause: "restore_unresolved",
		},
		appVersion: "1.2.3",
		bootStartedAt: "2026-12-13T10:00:00.000Z",
		actionToken: "token-abc",
		lastRestore: null,
		// OF-9: the damaged-note refusal fact — true for this fixture's scenario
		// (the damaged marker over unexplained material), though this dialog
		// never reads it; the contract's shape carries it like every status field.
		refusedOverDamagedMarker: true,
		startAnyway: { available: true, evidence: "a replaced folder stands in backups/" },
		...overrides,
	};
}

// The owner-approved copy (agent-work fills/of6-approved-copy.txt), the
// bundled EN templates the seam renders.
const COPY = {
	title: "Start without restoring?",
	body: "The restore note is damaged, and Vibe Tavern does not know whether the replacement of the data has begun. After the start, open Settings → Data and check that everything is in place. If something is wrong, you can restore your data from a backup from there too.",
	button: "Start anyway",
	failed: "Could not start. Start the application again.",
	cancel: "Cancel",
} as const;

function jsonBody(body: unknown, status: number): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

interface RenderResult {
	readonly view: ReturnType<typeof render>;
	readonly reloadSpy: ReturnType<typeof spyOn>;
}

function renderDialog(recovery: RecoveryInfo = makeRecovery(), onClose = (): void => {}): RenderResult {
	const reloadSpy = spyOn(window.location, "reload").mockImplementation(() => {});
	reloadSpies.push(reloadSpy);
	const view = render(<RecoveryStartAnywayDialog open onClose={onClose} recovery={recovery} />);
	return { view, reloadSpy };
}

// ── The confirmation itself ──────────────────────────────────────────────────

describe("RecoveryStartAnywayDialog the explicit confirmation (OF-6)", () => {
	test("open renders the approved copy verbatim: title, ONE body paragraph, the danger confirm pair", () => {
		const { view, reloadSpy } = renderDialog();

		expect(view.getByText(COPY.title)).toBeTruthy();
		expect(view.getByText(COPY.body)).toBeTruthy();
		expect(view.getByRole("button", { name: COPY.cancel })).toBeTruthy();
		const confirm = view.getByRole("button", { name: COPY.button }) as HTMLButtonElement;
		expect(confirm.className).toContain("bg-danger");
		expect(confirm.disabled).toBe(false);
		expect(reloadSpy).not.toHaveBeenCalled();
	});

	test("ONLY the confirm acts: Cancel closes without any request", async () => {
		let fetchCalls = 0;
		let closed = false;
		globalThis.fetch = mockFetch(() => {
			fetchCalls += 1;
			return Promise.resolve(jsonBody({ accepted: true }, 202));
		});
		const { view, reloadSpy } = renderDialog(makeRecovery(), () => {
			closed = true;
		});

		await act(async () => {
			fireEvent.click(view.getByRole("button", { name: COPY.cancel }));
		});

		expect(closed).toBe(true);
		expect(fetchCalls).toBe(0);
		expect(reloadSpy).not.toHaveBeenCalled();
	});
});

// ── The accepted press ───────────────────────────────────────────────────────

describe("RecoveryStartAnywayDialog the accepted press", () => {
	test("the confirm sends the tokened request and a 202 reloads the page — the rerun owns the screen from there", async () => {
		// A holder, not a bare `let`: the assignment happens inside a callback,
		// which TS's control flow cannot see — the wiring test's idiom.
		const captured: { url: string; token: string | null } = { url: "", token: null };
		globalThis.fetch = mockFetch(async (input, init) => {
			captured.url = String(input);
			captured.token = new Headers(init?.headers).get("X-VT-Recovery-Token");
			return jsonBody({ accepted: true }, 202);
		});
		const { view, reloadSpy } = renderDialog();

		await act(async () => {
			fireEvent.click(view.getByRole("button", { name: COPY.button }));
		});

		expect(captured.url.endsWith("/api/recovery/start-anyway")).toBe(true);
		expect(captured.token).toBe("token-abc");
		expect(reloadSpy).toHaveBeenCalledTimes(1);
	});
});

// ── The refused press ────────────────────────────────────────────────────────

describe("RecoveryStartAnywayDialog refused presses read the ONE approved refusal line", () => {
	test("a named route refusal (set-aside failed) renders the approved sentence and keeps the confirm available", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonBody(
				{ error: { kind: "Unprocessable", message: "The damaged marker could not be set aside.", details: { reason: "set_aside_failed" } } },
				422,
			),
		);
		const { view, reloadSpy } = renderDialog();

		await act(async () => {
			fireEvent.click(view.getByRole("button", { name: COPY.button }));
		});

		expect(view.getByText(COPY.failed)).toBeTruthy();
		expect(reloadSpy).not.toHaveBeenCalled();
		const confirm = view.getByRole("button", { name: COPY.button }) as HTMLButtonElement;
		expect(confirm.disabled).toBe(false);
		// The approved body paragraph stays above the refusal line.
		expect(view.getByText(COPY.body)).toBeTruthy();

		// The server re-verifies everything: a second press is safe, and this
		// time the answer was lost entirely — the SAME one sentence.
		globalThis.fetch = mockFetch(async () => {
			throw new TypeError("the server went down mid-answer");
		});
		await act(async () => {
			fireEvent.click(confirm);
		});
		expect(view.getByText(COPY.failed)).toBeTruthy();
	});

	test("a stale-token 403 renders the same approved refusal line — every refusal reads one sentence", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonBody(
				{ error: { kind: "Forbidden", message: "This recovery action requires the recovery token.", details: { reason: "token_mismatch" } } },
				403,
			),
		);
		const { view, reloadSpy } = renderDialog();

		await act(async () => {
			fireEvent.click(view.getByRole("button", { name: COPY.button }));
		});

		expect(view.getByText(COPY.failed)).toBeTruthy();
		expect(reloadSpy).not.toHaveBeenCalled();
	});

	test("a refused answer landing after the dialog closed writes nothing the reopen would paint", async () => {
		let release!: (response: Response) => void;
		const held = new Promise<Response>((resolve) => {
			release = resolve;
		});
		globalThis.fetch = mockFetch(() => held);
		const onClose = (): void => {};
		const { view } = renderDialog(makeRecovery(), onClose);

		await act(async () => {
			fireEvent.click(view.getByRole("button", { name: COPY.button }));
		});
		// The dialog closes while the request is in flight; the sequence guard
		// invalidates the attempt.
		await act(async () => {
			view.rerender(<RecoveryStartAnywayDialog open={false} onClose={onClose} recovery={makeRecovery()} />);
		});
		await act(async () => {
			release(
				jsonBody(
					{ error: { kind: "Unprocessable", message: "The damaged marker could not be set aside.", details: { reason: "set_aside_failed" } } },
					422,
				),
			);
			await held;
		});

		// The reopen paints its first frame WITHOUT the stale refusal.
		await act(async () => {
			view.rerender(<RecoveryStartAnywayDialog open onClose={onClose} recovery={makeRecovery()} />);
		});
		expect(view.queryByText(COPY.failed)).toBeNull();
		expect(view.getByRole("button", { name: COPY.button })).toBeTruthy();
	});
});
