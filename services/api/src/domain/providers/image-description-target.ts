/**
 * Shared image-description target resolution (NI-31,
 * NETWORK_AND_IMAGE_SETTINGS_PLAN Wave 3) — the one boundary that turns the
 * persisted global image-description setting into the frozen decision a
 * single operation (one send, one explicit describe) runs on.
 *
 * What this module owns:
 *  - Which provider profile + model receives automatic description requests:
 *    the legacy-unset setting keeps the active profile's own `visionModel`
 *    assignment in force (Wave 2 rule 3), an adopted setting uses its exact
 *    target pair, an explicitly cleared target uses none, and a stale target
 *    (the profile is gone or the cached model no longer supports images) fails closed.
 *  - The mode x capability matrix (`shouldAutoDescribe`) and the tri-state
 *    native-input decision (`primaryTakesNativeImages`) chosen from the
 *    effective PRIMARY model's catalog facts.
 *  - Why a current attachment cannot be delivered (`imageUnavailableReason`),
 *    so consumers can explain instead of silently dropping it.
 *
 * What this module deliberately does NOT own (no upward imports — the
 * arch-gate keeps domain/ free of api/, runtime/ and infrastructure/ deps):
 *  - The describe request itself. The target's protocol, credentials and
 *    endpoint resolve through the existing provider transport
 *    (`resolveProtocol(...).resolveModel(targetProfile, model, fetch)` in
 *    vision-gate's `describeAttachments`), and the target's proxy resolves
 *    through the same active fetch factory every outbound provider request
 *    uses (`resolveProviderFetchForProfile(targetProfile)`) — no second fetch
 *    path, no copied proxy cache.
 *  - The `vision_describe` prompt and its cache: descriptions are generated
 *    only for attachments that have none, and an existing description is
 *    never overwritten automatically.
 *
 * Every returned operation is frozen: the chosen provider, model and policy
 * are fixed once per operation and cannot drift mid-send.
 */

import {
	IMAGE_DESCRIPTION_MODE,
	IMAGE_INPUT_CAPABILITY,
	modelImageCapability,
	modelSeesImages,
	type ImageDescriptionMode,
	type ImageDescriptionSetting,
	type ImageDescriptionTarget,
	type ImageInputCapability,
	type StoredProviderProfileRecord,
} from "@vibe-tavern/domain";

// ---------------------------------------------------------------------------
// Operation states
// ---------------------------------------------------------------------------

/**
 * How the operation's description target came about:
 *  - `legacy`  — the setting is unset (the SQL NULL sentinel): the active
 *    profile's own `visionModel` stays in force until explicit adoption.
 *  - `adopted` — the setting's exact target pair resolved successfully.
 *  - `cleared` — the setting was adopted with an explicitly cleared target;
 *    legacy assignments never re-enable (Wave 2 rule 4).
 *  - `stale`   — the adopted target no longer resolves to a saved profile
 *    with an eligible cached model: fail closed, never redirect.
 */
export const IMAGE_DESCRIPTION_TARGET_STATE = {
	legacy: "legacy",
	adopted: "adopted",
	cleared: "cleared",
	stale: "stale",
} as const;
export type ImageDescriptionTargetState =
	(typeof IMAGE_DESCRIPTION_TARGET_STATE)[keyof typeof IMAGE_DESCRIPTION_TARGET_STATE];

// ---------------------------------------------------------------------------
// Resolution inputs
// ---------------------------------------------------------------------------

/**
 * Local-only lookup for an adopted target. Discovery isn't part of this port.
 */
export interface ImageDescriptionProfileLookup {
	getById(profileId: string): Promise<StoredProviderProfileRecord | null>;
	getCachedModels(profileId: string): Promise<readonly { modelSlug: string; capabilities?: { vision?: boolean } }[]>;
}

export interface ImageDescriptionResolutionInput {
	/** The persisted global setting; `null` is the legacy-unset sentinel. */
	setting: ImageDescriptionSetting;
	/** The effective primary profile (the one this operation sends with). */
	primaryProfile: StoredProviderProfileRecord;
	/** The effective primary model slug. */
	primaryModel: string;
	/**
	 * The effective legacy vision-model assignment — the caller's execution
	 * input `visionModel` (adapters copy the effective profile's `visionModel`
	 * there). The legacy-unset state describes through exactly this value; an
	 * adopted setting ignores it in favor of the exact target.
	 */
	legacyVisionModel?: string | null;
	/** The primary profile's cached catalog rows — the tri-state capability source. */
	cachedModels?: readonly { modelSlug: string; capabilities?: { vision?: boolean } }[];
	/** Store seam for the adopted target's profile. Absent with a target pair fails closed. */
	profiles?: ImageDescriptionProfileLookup;
}

// ---------------------------------------------------------------------------
// The frozen operation
// ---------------------------------------------------------------------------

export interface ImageDescriptionTargetPair {
	readonly profile: StoredProviderProfileRecord;
	readonly model: string;
}

/** The same eligibility check serves settings writes and adopted operations. */
export async function resolveStoredImageDescriptionTarget(
	target: ImageDescriptionTarget,
	profiles: ImageDescriptionProfileLookup,
): Promise<ImageDescriptionTargetPair | null> {
	const profile = await profiles.getById(target.providerProfileId);
	if (!profile) return null;
	const cached = await profiles.getCachedModels(profile.id);
	return modelSeesImages(cached, target.model) ? { profile, model: target.model } : null;
}

/**
 * The frozen per-operation decision. `mode` is the adopted policy mode;
 * `null` for the legacy state, whose "describe whenever the profile has a
 * visionModel" behavior predates the modes and must stay byte-identical.
 */
