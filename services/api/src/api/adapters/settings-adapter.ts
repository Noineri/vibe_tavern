import type { SettingsRuntimeApi } from "../contract/runtime-api.js";
import type { StoreContainer } from "@vibe-tavern/db";
import { ScriptSafetySettingsStore } from "@vibe-tavern/db";
import { imageDescriptionSettingSchema, type UpdateScriptSafetySettings } from "@vibe-tavern/api-contracts";
import type { ImageDescriptionSetting } from "@vibe-tavern/domain";
import { REASONING_EFFORT_FALLBACK_DIRECTION as DIRECTION, type ReasoningEffortFallbackDirection } from "@vibe-tavern/domain";
import { resolveStoredImageDescriptionTarget, type ImageDescriptionProfileLookup } from "../../domain/providers/image-description-target.js";
import { unprocessable, validation } from "../../shared/errors.js";

export class SettingsAdapter implements SettingsRuntimeApi {
	constructor(private readonly stores: StoreContainer) {}

	getUiSettings = () => this.stores.uiSettings.get();

	updateUiSettings = async (body: Record<string, unknown>) => {
		// NI-23 (NETWORK_AND_IMAGE_SETTINGS_PLAN Wave 2 rule 5): the
		// image-description value is stricter than the allowlist below — the
		// WHOLE atomic record is validated (and its target's eligibility
		// checked against known local data) BEFORE anything is written, so an
		// invalid save throws and mutates no state, not even the valid
		// unrelated fields riding in the same request. Absent key → untouched,
		// like every other field.
		const imageDescriptionSetting = body.imageDescriptionSetting !== undefined
			? await validateImageDescriptionSetting(body.imageDescriptionSetting, this.stores.providers)
			: undefined;
		return this.stores.uiSettings.update({
			...(typeof body.theme === "string" ? { theme: body.theme } : {}),
			...(typeof body.chatFontSize === "number" ? { chatFontSize: body.chatFontSize } : {}),
			...(typeof body.uiFontSize === "number" ? { uiFontSize: body.uiFontSize } : {}),
			...(typeof body.messageWidth === "number" ? { messageWidth: body.messageWidth } : {}),
			...(typeof body.language === "string" ? { language: body.language } : {}),
			...(typeof body.activePromptPresetId === "string" || body.activePromptPresetId === null ? { activePromptPresetId: body.activePromptPresetId } : {}),
			...(typeof body.aiAssistantProviderId === "string" || body.aiAssistantProviderId === null ? { aiAssistantProviderId: body.aiAssistantProviderId } : {}),
			...(typeof body.aiAssistantModelName === "string" || body.aiAssistantModelName === null ? { aiAssistantModelName: body.aiAssistantModelName } : {}),
			...(typeof body.chatImpersonateEnhanceDraft === "boolean" ? { chatImpersonateEnhanceDraft: body.chatImpersonateEnhanceDraft } : {}),
			// SUM-5: per-context secondary-model pairs — same string|null gate as the
			// ai-assistant pair above them.
			...(typeof body.summaryProviderId === "string" || body.summaryProviderId === null ? { summaryProviderId: body.summaryProviderId } : {}),
			...(typeof body.summaryModelName === "string" || body.summaryModelName === null ? { summaryModelName: body.summaryModelName } : {}),
			...(typeof body.messageEditorProviderId === "string" || body.messageEditorProviderId === null ? { messageEditorProviderId: body.messageEditorProviderId } : {}),
			...(typeof body.messageEditorModelName === "string" || body.messageEditorModelName === null ? { messageEditorModelName: body.messageEditorModelName } : {}),
			...(typeof body.coauthorProviderId === "string" || body.coauthorProviderId === null ? { coauthorProviderId: body.coauthorProviderId } : {}),
			...(typeof body.coauthorLoreProviderId === "string" || body.coauthorLoreProviderId === null ? { coauthorLoreProviderId: body.coauthorLoreProviderId } : {}),
			...(typeof body.coauthorLoreModelName === "string" || body.coauthorLoreModelName === null ? { coauthorLoreModelName: body.coauthorLoreModelName } : {}),
			// Star prompt. `userMessageCount` is deliberately absent: it is
			// server-owned (bumped in ChatRuntime.prepareLiveTurn), and its omission
			// from this allowlist is the whole enforcement mechanism.
			...(typeof body.githubStarred === "boolean" ? { githubStarred: body.githubStarred } : {}),
			...(isNonNegativeInteger(body.nextStarPromptAt) ? { nextStarPromptAt: body.nextStarPromptAt } : {}),
			...(isNonNegativeInteger(body.starPromptDeferrals) ? { starPromptDeferrals: body.starPromptDeferrals } : {}),
			...(typeof body.copilotProviderId === "string" || body.copilotProviderId === null ? { copilotProviderId: body.copilotProviderId } : {}),
			...(typeof body.copilotModelName === "string" || body.copilotModelName === null ? { copilotModelName: body.copilotModelName } : {}),
			...(typeof body.modelCatalogAutoRefresh === "boolean" ? { modelCatalogAutoRefresh: body.modelCatalogAutoRefresh } : {}),
			...(typeof body.modelCatalogUseProxy === "boolean" ? { modelCatalogUseProxy: body.modelCatalogUseProxy } : {}),
			// Automatic DB-only backups (BR-3b): the toggle is a plain boolean
			// gate. The keep count's gate is three-way (see
			// autoBackupKeepCountPatch below): absent or malformed is filtered
			// (not applied), never silently coerced; an in-range integer is
			// applied; an integer beyond the safe-integer range is refused BY
			// NAME. The product places no cap of its own — the list the UI
			// offers is BR-10's and the owner's; the safe-integer ceiling is
			// the store's invariant, not a product choice.
			...(typeof body.autoBackupsEnabled === "boolean" ? { autoBackupsEnabled: body.autoBackupsEnabled } : {}),
			...autoBackupKeepCountPatch(body.autoBackupKeepCount),
			...(isFallbackDirection(body.reasoningEffortFallbackDirection) ? { reasoningEffortFallbackDirection: body.reasoningEffortFallbackDirection } : {}),
			...(imageDescriptionSetting !== undefined ? { imageDescriptionSetting } : {}),
		});
	};

