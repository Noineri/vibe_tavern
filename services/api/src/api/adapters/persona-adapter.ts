import type { PersonaRuntimeApi } from "../contract/runtime-api.js";
import { brandId, type PersonaId, type ChatId, type PronounForms } from "@vibe-tavern/domain";
import type { StoreContainer } from "@vibe-tavern/db";
import type { SessionRuntime } from "../../runtime/session/session-runtime.js";
import type { AssetService } from "../../domain/asset/asset-service.js";
import { extToMime, mimeToExt } from "../../domain/asset/asset-service.js";
import { normalizeAvatarThumbnail } from "../../domain/asset/avatar-thumbnail.js";
import type { ProviderProfileService } from "../../domain/providers/provider-profile-service.js";
import { validation, notFound } from "../../shared/errors.js";
import { describeAttachments, resolveVisionDescribePrompt } from "../../infrastructure/ai/vision-gate.js";
import { resolveProviderFetchForProfile } from "../../domain/providers/provider-fetch-factory.js";
import { resolveImageDescriptionOperation, type ImageDescriptionTargetPair } from "../../domain/providers/image-description-target.js";
import { describeTargetUnavailableMessage } from "./chat-image-route.js";
import { serializePersona, buildStPersonaSlice, buildVtPersonaPayload, mergeStSlices } from "../../domain/persona/persona-export.js";
import { personaExportVtSchema, stPersonaBackupSchema } from "@vibe-tavern/api-contracts";
import { z } from "zod";

export class PersonaAdapter implements PersonaRuntimeApi {
	constructor(
		private readonly sessionRuntime: SessionRuntime,
		private readonly stores: StoreContainer,
		private readonly assetService: AssetService,
		private readonly providerProfileService: ProviderProfileService,
		/** Vision-describe test seam (AGENTS.md tier policy: T1 doubles enter via
		 *  DI seams, not mock.module). Mirrors CharacterAdapter. Absent ⇒ the real
		 *  vision-gate fns. */
		private readonly visionDescribeDeps?: {
			describeAttachments?: typeof describeAttachments;
			resolveVisionDescribePrompt?: typeof resolveVisionDescribePrompt;
		},
	) {}

	/** Seam accessor — injected stub (tests) or the real vision-gate fn. */
	private get describeAttachmentsImpl(): typeof describeAttachments {
		return this.visionDescribeDeps?.describeAttachments ?? describeAttachments;
	}

	listPersonas = () => this.sessionRuntime.persona.list();

	createPersona = (body: {
		name: string;
		description: string;
		pronouns?: string | null;
		pronounForms?: PronounForms | null;
		defaultForNewChats?: boolean;
	}) => this.sessionRuntime.persona.create(body);

	updatePersona = async (
		personaId: string,
		body: {
			chatId?: string;
			name?: string;
			description?: string;
			pronouns?: string | null;
			pronounForms?: PronounForms | null;
			avatarAssetId?: string | null;
			avatarFullAssetId?: string | null;
			avatarCropJson?: string | null;
			includeAvatarInPrompt?: boolean;
			avatarDescription?: string | null;
		},
	) => {
		if (body.avatarAssetId !== undefined) {
			const persona = await this.stores.personas.getById(personaId);
			// Folder-resident avatar (avatarExt set) is handled by the folder
			// lifecycle — skip flat cleanup.
			if (!persona?.avatarExt && persona?.avatarAssetId && persona.avatarAssetId !== body.avatarAssetId) {
				this.assetService.cleanup(persona.avatarAssetId);
			}
		}
		return this.sessionRuntime.persona.update(
			personaId,
			{ ...body, chatId: body.chatId != null ? brandId<ChatId>(body.chatId) : undefined },
		);
	};

	deletePersona = async (personaId: string) => {
		const persona = await this.stores.personas.getById(personaId);
		// Folder-resident avatar (avatarExt) is removed by the store's
		// deleteEntityFolder; only legacy flat avatars need explicit cleanup.
		if (!persona?.avatarExt && persona?.avatarAssetId) {
			this.assetService.cleanup(persona.avatarAssetId);
		}
		await this.sessionRuntime.persona.delete(personaId);
	};

	duplicatePersona = (personaId: string) =>
		this.sessionRuntime.persona.duplicate(personaId);

	setDefaultPersona = (personaId: string) =>
		this.sessionRuntime.persona.setDefault(personaId);

