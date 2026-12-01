import type { CharacterRuntimeApi, CharacterAssetRuntimeApi } from "../contract/runtime-api.js";
import type { CharacterVersionResponse } from "../contract/session-types.js";
import { brandId, readTrackerTemplate, withTrackerTemplate, type CharacterId, type ChatId, type CharacterVersion, type TrackerTemplate } from "@vibe-tavern/domain";
import type { StoreContainer } from "@vibe-tavern/db";
import type { SessionRuntime } from "../../runtime/session/session-runtime.js";
import type { AssetService } from "../../domain/asset/asset-service.js";
import { extToMime, mimeToExt } from "../../domain/asset/asset-service.js";
import { normalizeAvatarThumbnail } from "../../domain/asset/avatar-thumbnail.js";
import type { ProviderProfileService } from "../../domain/providers/provider-profile-service.js";
import { notFound, validation } from "../../shared/errors.js";
import { describeAttachments, resolveVisionDescribePrompt } from "../../infrastructure/ai/vision-gate.js";
import { resolveProviderFetchForProfile } from "../../domain/providers/provider-fetch-factory.js";
import { resolveImageDescriptionOperation, type ImageDescriptionTargetPair } from "../../domain/providers/image-description-target.js";
import { describeTargetUnavailableMessage } from "./chat-image-route.js";

export class CharacterAdapter implements CharacterRuntimeApi, CharacterAssetRuntimeApi {
	constructor(
		private readonly sessionRuntime: SessionRuntime,
		private readonly stores: StoreContainer,
		private readonly assetService: AssetService,
		private readonly providerProfileService: ProviderProfileService,
		/** Vision-describe test seam (AGENTS.md tier policy: T1 doubles enter via
		 *  DI seams, not mock.module). Absent ⇒ the real vision-gate fns. */
		private readonly visionDescribeDeps?: {
			describeAttachments?: typeof describeAttachments;
			resolveVisionDescribePrompt?: typeof resolveVisionDescribePrompt;
		},
	) {}

	/** Seam accessor — injected stub (tests) or the real vision-gate fn. */
	private get describeAttachmentsImpl(): typeof describeAttachments {
		return this.visionDescribeDeps?.describeAttachments ?? describeAttachments;
	}

	createCharacterFromScratch = (body: {
		name: string;
		description?: string;
		firstMessage?: string;
		scenario?: string;
		personalitySummary?: string;
		mesExample?: string;
		mesExampleMode?: string;
		mesExampleDepth?: number;
		alternateGreetings?: string[];
		postHistoryInstructions?: string;
		creatorNotes?: string;
		systemPrompt?: string;
		depthPrompt?: string;
		depthPromptDepth?: number;
		depthPromptRole?: string;
		tags?: string[];
	}) => this.sessionRuntime.character.createFromScratch(body);

	updateCharacter = async (
		characterId: string,
		body: {
			chatId?: string;
			name?: string;
			description?: string;
			personalitySummary?: string | null;
			scenario?: string;
			systemPrompt?: string;
			firstMessage?: string | null;
			mesExample?: string | null;
			mesExampleMode?: string;
			mesExampleDepth?: number;
			alternateGreetings?: string[];
			postHistoryInstructions?: string | null;
			creatorNotes?: string | null;
			depthPrompt?: string | null;
			depthPromptDepth?: number | null;
			depthPromptRole?: string | null;
			tags?: string[];
			avatarAssetId?: string | null;
			avatarFullAssetId?: string | null;
			avatarCropJson?: string | null;
			includeGalleryInPrompt?: boolean;
			includeAvatarInPrompt?: boolean;
			avatarDescription?: string | null;
		},
	) => {
		if (body.avatarAssetId !== undefined) {
			const character = await this.stores.characters.getById(brandId<CharacterId>(characterId));
			// Folder-resident avatar (avatarExt set) is handled by the folder
			// lifecycle — skip flat cleanup. Only legacy flat avatars
			// (avatarExt null) get the old cleanup-on-change behavior.
			if (!character?.avatarExt && character?.avatarAssetId && character.avatarAssetId !== body.avatarAssetId) {
				this.assetService.cleanup(character.avatarAssetId);
			}
		}
		return this.sessionRuntime.character.update(
			brandId<CharacterId>(characterId),
			{ ...body, chatId: body.chatId != null ? brandId<ChatId>(body.chatId) : undefined },
			{ rebuildChatOrder: () => this.sessionRuntime.rebuildChatOrder() },
		);
	};

