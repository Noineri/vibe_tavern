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

/** What the pending-restore hook recorded for THIS start (SU-12/A1): the
 *  hook runs before the gate, so a refusal can follow an applied swap — the
 *  screen must never say the data was untouched then. */
export type RestoreAtThisStart = { readonly status: "applied" | "rolled-back" | "failed"; readonly reason: string | null };

export type StartupProgressEvent =
	| { readonly type: "storage-update"; readonly state: StorageUpdateState; readonly restorePointPath: string | null }
	/** Emitted right after the pending-restore hook ran — ONLY when a marker
	 *  existed; the no-marker no-op reports nothing (SU-12/A1). */
	| { readonly type: "pending-restore"; readonly status: RestoreAtThisStart["status"]; readonly reason: string | null }
	/** Emitted at the moment the database FILE is open in this process — from
	 *  inside `createDb` through its `onOpened` callback, NOT after the whole
	 *  store open returned (SU-12/A1): migrations and the storage update run
	 *  inside that open, and a failure there must read as opened. */
	| { readonly type: "store-opened" }
	/** Emitted right after `createRuntimeStore` returned — the open completed:
	 *  migrations, the storage update's passes and every store construction
	 *  are done (SU-12/A1). */
	| { readonly type: "store-ready" };

export type StartupProgress = (event: StartupProgressEvent) => void;

/** Why a start failed, in the terms the recovery screen speaks: a stable code
 *  the screen translates (its locale data holds the sentences); `unknown`
 *  keeps the technical reason as the only explanation.
 *
 *  The DS-8 location family (the corrections' states to name: the library
 *  missing, a changed volume under the same path, a location that cannot
 *  be written) — the sentences the screen shows for these are the
 *  owner-agreed `recovery_location_missing/changed/unwritable` families
 *  (ui-texts.json), registered by wave 4; until then the screen reads them
 *  through the unknown-cause fallbacks, and the refusal's reason line
 *  carries the path and the state's fact. */
export type StartupCause =
	| "restore_unresolved"
	| "location_missing"
	| "location_changed"
	| "location_unwritable"
	| "disk_full"
	| "access_denied"
	| "file_locked"
	| "database_damaged"
	| "unknown";

/**
 * The cause checks in THEIR order — the order of the checks is the answer's
 * precedence: a message can carry two codes, and a lock or damage is the more
 * specific fact than a refused permission (SU-11/B3). `restore_unresolved`
 * leads (RV-3): an interrupted restore swap's situation-defining fact and its
 * fix — retry, so the hook finishes or undoes the swap — differ from every
 * OS-cause fix, and the OS detail inside the refusal's reason still reaches
 * the user through the copied report and the details disclosure. `disk_full`
 * next, because nothing else matters when the disk cannot take a byte.
 * Patterns are matched case-insensitively against the reason text.
 */
const STARTUP_CAUSE_CHECKS: readonly { readonly cause: StartupCause; readonly patterns: readonly string[] }[] = [
	// RV-3: the swap refusal's own sentence — the ONE writer of the phrase is
	// the wrapper's refusal (startup-maintenance.ts), so the pattern cannot
	// misfire on an OS message.
	{ cause: "restore_unresolved", patterns: ["restore swap is unresolved"] },
	// DS-8's location refusals — the ONE writer of each phrase is the boot's
	// own location pass / typed refusal (startup-data-location.ts,
	// boot-resolution's DataLocationRefusedError), the same
	// one-writer-one-phrase discipline as the swap refusal above: no OS
	// message contains these, and they precede the OS-code patterns so a
	// refusal whose detail quotes EACCES still names the location state.
	{ cause: "location_missing", patterns: ["the data location is not available"] },
	{ cause: "location_changed", patterns: ["the data location holds a different library"] },
	{ cause: "location_unwritable", patterns: ["the data location cannot be written to"] },
	// SQLite's own full-disk surface: SQLITE_FULL's message — on a truly full
	// disk it is the first error the store open or the gate's snapshot hits
	// (SU-12/A1); answering `unknown` there told the screen "press Retry".
	{ cause: "disk_full", patterns: ["ENOSPC", "no space left on device", "SQLITE_FULL", "database or disk is full"] },
	{
		cause: "file_locked",
		patterns: [
			"EBUSY",
			"ETXTBSY",
			"SQLITE_BUSY",
			"being used by another process",
			"resource busy",
			"database is locked",
		],
	},
	{
		cause: "database_damaged",
		patterns: [
			"SQLITE_CORRUPT",
			"SQLITE_NOTADB",
			"database disk image is malformed",
			"file is not a database",
		],
	},
	{
		cause: "access_denied",
		patterns: [
			"EACCES",
			"EPERM",
			"EROFS",
			"permission denied",
			"operation not permitted",
			"access is denied",
		],
	},
];

