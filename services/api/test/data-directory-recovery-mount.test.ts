/**
 * DS-12's composition tail — the data-directory recovery slice mounted on
 * the recovery app (`server/recovery-app.ts` + recovery-mode.ts's
 * pass-through): when the composition built the slice from the caught
 * failure, the recovery app serves the boot's named location states
 * through the routes' OWN direct-local gate (a remote peer answers the
 * same 403 the data-directory routes answer everywhere); without a slice
 * (any other failure) the routes fall to the recovery app's catch-all
 * 503. Request-level through app.request, like recovery-app.test.ts's
 * suites (the inline per-file factories are that file's own fixture
 * shape, per-file as the testing skill's rule has it).
 */
import { afterEach, afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRecoveryApp, type RecoveryActions, type RecoveryAppDeps } from "../src/server/recovery-app.js";
import { startRecoveryMode } from "../src/server/recovery-mode.js";
import {
	DATA_DIRECTORY_RECOVERY_ACTION_PATH,
	DATA_DIRECTORY_RECOVERY_STATUS_PATH,
} from "../src/api/routes/data-directory.js";
import { HOST_ACTIONS_LOCAL_MESSAGE } from "../src/api/routes/fs.js";
import type { DataDirectoryRecoveryStatus } from "@vibe-tavern/api-contracts";

const failure: RecoveryAppDeps["failure"] = {
	stage: "boot",
	storageUpdate: "not-needed",
	storeOpened: false,
	storeReady: false,
	restoreAtThisStart: null,
	restorePointPath: null,
	reason: "the data location is not available — the library's database is not there now; nothing was created",
	errorName: "StartupRefusedError",
	cause: "unknown",
};

const bootDeps = { appVersion: "1.5.2-test" as string | null, bootStartedAt: "2026-12-27T09:00:00.000Z" };
const LOCAL_PEER = "127.0.0.1";
const REMOTE_PEER = "203.0.113.9";
const localHeaders = (): Record<string, string> => ({ "x-test-peer": LOCAL_PEER });
const remoteHeaders = (): Record<string, string> => ({ "x-test-peer": REMOTE_PEER });

const temporaryDirectories: string[] = [];
afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

/** The status answer the stub slice serves — schema-honest for a missing
 *  location with the full action tuple. */
const stubStatus: DataDirectoryRecoveryStatus = {
	state: "location_missing",
	dataDir: join(tmpdir(), "vt-mount-missing"),
	settingsFile: join(tmpdir(), "vt-mount-settings", "standalone.json"),
	previousLocation: null,
	defaultLocation: join(tmpdir(), "vt-mount-default"),
	actions: ["retry", "find_folder", "return_previous", "start_over"],
};

interface RecordedSlice {
	readonly slice: RecoveryAppDeps["dataDirectory"];
	readonly statusCalls: number[];
	readonly actionCalls: string[];
}

/** A stub slice recording every call — the mount routes to it verbatim. */
function recordedSlice(): RecordedSlice {
	const statusCalls: number[] = [];
	const actionCalls: string[] = [];
	return {
		statusCalls,
		actionCalls,
		slice: {
			readRecoveryStatus: async () => {
				statusCalls.push(statusCalls.length + 1);
				return stubStatus;
			},
			runRecoveryAction: async (request) => {
				actionCalls.push(request.action);
				return { status: "accepted", action: request.action, operationId: null, restartRequired: false };
			},
		},
	};
}

function fakeActions(): RecoveryActions {
	return {
		dataDir: join(tmpdir(), "vt-mount-data"),
		dbPath: join(tmpdir(), "vt-mount-data", "vibe-tavern.db"),
		readRunningMigrationJournal: async () => ({ lastCreatedAt: 1_000, appliedMigrationCount: 42 }),
		readApplicationMigrationJournal: async () => ({ lastCreatedAt: 900, appliedMigrationCount: 40 }),
		stopServer: () => true,
		exit: () => {},
		log: () => {},
		peerAddress: (request) => request.headers.get("x-test-peer") ?? REMOTE_PEER,
		retry: async () => {},
	};
}

afterAll(() => {});

describe("the data-directory recovery slice's mount on the recovery app (DS-12)", () => {
	test("a local peer reads the status through the mounted slice; a remote peer gets the routes' 403", async () => {
		const recorded = recordedSlice();
		const app = await createRecoveryApp({
			failure,
			...bootDeps,
			actions: fakeActions(),
			dataDirectory: recorded.slice,
		});

		const localResponse = await app.request(DATA_DIRECTORY_RECOVERY_STATUS_PATH, { headers: localHeaders() });
		expect(localResponse.status).toBe(200);
		expect(await localResponse.json()).toEqual(stubStatus);
		expect(recorded.statusCalls.length).toBe(1);

		const remoteResponse = await app.request(DATA_DIRECTORY_RECOVERY_STATUS_PATH, { headers: remoteHeaders() });
		expect(remoteResponse.status).toBe(403);
		// The data-directory routes' 403 body is the flat `{error: <sentence>}`
		// (api/routes/data-directory.ts's requireDirectLocal), not the
		// recovery app's structured shape.
		expect(await remoteResponse.json()).toEqual({ error: HOST_ACTIONS_LOCAL_MESSAGE });
		expect(recorded.statusCalls.length).toBe(1);
	});

	test("the action route answers through the slice; the recovery token is not demanded", async () => {
		const recorded = recordedSlice();
		const app = await createRecoveryApp({
			failure,
			...bootDeps,
			actions: fakeActions(),
			dataDirectory: recorded.slice,
		});

		const response = await app.request(DATA_DIRECTORY_RECOVERY_ACTION_PATH, {
			method: "POST",
			headers: { "content-type": "application/json", ...localHeaders() },
			body: JSON.stringify({ action: "retry", confirm: false }),
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ status: "accepted", action: "retry", operationId: null, restartRequired: false });
		expect(recorded.actionCalls).toEqual(["retry"]);
	});

	test("without a slice the routes fall to the recovery app's catch-all 503", async () => {
		const app = await createRecoveryApp({ failure, ...bootDeps, actions: fakeActions() });
		const response = await app.request(DATA_DIRECTORY_RECOVERY_STATUS_PATH, { headers: localHeaders() });
		expect(response.status).toBe(503);
	});

	test("startRecoveryMode passes the slice through to the built app", async () => {
		const recorded = recordedSlice();
		const handler = await startRecoveryMode({
			error: new Error("probe"),
			events: [],
			mode: "standalone",
			actions: fakeActions(),
			dataDirectory: recorded.slice,
			...bootDeps,
		});
		// A stub Bun server for the handler's second argument (recovery-
		// wiring.test.ts's shape): the injected peerAddress never reads it,
		// but the handler's type demands the server. The ONLY member the
		// real peer-address reader uses is `requestIP`, spelled with Bun's
		// own signature so the single structural cast stays comparable.
		const stubServer = {
			requestIP: (_request: Request) => null,
		} as Bun.Server<undefined>;
		const response = await handler(new Request(`http://127.0.0.1:8787${DATA_DIRECTORY_RECOVERY_STATUS_PATH}`, { headers: localHeaders() }), stubServer);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(stubStatus);
		expect(recorded.statusCalls.length).toBe(1);
	});
});