	getTrackerTemplate = async (characterId: string): Promise<{ template: TrackerTemplate | null }> => {
		const character = await this.stores.characters.getById(brandId<CharacterId>(characterId));
		if (!character) throw notFound("Character", `Character '${characterId}' was not found.`);
		return { template: readTrackerTemplate(character.extensions) };
	};

	updateTrackerTemplate = async (characterId: string, template: TrackerTemplate): Promise<{ template: TrackerTemplate }> => {
		const id = brandId<CharacterId>(characterId);
		const character = await this.stores.characters.getById(id);
		if (!character) throw notFound("Character", `Character '${characterId}' was not found.`);
		await this.sessionRuntime.character.update(id, {
			extensions: withTrackerTemplate(character.extensions, template),
		}, { rebuildChatOrder: () => this.sessionRuntime.rebuildChatOrder() });
		return { template };
	};

	deleteTrackerTemplate = async (characterId: string): Promise<void> => {
		const id = brandId<CharacterId>(characterId);
		const character = await this.stores.characters.getById(id);
		if (!character) throw notFound("Character", `Character '${characterId}' was not found.`);
		await this.sessionRuntime.character.update(id, {
			extensions: withTrackerTemplate(character.extensions, null),
		}, { rebuildChatOrder: () => this.sessionRuntime.rebuildChatOrder() });
	};

	archiveCharacter = (characterId: string) => this.sessionRuntime.character.archive(characterId);
	unarchiveCharacter = (characterId: string) => this.sessionRuntime.character.unarchive(characterId);

	deleteCharacter = async (characterId: string) => {
		const character = await this.stores.characters.getById(brandId<CharacterId>(characterId));
		// Folder-resident avatar (avatarExt) is removed by the store's
		// deleteEntityFolder; only legacy flat avatars need explicit cleanup.
		if (!character?.avatarExt && character?.avatarAssetId) {
			this.assetService.cleanup(character.avatarAssetId);
		}
		await this.sessionRuntime.character.delete(characterId);
	};

	exportCharacter = (characterId: string) => this.sessionRuntime.exportCharacter(characterId);

	duplicateCharacter = (characterId: string) =>
		this.sessionRuntime.character.duplicate(brandId<CharacterId>(characterId));

	// ─── Character versions (VTF Phase 3 folder-snapshot branching) ──────────
	private toVersionWire = (v: CharacterVersion): CharacterVersionResponse => ({
		id: v.id,
		characterId: v.characterId,
		title: v.title,
		isActive: v.isActive,
		createdAt: v.createdAt,
	});

	/** List versions, lazily bootstrapping an implicit "Base" for characters that predate the feature. */
	listCharacterVersions = async (characterId: string): Promise<CharacterVersionResponse[]> => {
		await this.stores.versions.ensureBaseVersion(characterId);
		const versions = await this.stores.versions.listVersions(characterId);
		return versions.map(this.toVersionWire);
	};

	/** Branch: snapshot the current root into the old active version, flip a new version active. */
	createCharacterVersion = async (characterId: string, title: string): Promise<CharacterVersionResponse> =>
		this.toVersionWire(await this.stores.versions.createVersion(characterId, title));

	/** Activate a version: folder swap (root ↔ versions/{vid}/) + flag flip. */
	activateCharacterVersion = async (characterId: string, versionId: string): Promise<CharacterVersionResponse> =>
		this.toVersionWire(await this.stores.versions.setActive(characterId, versionId));

	/** Rename a version's title without touching content. */
	renameCharacterVersion = async (characterId: string, versionId: string, title: string): Promise<CharacterVersionResponse> => {
		const v = await this.stores.versions.renameVersion(versionId, title);
		if (!v) throw new Error(`Version '${versionId}' not found`);
		return this.toVersionWire(v);
	};

	/** Delete a non-active version's snapshot folder + DB row. Refuses the active version. */
	deleteCharacterVersion = async (characterId: string, versionId: string): Promise<void> => {
		await this.stores.versions.deleteVersion(characterId, versionId);
	};