/**
 * Names a failure's cause from the reason text — the error message as the log
 * prints it (Node's file errors lead with their code). The ONE classifier:
 * the screen, the log and the copied error description must all name the same
 * cause, and three hand-written readings of the same message would drift.
 *
 * The checks run in {@link STARTUP_CAUSE_CHECKS}' order. Matching is
 * case-insensitive and never throws, for any input; an empty reason is
 * `unknown`. `errorName` rides along as part of the input shape (a failure
 * already carries both fields) — today's causes all live in the message text,
 * so the name naming a code alone does not classify.
 */
export function classifyStartupCause(input: { readonly reason: string; readonly errorName: string }): StartupCause {
	const reason = typeof input?.reason === "string" ? input.reason : "";
	if (reason === "") return "unknown";
	const haystack = reason.toLowerCase();
	for (const check of STARTUP_CAUSE_CHECKS) {
		if (check.patterns.some((pattern) => haystack.includes(pattern.toLowerCase()))) return check.cause;
	}
	return "unknown";
}

export interface StartupFailure {
	/** "restore-point": the start was refused before anything was opened. "boot": the start failed while running. */
	readonly stage: "restore-point" | "boot";
	/** What became of the storage update on this start. */
	readonly storageUpdate: StorageUpdateState;
	/** True once the store was opened — from that point a failed attempt has left created resources behind. */
	readonly storeOpened: boolean;
	/** True once the store open COMPLETED (SU-12/A1): migrations and the
	 *  storage update's passes finished, every store is constructed. Between
	 *  `storeOpened` and `storeReady` the update's work has written but the
	 *  boot is not through the open — the screen tells the states apart. */
	readonly storeReady: boolean;
	/** The storage update's complete restore point when this start made or reused one. */
	readonly restorePointPath: string | null;
	/** What the pending-restore hook did at THIS start (SU-12/A1) — the hook
	 *  runs before the gate, so a refusal can follow an applied swap; null
	 *  when no marker existed. */
	readonly restoreAtThisStart: RestoreAtThisStart | null;
	/** The technical reason — the error message as the log prints it. */
	readonly reason: string;
	/** The error's class name (for a bug report). */
	readonly errorName: string;
	/** Why the start failed, in the recovery screen's stable codes — {@link classifyStartupCause}'s answer for the reason. */
	readonly cause: StartupCause;
}

/**
 * Describes a failed or refused start from the error and the start's own
 * progress events. Never throws, for any input (a thrown string, `null`, an
 * Error without a message).
 *
 * In BOTH branches — the refusal too, because the pending-restore hook runs
 * before the gate (SU-12/A1): `storeOpened` = a `store-opened` event was
 * seen (the real open — `createDb` emits it through `onOpened` the moment
 * the database file is open), `storeReady` = a `store-ready` event was seen,
 * `restoreAtThisStart` = the `pending-restore` event's status and reason, or
 * null. A `StartupRefusedError` reads as a refusal: stage "restore-point",
 * the storage update refused, no restore point. Any other error reads as a
 * boot failure: the storage-update state and restore point of the LAST
 * `storage-update` event ("not-reached" and null when there is none).
 */
export function describeStartupFailure(error: unknown, events: readonly StartupProgressEvent[]): StartupFailure {
	const storeOpened = events.some((event) => event.type === "store-opened");
	const storeReady = events.some((event) => event.type === "store-ready");
	const pendingRestore = events.find(
		(event): event is Extract<StartupProgressEvent, { type: "pending-restore" }> => event.type === "pending-restore",
	);
	const restoreAtThisStart: RestoreAtThisStart | null = pendingRestore
		? { status: pendingRestore.status, reason: pendingRestore.reason }
		: null;
	if (error instanceof StartupRefusedError) {
		return {
			stage: "restore-point",
			storageUpdate: "refused",
			storeOpened,
			storeReady,
			restorePointPath: null,
			restoreAtThisStart,
			reason: error.reason,
			errorName: error.name,
			// A refusal's reason is the gate's error message — classified the
			// same way as any boot failure's (SU-11/B3).
			cause: classifyStartupCause({ reason: error.reason, errorName: error.name }),
		};
	}
	const storageUpdates = events.filter(
		(event): event is Extract<StartupProgressEvent, { type: "storage-update" }> => event.type === "storage-update",
	);
	const lastStorageUpdate = storageUpdates[storageUpdates.length - 1] ?? null;
	const reason = reasonOf(error);
	const errorName = errorNameOf(error);
	return {
		stage: "boot",
		storageUpdate: lastStorageUpdate?.state ?? "not-reached",
		storeOpened,
		storeReady,
		restorePointPath: lastStorageUpdate?.restorePointPath ?? null,
		restoreAtThisStart,
		reason,
		errorName,
		cause: classifyStartupCause({ reason, errorName }),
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