	// Script-safety singleton (SCRIPT_SAFETY_PLAN decision 3). The store is
	// constructed from the shared db handle per call — the
	// image-prompt-profile-adapter precedent — rather than growing
	// StoreContainer for a settings-only surface.
	getScriptSafetySettings = () => new ScriptSafetySettingsStore(this.stores.db).get();

	updateScriptSafetySettings = (body: UpdateScriptSafetySettings) =>
		new ScriptSafetySettingsStore(this.stores.db).upsert(body);
}

function isNonNegativeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** The automatic-backup keep count's wire gate: an integer of 1 or more
 *  (DATA_BACKUP_RESTORE_PLAN BR-3b); the same discipline as
 *  `isNonNegativeInteger` above, with the unit's lower bound. */
function isPositiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/**
 * The keep count's three-way patch fragment (BR-3b). Absent, or malformed
 * (not an integer, or below 1) → an empty fragment: the field is filtered
 * (not applied), never silently coerced — the allowlist behavior every
 * scalar setting here follows. An integer of 1 or more within the
 * safe-integer range → applied as sent. An integer of 1 or more BEYOND
 * `Number.MAX_SAFE_INTEGER` → a named Validation refusal: the value is
 * well-formed, so silently dropping it would lose an explicit user choice,
 * and the store's own guard (`ui-settings-store`'s
 * `assertAutoBackupFields`, whose `Number.isSafeInteger` bound this gate
 * mirrors) would otherwise surface as an unnamed 500 — the closing review's
 * finding. The message names the field and the bound so a client can show
 * what was refused and why.
 */
function autoBackupKeepCountPatch(value: unknown): { autoBackupKeepCount?: number } {
	if (value === undefined || !isPositiveInteger(value)) return {};
	if (!Number.isSafeInteger(value)) {
		throw validation(
			`autoBackupKeepCount must be an integer between 1 and ${Number.MAX_SAFE_INTEGER}, got ${String(value)}`,
		);
	}
	return { autoBackupKeepCount: value };
}

function isFallbackDirection(value: unknown): value is ReasoningEffortFallbackDirection {
	return value === DIRECTION.lower || value === DIRECTION.higher;
}

/**
 * Validate the whole atomic image-description value (NI-23). Shape first: the
 * strict wire contract (NI-21) rejects malformed values, partial stale pairs
 * and unknown keys — a Validation error, nothing written. Then eligibility,
 * from known LOCAL data only: the target's provider profile must exist among
 * the saved rows and its model must accept images in that profile's cached model catalog
 * (the same local data the Images editor offers). No vendor request, no
 * catalog fetch, no discovery — a model the local catalog does not know is
 * simply not eligible (an Unprocessable error names the gap; the catalog is
 * refreshed by a visible user action instead). Throws before ANY write, so an
 * invalid save mutates no state. The stored value is returned untouched on
 * read — a dangling/deleted/ineligible adopted target stays visible and
 * inert, never silently redirected (Wave 2 rule 6).
 */
async function validateImageDescriptionSetting(value: unknown, providers: ImageDescriptionProfileLookup): Promise<ImageDescriptionSetting> {
	const parsed = imageDescriptionSettingSchema.safeParse(value);
	if (!parsed.success) {
		throw validation("imageDescriptionSetting must be null or a complete { mode, target } record", {
			issues: parsed.error.issues.map((issue) => ({ path: issue.path, code: issue.code, message: issue.message })),
		});
	}
	const setting = parsed.data;
	const target = setting === null ? null : setting.target;
	if (target && !await resolveStoredImageDescriptionTarget(target, providers)) {
		throw unprocessable(`imageDescriptionSetting target model "${target.model}" is not a known vision model on profile "${target.providerProfileId}"`);
	}
	return setting;
}