	uploadPersonaAvatar = async (personaId: string, crop: File, full?: File): Promise<{ avatarExt: string; avatarFullExt: string | null }> => {
		const prior = await this.stores.personas.getById(personaId);
		const priorThumbExt = prior?.avatarExt ?? null;
		// "Has a full": same ONE notion as the character side / the serve
		// path — getById lazy-migrates a legacy avatarFullAssetId into a
		// folder avatar-full.{ext}, so avatarFullExt alone answers it.
		const priorFullExt = prior?.avatarFullExt ?? null;
		// LB-1B: mirror of the character upload — the original crop bytes land
		// in avatar-full BEFORE the normalized (≤ 512 webp) thumbnail write, so
		// the original is never lost even without a dedicated full. An
		// EXISTING full is never overwritten by a crop-only upload
		// (adjust-thumbnail regression, see the character upload path).
		const cropExt = mimeToExt(crop.type);
		const plan = cropExt
			? await normalizeAvatarThumbnail(new Uint8Array(await crop.arrayBuffer()), cropExt)
			: null;
		let avatarFullExt: string | null = priorFullExt;
		if (full) {
			const f = await this.assetService.writePersonaAvatarFull(personaId, full);
			await this.stores.personas.setFolderAvatarFull(personaId, f.ext);
			avatarFullExt = f.ext;
		} else if (plan?.changed && !priorFullExt) {
			const originalFile = new File([new Uint8Array(await crop.arrayBuffer())], `avatar-full.${cropExt}`, { type: crop.type });
			const f = await this.assetService.writePersonaAvatarFull(personaId, originalFile);
			await this.stores.personas.setFolderAvatarFull(personaId, f.ext);
			avatarFullExt = f.ext;
		}
		const thumbFile = plan?.changed
			? new File([new Uint8Array(plan.bytes)], "avatar.webp", { type: "image/webp" })
			: crop;
		const { ext } = await this.assetService.writePersonaAvatar(personaId, thumbFile);
		await this.stores.personas.setFolderAvatar(personaId, ext);
		// Stale leaf LAST (LB-1B follow-up) — after the store update, never
		// throwing; see the character upload path for the crash-window rationale.
		if (priorThumbExt && priorThumbExt !== ext) {
			await this.assetService.deletePersonaAvatarLeaf(personaId, priorThumbExt);
		}
		return { avatarExt: ext, avatarFullExt };
	};

	servePersonaAvatar = async (personaId: string): Promise<Response | null> => {
		const persona = await this.stores.personas.getById(personaId);
		if (!persona) return null;
		if (persona.avatarExt) {
			return this.assetService.servePersonaAvatar(personaId, persona.avatarExt);
		}
		if (persona.avatarAssetId) {
			return this.assetService.serve(persona.avatarAssetId);
		}
		return null;
	};

	servePersonaAvatarFull = async (personaId: string): Promise<Response | null> => {
		const persona = await this.stores.personas.getById(personaId);
		if (!persona) return null;
		if (persona.avatarFullExt) {
			return this.assetService.servePersonaAvatarFull(personaId, persona.avatarFullExt);
		}
		if (persona.avatarExt) {
			return this.assetService.servePersonaAvatar(personaId, persona.avatarExt);
		}
		if (persona.avatarAssetId) {
			return this.assetService.serve(persona.avatarAssetId);
		}
		return null;
	};

	// ─── Vision describe (A6) ───────────────────────────────────────────
	// Mirrors CharacterAdapter.describeCharacterAvatar (same `vision_describe`
	// prompt chain; the address follows the ONE frozen image-description
	// operation via resolveDescribeTarget). Persists to `avatarDescription`.

	describePersonaAvatar = async (personaId: string): Promise<{ description: string }> => {
		const persona = await this.stores.personas.getById(personaId);
		if (!persona) throw validation("Persona not found.");
		if (!persona.avatarExt) {
			throw validation("Persona has no avatar.");
		}
		const buffer = await this.assetService.loadPersonaAvatarBuffer(personaId, persona.avatarExt);
		const mimeType = this.assetService.mimeForExt(persona.avatarExt);
		if (!buffer || !mimeType) throw validation("Persona has no avatar.");

		const describeTarget = await this.resolveDescribeTarget();
		const prompt = await this.resolveVisionDescribePromptFromPreset();
		const providerFetch = await resolveProviderFetchForProfile(describeTarget.profile);

		const descriptions = await this.describeAttachmentsImpl(
			[{ id: "avatar", assetId: "avatar", type: "image", name: `${persona.name} avatar`, mimeType, sizeBytes: 0 }],
			describeTarget.model,
			describeTarget.profile,
			async () => buffer,
			prompt,
			undefined,
			providerFetch,
		);
		const text = descriptions.get("avatar")?.trim() ?? "";
		await this.stores.personas.setMediaFields(brandId<PersonaId>(personaId), { avatarDescription: text });
		return { description: text };
	};

