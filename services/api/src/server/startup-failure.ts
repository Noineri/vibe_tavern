/**
 * The typed startup failure (SU-11/A — owner decision of 2026-12-07): a start
 * that is refused or fails answers with its reason instead of a dead end. The
 * app serves itself plus ONE read-only endpoint describing what happened; the
 * recovery screen (a later unit) is drawn from that state.
 *
 * `describeStartupFailure` turns the boot error plus the progress events the
 * start reported into the plain data that state stands on — it never throws,
 * for any input.
 */

/** The log marker a refused or failed start carries — scripts/test-instance.ts
 *  fails AT ONCE on this line, imported from THIS import-free module so an
 *  operations script need not pull the server-side module graph, and
 *  recovery-mode.ts's log line is built from the same constant, so the two
 *  cannot drift. */
export const RECOVERY_MODE_MARKER = "Recovery mode:";

/** Thrown by createRuntimeApp when the storage update's restore point could
 *  not be made or validated. The start is refused — owner decision
 *  2026-12-07: no restore point, no start. Nothing was opened or changed. */
export class StartupRefusedError extends Error {
	constructor(readonly reason: string) {
		super(reason);
		this.name = "StartupRefusedError";
	}
}

export type StorageUpdateState = "not-reached" | "refused" | "approved" | "not-needed";

export type StartupProgressEvent =
	| { readonly type: "storage-update"; readonly state: StorageUpdateState; readonly restorePointPath: string | null }
	| { readonly type: "store-opened" };

export type StartupProgress = (event: StartupProgressEvent) => void;

export interface StartupFailure {
	/** "restore-point": the start was refused before anything was opened. "boot": the start failed while running. */
	readonly stage: "restore-point" | "boot";
	/** What became of the storage update on this start. */
	readonly storageUpdate: StorageUpdateState;
	/** True once the store was opened — from that point a failed attempt has left created resources behind. */
	readonly storeOpened: boolean;
	/** The storage update's complete restore point when this start made or reused one. */
	readonly restorePointPath: string | null;
	/** The technical reason — the error message as the log prints it. */
	readonly reason: string;
	/** The error's class name (for a bug report). */
	readonly errorName: string;
}

/**
 * Describes a failed or refused start from the error and the start's own
 * progress events. Never throws, for any input (a thrown string, `null`, an
 * Error without a message).
 *
 * A `StartupRefusedError` reads as a refusal: stage "restore-point", nothing
 * opened, no restore point. Any other error reads as a boot failure: the
 * storage-update state and restore point of the LAST `storage-update` event
 * ("not-reached" and null when there is none), and `storeOpened` = whether a
 * `store-opened` event was seen.
 */
export function describeStartupFailure(error: unknown, events: readonly StartupProgressEvent[]): StartupFailure {
	if (error instanceof StartupRefusedError) {
		return {
			stage: "restore-point",
			storageUpdate: "refused",
			storeOpened: false,
			restorePointPath: null,
			reason: error.reason,
			errorName: error.name,
		};
	}
	const storageUpdates = events.filter(
		(event): event is Extract<StartupProgressEvent, { type: "storage-update" }> => event.type === "storage-update",
	);
	const lastStorageUpdate = storageUpdates[storageUpdates.length - 1] ?? null;
	return {
		stage: "boot",
		storageUpdate: lastStorageUpdate?.state ?? "not-reached",
		storeOpened: events.some((event) => event.type === "store-opened"),
		restorePointPath: lastStorageUpdate?.restorePointPath ?? null,
		reason: reasonOf(error),
		errorName: errorNameOf(error),
	};
}

/** The error message as the log prints it — never throws, for any thrown value. */
function reasonOf(error: unknown): string {
	if (typeof error === "string") return error;
	if (error instanceof Error) return error.message !== "" ? error.message : error.name;
	return safeString(error);
}

/** The error's class name for a bug report — never throws, for any thrown value. */
function errorNameOf(error: unknown): string {
	if (error instanceof Error) return error.constructor?.name ?? error.name;
	return typeof error;
}

function safeString(value: unknown): string {
	try {
		return String(value);
	} catch {
		return Object.prototype.toString.call(value);
	}
}
