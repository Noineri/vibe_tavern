/**
 * ProgramReadonlyNotice tests (DS-14.3): the notice's pinned facts — a boot
 * whose capability arm carries the `program_dir_unwritable` settings
 * fallback shows the notice with BOTH paths ({programDir} and {dataDir}
 * through the agreed sentence's interpolation); the cross closes it and
 * records the dismissed (programDir, dataDir) pair; the NEXT start (a fresh
 * mount over the same boot answer) stays silent on a same-pair boot;
 * either path changing shows the notice again; no fallback — nothing; and
 * the unavailable arm (the remote client behind the local gate, corrections
 * line 104) draws nothing.
 *
 * i18n: the shared co-load seam with the notice keys registered for
 * interpolation — the rendered strings are the bundled EN templates (the
 * owner-agreed copy of 2026-12-25), everything else echoes raw keys. The
 * capability answer goes through the real fetch boundary (a JSON body the
 * client parses with the schema, as the Data block's tests do).
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

// hygiene:allow-abs-path-inputs — the fixtures QUOTE absolute paths as the
// fallback fact's program and data folders (the server's real spellings of
// Windows locations). Nothing here opens these paths.

const { useDomEnv } = await import("../../../test/dom-env.js");
useDomEnv();

const { installI18nContextSeam } = await import("../../../test/i18n-context-seam.js");
installI18nContextSeam({
	interpolateKeys: ["notice_program_readonly_title", "notice_program_readonly_body", "close"],
});

const { render, fireEvent, waitFor, act } = await import("@testing-library/react");
const { ProgramReadonlyNotice } = await import("./program-readonly-notice.js");
const { READONLY_NOTICE_DISMISSED_KEY } = await import("../../lib/local-storage.js");

/** The fallback fact's two paths — the mockup frame's own spellings. */
const PROGRAM_DIR = "C:\\Program Files\\Vibe Tavern";
const DATA_DIR = "C:\\Users\\Ada\\AppData\\Local\\VibeTavern";
const TITLE_TEXT = "The data is kept in your profile";
const BODY_TEXT = `Vibe Tavern cannot write into its own folder (${PROGRAM_DIR}), so the data folder is here: ${DATA_DIR}.`;

/** A managed capability wire arm with the per-test overrides; the schema
 *  parses it on the client, so the shape is the strict arm's own. */
function capabilityBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		status: "managed",
		installKind: "standalone",
		portableCopyAvailable: true,
		activeLocation: { path: DATA_DIR, kind: "portable" },
		pendingSwitch: null,
		previousLocation: null,
		override: null,
		settingsFallback: null,
		...overrides,
	};
}

function fallbackArm(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		settingsFallback: { file: "C:\\Users\\Ada\\AppData\\Local\\vibe-tavern-settings\\standalone-abc.json", reason: "program_dir_unwritable", programDir: PROGRAM_DIR },
		...overrides,
	};
}

const originalFetch = globalThis.fetch;
let capabilityBodyForRoute: Record<string, unknown> | null = null;
let capabilityCalls = 0;

