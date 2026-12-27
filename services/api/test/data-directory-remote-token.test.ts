/**
 * DS-12's real route test — a VALID remote mobile token can neither inspect
 * nor mutate host storage. The per-route suites
 * (data-directory-routes.test.ts, fs-native-dialog.test.ts) play a LAN peer
 * and a bearer-shaped header with no auth middleware mounted, so "valid"
 * means nothing there. This file runs the PRODUCTION composition
 * (app-factory.ts createApp — the ONE remote-address middleware, the ONE
 * mobile-auth middleware, the composed API router) and presents a token the
 * middleware genuinely accepts.
 *
 * Under app.request() the peer address reads "unknown" — never local (the
 * remote-address middleware's own contract), which is exactly the remote
 * client's wire identity the direct-local derivation sees. The
 * 401-without-token control proves the auth middleware is live and that the
 * paired token-bearing request was ADMITTED by it, so the 403 that follows
 * is the gate's own answer: a token makes the session authenticated, never
 * local.
 *
 * The pre-store recovery surface is pinned on the same boundary (the plan's
 * step: the gate with its process-scoped authorization there too): the
 * recovery app mounts no mobile auth — the token is not its routes' to
 * demand — so a remote peer carrying a Bearer token is refused by the
 * mounted data-directory gate on both recovery routes, the slice never
 * runs.
 *
 * Fixtures are synthetic (`vt-` roots under tmpdir(), TEST-NET peers) —
 * never a real location (the batch's hazard rule).
 */
import { describe, expect, it } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server/app-factory.js";
import { createRecoveryApp, type RecoveryActions, type RecoveryAppDeps } from "../src/server/recovery-app.js";
import {
	DATA_DIRECTORY_CAPABILITY_PATH,
	DATA_DIRECTORY_CONFIRM_PATH,
	DATA_DIRECTORY_INSPECT_PATH,
	DATA_DIRECTORY_OPERATION_CANCEL_PATH,
	DATA_DIRECTORY_OPERATION_STATUS_PATH,
	DATA_DIRECTORY_OVERRIDE_REMOVE_PATH,
	DATA_DIRECTORY_RECOVERY_ACTION_PATH,
	DATA_DIRECTORY_RECOVERY_STATUS_PATH,
	DATA_DIRECTORY_SWITCH_CANCEL_PATH,
} from "../src/api/routes/data-directory.js";
import { HOST_ACTIONS_LOCAL_MESSAGE } from "../src/api/routes/fs.js";
import { makeRuntimeApi } from "./routes-test-builders.js";
import type { DataDirectoryRuntimeApi } from "../src/api/contract/data-directory-api.js";
import type { DataDirectoryRecoveryStatus } from "@vibe-tavern/api-contracts";

type ActionSurface = Pick<
	DataDirectoryRuntimeApi,
	| "readCapability"
	| "inspectDataDirectory"
	| "confirmDataDirectory"
	| "readOperationStatus"
	| "cancelOperation"
	| "cancelPendingSwitch"
	| "removeOverrideVariable"
>;

const TOKEN = "vt-ds12-valid-remote-token";
const bearer = { Authorization: `Bearer ${TOKEN}` };
const SYNTHETIC_TARGET = join(tmpdir(), "vt-ds12-remote-token-target");

/** The counting surface — typed against the slice itself, so a wire lie
 *  here is a type error (the per-file inline factory shape). */
function countingSurface(): { calls: Record<string, number>; surface: ActionSurface } {
	const calls: Record<string, number> = {
		capability: 0,
		inspect: 0,
		confirm: 0,
		status: 0,
		cancelOperation: 0,
		cancelSwitch: 0,
		remove: 0,
	};
	const surface: ActionSurface = {
		readCapability: () => {
			calls.capability += 1;
			return Promise.resolve({ status: "unavailable", reason: "docker" } as const);
		},
		inspectDataDirectory: () => {
			calls.inspect += 1;
			return Promise.resolve({
				status: "refused",
				action: "move",
				refusal: { code: "folder_unavailable", path: SYNTHETIC_TARGET } as const,
			});
		},
		confirmDataDirectory: () => {
			calls.confirm += 1;
			return Promise.resolve({ status: "refused", refusal: { code: "preview_unknown" } } as const);
		},
		readOperationStatus: () => {
			calls.status += 1;
			return Promise.resolve({ status: "unknown" } as const);
		},
		cancelOperation: () => {
			calls.cancelOperation += 1;
			return Promise.resolve({ status: "cancel_requested" } as const);
		},
		cancelPendingSwitch: () => {
			calls.cancelSwitch += 1;
			return Promise.resolve({ status: "refused", refusal: { code: "switch_unknown" } } as const);
		},
		removeOverrideVariable: () => {
			calls.remove += 1;
			return Promise.resolve({ status: "accepted", recordedLocation: join(tmpdir(), "vt-ds12-token-recorded") } as const);
		},
	};
	return { calls, surface };
}