	uploadCharacterAvatar = async (characterId: string, crop: File, full?: File): Promise<{ avatarExt: string; avatarFullExt: string | null }> => {
		const cid = brandId<CharacterId>(characterId);
		const prior = await this.stores.characters.getById(cid);
		const priorThumbExt = prior?.avatarExt ?? null;
		// "Has a full" is the SAME notion serveCharacterAvatarFull resolves
		// with: getById lazy-migrates a legacy avatarFullAssetId into a folder
		// avatar-full.{ext} (and nulls the asset id), so avatarFullExt alone
		// answers it after this read — no second derivation of the rule.
		const priorFullExt = prior?.avatarFullExt ?? null;
		// LB-1B: the thumbnail normalizes to ≤ 512 webp, so the ORIGINAL crop
		// bytes must land in avatar-full BEFORE the thumbnail is overwritten
		// (the original is never lost — plan non-negotiable). The verdict is
		// computed up front with the pure helper; the already-normalized bytes
		// are then written through the service, whose own helper pass sees
		// webp ≤ 512 → unchanged, so the encode runs once.
		const cropExt = mimeToExt(crop.type);
		const plan = cropExt
			? await normalizeAvatarThumbnail(new Uint8Array(await crop.arrayBuffer()), cropExt)
			: null;
		// Full (uncropped original): optional. Written to {id}/avatar-full.{ext}
		// when provided (crop-confirm flow passes the unmodified source). When
		// omitted (single-image upload, ST import) AND the character has NO
		// existing full, a re-encoded thumbnail promotes the ORIGINAL crop
		// bytes to the full so large slots and card export keep full
		// resolution (LB-1B). An EXISTING full is never overwritten by a
		// crop-only upload — the adjust-thumbnail flow (re-crop without a
		// `full` arg) depends on the original staying untouched (owner live
		// regression: Zack Foster's avatar-full.png became the 512 crop).
		let avatarFullExt: string | null = priorFullExt;
		if (full) {
			const f = await this.assetService.writeCharacterAvatarFull(characterId, full);
			await this.stores.characters.setFolderAvatarFull(brandId<CharacterId>(characterId), f.ext);
			avatarFullExt = f.ext;
		} else if (plan?.changed && !priorFullExt) {
			const originalFile = new File([new Uint8Array(await crop.arrayBuffer())], `avatar-full.${cropExt}`, { type: crop.type });
			const f = await this.assetService.writeCharacterAvatarFull(characterId, originalFile);
			await this.stores.characters.setFolderAvatarFull(brandId<CharacterId>(characterId), f.ext);
			avatarFullExt = f.ext;
		}
		// Thumbnail (crop): written to {id}/avatar.{ext}, avatarExt set, legacy
		// avatarAssetId cleared. Always present — the crop is the canonical
		// small-slot image (chat bubbles, sidebar, top bar).
		const thumbFile = plan?.changed
			? new File([new Uint8Array(plan.bytes)], "avatar.webp", { type: "image/webp" })
			: crop;
		const { ext } = await this.assetService.writeCharacterAvatar(characterId, thumbFile);
		await this.stores.characters.setFolderAvatar(brandId<CharacterId>(characterId), ext);
		// Stale leaf LAST (LB-1B follow-up): the DB already points at the new
		// ext, so a crash here leaves at worst an orphan file — never a 404-ing
		// avatar. The delete itself never throws.
		if (priorThumbExt && priorThumbExt !== ext) {
			await this.assetService.deleteCharacterAvatarLeaf(characterId, priorThumbExt);
		}
		// Direct upload: the avatar's bytes are NOT in the gallery, so clear
		// avatarSourceAssetId. This ensures a later setAvatarFromGallery salvages
		// this avatar (rather than skipping it as a gallery-derived duplicate).
		await this.stores.characters.setAvatarSourceAssetId(brandId<CharacterId>(characterId), null);
		return { avatarExt: ext, avatarFullExt };
	};

	serveCharacterAvatar = async (characterId: string): Promise<Response | null> => {
		const character = await this.stores.characters.getById(brandId<CharacterId>(characterId));
		if (!character) return null;
		// Folder-resident avatar (post-migration) — serve directly.
		if (character.avatarExt) {
			return this.assetService.serveCharacterAvatar(characterId, character.avatarExt);
		}
		// Legacy flat avatar (avatarAssetId set, not yet migrated / flat asset
		// missing so B4 left it as-is) — delegate to the flat serve path.
		if (character.avatarAssetId) {
			return this.assetService.serve(character.avatarAssetId);
		}
		return null;
	};

