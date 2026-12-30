import { Hono, type Context, type MiddlewareHandler } from "hono";
import {
	dataDirectoryConfirmRequestSchema,
	dataDirectoryInspectRequestSchema,
	dataDirectoryOperationRequestSchema,
	dataDirectoryRecoveryActionRequestSchema,
	dataDirectoryRemoveOverrideRequestSchema,
} from "@vibe-tavern/api-contracts";
import { isDirectLocalRequest } from "../../domain/mobile-access/direct-local.js";
import { validation } from "../../shared/errors.js";
import type { DataDirectoryRuntimeApi } from "../contract/data-directory-api.js";
import { HOST_ACTIONS_LOCAL_MESSAGE } from "./fs.js";

/**
 * The data-directory routes (DATA_DIRECTORY_SWITCH_PLAN DS-12): the wire
 * over the runtime API's data-directory slice, in TWO creators for the TWO
 * places the plan mounts it.
 *
 * ── The action surface (createDataDirectoryActionRoutes) ────────────────
 * The Data block's routes — capability, inspect, confirm, the operation
 * lifecycle and the cancels — mounted in routes/index.ts over
 * `runtime.dataDirectory` on the app the composed boot serves. The request
 * and answer shapes are the api-contracts schemas' own parsed types; a
 * malformed body is the named `validation` and the app's error mapping
 * answers it.
 *
 * ── The recovery surface (createDataDirectoryRoutes) ────────────────────
 * The pre-store recovery routes — the boot's named states and their
 * actions (data-directory-recovery-schema.ts) — which the composition
 * serves wherever the boot refused (the recovery app and, with wave 4, the
 * first-use screen).
 *
 * ── The direct-local gate ─────────────────────────────────────────────
 * Every route here exposes PATHS (the capability names the data dir, the
 * previews describe the target, the status names locations) or drives
 * HOST work (the picker, the record writes, the copy) — the plan's step:
 * direct-local authorization before exposing paths or running host
 * actions, on the pre-store surface too. A valid remote mobile token does
 * not make a session local; the loopback socket, the loopback URL host
 * and the absence of forwarding headers do (the ONE derivation,
 * direct-local.ts).
 *
 * THE CAPABILITY IS THE ONE EXCEPTION, and it is the schema's own: a
 * non-local client answers `{status: "unavailable", reason: "remote"}` —
 * the block's remote line (the corrections' interface line: the remote
 * client sees that line and nothing else of the feature) — and the
 * surface is never asked, so no path, action or channel fact reaches a
 * remote peer. The other routes refuse 403 by name BEFORE any work.
 *
 * The refusal sentence is read from fs.ts (its comment: the later parts
 * of DS-12 read it from there and never re-spell it — the owner's
 * sentence, her decision of 2026-12-27).
 *
 * fork #1 of fs.ts's requireDirectLocal (the same gate, scoped to this
 * module's own paths — never `*`: routes/index mounts sub-apps at "/",
 * and an unscoped middleware would gate every route of the composed API,
 * the gate round of 2026-12-27). fs.ts carries the fork count in its
 * header comment.
 *
 * `no-store` on every answer: the same URL answers differently for a
 * local and a remote peer, and the status changes with the disk.
 */
/** The ONE direct-local read for this module's routes — the request's
 *  origin through the app factory's remote-address middleware (`remoteIp`),
 *  the ONE derivation, direct-local.ts. Typed on the bare `Context`, the
 *  backup routes' requestIsDirectLocal precedent: a route handler's
 *  path-narrowed context refuses the Variables read, the bare one reads it
 *  clean — and the middleware and the capability route share this one
 *  read, never a second spelling. */
function requestIsDirectLocal(c: Context): boolean {
	return isDirectLocalRequest({
		remoteIp: c.get("remoteIp"),
		url: new URL(c.req.url),
		headers: c.req.raw.headers,
	});
}

const requireDirectLocal: MiddlewareHandler = async (c, next) => {
	if (!requestIsDirectLocal(c)) {
		return c.json({ error: HOST_ACTIONS_LOCAL_MESSAGE }, 403, { "Cache-Control": "no-store" });
	}
	await next();
};

export const DATA_DIRECTORY_RECOVERY_STATUS_PATH = "/api/data-directory/recovery/status";
export const DATA_DIRECTORY_RECOVERY_ACTION_PATH = "/api/data-directory/recovery/action";

/** The action surface's paths — POST with a strict body everywhere a
 *  request carries one; the capability is a read, GET with no body. */
export const DATA_DIRECTORY_CAPABILITY_PATH = "/api/data-directory/capability";
export const DATA_DIRECTORY_INSPECT_PATH = "/api/data-directory/inspect";
export const DATA_DIRECTORY_CONFIRM_PATH = "/api/data-directory/confirm";
export const DATA_DIRECTORY_OPERATION_STATUS_PATH = "/api/data-directory/operations/status";
export const DATA_DIRECTORY_OPERATION_CANCEL_PATH = "/api/data-directory/operations/cancel";
export const DATA_DIRECTORY_SWITCH_CANCEL_PATH = "/api/data-directory/switch/cancel";
/** The remove-override action (DS-12.4): the block's remove-variable
 *  button, behind the same gate — the order it serves (record first, then
 *  the variable out of the USER environment) lives with the adapter. */
export const DATA_DIRECTORY_OVERRIDE_REMOVE_PATH = "/api/data-directory/override/remove";