/** The production app over the counting surface: the real middleware stack
 *  (compress, remote-address, origin guard, mobile auth, restore hold) and
 *  the composed API router — nothing injected but the surface itself. */
async function productionAppWith(surface: ActionSurface) {
	return createApp({ runtime: makeRuntimeApi({ dataDirectory: surface }), mobileAccessToken: TOKEN });
}

const json = (body: unknown) => ({
	method: "POST",
	headers: { "Content-Type": "application/json", ...bearer },
	body: JSON.stringify(body),
});

describe("a valid remote mobile token through the production composition (DS-12)", () => {
	it("the token is what admits the request: without it the auth middleware answers 401 before any route", async () => {
		const { calls, surface } = countingSurface();
		const app = await productionAppWith(surface);
		const res = await app.request(DATA_DIRECTORY_INSPECT_PATH, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ action: "move", path: SYNTHETIC_TARGET }),
		});
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({ error: { kind: "Unauthorized", message: "Invalid or missing token" } });
		expect(calls.inspect).toBe(0);
	});

	it("with the valid token the inspect is the GATE's 403 — the flat sentence, the surface never runs", async () => {
		const { calls, surface } = countingSurface();
		const app = await productionAppWith(surface);
		const res = await app.request(DATA_DIRECTORY_INSPECT_PATH, json({ action: "move", path: SYNTHETIC_TARGET }));
		expect(res.status).toBe(403);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		const body = (await res.json()) as { error: string };
		// The gate's in-band `{error: <sentence>}` — NOT the auth middleware's
		// structured 401 envelope: the request was admitted, the gate refused.
		expect(body).toEqual({ error: HOST_ACTIONS_LOCAL_MESSAGE });
		// The refusal carries no echo of the requested path.
		expect(JSON.stringify(body)).not.toContain(SYNTHETIC_TARGET);
		expect(calls.inspect).toBe(0);
	});

	it("confirm, the progress route and both cancels answer the same 403 before the surface — a valid token can neither mutate nor watch", async () => {
		const { calls, surface } = countingSurface();
		const app = await productionAppWith(surface);
		const requests: [string, unknown][] = [
			[DATA_DIRECTORY_CONFIRM_PATH, { previewId: "7c9e6679-7425-40de-944b-e07fc1f90ae7" }],
			[DATA_DIRECTORY_OPERATION_STATUS_PATH, { operationId: "531b4d68-9b53-4c66-9d92-10f8b7c01234" }],
			[DATA_DIRECTORY_OPERATION_CANCEL_PATH, { operationId: "531b4d68-9b53-4c66-9d92-10f8b7c01234" }],
			[DATA_DIRECTORY_SWITCH_CANCEL_PATH, { operationId: "531b4d68-9b53-4c66-9d92-10f8b7c01234" }],
			// DS-12.4's removal joins the gated host actions: a valid token
			// removes no variable either.
			[DATA_DIRECTORY_OVERRIDE_REMOVE_PATH, {}],
		];
		for (const [path, body] of requests) {
			const res = await app.request(path, json(body));
			expect(res.status).toBe(403);
			expect(await res.json()).toEqual({ error: HOST_ACTIONS_LOCAL_MESSAGE });
		}
		expect(calls.confirm).toBe(0);
		expect(calls.status).toBe(0);
		expect(calls.cancelOperation).toBe(0);
		expect(calls.cancelSwitch).toBe(0);
		expect(calls.remove).toBe(0);
	});

	it("the capability answers ONLY the remote arm — the block's remote line and nothing else of the feature", async () => {
		const { calls, surface } = countingSurface();
		const app = await productionAppWith(surface);
		const res = await app.request(DATA_DIRECTORY_CAPABILITY_PATH, { headers: bearer });
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.json()).toEqual({ status: "unavailable", reason: "remote" });
		// The surface is never asked: no path, action or channel fact reaches
		// the authenticated remote client.
		expect(calls.capability).toBe(0);
	});

	it("the fs host routes take the same gate behind the real auth: a valid token opens no host dialog and no data folder", async () => {
		const { calls, surface } = countingSurface();
		const app = await productionAppWith(surface);
		const dialog = await app.request("/api/fs/native-dialog", { method: "POST", headers: bearer });
		expect(dialog.status).toBe(403);
		expect(await dialog.json()).toEqual({ error: HOST_ACTIONS_LOCAL_MESSAGE });
		const openDir = await app.request("/api/fs/open-data-dir", { method: "POST", headers: bearer });
		expect(openDir.status).toBe(403);
		expect(await openDir.json()).toEqual({ error: HOST_ACTIONS_LOCAL_MESSAGE });
		// No slice of the runtime was reached on either request (the strict
		// double throws a labeled miss if a route ever calls it — the 403s
		// above answer before any handler body runs).
		expect(Object.values(calls).every((n) => n === 0)).toBe(true);
	});
});