	serveCharacterAvatarFull = async (characterId: string): Promise<Response | null> => {
		const character = await this.stores.characters.getById(brandId<CharacterId>(characterId));
		if (!character) return null;
		// Dedicated full (crop-confirm flow, or lazy-migrated from avatarFullAssetId).
		if (character.avatarFullExt) {
			return this.assetService.serveCharacterAvatarFull(characterId, character.avatarFullExt);
		}
		// No separate full → fall back to the thumbnail avatar, which is itself
		// uncropped when no crop was made (single-image upload / ST import).
		if (character.avatarExt) {
			return this.assetService.serveCharacterAvatar(characterId, character.avatarExt);
		}
		if (character.avatarAssetId) {
			return this.assetService.serve(character.avatarAssetId);
		}
		return null;
	};

	// ─── Character media gallery (CharacterAssetRuntimeApi) ─────────────
	// Gallery images live at {characterId}/gallery/{rowId}.{ext}; the row id IS
	// the file identifier (no separate assetId). Upload writes the file first,
	// then the row, so a failed write leaves no orphan row; a failed row insert
	// leaves an orphan file that the character-delete folder cascade reclaims.

	listCharacterAssets = async (characterId: string) => {
		return this.stores.characterAssets.listByCharacter(characterId);
	};

	serveCharacterAsset = async (characterId: string, assetRowId: string): Promise<Response | null> => {
		const row = await this.stores.characterAssets.getById(assetRowId);
		// Guard against cross-character reads: a row belonging to another
		// character must 404 here, not serve its bytes.
		if (!row || row.characterId !== characterId) return null;
		return this.assetService.serveGalleryImage(characterId, assetRowId, row.ext);
	};

	uploadCharacterAsset = async (characterId: string, file: File) => {
		// Generate the row id up front so the file and the row share it.
		const rowId = this.stores.characterAssets.nextId();
		const { ext, mimeType } = await this.assetService.writeGalleryImage(characterId, rowId, file);
		// order = last order + 1 so new images append to the end (listByCharacter
		// returns ordered by `order` asc, so the last entry holds the current max).
		const existing = await this.stores.characterAssets.listByCharacter(characterId);
		const order = existing.length === 0 ? 0 : existing[existing.length - 1]!.order + 1;
		return this.stores.characterAssets.create({ id: rowId, characterId, ext, mimeType, order });
	};

	updateCharacterAsset = async (
		characterId: string,
		assetRowId: string,
		patch: { caption?: string; description?: string | null; includeInPrompt?: boolean },
	) => {
		// Verify ownership before updating (cross-character guard).
		const row = await this.stores.characterAssets.getById(assetRowId);
		if (!row || row.characterId !== characterId) {
			throw new Error("Character asset not found");
		}
		const updated = await this.stores.characterAssets.update(assetRowId, patch);
		if (!updated) throw new Error("Character asset not found");
		return updated;
	};

	reorderCharacterAssets = async (characterId: string, orderedIds: string[]) => {
		await this.stores.characterAssets.reorder(characterId, orderedIds);
	};

	deleteCharacterAsset = async (characterId: string, assetRowId: string): Promise<void> => {
		const row = await this.stores.characterAssets.getById(assetRowId);
		if (!row || row.characterId !== characterId) {
			throw new Error("Character asset not found");
		}
		// Row first (returns ext), then remove the file — the only filesystem touch.
		const result = await this.stores.characterAssets.delete(assetRowId);
		if (result) {
			await this.assetService.deleteGalleryImage(result.characterId, assetRowId, result.ext);
		}
	};