	// ─── Vision describe helpers (mirror ChatAdapter) ──────────────────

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

	/** Mirrors CharacterAdapter.resolveDescribeTarget (NI-34): the explicit
	 *  describe action's address — the ONE frozen image-description operation,
	 *  resolved WITHOUT the primary's cached catalog so no discovery request
	 *  can fire inside a user-triggered action; the legacy `visionModel` while
	 *  the global setting is unset, the adopted exact pair once set, Manual
	 *  only still served; a missing target fails with the state's honest
	 *  configuration error, never a redirect. */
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

	// ─── Export / Import (PR-5) ─────────────────────────────────────────
	// Single + bulk use serializePersona (persona-export.ts) + the format builders.
	// Bulk mirrors ST backup semantics: one self-contained JSON, no zip dependency.

	private personaExportFilename(prefix: string): string {
		const d = new Date();
		const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
		return `${prefix}_${stamp}.json`;
	}

	private avatarKeyFor(persona: { id: string; name: string; avatarExt: string | null }): string {
		// Prefer the on-disk avatar extension so the key matches ST's
		// "User Avatars/<key>.png" convention. Fall back to png for no-avatar personas.
		const ext = persona.avatarExt ?? "png";
		const safeName = persona.name.replace(/[^A-Za-z0-9_-]+/g, "_") || "persona";
		return `${persona.id}-${safeName}.${ext}`;
	}

	exportPersona = async (personaId: string, format: "st" | "vt") => {
		const payload = await serializePersona(this.stores, this.assetService, personaId);
		if (!payload) throw notFound("Persona", `Persona '${personaId}' was not found.`);
		if (format === "st") {
			const key = this.avatarKeyFor(payload.persona);
			const slice = buildStPersonaSlice(payload, key);
			const body = mergeStSlices([{ slice, isDefault: payload.persona.defaultForNewChats }]);
			return { body, filename: this.personaExportFilename("persona"), contentType: "application/json; charset=utf-8" };
		}
		const body = buildVtPersonaPayload(payload);
		return { body, filename: this.personaExportFilename("persona"), contentType: "application/json; charset=utf-8" };
	};

	exportAllPersonas = async (format: "st" | "vt") => {
		const all = await this.stores.personas.listAll();
		if (format === "st") {
			const slices: Array<{ slice: ReturnType<typeof buildStPersonaSlice>; isDefault: boolean }> = [];
			for (const p of all) {
				const payload = await serializePersona(this.stores, this.assetService, p.id);
				if (!payload) continue;
				const key = this.avatarKeyFor(payload.persona);
				slices.push({ slice: buildStPersonaSlice(payload, key), isDefault: payload.persona.defaultForNewChats });
			}
			return { body: mergeStSlices(slices), filename: this.personaExportFilename("personas"), contentType: "application/json; charset=utf-8" };
		}
		const payloads = [];
		for (const p of all) {
			const payload = await serializePersona(this.stores, this.assetService, p.id);
			if (!payload) continue;
			payloads.push(buildVtPersonaPayload(payload));
		}
		return { body: payloads, filename: this.personaExportFilename("personas"), contentType: "application/json; charset=utf-8" };
	};