describe("the pre-store recovery surface — the process-scoped gate holds against a token too (DS-12)", () => {
	const REMOTE_PEER = "203.0.113.9";

	/** The status answer the stub slice serves — schema-honest for a missing
	 *  location (it must never actually serve: the gate refuses first). */
	const stubStatus: DataDirectoryRecoveryStatus = {
		state: "location_missing",
		dataDir: join(tmpdir(), "vt-ds12-token-missing"),
		settingsFile: join(tmpdir(), "vt-ds12-token-settings", "standalone.json"),
		previousLocation: null,
		defaultLocation: join(tmpdir(), "vt-ds12-token-default"),
		actions: ["retry", "find_folder", "return_previous", "start_over"],
	};

	async function recoveryAppWithTokenPeer() {
		const statusCalls: number[] = [];
		const actionCalls: string[] = [];
		const slice: RecoveryAppDeps["dataDirectory"] = {
			readRecoveryStatus: async () => {
				statusCalls.push(statusCalls.length + 1);
				return stubStatus;
			},
			runRecoveryAction: async (request) => {
				actionCalls.push(request.action);
				return { status: "accepted", action: request.action, operationId: null, restartRequired: false };
			},
		};
		const actions: RecoveryActions = {
			dataDir: join(tmpdir(), "vt-ds12-token-recovery-data"),
			dbPath: join(tmpdir(), "vt-ds12-token-recovery-data", "vibe-tavern.db"),
			readRunningMigrationJournal: async () => ({ lastCreatedAt: 1_000, appliedMigrationCount: 42 }),
			readApplicationMigrationJournal: async () => ({ lastCreatedAt: 900, appliedMigrationCount: 40 }),
			stopServer: () => true,
			exit: () => {},
			log: () => {},
			peerAddress: (request) => request.headers.get("x-test-peer") ?? REMOTE_PEER,
			retry: async () => {},
		};
		const app = await createRecoveryApp({
			failure: {
				stage: "boot",
				storageUpdate: "not-needed",
				storeOpened: false,
				storeReady: false,
				restoreAtThisStart: null,
				restorePointPath: null,
				reason: "the data location is not available — the library's database is not there now; nothing was created",
				errorName: "StartupRefusedError",
				cause: "unknown",
			},
			appVersion: "1.5.2-test",
			bootStartedAt: "2026-12-27T09:00:00.000Z",
			actions,
			dataDirectory: slice,
		});
		return { app, statusCalls, actionCalls };
	}

	it("a remote peer carrying a Bearer token gets the routes' 403 on BOTH recovery routes; the slice never runs", async () => {
		const { app, statusCalls, actionCalls } = await recoveryAppWithTokenPeer();
		const headers = { "x-test-peer": REMOTE_PEER, ...bearer };

		const status = await app.request(DATA_DIRECTORY_RECOVERY_STATUS_PATH, { headers });
		expect(status.status).toBe(403);
		expect(await status.json()).toEqual({ error: HOST_ACTIONS_LOCAL_MESSAGE });

		const action = await app.request(DATA_DIRECTORY_RECOVERY_ACTION_PATH, {
			method: "POST",
			headers: { ...headers, "Content-Type": "application/json" },
			body: JSON.stringify({ action: "find_folder", confirm: false }),
		});
		expect(action.status).toBe(403);
		expect(await action.json()).toEqual({ error: HOST_ACTIONS_LOCAL_MESSAGE });

		expect(statusCalls).toEqual([]);
		expect(actionCalls).toEqual([]);
	});
});