	/** D8: Set a gallery image as the character's avatar. Before overwriting,
	 *  the current avatar is salvaged into the gallery as a new row carrying
	 *  its full bytes + its crop geometry — BUT only when the current avatar is
	 *  a direct upload (avatarSourceAssetId === null). If the current avatar
	 *  was itself set from a gallery image, its bytes already live in the
	 *  gallery under avatarSourceAssetId, so salvaging would duplicate it
	 *  (Bug #3). The gallery always shows full images; `avatarCropJson` is
	 *  pure restore metadata.
	 *
	 *  Flow: salvage (only if prior avatar is a direct upload) → write new
	 *  crop thumbnail → copy the source gallery image as the avatar full →
	 *  store crop geometry + record the source row id on the character. */
	setAvatarFromGallery = async (
		characterId: string,
		sourceAssetId: string,
		crop: File,
		cropJson: string,
	): Promise<{ avatarExt: string; avatarFullExt: string | null; avatarCropJson: string; updatedAt: string; salvagedAssetId: string | null }> => {
		const cid = brandId<CharacterId>(characterId);
		// Source row must exist and belong to this character.
		const sourceRow = await this.stores.characterAssets.getById(sourceAssetId);
		if (!sourceRow || sourceRow.characterId !== characterId) {
			throw new Error("Character asset not found");
		}

		// ── Salvage the current avatar (full bytes + its crop) into the gallery —
		// but ONLY when the current avatar is a direct upload. If it was itself
		// set from a gallery image, its bytes already live in the gallery under
		// avatarSourceAssetId and salvaging would create a duplicate (Bug #3).
		let salvagedAssetId: string | null = null;
		const character = await this.stores.characters.getById(cid);
		const priorSourceAssetId = character?.avatarSourceAssetId ?? null;
		const priorCropJson = character?.avatarCropJson ?? null;
		const priorFullExt = character?.avatarFullExt ?? null;
		const priorThumbExt = character?.avatarExt ?? null;
		// Prefer the dedicated full; fall back to the thumbnail (which IS the
		// uncropped original when no separate full was ever stored).
		const salvageExt = priorFullExt ?? priorThumbExt;
		if (salvageExt && priorSourceAssetId === null) {
			const salvageBuffer = priorFullExt
				? await this.assetService.loadCharacterAvatarFullBuffer(characterId, priorFullExt)
			: await this.assetService.loadCharacterAvatarBuffer(characterId, priorThumbExt!);
			if (salvageBuffer) {
				const rowId = this.stores.characterAssets.nextId();
				const salvageFile = new File([new Uint8Array(salvageBuffer)], `salvage.${salvageExt}`, { type: extToMime(salvageExt) });
				await this.assetService.writeGalleryImage(characterId, rowId, salvageFile);
				const existing = await this.stores.characterAssets.listByCharacter(characterId);
				const order = existing.length === 0 ? 0 : existing[existing.length - 1]!.order + 1;
				await this.stores.characterAssets.create({ id: rowId, characterId, ext: salvageExt, mimeType: extToMime(salvageExt), order, avatarCropJson: priorCropJson });
				salvagedAssetId = rowId;
			}
		}

		// ── Write the source image as the avatar full, THEN the crop thumbnail.
		// LB-1B: the thumbnail normalizes to ≤ 512 webp, so the full (the raw
		// gallery source) is written first — a crash between the two writes can
		// never leave a shrunken avatar without its original.
		const sourceBuffer = await this.assetService.loadGalleryImageBuffer(characterId, sourceAssetId, sourceRow.ext);
		let avatarFullExt: string | null = null;
		if (sourceBuffer) {
			const fullFile = new File([new Uint8Array(sourceBuffer)], `avatar-full.${sourceRow.ext}`, { type: sourceRow.mimeType });
			const f = await this.assetService.writeCharacterAvatarFull(characterId, fullFile);
			await this.stores.characters.setFolderAvatarFull(cid, f.ext);
			avatarFullExt = f.ext;
		}

		const { ext: avatarExt } = await this.assetService.writeCharacterAvatar(characterId, crop);
		await this.stores.characters.setFolderAvatar(cid, avatarExt);
		// Stale leaf LAST (LB-1B follow-up) — after the store update, never
		// throwing; see the upload path for the crash-window rationale.
		if (priorThumbExt && priorThumbExt !== avatarExt) {
			await this.assetService.deleteCharacterAvatarLeaf(characterId, priorThumbExt);
		}

		// ── Store the crop geometry + record the source row on the character.
		// avatarSourceAssetId = sourceAssetId marks this avatar as gallery-derived
		// so the NEXT swap skips salvage (its bytes already live in the gallery).
		await this.stores.characters.setAvatarCropJson(cid, cropJson);
		await this.stores.characters.setAvatarSourceAssetId(cid, sourceAssetId);

		const refreshed = await this.stores.characters.getById(cid);
		return {
			avatarExt,
			avatarFullExt,
			avatarCropJson: cropJson,
			updatedAt: refreshed?.updatedAt ?? new Date().toISOString(),
			salvagedAssetId,
		};
	};


