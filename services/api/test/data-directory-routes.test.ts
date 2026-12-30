import { describe, expect, it } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import {
	dataDirectoryCapabilitySchema,
	dataDirectoryInspectAnswerSchema,
	dataDirectoryOperationRequestSchema,
	dataDirectoryRemoveOverrideAnswerSchema,
	dataDirectoryRemoveOverrideRequestSchema,
} from "@vibe-tavern/api-contracts";
import {
	createDataDirectoryActionRoutes,
	DATA_DIRECTORY_CAPABILITY_PATH,
	DATA_DIRECTORY_CONFIRM_PATH,
	DATA_DIRECTORY_INSPECT_PATH,
	DATA_DIRECTORY_OPERATION_CANCEL_PATH,
	DATA_DIRECTORY_OPERATION_STATUS_PATH,
	DATA_DIRECTORY_OVERRIDE_REMOVE_PATH,
	DATA_DIRECTORY_SWITCH_CANCEL_PATH,
} from "../src/api/routes/data-directory.js";
import { HOST_ACTIONS_LOCAL_MESSAGE } from "../src/api/routes/fs.js";
import { createRemoteAddressMiddleware } from "../src/server/remote-address.js";
import { recoveryErrorResponse } from "../src/server/recovery-app.js";
import { createApiRouter } from "../src/api/routes/index.js";
import { makeRuntimeApi } from "./routes-test-builders.js";
import type { DataDirectoryRuntimeApi } from "../src/api/contract/data-directory-api.js";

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

const CALL_KEYS = { capability: 0, inspect: 0, confirm: 0, status: 0, cancelOperation: 0, cancelSwitch: 0, remove: 0 };

/**
 * The action surface's route pins (DS-12): the direct-local gate answers a
 * LAN token holder by name BEFORE any work; the capability — the ONE
 * route the schema gives a remote arm — answers `remote` and never asks
 * the surface; a strict body is the wire's only input (a path key on the
 * cancel routes is refused); every answer is no-store. Fixtures use
 * `vt-`-shaped synthetic paths only — never a real location (the batch's
 * hazard rule).
 */

/** A surface that counts its calls and answers the schema's minimal arms —
 *  typed against the slice itself, so a wire lie here is a type error. */
function fakeSurface(): { calls: Record<keyof typeof CALL_KEYS, number>; surface: ActionSurface } {
	const calls = { ...CALL_KEYS };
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
				refusal: { code: "folder_unavailable", path: join(tmpdir(), "vt-ds12-route-missing") } as const,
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
			return Promise.resolve({ status: "accepted", recordedLocation: join(tmpdir(), "vt-ds12-route-recorded") } as const);
		},
	};
	return { calls, surface };
}

function routesAppWithPeer(peerIp: string) {
	const { calls, surface } = fakeSurface();
	const app = new Hono<{ Variables: { remoteIp: string } }>();
	app.onError(recoveryErrorResponse);
	app.use("*", createRemoteAddressMiddleware(() => peerIp));
	app.route("/", createDataDirectoryActionRoutes(surface));
	return { app, calls };
}

const LOCAL = "127.0.0.1";
const REMOTE = "192.168.1.50";
const REMOTE_TOKEN = { "Content-Type": "application/json", Authorization: "Bearer valid-remote-token" };

describe("createDataDirectoryActionRoutes — the capability route", () => {
	it("a local peer reads the capability: 200, no-store, the schema's shape, the surface asked", async () => {
		const { app, calls } = routesAppWithPeer(LOCAL);
		const res = await app.request(DATA_DIRECTORY_CAPABILITY_PATH);
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(dataDirectoryCapabilitySchema.parse(await res.json())).toEqual({ status: "unavailable", reason: "docker" });
		expect(calls.capability).toBe(1);
	});

	it("a LAN token holder reads ONLY the remote arm — the surface is never asked, no path or channel fact reaches it", async () => {
		const { app, calls } = routesAppWithPeer(REMOTE);
		const res = await app.request(DATA_DIRECTORY_CAPABILITY_PATH, { headers: { Authorization: "Bearer valid-remote-token" } });
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.json()).toEqual({ status: "unavailable", reason: "remote" });
		expect(calls.capability).toBe(0);
	});
});