export interface ImageDescriptionOperation {
	readonly targetState: ImageDescriptionTargetState;
	readonly mode: ImageDescriptionMode | null;
	/** Tri-state image-input capability of the effective PRIMARY model. */
	readonly primaryCapability: ImageInputCapability;
	/** The exact profile+model pair describes go to; `null` = none may resolve. */
	readonly describeTarget: ImageDescriptionTargetPair | null;
}

/**
 * Freeze the chosen provider, model and policy once per operation. The only
 * async is the local target lookup; a rejected lookup is a real store
 * failure and propagates — it is never swallowed into a redirect.
 */
export async function resolveImageDescriptionOperation(
	input: ImageDescriptionResolutionInput,
): Promise<ImageDescriptionOperation> {
	const primaryCapability = modelImageCapability(input.cachedModels, input.primaryModel);

	if (input.setting === null) {
		return freezeOperation({
			targetState: IMAGE_DESCRIPTION_TARGET_STATE.legacy,
			mode: null,
			primaryCapability,
			// The legacy assignment is the caller's effective input value (the
			// sending profile itself): same profile object, so the caller's
			// already-resolved transport keeps serving the describe request
			// exactly as it does today.
			describeTarget: input.legacyVisionModel
				? { profile: input.primaryProfile, model: input.legacyVisionModel }
				: null,
		});
	}

	const mode = input.setting.mode;
	if (input.setting.target === null) {
		return freezeOperation({
			targetState: IMAGE_DESCRIPTION_TARGET_STATE.cleared,
			mode,
			primaryCapability,
			describeTarget: null,
		});
	}

	const describeTarget = input.profiles
		? await resolveStoredImageDescriptionTarget(input.setting.target, input.profiles)
		: null;
	return freezeOperation({
		targetState: describeTarget ? IMAGE_DESCRIPTION_TARGET_STATE.adopted : IMAGE_DESCRIPTION_TARGET_STATE.stale,
		mode,
		primaryCapability,
		describeTarget,
	});
}

function freezeOperation(operation: ImageDescriptionOperation): ImageDescriptionOperation {
	return Object.freeze({
		...operation,
		...(operation.describeTarget === null ? {} : { describeTarget: Object.freeze(operation.describeTarget) }),
	});
}

// ---------------------------------------------------------------------------
// Policy decisions
// ---------------------------------------------------------------------------

/**
 * Whether the effective primary model receives image pixels natively. Only a
 * confirmed catalog fact sends pixels: `unknown` never does (the legacy
 * boolean `modelSeesImages` is exactly the `native` case, so the legacy-unset
 * state behaves byte-identically).
 */
export function primaryTakesNativeImages(operation: ImageDescriptionOperation): boolean {
	return operation.primaryCapability === IMAGE_INPUT_CAPABILITY.native;
}

/**
 * Whether this operation may generate descriptions for missing ones. The
 * caller still filters to attachments without a description — an existing
 * description is never overwritten, in any mode.
 *
 *  - legacy: today's rule — whenever the profile has a visionModel,
 *    regardless of the primary's capability (the parallel describe that keeps
 *    future non-vision rerolls working).
 *  - when_needed: only a CONFIRMED unsupported primary. `unknown` is not
 *    confirmed unsupported: probing the vendor with the user's attachment on
 *    unknown metadata alone is exactly what this policy must not do.
 *  - always: the user opted in — describe for every capability.
 *  - manual_only: never automatically.
 *  - cleared/stale: no target, never.
 */
export function shouldAutoDescribe(operation: ImageDescriptionOperation): boolean {
	if (operation.targetState === IMAGE_DESCRIPTION_TARGET_STATE.legacy) {
		return operation.describeTarget !== null;
	}
	if (operation.describeTarget === null) return false;
	if (operation.mode === IMAGE_DESCRIPTION_MODE.manualOnly) return false;
	if (operation.mode === IMAGE_DESCRIPTION_MODE.whenNeeded) {
		return operation.primaryCapability === IMAGE_INPUT_CAPABILITY.unsupported;
	}
	return true;
}

// ---------------------------------------------------------------------------
// Delivery-limitation reasons
// ---------------------------------------------------------------------------

/**
 * Why a current attachment cannot be delivered by an allowed route (Wave 3
 * rule 7: explain before silently dropping anything). `undefined` = the
 * operation either delivers (native pixels, or a describe will run) or is the
 * legacy state with its established message. Consumers render the kind with
 * their own copy — this module stays copy-free.
 *
 *  - `manual_only` wins first: the mode is the user's explicit choice.
 *  - `no_target`: an explicit clear or a stale target — nothing may describe.
 *  - `unknown_capability`: only-when-needed declined the probe because the
 *    primary's image support is unverified, not known-bad.
 */
export type ImageUnavailableReasonKind = "manual_only" | "no_target" | "unknown_capability";
export type ImageUnavailableReason = { kind: ImageUnavailableReasonKind };

export function imageUnavailableReason(operation: ImageDescriptionOperation): ImageUnavailableReason | undefined {
	if (operation.targetState === IMAGE_DESCRIPTION_TARGET_STATE.legacy) return undefined;
	if (operation.mode === IMAGE_DESCRIPTION_MODE.manualOnly) return { kind: "manual_only" };
	if (operation.describeTarget === null) return { kind: "no_target" };
	if (operation.primaryCapability === IMAGE_INPUT_CAPABILITY.unknown) return { kind: "unknown_capability" };
	return undefined;
}