	// ─── D1/R5: promote a gallery image to a flat chat attachment ─────────
	// Server-side copy: load the gallery bytes, synthesize a File, and hand it
	// to `assetService.upload` (same gates as any client upload: ALLOWED_MIMES /
	// MAX_IMAGE_SIZE). The returned `assetId` lives in `data/assets/` and is
	// what the chat draft's Attachment points at — decoupled from the gallery
	// row so later edits/deletes of the source never break the sent message.
	promoteGalleryAssetToAttachment = async (
		characterId: string,
		assetRowId: string,
	): Promise<{ assetId: string; name: string; mimeType: string; sizeBytes: number }> => {
		// Source row must exist and belong to this character.
		const row = await this.stores.characterAssets.getById(assetRowId);
		if (!row || row.characterId !== characterId) {
			throw new Error("Character asset not found");
		}
		const buffer = await this.assetService.loadGalleryImageBuffer(characterId, assetRowId, row.ext);
		if (!buffer) {
			throw new Error("Character asset not found");
		}
		const baseName = row.caption.trim() || `media-${row.id}`;
		const file = new File([new Uint8Array(buffer)], `${baseName}.${row.ext}`, { type: row.mimeType });
		const { assetId } = await this.assetService.upload(file);
		return { assetId, name: file.name, mimeType: row.mimeType, sizeBytes: file.size };
	};

	// ─── Vision describe (A6) ───────────────────────────────────────
	// Uses the SAME `vision_describe` system prompt chain as chat attachment
	// describe (preset override → default); the describe ADDRESS follows the
	// ONE frozen image-description operation (NI-34, resolveDescribeTarget):
	// the active profile's own visionModel while the global setting is unset,
	// the adopted exact pair once set.

	/** Describe gallery images in a batch. If `assetRowIds` is omitted/empty,
	 *  describes all currently-undescribed rows for this character. Rows whose
	 *  file can't be loaded go to `failed` (no throw); the rest are described
	 *  in one describeAttachments call and persisted. */
	describeCharacterAssets = async (
		characterId: string,
		assetRowIds?: string[],
		signal?: AbortSignal,
	): Promise<{ updated: string[]; failed: string[] }> => {
		const all = await this.stores.characterAssets.listByCharacter(characterId);
		const requested = assetRowIds && assetRowIds.length > 0 ? new Set(assetRowIds) : null;
		// Ownership: `all` is already scoped to characterId, so intersecting with
		// it drops any foreign ids the caller passed in assetRowIds.
		const target = all.filter((r) => (requested ? requested.has(r.id) : r.description == null));

		const failed: string[] = [];
		const loadable: Array<{ row: (typeof all)[number]; buffer: Buffer }> = [];
		for (const row of target) {
			const buffer = await this.assetService.loadGalleryImageBuffer(characterId, row.id, row.ext);
			if (!buffer) failed.push(row.id);
			else loadable.push({ row, buffer });
		}
		if (loadable.length === 0) return { updated: [], failed };

		const describeTarget = await this.resolveDescribeTarget();
		const prompt = await this.resolveVisionDescribePromptFromPreset();
		const providerFetch = await resolveProviderFetchForProfile(describeTarget.profile);

		const byId = new Map(loadable.map((x) => [x.row.id, x.buffer] as const));
		const attachments = loadable.map((x) => ({
			id: x.row.id,
			assetId: x.row.id, // loader key
			type: "image" as const,
			name: x.row.caption || `gallery-${x.row.id}`,
			mimeType: x.row.mimeType,
			sizeBytes: 0,
			description: x.row.description ?? undefined,
		}));
		// Preloaded loader — describeAttachments won't hit the disk again, and a
		// missing buffer can't surprise us mid-batch (those rows are already failed).
		const assetLoader = async (assetId: string) => byId.get(assetId) ?? null;

		const descriptions = await this.describeAttachmentsImpl(
			attachments,
			describeTarget.model,
			describeTarget.profile,
			assetLoader,
			prompt,
			signal,
			providerFetch,
		);
		const updated: string[] = [];
		for (const [id, text] of descriptions) {
			await this.stores.characterAssets.update(id, { description: text });
			updated.push(id);
		}
		return { updated, failed };
	};