/** One JSON-body read + strict parse for the POST routes — the recovery
 *  action route's own discipline (a path key is refused on the wire, the
 *  plan's line 122: the user confirms what she was shown, never a second
 *  arbitrary path). The schema rides as a parse closure so the helper's
 *  types stay in the schema result's covariant shape (zod v4's ZodType
 *  internals are invariant — the schema object itself does not fit a
 *  parameter). Returns the parsed request or throws the named validation
 *  the app's error mapping answers. */
async function parseStrict<T>(
	c: { req: { json: () => Promise<unknown> } },
	parse: (json: unknown) => { success: boolean; data?: T; error?: { issues: unknown } },
	label: string,
): Promise<T> {
	let json: unknown;
	try {
		json = await c.req.json();
	} catch {
		throw validation(`The ${label} body must be JSON.`);
	}
	const parsed = parse(json);
	if (!parsed.success || parsed.data === undefined) {
		throw validation(`Invalid data-directory ${label} request.`, { issues: parsed.error?.issues });
	}
	return parsed.data;
}

/**
 * The data-directory routes over the surface's ACTION slice — the narrow
 * type so this file grows route by route with the slice; the composition
 * hands the full `DataDirectoryRuntimeApi` (the recovery slice included,
 * mounted by the recovery creator where the boot refused).
 */
export function createDataDirectoryActionRoutes(
	surface: Pick<
		DataDirectoryRuntimeApi,
		| "readCapability"
		| "inspectDataDirectory"
		| "confirmDataDirectory"
		| "readOperationStatus"
		| "cancelOperation"
		| "cancelPendingSwitch"
		| "removeOverrideVariable"
	>,
) {
	// The capability route is deliberately OUTSIDE the 403 gate below: its
	// remote answer IS the gate's answer for this route (see the header's
	// direct-local section). Registered before the gated sub-app mounts, so
	// the gate middleware never wraps it.
	const capability = new Hono().get(DATA_DIRECTORY_CAPABILITY_PATH, async (c) => {
		if (!requestIsDirectLocal(c)) {
			return c.json({ status: "unavailable", reason: "remote" } as const, 200, { "Cache-Control": "no-store" });
		}
		return c.json(await surface.readCapability(), 200, { "Cache-Control": "no-store" });
	});
	const gated = new Hono()
		.use("/api/data-directory/*", requireDirectLocal)
		.post(DATA_DIRECTORY_INSPECT_PATH, async (c) => {
			const request = await parseStrict(c, (json) => dataDirectoryInspectRequestSchema.safeParse(json), "inspect");
			return c.json(await surface.inspectDataDirectory(request), 200, { "Cache-Control": "no-store" });
		})
		.post(DATA_DIRECTORY_CONFIRM_PATH, async (c) => {
			const request = await parseStrict(c, (json) => dataDirectoryConfirmRequestSchema.safeParse(json), "confirm");
			return c.json(await surface.confirmDataDirectory(request), 200, { "Cache-Control": "no-store" });
		})
		.post(DATA_DIRECTORY_OPERATION_STATUS_PATH, async (c) => {
			const request = await parseStrict(c, (json) => dataDirectoryOperationRequestSchema.safeParse(json), "operation status");
			return c.json(await surface.readOperationStatus(request), 200, { "Cache-Control": "no-store" });
		})
		.post(DATA_DIRECTORY_OPERATION_CANCEL_PATH, async (c) => {
			const request = await parseStrict(c, (json) => dataDirectoryOperationRequestSchema.safeParse(json), "operation cancel");
			return c.json(await surface.cancelOperation(request), 200, { "Cache-Control": "no-store" });
		})
		.post(DATA_DIRECTORY_SWITCH_CANCEL_PATH, async (c) => {
			const request = await parseStrict(c, (json) => dataDirectoryOperationRequestSchema.safeParse(json), "switch cancel");
			return c.json(await surface.cancelPendingSwitch(request), 200, { "Cache-Control": "no-store" });
		})
		.post(DATA_DIRECTORY_OVERRIDE_REMOVE_PATH, async (c) => {
			// The request is the strict EMPTY object — the action is bound to
			// this installation's own override, never to a path; any key is
			// refused on the wire before the surface is asked.
			const request = await parseStrict(c, (json) => dataDirectoryRemoveOverrideRequestSchema.safeParse(json), "override remove");
			return c.json(await surface.removeOverrideVariable(request), 200, { "Cache-Control": "no-store" });
		});
	return new Hono().route("/", capability).route("/", gated);
}

/**
 * The data-directory routes over the surface's recovery slice — the
 * narrow type so this file grows route by route with the slice; the
 * composition hands the full `DataDirectoryRuntimeApi`.
 */
export function createDataDirectoryRoutes(
	surface: Pick<DataDirectoryRuntimeApi, "readRecoveryStatus" | "runRecoveryAction">,
) {
	return new Hono()
		.use("/api/data-directory/*", requireDirectLocal)
		.get(DATA_DIRECTORY_RECOVERY_STATUS_PATH, async (c) => {
			return c.json(await surface.readRecoveryStatus(), 200, { "Cache-Control": "no-store" });
		})
		.post(DATA_DIRECTORY_RECOVERY_ACTION_PATH, async (c) => {
			// The schema is strict ({action, confirm} — a path key is refused on
			// the wire, the plan's discipline); a malformed body is the named
			// validation, the app's error mapping answers it.
			const request = await parseStrict(c, (json) => dataDirectoryRecoveryActionRequestSchema.safeParse(json), "recovery action");
			return c.json(await surface.runRecoveryAction(request), 200, { "Cache-Control": "no-store" });
		});
}