	importPersonas = async (input: unknown) => {
		const created = { count: 0 };
		const errors: string[] = [];
		let skipped = 0;
		if (Array.isArray(input)) {
			// VT bulk array (lossless round-trip).
			for (const item of input) {
				try {
					const parsed = personaExportVtSchema.safeParse(item);
					if (!parsed.success) { skipped++; continue; }
					await this.importVtPersona(parsed.data, created);
				} catch (e) {
					errors.push(e instanceof Error ? e.message : String(e));
				}
			}
		} else if (input && typeof input === "object") {
			// ST backup object (lossy: VT-only fields not restorable).
			const parsed = stPersonaBackupSchema.safeParse(input);
			if (!parsed.success) return { created: 0, skipped: 1, errors: ["Unrecognized ST backup shape"] };
			const data = parsed.data;
			for (const key of Object.keys(data.personas)) {
				try {
					const name = data.personas[key];
					const desc = data.persona_descriptions[key];
					if (!name?.trim()) { skipped++; continue; }
					const rec = await this.stores.personas.create({
						name: name.trim(),
						description: desc?.description ?? "",
						defaultForNewChats: key === data.default_persona,
					});
					// ST pronoun → VT PronounForms remap (only when the 5-field extension block is present).
					if (desc?.pronoun) {
						const pr = desc.pronoun;
						await this.stores.personas.update(rec.id, {
							pronouns: "custom",
							pronounForms: {
								subjective: pr.subjective, objective: pr.objective,
								possessive: pr.posDet, possessivePronoun: pr.posPro, reflexive: pr.reflexive,
							},
						});
					}
					created.count++;
				} catch (e) {
					errors.push(e instanceof Error ? e.message : String(e));
				}
			}
		} else {
			return { created: 0, skipped: 0, errors: ["Expected an array (VT) or object (ST backup)"] };
		}
		return { created: created.count, skipped, errors };
	};

	private async importVtPersona(p: z.infer<typeof personaExportVtSchema>, created: { count: number }): Promise<void> {
		const rec = await this.stores.personas.create({
			name: p.name,
			description: p.description,
			pronouns: p.pronouns,
			pronounForms: p.pronounForms,
			avatarDescription: p.avatarDescription,
			includeAvatarInPrompt: p.includeAvatarInPrompt,
			defaultForNewChats: p.defaultForNewChats,
		});
		// Restore avatars from base64. LB-1B: the thumbnail slot normalizes to
		// ≤ 512 webp; when no dedicated full arrives with the export and the
		// thumbnail will be re-encoded, the ORIGINAL thumb bytes are preserved
		// in avatar-full BEFORE the thumbnail write. (The legacy
		// application/octet-stream File type made writePersonaAvatar reject
		// every VT persona import that carried an avatar — the type is now
		// derived from the stored ext; found + fixed in LB-1B.)
		const thumb = p.avatarThumb
			? {
					bytes: new Uint8Array(Buffer.from(p.avatarThumb.bytesBase64, "base64")),
				ext: p.avatarThumb.ext,
				mimeType: extToMime(p.avatarThumb.ext),
			}
			: null;
		const thumbPlan = thumb ? await normalizeAvatarThumbnail(thumb.bytes, thumb.ext) : null;
		if (thumb && thumbPlan?.changed && !p.avatarFull) {
			const fullFile = new File([thumb.bytes], `avatar-full.${thumb.ext}`, { type: thumb.mimeType });
			const f = await this.assetService.writePersonaAvatarFull(rec.id, fullFile);
			await this.stores.personas.setFolderAvatarFull(rec.id, f.ext);
		}
		if (thumb && thumbPlan) {
			const thumbFile = thumbPlan.changed
				? new File([new Uint8Array(thumbPlan.bytes)], "avatar.webp", { type: "image/webp" })
				: new File([thumb.bytes], `avatar.${thumb.ext}`, { type: thumb.mimeType });
			const { ext } = await this.assetService.writePersonaAvatar(rec.id, thumbFile);
			await this.stores.personas.setFolderAvatar(rec.id, ext);
		}
		if (p.avatarFull) {
			const bytes = Buffer.from(p.avatarFull.bytesBase64, "base64");
			const blob = new Blob([new Uint8Array(bytes)]);
			const file = new File([blob], `avatar-full.${p.avatarFull.ext}`, { type: extToMime(p.avatarFull.ext) });
			const f = await this.assetService.writePersonaAvatarFull(rec.id, file);
			await this.stores.personas.setFolderAvatarFull(rec.id, f.ext);
		}
		created.count++;
	}

	// Bound resources (PR-12) — reverse reads for the persona-editor binding field.
	listPersonaLorebooks = (personaId: string) =>
		this.stores.lorebooks.listLorebooksLinkedToTarget("persona", personaId);

	listPersonaScripts = (personaId: string) =>
		this.stores.scripts.listScriptsLinkedToTarget("persona", personaId);
}