	/** Describe the character's avatar and persist to `avatarDescription`. Uses
	 *  the same priority chain as the serve route: folder-resident avatar
	 *  (`avatarExt`, which getById's B4 lazy migrator populates for legacy flat
	 *  avatars). 400 if there's no avatar at all. */
	describeCharacterAvatar = async (characterId: string, signal?: AbortSignal): Promise<{ description: string }> => {
		const character = await this.stores.characters.getById(brandId<CharacterId>(characterId));
		if (!character) throw validation("Character not found.");
		if (!character.avatarExt) {
			throw validation("Character has no avatar.");
		}
		const buffer = await this.assetService.loadCharacterAvatarBuffer(characterId, character.avatarExt);
		const mimeType = this.assetService.mimeForExt(character.avatarExt);
		console.log(`[DESCRIBE] adapter.avatar.load characterId=${characterId} avatarExt=${character.avatarExt} mimeType=${mimeType} bufferNull=${buffer === null} bufferLen=${buffer?.length ?? -1}`);
		if (!buffer || !mimeType) throw validation("Character has no avatar.");

		const describeTarget = await this.resolveDescribeTarget();
		const prompt = await this.resolveVisionDescribePromptFromPreset();
		const providerFetch = await resolveProviderFetchForProfile(describeTarget.profile);
		console.log(`[DESCRIBE] adapter.avatar.send model=${describeTarget.model} providerPreset=${describeTarget.profile.providerPreset} endpoint=${describeTarget.profile.endpoint} promptLen=${prompt.length}`);

		const descriptions = await this.describeAttachmentsImpl(
			[{ id: "avatar", assetId: "avatar", type: "image", name: `${character.name} avatar`, mimeType, sizeBytes: 0 }],
			describeTarget.model,
			describeTarget.profile,
			async () => buffer,
			prompt,
			signal,
			providerFetch,
		);
		const text = descriptions.get("avatar")?.trim() ?? "";
		console.log(`[DESCRIBE] adapter.avatar.result characterId=${characterId} descLen=${text.length} head=${JSON.stringify(text.slice(0, 80))}`);
		await this.stores.characters.setMediaFields(brandId<CharacterId>(characterId), { avatarDescription: text });
		return { description: text };
	};

	// ─── Vision describe helpers (mirror ChatAdapter) ────────────────

	private async resolveActiveProfileOrThrow() {
		const profile = await this.providerProfileService.resolveActiveProviderProfile();
		if (!profile) {
			throw validation("No active provider profile. Activate one in Provider settings.");
		}
		return { ...profile, defaultModel: profile.defaultModel as string };
	}

	private async resolveVisionDescribePromptFromPreset(): Promise<string> {
		return (this.visionDescribeDeps?.resolveVisionDescribePrompt ?? resolveVisionDescribePrompt)(this.stores.db);
	}

	/** NI-34: the explicit describe action's address — resolveChatDescribeTarget's
	 *  shape over this adapter's own seams, resolved WITHOUT the primary's cached
	 *  catalog: the describe target never depends on the primary's capability, so
	 *  no discovery request can fire inside a user-triggered action (the NI-33
	 *  agent-twin precedent). The legacy `visionModel` while the global setting
	 *  is unset, the adopted exact pair once set; Manual only governs AUTOMATIC
	 *  describes, so a valid target still serves this action (Wave 3 rule 5). A
	 *  missing target fails with the state's honest configuration error, never a
	 *  redirect to another profile (rules 6–7). */
	private async resolveDescribeTarget(): Promise<ImageDescriptionTargetPair> {
		const profile = await this.resolveActiveProfileOrThrow();
		const operation = await resolveImageDescriptionOperation({
			setting: (await this.stores.uiSettings.get()).imageDescriptionSetting,
			primaryProfile: profile,
			primaryModel: profile.defaultModel,
			legacyVisionModel: profile.visionModel ?? null,
			profiles: this.stores.providers,
		});
		if (!operation.describeTarget) {
			throw validation(describeTargetUnavailableMessage(operation));
		}
		return operation.describeTarget;
	}

	// ─── Bound resources (character-editor binding field) ────────────────
	// Reverse-direction read: lorebooks M:N-linked to this character via
	// lorebook_links (links-only, excludes FK-owned). Mirrors the persona adapter.
	listCharacterLorebooks = (characterId: string) =>
		this.stores.lorebooks.listLorebooksLinkedToTarget("character", characterId);

	listCharacterScripts = (characterId: string) =>
		this.stores.scripts.listScriptsLinkedToTarget("character", characterId);
}