beforeEach(() => {
	localStorage.removeItem(READONLY_NOTICE_DISMISSED_KEY);
	capabilityBodyForRoute = null;
	capabilityCalls = 0;
	type FetchImplementation = (
		input: Parameters<typeof fetch>[0],
		init?: Parameters<typeof fetch>[1],
	) => ReturnType<typeof fetch>;
	globalThis.fetch = Object.assign(
		mock<FetchImplementation>(async (input) => {
			const url = String(input);
			if (url === "/api/data-directory/capability") {
				capabilityCalls += 1;
				if (capabilityBodyForRoute === null) throw new Error(`unset capability answer: ${url}`);
				return new Response(JSON.stringify(capabilityBodyForRoute), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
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

/** Deterministic settle: the capability read has been ASKED, then the async
 *  answer's microtask chain (json → parse → setState) is drained through
 *  act — no sleeps (R5), the state is final when the assertions read it. */
async function settleAfterCapabilityAsk(): Promise<void> {
	await waitFor(() => expect(capabilityCalls).toBeGreaterThanOrEqual(1));
	await act(async () => {});
	await act(async () => {});
}

function storedPair(): unknown {
	const raw = localStorage.getItem(READONLY_NOTICE_DISMISSED_KEY);
	return raw === null ? null : JSON.parse(raw);
}

describe("ProgramReadonlyNotice (DS-14.3)", () => {
	test("the fallback present: the notice with both paths; the cross closes it and records the pair", async () => {
		capabilityBodyForRoute = capabilityBody(fallbackArm());
		const view = render(<ProgramReadonlyNotice />);
		await waitFor(() => expect(view.getByText(TITLE_TEXT)).toBeTruthy());
		// The body sentence carries BOTH paths through the interpolation.
		expect(view.getByText(BODY_TEXT)).toBeTruthy();
		fireEvent.click(view.getByRole("button", { name: "Close" }));
		expect(view.queryByText(TITLE_TEXT)).toBeNull();
		expect(storedPair()).toEqual([PROGRAM_DIR, DATA_DIR]);
	});

	test("dismissed: absent at the next start — a same-pair boot stays silent", async () => {
		capabilityBodyForRoute = capabilityBody(fallbackArm());
		const first = render(<ProgramReadonlyNotice />);
		await waitFor(() => expect(first.getByText(TITLE_TEXT)).toBeTruthy());
		fireEvent.click(first.getByRole("button", { name: "Close" }));
		first.unmount();
		// The next start: a fresh mount over the SAME boot answer.
		const second = render(<ProgramReadonlyNotice />);
		await settleAfterCapabilityAsk();
		expect(second.container.children.length).toBe(0);
	});

	test("the program folder changed: the notice shows again", async () => {
		localStorage.setItem(READONLY_NOTICE_DISMISSED_KEY, JSON.stringify([PROGRAM_DIR, DATA_DIR]));
		const movedProgramDir = "D:\\Portable\\Vibe Tavern";
		capabilityBodyForRoute = capabilityBody(
			fallbackArm({ settingsFallback: { file: "C:\\Users\\Ada\\AppData\\Local\\vibe-tavern-settings\\standalone-def.json", reason: "program_dir_unwritable", programDir: movedProgramDir } }),
		);
		const view = render(<ProgramReadonlyNotice />);
		await waitFor(() => expect(view.getByText(TITLE_TEXT)).toBeTruthy());
		expect(
			view.getByText(
				`Vibe Tavern cannot write into its own folder (${movedProgramDir}), so the data folder is here: ${DATA_DIR}.`,
			),
		).toBeTruthy();
	});

	test("the data folder changed: the notice shows again", async () => {
		localStorage.setItem(READONLY_NOTICE_DISMISSED_KEY, JSON.stringify([PROGRAM_DIR, DATA_DIR]));
		const movedDataDir = "D:\\VibeTavernData";
		capabilityBodyForRoute = capabilityBody({
			...fallbackArm(),
			activeLocation: { path: movedDataDir, kind: "selected" },
		});
		const view = render(<ProgramReadonlyNotice />);
		await waitFor(() => expect(view.getByText(TITLE_TEXT)).toBeTruthy());
		expect(
			view.getByText(
				`Vibe Tavern cannot write into its own folder (${PROGRAM_DIR}), so the data folder is here: ${movedDataDir}.`,
			),
		).toBeTruthy();
	});

	test("no fallback: nothing", async () => {
		capabilityBodyForRoute = capabilityBody();
		const view = render(<ProgramReadonlyNotice />);
		await settleAfterCapabilityAsk();
		expect(view.container.children.length).toBe(0);
	});

	test("the unavailable arm — the remote client behind the local gate — draws nothing", async () => {
		capabilityBodyForRoute = { status: "unavailable", reason: "remote" };
		const view = render(<ProgramReadonlyNotice />);
		await settleAfterCapabilityAsk();
		expect(view.container.children.length).toBe(0);
	});
});