describe("createDataDirectoryActionRoutes — the gated host routes", () => {
	it("inspect: a local POST reaches the surface with the parsed request; a LAN token holder is refused by name before it", async () => {
		const local = routesAppWithPeer(LOCAL);
		const target = join(tmpdir(), "vt-ds12-route-target");
		const res = await local.app.request(DATA_DIRECTORY_INSPECT_PATH, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ action: "move", path: target }),
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(local.calls.inspect).toBe(1);
		expect(dataDirectoryInspectAnswerSchema.parse(await res.json()).status).toBe("refused");

		const remote = routesAppWithPeer(REMOTE);
		const refused = await remote.app.request(DATA_DIRECTORY_INSPECT_PATH, {
			method: "POST",
			headers: REMOTE_TOKEN,
			body: JSON.stringify({ action: "move", path: target }),
		});
		expect(refused.status).toBe(403);
		const body = (await refused.json()) as { error: string };
		expect(body.error).toBe(HOST_ACTIONS_LOCAL_MESSAGE);
		expect(JSON.stringify(body)).not.toContain(target);
		expect(remote.calls.inspect).toBe(0);
	});

	it("confirm: a LAN token holder is refused before the surface — the preview id binds nothing for a remote peer", async () => {
		const { app, calls } = routesAppWithPeer(REMOTE);
		const res = await app.request(DATA_DIRECTORY_CONFIRM_PATH, {
			method: "POST",
			headers: REMOTE_TOKEN,
			body: JSON.stringify({ previewId: "7c9e6679-7425-40de-944b-e07fc1f90ae7" }),
		});
		expect(res.status).toBe(403);
		expect(calls.confirm).toBe(0);
	});

	it("a malformed JSON body is the named validation — the surface never runs", async () => {
		const { app, calls } = routesAppWithPeer(LOCAL);
		const res = await app.request(DATA_DIRECTORY_CONFIRM_PATH, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "not json at all",
		});
		expect(res.status).toBe(400);
		expect(calls.confirm).toBe(0);
	});

	it("a path key on the cancel routes is refused on the wire — the strict schema takes the operationId and nothing else", async () => {
		const { app, calls } = routesAppWithPeer(LOCAL);
		const body = JSON.stringify({ operationId: "531b4d68-9b53-4c66-9d92-10f8b7c01234", path: join(tmpdir(), "vt-ds12-route-sneak") });
		// The parsed request itself is strict (the contract's own doc).
		expect(dataDirectoryOperationRequestSchema.safeParse(JSON.parse(body)).success).toBe(false);
		const res = await app.request(DATA_DIRECTORY_OPERATION_CANCEL_PATH, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body,
		});
		expect(res.status).toBe(400);
		expect(calls.cancelOperation).toBe(0);
	});

	it("the operation lifecycle and the switch cancel reach the surface locally: 200, no-store", async () => {
		const { app, calls } = routesAppWithPeer(LOCAL);
		const body = JSON.stringify({ operationId: "531b4d68-9b53-4c66-9d92-10f8b7c01234" });
		const status = await app.request(DATA_DIRECTORY_OPERATION_STATUS_PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body });
		expect(status.status).toBe(200);
		expect(status.headers.get("Cache-Control")).toBe("no-store");
		expect(calls.status).toBe(1);
		const switchCancel = await app.request(DATA_DIRECTORY_SWITCH_CANCEL_PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body });
		expect(switchCancel.status).toBe(200);
		expect(calls.cancelSwitch).toBe(1);
	});

	it("the remove-override route: a local empty body reaches the surface; any key is refused on the wire; a LAN holder is refused before it", async () => {
		// The request is the strict EMPTY object (the action is bound to this
		// installation's own override, never to a path).
		expect(dataDirectoryRemoveOverrideRequestSchema.safeParse({}).success).toBe(true);
		expect(dataDirectoryRemoveOverrideRequestSchema.safeParse({ path: join(tmpdir(), "vt-ds12-route-sneak") }).success).toBe(false);

		const local = routesAppWithPeer(LOCAL);
		const accepted = await local.app.request(DATA_DIRECTORY_OVERRIDE_REMOVE_PATH, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({}),
		});
		expect(accepted.status).toBe(200);
		expect(accepted.headers.get("Cache-Control")).toBe("no-store");
		expect(local.calls.remove).toBe(1);
		expect(dataDirectoryRemoveOverrideAnswerSchema.parse(await accepted.json()).status).toBe("accepted");

		const sneaky = routesAppWithPeer(LOCAL);
		const refused = await sneaky.app.request(DATA_DIRECTORY_OVERRIDE_REMOVE_PATH, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ path: join(tmpdir(), "vt-ds12-route-sneak") }),
		});
		expect(refused.status).toBe(400);
		expect(sneaky.calls.remove).toBe(0);

		const remote = routesAppWithPeer(REMOTE);
		const gated = await remote.app.request(DATA_DIRECTORY_OVERRIDE_REMOVE_PATH, {
			method: "POST",
			headers: REMOTE_TOKEN,
			body: JSON.stringify({}),
		});
		expect(gated.status).toBe(403);
		expect(((await gated.json()) as { error: string }).error).toBe(HOST_ACTIONS_LOCAL_MESSAGE);
		expect(remote.calls.remove).toBe(0);
	});
});

describe("createApiRouter — the data-directory action mount (DS-12 composition)", () => {
	/** The FULL composed router over a runtime whose dataDirectory is the
	 *  counting surface — the mount routes/index.ts serves in production
	 *  (the remote-address middleware rides the wrapper: the real app
	 *  factory sets it the same way). */
	function composedAppWithPeer(peerIp: string) {
		const { calls, surface } = fakeSurface();
		const runtime = makeRuntimeApi({ dataDirectory: surface });
		const app = new Hono<{ Variables: { remoteIp: string } }>();
		app.onError(recoveryErrorResponse);
		app.use("*", createRemoteAddressMiddleware(() => peerIp));
		app.route("/", createApiRouter(runtime));
		return { app, calls };
	}

	it("the composed router serves the capability locally and gates inspect for a remote peer", async () => {
		const local = composedAppWithPeer(LOCAL);
		const capability = await local.app.request(DATA_DIRECTORY_CAPABILITY_PATH);
		expect(capability.status).toBe(200);
		expect(dataDirectoryCapabilitySchema.parse(await capability.json())).toEqual({ status: "unavailable", reason: "docker" });
		expect(local.calls.capability).toBe(1);

		const remote = composedAppWithPeer(REMOTE);
		const target = join(tmpdir(), "vt-ds12-composed-target");
		const inspect = await remote.app.request(DATA_DIRECTORY_INSPECT_PATH, {
			method: "POST",
			headers: REMOTE_TOKEN,
			body: JSON.stringify({ action: "move", path: target }),
		});
		expect(inspect.status).toBe(403);
		const body = (await inspect.json()) as { error: string };
		expect(body.error).toBe(HOST_ACTIONS_LOCAL_MESSAGE);
		expect(remote.calls.inspect).toBe(0);
	});
});
